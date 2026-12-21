import assert from "node:assert/strict";
import { readFileSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { FeedGuard } from "../shared/feed.mjs";
import { NodeStore } from "../shared/node-store.mjs";
import { digest } from "../shared/files.mjs";
import { prepareUpgrade, verifyUpgrade } from "../shared/upgrade-index.mjs";
import { fixture } from "./bench/current-fixture.mjs";
import { nativeDisk } from "./obsidian-disk.mjs";
import { lab } from "./replicas.mjs";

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

test("a verified beta inventory preserves file identities and bytes without publishing changes", async (t) => {
  const { a, prepare, verify, serverFrames } = setup(t);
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
  const staged = new Map();
  const summary = await verify({
    stage(row, bytes) {
      staged.set(row.file, { path: row.path, bytes });
    },
  });
  assert.equal(
    summary.bytes,
    [...originals.values()].reduce((n, b) => n + b.length, 0),
  );
  assert.equal(staged.size, originals.size);
  for (const [path, bytes] of originals) {
    const slot = a.files.disk.get(path).file;
    const remote = staged.get(slot);
    assert.equal(remote.path, path);
    assert.deepEqual(remote.bytes, bytes);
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
  await assert.rejects(disk.listForUpgrade(pause), /Unfinished/);
  assert.equal(readFileSync(join(a.dir, marker), "utf8"), text);
  assert.equal(readFileSync(join(a.dir, marker + ".old"), "utf8"), "unsent");
  assert.deepEqual(await disk.scan(), ["Missing.md"]);
  assert.equal(a.get("Missing.md"), "unsent");
});

test("mobile verification checks nested images, skips plugin state and stops on cancellation", async (t) => {
  const { a, prepare, verify } = setup(t);
  const original = fixture(18, 0);
  a.put(original.path, original.bytes);
  a.put("Notes/One.md", "Checked from the mobile adapter");
  await a.push();
  const { disk } = await nativeDisk(a, true);
  a.put(
    ".obsidian/plugins/cobalt-sync/upgrade-preview/inventory.json",
    "private",
  );
  await prepare();
  const list = disk.listForUpgrade.bind(disk);
  assert.equal((await verify({ list })).count, 2);
  let folders = 0;
  await assert.rejects(
    list(async () => {
      if (++folders === 2) throw Error("Stopped");
    }),
    /Stopped/,
  );
  assert.equal(folders, 2);
  const replacement = fixture(18, 1);
  assert.equal(replacement.bytes.length, original.bytes.length);
  a.put(original.path, replacement.bytes);
  await assert.rejects(verify({ list }), /differs/);
  assert.deepEqual(readFileSync(join(a.dir, original.path)), replacement.bytes);
});
