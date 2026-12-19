import test from "node:test";
import assert from "node:assert/strict";
import { diskAdapter } from "./disk-adapter.mjs";
import { truncateSync } from "node:fs";
import { join } from "node:path";
import { lab } from "./replicas.mjs";
import { AdapterStore } from "../plugin/adapter-store.ts";
import { ChangingFile, maxBytes, digest } from "../shared/files.mjs";
import { VaultSync } from "../shared/vault.mjs";
import { seal } from "../shared/box.mjs";
import { openLocal, sealLocal } from "../shared/local.mjs";
import { History } from "../shared/history.mjs";

const mib = 1024 * 1024;
const gif = "Projects/Attachments/Surface.gif";

async function boot(device, adapter, send) {
  const store = await AdapterStore.load(adapter, "state");
  const history = await History.load(device.conf, store);
  return new VaultSync(device.conf, store, device.files.io, send, history);
}

test("folder import retries a partial copy without another vault event", async (t) => {
  const {
    devices: [a, b],
    serverFrames,
  } = lab(t);
  a.put(gif, "copy");
  a.put("Projects/Index.md", "index");
  const io = a.files.io,
    read = io.read.bind(io);
  let attempts = 0;
  io.read = async (path) => {
    if (path === gif && ++attempts === 1) throw new ChangingFile();
    return read(path);
  };
  await a.push();
  await b.pull();
  assert.match(a.files.problems.get(gif), /copying/);
  assert.equal(b.get("Projects/Index.md"), "index");
  assert.equal(b.get(gif), undefined);
  assert.equal(b.files.held.size, 0);
  await a.files.sync();
  assert.equal(attempts, 1);
  a.files.retries.get(gif).at = 0;
  assert(a.files.retryDue);
  await a.files.sync({ project: false });
  await b.pull();
  assert.equal(b.get(gif), "copy");
  assert.equal(serverFrames.length, 2);
  assert.equal(a.files.problems.size, 0);
  assert(!a.files.retryDue);
});

test("a too-large file reports its size and waits for a change or rescan", async (t) => {
  const {
    devices: [a, b],
  } = lab(t);
  a.put(gif, "");
  truncateSync(join(a.dir, gif), maxBytes + 1);
  await a.push();
  assert.match(a.files.problems.get(gif), /67,108,865 bytes.*64 MiB/);
  assert.equal(a.files.retries.size, 0);
  a.put(gif, "replacement");
  await a.push(gif);
  await b.pull();
  assert.equal(b.get(gif), "replacement");
  assert.equal(a.files.held.size, 0);
  assert.equal(a.files.problems.size, 0);
});

test("encrypted attachments transfer, reopen without reading bodies and recover on demand", async (t) => {
  const {
    devices: [a, b],
  } = lab(t);
  const left = diskAdapter(a.home),
    right = diskAdapter(b.home);
  const receiver = await boot(b, right, () => assert.fail("unexpected echo"));
  const sender = await boot(a, left, (p) => {
    const frame = seal(a.conf, "change", p);
    receiver.accept(frame);
    return frame;
  });
  const data = Buffer.alloc(9 * mib + 123, 0xab);
  data.write("GIF89a");
  a.put(gif, data);
  const note = "Projects/Long.md";
  a.put(note, "text ".repeat(3000));
  await sender.sync({ all: true });
  await receiver.sync();
  await sender.store.checkpoint();
  await receiver.store.checkpoint();
  assert.equal(digest(await b.files.io.read(gif)), digest(data));
  assert.equal(b.get(note), a.get(note));
  assert.equal(receiver.held.size, 0);
  const row = receiver.disk.get(gif);
  const parts = [...receiver.history.pieces.values()].filter((p) => p.cold);
  assert.equal(parts.length, 13);
  for (const part of parts)
    assert.throws(() => receiver.store.read(part.path), /Missing/);
  right.reads.length = 0;
  const again = await boot(b, right, (p) => seal(b.conf, "change", p));
  for (const part of parts) assert(!right.reads.includes("state/" + part.path));
  assert.equal(
    again.history.note(again.disk.get(note)).bytes.toString(),
    a.get(note),
  );
  assert.equal(digest(await again.history.loadBytes(row.body)), digest(data));
  const copy = await again.restore(row.body);
  assert.notEqual(copy, gif);
  assert.equal(digest(await b.files.io.read(copy)), digest(data));
  await again.store.checkpoint();
  // A genuine but different signed chunk must not be substituted, even
  // if it has the same length and was created by the same device.
  await right.write(
    "state/" + parts[0].path,
    await right.read("state/" + parts[1].path),
  );
  await assert.rejects(again.history.loadBytes(row.body));
  assert.equal(digest(await b.files.io.read(gif)), digest(data));
  const index = "state/" + parts[0].path.replace("history/", "pieces/");
  const key = index.slice("state/".length);
  const old = openLocal(b.conf, key, await right.read(index));
  await right.write(
    index,
    sealLocal(b.conf, key, { ...old, path: "history/000000009999.json" }),
  );
  await assert.rejects(
    boot(b, right, () => {}),
    /Invalid file event/,
  );
});

test("legacy attachment frames build a local index once, without rewriting history", async (t) => {
  const {
    devices: [a],
  } = lab(t);
  const adapter = diskAdapter(a.home);
  const old = seal(a.conf, "change", {
    type: "piece",
    bytes: Buffer.alloc(512 * 1024).toString("base64"),
  });
  const key = "state/history/000000000001.json";
  await adapter.mkdir("state");
  await adapter.mkdir("state/history");
  await adapter.write(key, JSON.stringify(old));
  const first = await boot(a, adapter, () => {});
  assert(first.history.seen.has(old.id));
  assert.equal(await adapter.read(key), JSON.stringify(old));
  adapter.reads.length = 0;
  const second = await boot(a, adapter, () => {});
  assert(second.history.seen.has(old.id));
  assert(!adapter.reads.includes(key));
});

test("failed attachment write never publishes its file revision", async (t) => {
  const {
    devices: [a],
  } = lab(t);
  const adapter = diskAdapter(a.home);
  const sent = [];
  const files = await boot(a, adapter, (p) => {
    sent.push(p.type);
    return seal(a.conf, "change", p);
  });
  adapter.write = async () => {
    throw Error("no space");
  };
  a.put(gif, Buffer.alloc(mib));
  await assert.rejects(files.sync({ all: true }), /save local sync data/);
  assert.deepEqual(sent, ["piece"]);
  assert(!files.disk.has(gif));
  assert.equal((await a.files.io.read(gif)).length, mib);
});
