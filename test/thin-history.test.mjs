import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fresh, post, temp } from "./dashboard-fixture.mjs";
import { connectPaired } from "../shared/current-socket.mjs";
import { currentReplica } from "../shared/current-replica.mjs";
import { hash } from "../shared/current-wire.mjs";
import { id } from "../shared/wire.mjs";
import { deviceLink, receiveDevice } from "../shared/snapshot-pair.mjs";
import { pairedConfig, restoreWriter } from "../shared/paired-state.mjs";
import { NodeStore } from "../shared/node-store.mjs";
import { backupPaired, inspectCopy } from "../server/paired-backup.mjs";

// Two real devices with an in-memory disk each, and a real server.
async function pair(t) {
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
    const replica = await currentReplica(dev, {
      disk,
      store: new NodeStore(join(own, "journal" + n)),
      remote: {
        snapshot: async (...a) => (await online()).snapshot(...a),
        read: async (...a) => (await online()).read(...a),
        release: async (...a) => (await online()).release(...a),
        publish: async (...a) => (await online()).publish(...a),
        base: () => assert.fail("No older version is ever needed"),
      },
      onConflict: (...a) => copies.push(a),
      mode: "paired",
    });
    t.after(() => link?.close());
    devices.push({
      id: dev.device,
      files,
      copies,
      replica,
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
  return { ...server, devices, count, query };
}

test("a device offline through hundreds of edits still merges, and only current files are stored", async (t) => {
  const { devices, count, dir } = await pair(t);
  const [mac, phone] = devices;
  mac.put("List.md", "# List\n\nmilk\neggs\nbread\n");
  mac.put("Other.md", "same");
  await mac.sync();
  await phone.sync();
  assert.equal(phone.text("List.md"), mac.text("List.md"));

  // The phone is offline from here, with an edit nobody has seen.
  await phone.type("List.md", "# List\n\nmilk\neggs\nbread\nbutter\n");
  for (let i = 0; i < 300; i++) {
    mac.put("List.md", `# List ${i}\n\nmilk\nbread\n`);
    await mac.sync();
  }
  assert.deepEqual(count(), { versions: 2, files: 2, gone: 0, log: 2 });

  await phone.sync();
  await mac.sync();
  const expected = "# List 299\n\nmilk\nbread\nbutter\n";
  assert.equal(phone.text("List.md"), expected);
  assert.equal(mac.text("List.md"), expected);
  assert.deepEqual([mac.copies, phone.copies], [[], []]);
  assert.equal(count().versions, 2);

  // Its backup is complete, and as small.
  const copy = join(temp(t), "copy");
  const report = backupPaired(dir, copy);
  assert.deepEqual([report.files, report.objects], [2, 2]);
  assert.deepEqual(inspectCopy(copy), report);
});

test("the same words changed on both devices keep both versions", async (t) => {
  const { devices, count } = await pair(t);
  const [mac, phone] = devices;
  mac.put("n.md", "call Ann today");
  await mac.sync();
  await phone.sync();
  await phone.type("n.md", "call Bob today");
  mac.put("n.md", "call Eve today");
  await mac.sync();
  await phone.sync();
  await mac.sync();
  assert.equal(mac.text("n.md"), "call Eve today");
  for (const d of devices)
    assert.deepEqual([...d.files.values()].map(String).sort(), [
      "call Bob today",
      "call Eve today",
    ]);
  assert.equal(count().versions, 2);
});

test("deletions reach a device that was away, and an unsent edit survives one", async (t) => {
  const { devices, count } = await pair(t);
  const [mac, phone] = devices;
  for (const n of [1, 2, 3]) mac.put(n + ".md", "note " + n);
  await mac.sync();
  await phone.sync();
  phone.put("2.md", "note 2 edited");
  await mac.remove("1.md");
  await mac.remove("2.md");
  await mac.sync();
  assert.deepEqual(count(), { versions: 1, files: 1, gone: 2, log: 2 });
  await phone.sync();
  await mac.sync();
  for (const d of devices)
    assert.deepEqual(
      Object.fromEntries([...d.files].map(([k, v]) => [k, v + ""])),
      {
        "2.md": "note 2 edited",
        "3.md": "note 3",
      },
    );
});

test("a download in progress keeps the version it is reading", async (t) => {
  const { devices, c, count } = await pair(t);
  const [mac] = devices;
  mac.put("n.md", "one");
  await mac.sync();
  const reader = await connectPaired(
    { ...c, activation: c.activation },
    () => {},
    () => {},
  );
  t.after(() => reader.close());
  const { snapshot } = await reader.snapshot(id());
  mac.put("n.md", "two");
  await mac.sync();
  assert.equal(count().versions, 2);
  const [[, , version]] = snapshot.rows;
  const page = await reader.read([["body", version]]);
  assert.equal(hash(page.subarray(4)), version);
  await reader.release(snapshot.lease);
  assert.equal(count().versions, 1);
});

test("a download slower than its hold can still finish", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { devices, c } = await pair(t);
  const [mac] = devices;
  mac.put("n.md", "one");
  await mac.sync();
  const reader = await connectPaired(
    { ...c, activation: c.activation },
    () => {},
    () => {},
  );
  t.after(() => reader.close());
  const { snapshot } = await reader.snapshot(id());
  const [[, , version]] = snapshot.rows;
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(40000);
    mac.put("n.md", "later " + i);
    await mac.sync();
    const page = await reader.read([["body", version]]);
    assert.equal(hash(page.subarray(4)), version);
  }
  await reader.release(snapshot.lease);
});
