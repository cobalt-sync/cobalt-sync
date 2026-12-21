import assert from "node:assert/strict";
import { readFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { FeedGuard } from "../shared/feed.mjs";
import { NodeStore } from "../shared/node-store.mjs";
import { digest } from "../shared/files.mjs";
import { prepareUpgrade, verifyUpgrade } from "../shared/upgrade-index.mjs";
import { approveJoin, receive } from "../shared/current-client.mjs";
import { id } from "../shared/wire.mjs";
import { fixture } from "./bench/current-fixture.mjs";
import { nativeDisk } from "./obsidian-disk.mjs";
import { lab } from "./replicas.mjs";
import { createLab } from "./current-lab.mjs";

const pause = async () => {};
const head = "inventory.json";
function setup(t) {
  const {
    devices: [a, b],
    serverFrames,
  } = lab(t);
  const store = new NodeStore(join(a.home, "upgrade-preview"));
  function feed() {
    const guard = new FeedGuard(a.conf, a.files.store);
    for (const frame of serverFrames) assert.ok(guard.advance(frame));
    return { size: guard.cursor, hash: guard.hash };
  }
  const prepare = (options, storage = store, yieldWork = pause) =>
    prepareUpgrade(a.files, storage, feed(), yieldWork, options);
  const verify = (opts = {}, position = feed(), yieldWork = pause) =>
    verifyUpgrade(a.files, store, position, yieldWork, {
      read: (path) => a.files.io.read(path),
      list: () => a.files.io.scan(),
      progress: () => {},
      ...opts,
    });
  return { a, b, serverFrames, store, feed, prepare, verify };
}

test("a beta inventory can seed an isolated encrypted snapshot with the same file identities and bytes", async (t) => {
  const { a, b, prepare, verify, serverFrames } = setup(t);
  const originals = new Map();
  for (let i = 0; i < 260; i++) {
    const f = fixture(i, 0);
    const bytes = f.bytes ?? Buffer.from(f.text);
    a.put(f.path, bytes);
    originals.set(f.path, bytes);
  }
  await a.push();
  const old = fixture(0, 0).path,
    renamed = "Moved.md";
  const file = a.files.disk.get(old).file;
  renameSync(join(a.dir, old), join(a.dir, renamed));
  await a.files.sync({ moves: [[old, renamed]] });
  originals.delete(old);
  originals.set(renamed, Buffer.from("Offline branch\r\n"));
  a.put(renamed, originals.get(renamed));
  await a.push(renamed);
  assert.equal(a.files.disk.get(renamed).file, file);
  const prior = serverFrames.length;
  const result = await prepare();
  assert.equal(result.count, 260);
  const staged = createLab(":memory:", a.conf, [b.conf]);
  t.after(() => staged.db.close());
  let batch = [];
  const flush = () => {
    if (batch.length) staged.write(batch.splice(0));
  };
  const summary = await verify({
    stage(row, bytes) {
      const value = row.path.endsWith(".png")
        ? { path: row.path, bytes }
        : { path: row.path, text: bytes.toString() };
      batch.push({ slot: row.file, value });
      if (batch.length === 32) flush();
    },
  });
  flush();
  assert.equal(
    summary.bytes,
    [...originals.values()].reduce((n, b) => n + b.length, 0),
  );
  const challenge = id();
  const restored = receive(
    b.conf,
    {
      inviter: a.conf.device,
      challenge,
      proof: approveJoin(a.conf, staged.view, challenge),
      snapshot: staged.db.snapshot(),
    },
    staged.db.read,
  );
  assert.equal(restored.files.size, originals.size);
  for (const [path, bytes] of originals) {
    const slot = a.files.disk.get(path).file;
    const remote = restored.files.get(slot);
    assert.equal(remote.path, path);
    assert.deepEqual(remote.bytes ?? Buffer.from(remote.text), bytes);
    assert.deepEqual(readFileSync(join(a.dir, path)), bytes);
  }
  assert.equal(serverFrames.length, prior);
});

test("encrypted pages survive restart and update only the affected page, with the head saved last", async (t) => {
  const { a, store, prepare, verify } = setup(t);
  for (let i = 0; i < 260; i++) a.put("Personal " + i + ".txt", "initial");
  await a.push();
  const path = "Personal 90.txt";
  const { file } = a.files.disk.get(path);
  const disk = a.files.io;
  a.files.io = {
    scan: () => assert.fail("metadata scan"),
    read: () => assert.fail("body read"),
  };
  await prepare();
  a.files.io = disk;
  assert.equal(store.list("index").length, 3);
  const first = store.read(head);
  const pages = new Map(
    store.list("index").map((k) => ["index/" + k, store.read("index/" + k)]),
  );
  for (const raw of [first, ...pages.values()]) {
    assert.equal(JSON.parse(raw).local, 1);
    for (const secret of [path, file, "initial", a.conf.device, a.conf.space])
      assert.ok(!raw.includes(secret));
  }
  a.files = a.start();
  await a.pull();
  const writes = [];
  const originalWrite = store.write.bind(store);
  store.write = (key, text) => {
    writes.push(key);
    return originalWrite(key, text);
  };
  assert.equal((await prepare()).reused, true);
  assert.deepEqual(writes, []);
  await verify();
  a.put(path, "second");
  await a.push(path);
  const interrupted = Object.create(store);
  interrupted.write = async (k, v) => {
    if (k === head) throw Error("power loss");
    return store.write(k, v);
  };
  await assert.rejects(prepare({}, interrupted), /power loss/);
  assert.equal(store.read(head), first);
  for (const [key, text] of pages) assert.equal(store.read(key), text);
  await assert.rejects(verify(), /rebuilt/);
  writes.length = 0;
  await prepare();
  assert.equal(writes.length, 2);
  assert.equal(writes[1], head);
  await verify();
});

test("replayed feeds, changed epochs, corrupt pages, extra paths and silent same-size edits cannot pass a file check", async (t) => {
  const { a, store, feed, prepare, verify } = setup(t);
  const original = fixture(18, 0),
    other = fixture(18, 1);
  a.put(original.path, original.bytes);
  await a.push();
  await prepare();
  await assert.rejects(
    verify({}, { ...feed(), hash: "f".repeat(64) }),
    /rebuilt/,
  );
  a.conf.epoch = 1;
  await assert.rejects(verify(), /rebuilt/);
  delete a.conf.epoch;
  const key = "index/" + store.list("index")[0];
  await store.write(key, '{"local":1,"box":"bad"}');
  await assert.rejects(verify());
  await prepare({ rebuild: true });
  await verify();
  a.put("unsent.md", "Untracked draft");
  await assert.rejects(verify(), /extra/);
  assert.equal(a.get("unsent.md"), "Untracked draft");
  unlinkSync(join(a.dir, "unsent.md"));
  a.put(original.path, other.bytes);
  await assert.rejects(verify(), /differs/);
  assert.deepEqual(readFileSync(join(a.dir, original.path)), other.bytes);
  unlinkSync(join(a.dir, original.path));
  await assert.rejects(verify(), /differs/);
});

test("pending work, missing files, a changed feed during verification and competing versions block preparation", async (t) => {
  const { a, b, prepare, verify, store, feed } = setup(t);
  a.put("A.png", "base");
  await a.push();
  await b.pull();
  a.files.pending = true;
  await assert.rejects(prepare(), /Finish syncing/);
  a.files.pending = false;
  a.files.missing.add("A.png");
  await assert.rejects(prepare(), /Finish syncing/);
  a.files.missing.clear();
  assert.ok(!store.has(head));
  await prepare();
  const initial = store.read(head);
  await assert.rejects(
    verify(
      {
        list: async () => {
          a.put("A.png", "own");
          await a.push("A.png");
          return ["A.png"];
        },
      },
      feed(),
    ),
    /Finish syncing/,
  );
  b.put("A.png", "other");
  await b.push("A.png");
  await a.pull();
  assert.equal(a.files.history.files.values().next().value.bodies.size, 2);
  await assert.rejects(prepare(), /competing|review/);
  assert.equal(store.read(head), initial);
});

test("a cancelled index build cannot publish a partial result", async (t) => {
  const { a, prepare, store } = setup(t);
  for (let i = 0; i < 150; i++) a.put("Item " + i + ".txt", "a");
  await a.push();
  await assert.rejects(
    prepare({}, store, async () => {
      if (store.list("index").length) throw Error("unloaded");
    }),
    /unloaded/,
  );
  assert.ok(!store.has(head));
  assert.equal((await prepare()).count, 150);
});

test("the desktop verification walk leaves interrupted replacements for normal recovery", async (t) => {
  const { a } = setup(t);
  const { disk } = await nativeDisk(a);
  const marker = ".cobalt-swap-" + crypto.randomUUID() + ".json";
  const text = JSON.stringify({
    leaf: "Missing.md",
    expected: digest(Buffer.from("base")),
  });
  a.put(marker, text);
  a.put(marker + ".old", "unsent");
  await assert.rejects(disk.scanReadOnly(pause), /Unfinished/);
  assert.equal(readFileSync(join(a.dir, marker), "utf8"), text);
  assert.equal(readFileSync(join(a.dir, marker + ".old"), "utf8"), "unsent");
  assert.deepEqual(await disk.scan(), ["Missing.md"]);
  assert.equal(a.get("Missing.md"), "unsent");
});
