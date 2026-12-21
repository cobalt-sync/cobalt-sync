// Client half of the isolated handoff. The server only receives signed
// commitments, encrypted profiles and ordinary current-state publications.
import { encrypt, decrypt, hkdf, randomBytes } from "./crypto.mjs";
import { trustedAtEpoch } from "./pairing.mjs";
import { readWriter, stageWriter } from "./paired-state.mjs";
import { journal } from "./current-journal.mjs";
import {
  applyPublication,
  IndexedFiles,
  inventory,
  prepareBatch,
} from "./current-client.mjs";
import {
  check,
  commitment,
  hash,
  json,
  maxChanges,
  inspect,
  publication,
  stamp,
} from "./current-wire.mjs";
import {
  prepareUpgrade,
  verifyUpgrade,
  upgradeProfiles,
} from "./upgrade-index.mjs";
import {
  migrationRoster,
  planId,
  verifySeal,
  verifySource,
  unanimous,
} from "./migration-wire.mjs";

function validate(device, plan) {
  const c = device.files.c;
  const roster = migrationRoster(plan);
  check(
    c.space === plan.space &&
      (c.epoch ?? 0) === plan.epoch &&
      roster.keys[c.device] &&
      Object.keys(c.keys).length === plan.members.length &&
      plan.members.every(
        (m) => m.key === c.keys[m.device] && trustedAtEpoch(c, m),
      ),
    "Device roster differs from the server",
  );
  return c;
}

// assertIdle checks unsaved buffers and the host's edit generation. The
// adapter supplies its confirmed checkpoint, never a value from the request.
async function scan(device, plan, stage) {
  const c = validate(device, plan);
  const { files, index, disk } = device;
  check(index !== files.store, "Use separate preview storage");
  await files.store.checkpoint?.();
  const feed = { ...device.confirmedFeed() };
  check(feed.size === plan.head, "Device has not reached the final revision");
  const pause = async () => {
    await device.yieldWork?.();
    device.assertIdle();
    const current = device.confirmedFeed();
    check(
      current && current.size === feed.size && current.hash === feed.hash,
      "Device changed during verification",
    );
  };
  await pause();
  device.checkEditors?.();
  check(!files.store.list("outbox").length, "Pending beta uploads");
  await prepareUpgrade(files, index, feed, pause);
  const result = await verifyUpgrade(files, index, feed, pause, {
    read: (path) => disk.read(path),
    list: (pause) =>
      disk.scanReadOnly ? disk.scanReadOnly(pause) : disk.scan(),
    progress: device.progress ?? (() => {}),
    stage,
  });
  await pause();
  device.checkEditors?.();
  check(
    !files.store.list("outbox").length && c === validate(device, plan),
    "Source changed",
  );
  return [planId(plan), feed.hash, result.checkpoint];
}

export async function approveSource(device, plan) {
  const data = await scan(device, plan);
  return stamp(device.files.c, "migration-source", data);
}

function profileBytes(c, source, files, box) {
  const aad = json(["cobalt/migration/1/profiles", ...source]);
  const key = hkdf(
    Buffer.from(c.secret, "base64"),
    Buffer.from(source[0], "hex"),
    aad,
    32,
  );
  try {
    const plain = json(upgradeProfiles(files));
    if (box) {
      check(
        plain.equals(decrypt(key, box.subarray(0, 12), aad, box.subarray(12))),
        "Profile mismatch",
      );
      return;
    }
    const iv = randomBytes(12);
    return Buffer.concat([iv, encrypt(key, iv, aad, plain)]);
  } finally {
    key.fill(0);
  }
}

const equal = (a, b) =>
  check(JSON.stringify(a) === JSON.stringify(b), "Source checkpoint changed");
const empty = () => ({ sequence: 0, names: 0, files: new IndexedFiles() });

// Keep metadata only between batches. A single very large file travels alone.
function compact(view, slots) {
  for (const slot of slots) {
    const row = view.files.get(slot);
    const data = row.bytes ?? Buffer.from(row.text);
    row.binary = !!row.bytes;
    row.size = data.length;
    row.digest = hash(data);
    delete row.bytes;
    delete row.text;
  }
}

export async function exportSnapshot(device, plan, proofs, remote) {
  const c = validate(device, plan);
  check(c.device === plan.owner, "Only the selected owner can export");
  const source = verifySource(plan, proofs);
  const view = empty(),
    batch = [];
  let size = 0;
  async function flush() {
    if (!batch.length) return;
    const write = prepareBatch(c, view.sequence + 1, view, batch);
    // Derive the expected root independently of the storage response.
    applyPublication(c, view, view.sequence + 1, write);
    compact(
      view,
      batch.map((item) => item.slot),
    );
    check(
      (await remote.stage(write)) === view.sequence,
      "Incomplete snapshot import",
    );
    batch.length = 0;
    size = 0;
  }
  const checked = await scan(device, plan, async (row, bytes) => {
    if (batch.length === maxChanges || size + bytes.length > 8 * 1024 * 1024)
      await flush();
    // Always preserve exact bytes, including non-UTF8 notes.
    const value = { path: row.path, bytes };
    if (/\.(md|txt|csv|json|base|canvas)$/i.test(row.path)) {
      const text = bytes.toString();
      if (Buffer.from(text).equals(bytes)) {
        delete value.bytes;
        value.text = text;
      }
    }
    batch.push({ slot: row.file, value });
    size += bytes.length;
  });
  equal(checked, source);
  await flush();
  device.assertIdle();
  const root = commitment(inventory(view));
  const profiles = profileBytes(c, source, device.files);
  const seal = stamp(c, "migration-export", [...source, root, hash(profiles)]);
  await remote.seal(profiles, seal);
  return root;
}

