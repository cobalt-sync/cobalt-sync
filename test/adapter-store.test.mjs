import assert from "node:assert/strict";
import test from "node:test";
import { AdapterStore } from "../plugin/adapter-store.ts";
import { maxArchiveBytes, maxBytes, SyncLimitError } from "../shared/files.mjs";

globalThis.window ??= globalThis;

function memory(files = {}) {
  const data = new Map(Object.entries(files));
  return {
    data,
    async list() {
      return { files: [...data.keys()], folders: [] };
    },
    async exists(p) {
      return p === "state" || data.has(p);
    },
    async stat(p) {
      return { type: "file", size: Buffer.byteLength(data.get(p)) };
    },
    async read(p) {
      return data.get(p);
    },
    async write(p, text) {
      data.set(p, text);
    },
    async remove(p) {
      data.delete(p);
    },
    async rename(a, b) {
      data.set(b, data.get(a));
      data.delete(a);
    },
  };
}

test("a recovered temporary file cannot return after removal", async () => {
  const adapter = memory({
    "state/a.tmp": "{}",
    "state/b.tmp": "{",
    "state/c": "1",
    "state/c.tmp": "2",
  });
  const store = await AdapterStore.load(adapter, "state");
  assert.equal(store.read("a"), "{}");
  assert.equal(store.has("b"), false);
  assert.equal(store.read("c"), "1");
  await store.remove("a");
  await store.remove("c");
  const again = await AdapterStore.load(adapter, "state");
  assert(!again.has("a"));
  assert(!again.has("c"));
});

test("a failed write holds the queue until the disk works again", async () => {
  const adapter = memory({ "state/frame": "1", "state/feed": "1" });
  const store = await AdapterStore.load(adapter, "state");
  const errors = [];
  store.onFailure = (message) => errors.push(message);
  const { write } = adapter;
  const tried = [];
  adapter.write = async (path) => {
    tried.push(path);
    throw Error("No space");
  };
  const writes = [store.write("frame", "2"), store.write("feed", "2")];
  // The shared engine queues some checkpoints without waiting on them.
  void store.write("members.json", "[]");
  for (let i = 0; i < 200 && !errors.length; i++)
    await new Promise((r) => setTimeout(r, 20));
  // Nothing behind the failed write was even attempted.
  assert.deepEqual([...new Set(tried)], ["state/frame.tmp"]);
  assert.equal(adapter.data.get("state/frame"), "1");
  adapter.write = write;
  await Promise.all(writes);
  await store.checkpoint();
  assert.equal(errors.length, 1);
  assert.equal(adapter.data.get("state/frame"), "2");
  assert.equal(adapter.data.get("state/feed"), "2");
  assert.equal(adapter.data.get("state/members.json"), "[]");
});

test("an append that stopped halfway is not left inside the log", async () => {
  const adapter = memory({ "state/log": "a\n" });
  const store = await AdapterStore.load(adapter, "state");
  let fail = true;
  adapter.append = async (path, text) => {
    const part = fail ? text.slice(0, 2) : text;
    adapter.data.set(path, adapter.data.get(path) + part);
    if (!fail) return;
    fail = false;
    throw Error("No space");
  };
  await Promise.all([
    store.append("log", "bbbb\n"),
    store.append("log", "cccc\n"),
  ]);
  assert.equal(adapter.data.get("state/log"), "a\nbbbb\ncccc\n");
  assert.equal(store.read("log"), "a\nbbbb\ncccc\n");
});

test("a store that is closed while the disk fails gives up and changes nothing", async () => {
  const adapter = memory({ "state/frame": "1", "state/feed": "1" });
  const store = await AdapterStore.load(adapter, "state");
  adapter.write = async () => {
    throw Error("No space");
  };
  const writes = [store.write("frame", "2"), store.write("feed", "2")];
  store.close();
  await store.settled();
  assert.deepEqual(
    (await Promise.allSettled(writes)).map((r) => r.status),
    ["rejected", "rejected"],
  );
  await assert.rejects(store.checkpoint(), /save local sync data/);
  assert.equal(adapter.data.get("state/frame"), "1");
  assert.equal(adapter.data.get("state/feed"), "1");
});

test("startup checks total size before reading a file that would exceed the budget", async () => {
  const adapter = memory({ "state/a": "1", "state/b": "2" });
  adapter.stat = async (p) => ({
    type: "file",
    size: p === "state/a" ? 1 : maxArchiveBytes,
  });
  const reads = [];
  adapter.read = async (p) => {
    reads.push(p);
    return "1";
  };
  await assert.rejects(AdapterStore.load(adapter, "state"), SyncLimitError);
  assert.deepEqual(reads, ["state/a"]);
});

test("queued data, replacements, UTF-8 and removals share one archive budget", async () => {
  const mib = 1024 * 1024;
  assert.equal(maxBytes, 64 * mib);
  assert.equal(maxArchiveBytes, 64 * mib);
  const adapter = memory();
  const store = await AdapterStore.load(adapter, "state");
  const errors = [];
  store.onFailure = (message) => errors.push(message);
  const chunk = "a".repeat(mib);
  for (let i = 0; i < 63; i++) void store.write(String(i), chunk);
  await store.write("last", chunk);
  await store.write("last", "é".repeat(mib / 2));
  await store.remove("0");
  await store.write("next", chunk);
  assert.throws(() => store.write("excess", "1"), SyncLimitError);
  assert.match(errors[0], /64 MiB/);
  assert(!store.has("excess"));
  await store.settled();
  assert(!adapter.data.has("state/excess"));
  assert.equal((await AdapterStore.load(adapter, "state")).read("next"), chunk);
});

test("a restarted snapshot client recovers only committed large uploads and never prunes beta data", async (t) => {
  const { snapshotOutbox } = await import("../shared/current-outbox.mjs");
  const { hash } = await import("../shared/current-wire.mjs");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { diskAdapter } = await import("./disk-adapter.mjs");
  const dir = mkdtempSync(join(tmpdir(), "cobalt-uploads-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const adapter = diskAdapter(dir);
  const open = () => AdapterStore.load(adapter, "projection");
  const original = await open();
  const body = Buffer.alloc(3 * 1024 * 1024, 101);
  const first = snapshotOutbox(original);
  const bodies = await first.stage([body]);
  const pending = { bodies, entries: [["slot", { version: hash(body) }]] };
  await original.write("projection.json", "{}");
  await original.write("outbox/000000000001-" + "a".repeat(48) + ".json", "{}");
  await first.stage([body]);
  const restarted = await open();
  assert.equal(adapter.reads.filter((k) => k.includes("uploads")).length, 0);
  const again = snapshotOutbox(restarted);
  await again.recover(pending);
  assert.equal(restarted.list("uploads").length, 2);
  assert.deepEqual(await again.load(pending), [body]);
  await again.recover(undefined);
  assert.equal(restarted.list("uploads").length, 0);
  assert.equal(restarted.list("outbox").length, 1);
});
