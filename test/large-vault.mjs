import { build } from "esbuild";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import test from "node:test";
import assert from "node:assert/strict";
import { lab } from "./replicas.mjs";
import { diskAdapter } from "./disk-adapter.mjs";
import { AdapterStore } from "../plugin/adapter-store.ts";
import { History } from "../shared/history.mjs";
import { VaultSync } from "../shared/vault.mjs";
import { startSyncServer } from "../server/sync-server.mjs";
import { digest, maxArchiveBytes } from "../shared/files.mjs";

const built = await build({
  entryPoints: ["plugin/channel.ts"],
  bundle: true,
  write: false,
  format: "esm",
  define: { __COBALT_FIXTURES__: "false", window: "globalThis" },
});
const { Channel } = await import(
  "data:text/javascript;base64," +
    Buffer.from(built.outputFiles[0].contents).toString("base64")
);
const noop = () => {};

// A cold store lists immutable records without reading them or checking every size.
// Measure the files independently so the test sees all persisted bytes.
async function storedBytes(adapter, dir = "state") {
  const { files, folders } = await adapter.list(dir);
  let total = 0;
  for (const path of files) {
    assert(!path.endsWith(".tmp"), "Uncommitted record " + path);
    total += (await adapter.stat(path)).size;
  }
  for (const folder of folders) total += await storedBytes(adapter, folder);
  return total;
}

test("offline folder survives restart, transfers over WebSocket and reopens above 64 MiB", async (t) => {
  const clean = [];
  t.after(async () => {
    for (const fn of clean) await fn();
  });
  const {
    devices: [a, b],
  } = lab({ after: (fn) => clean.unshift(fn) });
  const server = await startSyncServer({
    dir: join(a.home, "server"),
    roster: { space: a.conf.space, keys: a.conf.keys },
    log: { info: noop, warn: noop, error: noop },
  });
  clean.unshift(() => server.close());
  async function boot(device) {
    const adapter = diskAdapter(device.home);
    const store = await AdapterStore.load(adapter, "state");
    const config = {
      ...device.conf,
      relay: "ws://127.0.0.1:" + server.port + "/v1",
    };
    const history = await History.load(config, store);
    const files = new VaultSync(
      config,
      store,
      device.files.io,
      (p) => channel.enqueue(p),
      history,
    );
    const channel = new Channel(config, store, {
      state: noop,
      change: (_, frame) => files.accept(frame),
      presence: noop,
    });
    store.onFailure = (reason) => channel.stop(reason);
    clean.unshift(async () => {
      channel.dispose();
      await store.checkpoint();
    });
    await channel.restoreOutbox(history.seen);
    return { files, channel, adapter, store };
  }
  const originals = new Map();
  function add(path, bytes) {
    a.put(path, bytes);
    originals.set(path, digest(bytes));
  }
  for (let i = 0; i < 3; i++)
    add(
      "Folder/Attachments/Animation " + i + ".gif",
      Buffer.alloc(23 * 1024 * 1024 + i, 100 + i),
    );
  for (let i = 0; i < 250; i++)
    add("Folder/Notes/Note " + i + ".md", Buffer.from("Text " + i));
  const offline = await boot(a);
  await offline.files.sync({ all: true });
  await offline.store.checkpoint();
  assert.equal(await storedBytes(offline.adapter), offline.store.storageBytes);
  assert(offline.store.storageBytes > maxArchiveBytes * 2);
  assert(offline.channel.pending > 50);
  offline.channel.dispose();
  const left = await boot(a),
    right = await boot(b);
  assert.equal(left.channel.pending, offline.channel.pending);
  assert(!left.adapter.reads.some((path) => path.startsWith("state/outbox/")));
  const expected = left.files.history.count;
  left.channel.connect();
  right.channel.connect();
  let interrupted = false;
  const end = Date.now() + 180000;
  while (
    !left.channel.current ||
    !right.channel.current ||
    right.files.history.count !== expected
  ) {
    if (
      !interrupted &&
      right.files.history.count > 0 &&
      right.files.history.count < expected
    ) {
      right.channel.pause(true);
      await right.store.checkpoint();
      right.channel.pause(false);
      interrupted = true;
    }
    for (const { channel } of [left, right]) {
      assert.equal(channel.error, "");
      channel.heartbeat();
    }
    assert(Date.now() < end, "timeout waiting for attachment transfer");
    await wait(100);
  }
  assert(interrupted);
  await right.files.sync();
  for (const replica of [left, right]) {
    replica.channel.dispose();
    await replica.store.checkpoint();
    assert.equal(replica.files.held.size, 0);
    assert.equal(replica.channel.pending, 0);
    assert.equal(replica.files.history.count, expected);
    const bytes = await storedBytes(replica.adapter);
    assert(bytes > maxArchiveBytes);
    assert.equal(
      replica.store.storageBytes,
      replica === left ? undefined : bytes,
    );
    assert.deepEqual(replica.store.list("outbox"), []);
  }
  const cold = await boot(b);
  for (const part of cold.files.history.pieces.values())
    assert(!cold.adapter.reads.includes("state/" + part.path));
  await cold.files.sync({ all: true });
  assert.equal(cold.channel.pending, 0);
  for (const [path, hash] of originals)
    assert.equal(digest(await b.files.io.read(path)), hash);
  t.diagnostic(
    originals.size +
      " files verified, " +
      expected +
      " frames, " +
      (await storedBytes(cold.adapter)) +
      " bytes on disk",
  );
});