// Verify every signed batch and decrypt the stored objects, including on
// the exporter. Import batches must be consecutive, create-only and complete.
async function readImport(device, plan, snapshot, remote) {
  const view = empty(),
    c = device.files.c;
  check(
    snapshot.names === snapshot.sequence &&
      snapshot.sequence <= snapshot.rows.length,
  );
  for (let i = 1; i <= snapshot.sequence; i++) {
    await device.yieldWork?.();
    device.assertIdle();
    const write = await remote.batch(i);
    const { device: author, counter, ops } = publication(c, write.packet);
    check(
      author === plan.owner &&
        counter === i &&
        ops.every(([, old, next]) => !old && next),
      "Unexpected migration publication",
    );
    applyPublication(c, view, i, write);
    compact(
      view,
      ops.map(([slot]) => slot),
    );
  }
  check(
    commitment(inventory(view)) === commitment(snapshot),
    "Restored inventory mismatch",
  );
  return view;
}

// Seed the normal journal in a fresh directory for this attempt. The
// existing vault files, beta state, credentials and pending drafts stay put.
export async function verifySnapshot(
  device,
  plan,
  proofs,
  remote,
  store,
  { rehearsal = false } = {},
) {
  const c = validate(device, plan),
    source = verifySource(plan, proofs);
  const { snapshot, profiles, seal } = await remote.download();
  const root = commitment(snapshot);
  const target = verifySeal(plan, source, root, profiles, seal);
  profileBytes(c, source, device.files, profiles);
  const view = await readImport(device, plan, snapshot, remote);
  let seen = 0;
  const checked = await scan(device, plan, async (row) => {
    const saved = view.files.get(row.file);
    check(
      saved &&
        saved.path === row.path &&
        saved.digest === row.digest &&
        saved.size === row.size,
      "Restored file differs from this device",
    );
    seen++;
  });
  equal(checked, source);
  check(seen === view.files.size, "Unexpected restored file");
  check(
    store !== device.files.store && store !== device.index,
    "Use a separate migration journal",
  );
  const state = {
    sequence: view.sequence,
    names: view.names,
    root,
    counter: c.device === plan.owner ? view.sequence : 0,
    rows: [...view.files],
    held: [],
  };
  const projection = journal(c, store);
  // Never overwrite an old projection to make it match a new migration.
  if (!store.has("projection.json")) await projection.save(state);
  await store.checkpoint?.();
  const saved = await journal(c, store).load();
  equal(
    [
      saved.root,
      saved.counter,
      saved.sequence,
      saved.names,
      saved.rows,
      saved.held,
      saved.pending,
    ],
    [root, state.counter, state.sequence, state.names, state.rows, [], null],
  );
  device.assertIdle();
  return {
    view,
    proof: stamp(
      c,
      rehearsal ? "migration-rehearsal" : "migration-ready",
      target,
    ),
  };
}

// Before the first current sync a client verifies the complete certificate
// against its own installation. Future writes use the normal replica journal.
export async function confirmActivation(device, plan, proofs, remote, store) {
  const c = validate(device, plan),
    source = verifySource(plan, proofs);
  const { root, profiles, seal, ready } = await remote.certificate();
  const target = verifySeal(plan, source, root, profiles, seal);
  unanimous(migrationRoster(plan), "migration-ready", ready, target);
  const state = await journal(c, store).load();
  check(
    state.root === root &&
      commitment(inventory({ ...state, files: new Map(state.rows) })) === root,
    "Missing staged journal",
  );
  profileBytes(c, source, device.files, profiles);
  device.assertIdle();
  return { ...c, keys: migrationRoster(plan).keys };
}

export async function prepareWriter(c, routing, projection, plan, proof) {
  check(
    !plan.rehearsal &&
      !readWriter(c, routing) &&
      routing !== projection &&
      plan.space === c.space &&
      plan.epoch === (c.epoch ?? 0),
    "Unexpected writer transition",
  );
  const roster = migrationRoster(plan);
  const { device, data } = inspect(roster, "migration-ready", proof);
  check(
    device === c.device &&
      Array.isArray(data) &&
      data.length === 5 &&
      data[0] === planId(plan) &&
      plan.members.every((m) => c.keys[m.device] === m.key),
    "Not this device's verified snapshot",
  );
  return stageWriter(c, routing, projection, plan, roster, data);
}
