import test from "node:test";
import assert from "node:assert/strict";
import { unlinkSync } from "node:fs";
import { join } from "node:path";
import { watchDeletions } from "../plugin/deletions.ts";
import { lab, settle } from "./replicas.mjs";
import { open } from "../shared/box.mjs";

const path = "test.md";
const erase = (device) => unlinkSync(join(device.dir, path));

async function setup(t) {
  const group = lab(t);
  const [a, b, c] = group.devices;
  a.put(path, "first");
  await a.push();
  await b.pull();
  const row = a.files.disk.get(path);
  return { group, a, b, c, row };
}

test("one confirmed Obsidian deletion syncs once and can be restored from a peer", async (t) => {
  const { group, a, b, c, row } = await setup(t);
  const manager = {
    async promptForDeletion(file) {
      assert.equal(this, manager);
      assert.equal(file.path, path);
      erase(a);
      return true;
    },
  };
  let deletion;
  const original = manager.promptForDeletion;
  const stop = watchDeletions(
    manager,
    (file) => a.files.disk.get(file.path),
    (version) => {
      deletion = version;
    },
  );
  assert(await manager.promptForDeletion({ path }));
  assert.equal(deletion, row);
  stop();
  assert.equal(manager.promptForDeletion, original);
  await a.files.sync({ paths: [path], deletions: [deletion], project: false });
  assert.equal(a.files.missing.size, 0);
  assert.equal(group.serverFrames.length, 2);
  const [op] = open(a.conf, group.serverFrames[1]).ops;
  assert.equal(op.kind, "remove");
  assert.equal(op.parent, row.body);
  // Echoed vault events, restart and a device that missed the file entirely.
  await a.push(path);
  await settle(group);
  for (const d of [a, b, c]) assert.equal(d.get(path), undefined);
  assert.equal(await b.files.restore(row.body), path);
  await settle(group);
  assert.equal(a.get(path), "first");
});

test("native prompt cancellation, failure, rename and unload never authorize deletion", async () => {
  const file = { path };
  let confirm;
  const manager = {
    promptForDeletion: () =>
      new Promise((resolve) => {
        confirm = resolve;
      }),
  };
  const approved = [];
  const stop = watchDeletions(
    manager,
    () => ({ path }),
    (row) => approved.push(row),
  );
  const cancel = manager.promptForDeletion(file);
  confirm(false);
  assert.equal(await cancel, false);
  const moved = manager.promptForDeletion(file);
  file.path = "new.md";
  confirm(true);
  await moved;
  file.path = path;
  const pending = manager.promptForDeletion(file);
  const previous = manager.promptForDeletion;
  const outer = (f) => previous.call(manager, f);
  manager.promptForDeletion = outer;
  stop();
  confirm(true);
  await pending;
  assert.equal(manager.promptForDeletion, outer);
  assert.deepEqual(approved, []);
  const failed = {
    async promptForDeletion() {
      throw Error("Failed");
    },
  };
  watchDeletions(
    failed,
    () => ({ path }),
    (row) => approved.push(row),
  );
  await assert.rejects(failed.promptForDeletion(file), /Failed/);
  assert.deepEqual(approved, []);
});

test("confirming a delete only removes the version the local device saw", async (t) => {
  const { a, b, group, row } = await setup(t);
  erase(a);
  b.put(path, "edited while offline");
  await b.push();
  await a.files.sync({ paths: [path], deletions: [row] });
  await settle(group);
  assert.equal(a.get(path), "edited while offline");
  assert.equal(b.get(path), "edited while offline");
});

test("a peer waits for an open note to close before applying a deletion", async (t) => {
  const { a, b, row, group } = await setup(t);
  erase(a);
  await a.files.sync({ paths: [path], deletions: [row] });
  for (const frame of group.serverFrames) b.files.accept(frame);
  await b.files.sync({ busy: new Set([path]) });
  assert.equal(b.get(path), "first");
  await b.pull();
  assert.equal(b.get(path), undefined);
});

test("multiple deletions stay local for review even when both were confirmed", async (t) => {
  const { a, b, row, group } = await setup(t);
  const second = "photo.jpg";
  a.put(second, "image");
  await a.push();
  await b.pull();
  const frames = group.serverFrames.length;
  erase(a);
  unlinkSync(join(a.dir, second));
  await a.files.sync({
    paths: [path, second],
    deletions: [row, a.files.disk.get(second)],
  });
  assert.deepEqual(a.files.missing, new Set([path, second]));
  assert.equal(group.serverFrames.length, frames);
  await b.pull();
  assert.equal(b.get(path), "first");
  assert.equal(b.get(second), "image");
});

for (const reason of [
  "scan",
  "unconfirmed",
  "other path",
  "edited",
  "recreated",
  "unreadable",
  "already missing",
]) {
  test("no automatic deletion on " + reason, async (t) => {
    const { a, b, row, group } = await setup(t);
    if (reason === "edited") {
      a.put(path, "saved after opening prompt");
      await a.push(path);
    }
    erase(a);
    if (reason === "recreated") a.put(path, "replacement");
    if (reason === "unreadable")
      a.files.io.read = async () => {
        throw Error("Cannot read");
      };
    if (reason === "already missing") await a.push(path);
    const deletion =
      reason === "unconfirmed"
        ? undefined
        : reason === "other path"
          ? { ...row, path: "other.md" }
          : row;
    await a.files.sync({
      paths: [path],
      deletions: deletion ? [deletion] : [],
      all: reason === "scan",
    });
    const operations = group.serverFrames.flatMap(
      (frame) => open(a.conf, frame).ops,
    );
    assert(!operations.some((op) => op.kind === "remove"));
    await b.pull();
    assert.equal(
      b.get(path),
      reason === "recreated"
        ? "replacement"
        : reason === "edited"
          ? "saved after opening prompt"
          : "first",
    );
    if (reason === "unreadable") assert(a.files.held.has(path));
    else if (reason !== "recreated") assert(a.files.missing.has(path));
  });
}
