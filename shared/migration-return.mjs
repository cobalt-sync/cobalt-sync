// Offline return to beta. Clients replay the retained beta archive into a
// fresh scratch store. Only the signed, encrypted delta leaves the owner.
// The real vault and both real journals are read-only throughout this pass.
import { VaultSync } from "./vault.mjs";
import { open, seal } from "./box.mjs";
import { inventory } from "./current-client.mjs";
import { journal } from "./current-journal.mjs";
import { check, commitment, hash, stamp } from "./current-wire.mjs";
import { migrationRoster, returnTarget } from "./migration-wire.mjs";

async function restore(device, plan, current, scratch) {
  const { files, disk } = device,
    { c, store } = files;
  const roster = migrationRoster(plan);
  device.assertIdle();
  check(
    !plan.rehearsal &&
      c.space === plan.space &&
      (c.epoch ?? 0) === plan.epoch &&
      roster.keys[c.device] &&
      roster.keys[c.device] === c.keys[c.device],
    "Wrong return device",
  );
  check(
    scratch !== store &&
      scratch !== current &&
      scratch !== device.index &&
      !scratch.list("history").length &&
      !scratch.list("journal").length &&
      !scratch.has("projection.json"),
    "Use a fresh rollback workspace",
  );
  check(
    files.history.count === plan.head && !store.list("outbox").length,
    "Beta state changed",
  );
  const state = await journal(c, current).load();
  const slots = new Map(state.rows);
  check(
    !state.pending &&
      !state.held.length &&
      slots.size === state.rows.length &&
      state.root === commitment(inventory({ ...state, files: slots })),
    "Finish snapshot sync before rollback",
  );
  const paths = new Map();
  for (const [slot, row] of slots) {
    check(!paths.has(row.path), "Duplicate file");
    paths.set(row.path, row);
  }
  for (const [name, row] of files.disk)
    check(
      slots.get(row.file)?.path === name,
      "Review moves and removals before rollback",
    );

  const frames = [];
  const replica = new VaultSync(
    c,
    scratch,
    { read: (path) => disk.read(path) },
    (payload) => {
      const frame = seal(c, "change", payload);
      frames.push(JSON.stringify(frame));
      return frame;
    },
  );
  for (const name of store
    .list("history")
    .filter((n) => n.endsWith(".json"))
    .sort()) {
    const key = "history/" + name;
    replica.accept(
      JSON.parse(store.fetch ? await store.fetch(key) : store.read(key)),
    );
    if (replica.history.count % 128 === 0) {
      await scratch.checkpoint?.();
      await device.yieldWork?.();
      device.assertIdle();
    }
  }
  check(replica.history.count === plan.head, "Incomplete beta archive");
  replica.disk = new Map(files.disk);
  const verify = async () => {
    await scratch.checkpoint?.();
    const remaining = new Set(paths.keys());
    const targets = replica.history.targets();
    check(targets.size === paths.size, "Incomplete beta projection");
    for (const [file, row] of targets) {
      await device.yieldWork?.();
      device.assertIdle();
      const expected = paths.get(row.path);
      const original = files.disk.get(row.path);
      check(
        remaining.delete(row.path) &&
          (!original || original.file === file) &&
          !row.others?.length &&
          !row.aliases?.length,
        "Conflicting return history",
      );
      const actual = await disk.read(row.path);
      check(
        actual && hash(actual) === expected.digest,
        "Unsynced local changes",
      );
      check(
        hash(await replica.history.loadContent(row)) === expected.digest,
        "Return bytes do not match",
      );
    }
    for (const name of disk.scanReadOnly
      ? await disk.scanReadOnly(async () => device.assertIdle())
      : await disk.scan())
      check(paths.delete(name), "Unexpected local file");
    check(!paths.size && !remaining.size, "Missing local files");
    device.assertIdle();
    const latest = await journal(c, current).load();
    check(
      latest.root === state.root && !latest.pending && !latest.held.length,
      "Snapshot changed",
    );
  };
  return { frames, replica, paths, verify, root: state.root };
}

export async function prepareReturn(device, plan, current, scratch) {
  check(
    device.files.c.device === plan.owner,
    "An owner must prepare the rollback",
  );
  const draft = await restore(device, plan, current, scratch);
  const paths = [];
  for (const [path, row] of draft.paths) {
    const prior = device.files.disk.get(path);
    if (!prior || device.files.hash(prior) !== row.digest) paths.push(path);
  }
  await draft.replica.sync({ paths, project: false });
  await draft.verify();
  return draft.frames;
}

export async function approveReturn(
  device,
  plan,
  current,
  scratch,
  initial,
  frames,
) {
  const draft = await restore(device, plan, current, scratch);
  const target = returnTarget(plan, initial, draft.root, frames);
  for (const text of frames) {
    const frame = JSON.parse(text);
    const payload = open(device.files.c, frame);
    check(
      payload.type === "piece" ||
        (payload.type === "files" &&
          payload.ops.every((op) => ["create", "edit"].includes(op.kind))),
      "Unexpected return operation",
    );
    draft.replica.accept(frame);
  }
  check(draft.replica.history.count === plan.head + frames.length);
  await draft.verify();
  return stamp(device.files.c, "migration-return", target);
}
