import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { copyFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { defer } from "./cleanup.mjs";
import { fresh, post, temp } from "./dashboard-fixture.mjs";
import { connectPaired } from "../shared/current-socket.mjs";
import { currentReplica } from "../shared/current-replica.mjs";
import { hash } from "../shared/current-wire.mjs";
import { deviceLink, receiveDevice } from "../shared/snapshot-pair.mjs";
import { pairedConfig, restoreWriter } from "../shared/paired-state.mjs";
import { NodeStore } from "../shared/node-store.mjs";
import { startPairedServer } from "../server/paired-host.mjs";

// Two real devices with an in-memory disk each, and a real server.
export async function pair(
  t,
  base = () => assert.fail("No older version is ever needed"),
) {
  const server = await fresh(t);
  const { c, ch, origin, dir } = server;
  const invite = await ch.create();
  const recv = receiveDevice(
    deviceLink(invite.link),
    (path, data) => post(origin, path, data),
    "Phone",
  );
  const { waiting } = await recv();
  await invite.poll();
  assert(await invite.approve(waiting));
  const { config } = await recv();
  const own = temp(t);
  const route = await restoreWriter(
    config,
    new NodeStore(join(own, "writer")),
    new NodeStore(join(own, "projection")),
  );
  const { activation: _, ...raw } = c;
  const mine = await restoreWriter(
    raw,
    new NodeStore(join(own, "writer1")),
    new NodeStore(join(own, "projection1")),
  );
  const devices = [];
  for (const [n, dev] of [
    pairedConfig(raw, mine),
    pairedConfig(config, route),
  ].entries()) {
    const files = new Map(),
      copies = [];
    let link;
    const online = async () =>
      (link ??= await connectPaired(
        dev,
        () => {},
        () => (link = undefined),
      ));
    const disk = {
      scan: async () => [...files.keys()],
      read: async (path) => files.get(path),
      async replace(path, expected, bytes, before) {
        assert.equal(
          files.has(path) ? hash(files.get(path)) : undefined,
          expected,
        );
        before();
        files.set(path, Buffer.from(bytes));
      },
      async trashVerified(path, expected, guard) {
        guard();
        assert.equal(hash(files.get(path)), expected);
        files.delete(path);
      },
    };
    // Fail the given journal write from now on, as if the app was stopped.
    let left = 0;
    const store = new NodeStore(join(own, "journal" + n));
    const write = store.write.bind(store);
    store.write = (...a) => {
      if (left && !--left) throw Error("Stopped");
      return write(...a);
    };
    const open = () =>
      currentReplica(dev, {
        disk,
        store,
        remote: {
          snapshot: async (...a) => (await online()).snapshot(...a),
          read: async (...a) => (await online()).read(...a),
          release: async (...a) => (await online()).release(...a),
          publish: async (...a) => (await online()).publish(...a),
          base,
        },
        onConflict: (...a) => copies.push(a),
        mode: "paired",
      });
    let replica = await open();
    t.after(() => link?.close());
    devices.push({
      id: dev.device,
      files,
      copies,
      get replica() {
        return replica;
      },
      failAt: (n) => (left = n),
      async offline() {
        while (link) await delay(5);
      },
      async restart() {
        replica = await open();
      },
      put: (path, text) => files.set(path, Buffer.from(text)),
      // Typed in the editor, which announces a change before saving it.
      async type(path, text) {
        await replica.editing(path);
        files.set(path, Buffer.from(text));
      },
      text: (path) => files.get(path)?.toString(),
      async sync() {
        let last;
        for (let i = 0; i < 20; i++)
          if (!(last = await replica.sync()).more) return last;
        assert.fail("Never settled");
      },
      async remove(path) {
        const row = await replica.capture(path);
        files.delete(path);
        await replica.record(row, null);
      },
      async rename(path, to) {
        const row = await replica.capture(path);
        files.set(to, files.get(path));
        files.delete(path);
        await replica.record(row, to);
      },
      all: () =>
        Object.fromEntries([...files].map(([k, v]) => [k, v + ""]).sort()),
    });
  }
  // Files that exist before the first sync wait for a review.
  for (const d of devices) await d.sync();
  const query = (sql) => {
    const db = new DatabaseSync(join(dir, "vault.sqlite"), { readOnly: true });
    try {
      return db.prepare(sql).get().n;
    } finally {
      db.close();
    }
  };
  const count = () => ({
    versions: query("SELECT count(*) n FROM objects WHERE length(body)>0"),
    files: query("SELECT count(*) n FROM current"),
    gone: query("SELECT count(*) n FROM objects WHERE length(body)=0"),
    log: query("SELECT count(*) n FROM publications"),
  });
  // Stop the server, put a backup in place of its vault and start again.
  let host = server.host;
  async function restore(copy) {
    await host.close();
    host.close = async () => {};
    for (const d of devices) await d.offline();
    for (const end of ["", "-wal", "-shm"])
      rmSync(join(dir, "vault.sqlite" + end), { force: true });
    copyFileSync(join(copy, "vault.sqlite"), join(dir, "vault.sqlite"));
    const { port } = new URL(origin);
    host = await startPairedServer({ dir, port: Number(port) });
    const current = host;
    defer(t, () => current.close());
  }
  return { ...server, devices, count, query, restore };
}
