import { defer } from "./cleanup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clients } from "../scripts/fixtures.mjs";
import { openCurrent } from "./lab-store.mjs";
import {
  signMember,
  vaultSecret,
  socketUrl,
  recoveryHash,
  recoveryAuth,
} from "../shared/pairing.mjs";
import { id } from "../shared/wire.mjs";
import { hash, stamp, commitment } from "../shared/current-wire.mjs";
import {
  IndexedFiles,
  prepareBatch,
  signSuccessor,
} from "../shared/current-client.mjs";
import { certificateId } from "../shared/activation-identity.mjs";
import { openVault } from "../server/snapshot-vault.mjs";
import { backupPaired, inspectCopy } from "../server/paired-backup.mjs";
import { startPairedServer } from "../server/paired-host.mjs";

import { randomBytes } from "../shared/crypto.mjs";
import {
  deviceLink,
  openDevices,
  receiveDevice,
  checkMembers,
} from "../shared/snapshot-pair.mjs";
import { pairedConfig, restoreWriter } from "../shared/paired-state.mjs";
import { NodeStore } from "../shared/node-store.mjs";
import { connectPaired } from "../shared/current-socket.mjs";
import { download } from "../shared/current-pages.mjs";
import { currentReplica } from "../shared/current-replica.mjs";
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "cobalt-vault-"));
  defer(t, () => rmSync(dir, { recursive: true, force: true }));
  const { devices, roster } = clients(3);
  const [c] = devices;
  const ownerRoot = randomBytes(32).toString("base64");
  for (const d of devices) {
    delete d.seed;
    d.secret = vaultSecret(d.space, ownerRoot);
    d.ownerRoot = ownerRoot;
  }
  const members = devices.map((d) =>
    signMember(d.space, d.secret, {
      device: d.device,
      key: d.keys[d.device],
      role: "owner",
      label: "Lab",
      ...d.people[d.device],
    }),
  );
  const token = id();
  const plan = {
    space: c.space,
    token,
    epoch: 0,
    owner: c.device,
    members,
    head: 0,
  };
  const initial = commitment({ sequence: 0, names: 0, rows: [] });
  const profiles = Buffer.from("profiles");
  const signatures = devices.map((d) =>
    stamp(d, "migration-ready", [
      certificateId(plan),
      0,
      0,
      initial,
      hash(profiles),
    ]).toString("base64"),
  );
  const file = join(dir, "vault.sqlite");
  openCurrent(file, roster).close();
  const db = new DatabaseSync(file);
  try {
    db.exec(
      "CREATE TABLE vault_identity(singleton INTEGER PRIMARY KEY, roster TEXT, signatures TEXT, profiles BLOB, recovery TEXT); CREATE TABLE signed_head(singleton INTEGER PRIMARY KEY,token TEXT,root TEXT,proof BLOB); CREATE TABLE paired_members(device TEXT PRIMARY KEY,member TEXT);",
    );
    db.prepare("INSERT INTO vault_identity VALUES (1,?,?,?,?)").run(
      JSON.stringify(plan),
      JSON.stringify(signatures),
      profiles,
      recoveryHash(recoveryAuth(c.space, ownerRoot)),
    );
    db.prepare("INSERT INTO signed_head VALUES (1,?,?,?)").run(
      token,
      initial,
      Buffer.alloc(0),
    );
  } finally {
    db.close();
  }
  const store = openVault(dir).openActive();
  try {
    const view = { sequence: 0, names: 0, files: new IndexedFiles() };
    const device = { ...c, activation: { token, initial } };
    const write = prepareBatch(device, 1, view, [
      { slot: id(), value: { path: "Test.md", text: "saved" } },
    ]);
    assert.throws(() => store.publish(write));
    write.head = signSuccessor(device, view, initial, write.packet);
    assert.equal(store.publish(write), 1);
    assert.equal(store.publish(write), 1);
  } finally {
    store.close();
  }
  const activation = { token, initial };
  return { dir, c: { ...c, activation }, members, devices, activation };
}
test("a standalone vault requires signed writes and restores from one database", async (t) => {
  const { dir } = fixture(t);
  const copy = join(dir, "restored");
  const report = backupPaired(dir, copy);
  assert.equal(report.files, 1);
  assert.equal(report.sequence, 1);
  const server = await startPairedServer({ dir: copy });
  try {
    assert.equal(
      (await fetch("http://127.0.0.1:" + server.port + "/health")).status,
      204,
    );
  } finally {
    await server.close();
  }
  assert.deepEqual(inspectCopy(copy), report);
  const corrupt = new DatabaseSync(join(copy, "vault.sqlite"));
  try {
    corrupt.exec("UPDATE objects SET body=x'00'");
  } finally {
    corrupt.close();
  }
  assert.throws(() => inspectCopy(copy), /Damaged snapshot object/);
});
async function live(t) {
  const { dir, c, members } = fixture(t);
  const host = await startPairedServer({ dir });
  defer(t, () => host.close());
  const server = "http://127.0.0.1:" + host.port;
  Object.assign(c, { server, relay: socketUrl(server) });
  const post = async (path, data) => {
    const res = await fetch(server + path, {
      method: "POST",
      body: JSON.stringify(data),
    });
    return { status: res.status, json: await res.json() };
  };
  const owner = await openDevices(c);
  defer(t, () => owner.close());
  return { owner, post, dir, c, members, host };
}
test("a fourth device joins only after approval, reads existing files, and syncs back to the original three", async (t) => {
  const { owner, post, dir, c, host } = await live(t);
  const list = await owner.list();
  assert.equal(list.members.length, 3);
  assert.equal(list.members.filter((m) => m.self).length, 1);
  const invitation = await owner.create();
  assert.equal(await invitation.poll(), "waiting");
  const link = deviceLink(invitation.link);
  const scanCalls = [];
  let final;
  const recv = receiveDevice(
    link,
    async (path, data) => {
      scanCalls.push(path);
      if (path.endsWith("/join")) final = data;
      return post(path, data);
    },
    "iPhone",
  );
  const { waiting } = await recv();
  assert.match(waiting, /^\d{4} \d{4}$/);
  assert.equal(await invitation.poll(), "confirm");
  assert.equal(await invitation.approve("000"), false);
  assert.equal((await recv()).waiting, waiting);
  assert.equal((await owner.list()).members.length, 3);
  await assert.rejects(
    receiveDevice(deviceLink(invitation.link), post, "Other")(),
  );
  assert.equal(await invitation.approve(waiting), true);
  scanCalls.length = 0;
  const { config } = await recv();
  assert.deepEqual(scanCalls, ["/v1/devices/scan", "/v1/devices/join"]);
  assert.equal(await invitation.poll(), "finished");
  assert.equal((await owner.list()).members.length, 4);
  assert.equal((await post("/v1/devices/join", final)).status, 403);
  const route = await restoreWriter(
    config,
    new NodeStore(join(dir, "writer")),
    new NodeStore(join(dir, "projection")),
  );
  const d = pairedConfig(config, route);
  const newDevice = await openDevices(d);
  assert(
    (await newDevice.list()).members.some(
      (m) => m.self && m.label.startsWith("iPhone"),
    ),
  );
  newDevice.close();
  const connect = (dev) =>
    connectPaired(
      dev,
      () => {},
      () => {},
    );
  const read = async (dev, socket) => {
    const head = await socket.snapshot(id());
    const view = await download(dev, "paired", head, socket.read);
    await socket.release(head.snapshot.lease);
    return { root: commitment(head.snapshot), view };
  };
  const remote = await connect(d);
  const { root, view } = await read(d, remote);
  const [slot, note] = [...view.files][0];
  assert.equal(note.text, "saved");
  const write = prepareBatch(d, 1, view, [
    { slot, value: { path: note.path, text: "updated on phone" } },
  ]);
  write.head = signSuccessor(d, view, root, write.packet);
  assert.equal(await remote.publish(write), 2);
  remote.close();
  const original = await connect(c);
  const back = await read(c, original);
  assert.equal(back.view.files.get(slot).text, "updated on phone");
  original.close();
  assert.equal(backupPaired(dir, join(dir, "copy")).sequence, 2);
  const restart = await startPairedServer({ dir: join(dir, "copy") });
  try {
    const next = {
      ...c,
      server: "http://127.0.0.1:" + restart.port,
      keys: { ...c.keys },
    };
    delete next.keys[d.device];
    next.relay = socketUrl(next.server);
    const again = await connect(next);
    assert.equal((await again.snapshot(id(), back.root)).unchanged, true);
    assert.equal(next.keys[d.device], d.keys[d.device]);
    again.close();
  } finally {
    await restart.close();
  }
});
test("closing the owner screen invalidates an unused QR and invalid lists are rejected", async (t) => {
  const { owner, c, post, members } = await live(t);
  const invite = await owner.create();
  const link = deviceLink(invite.link);
  const scan = receiveDevice(link, post, "Laptop");
  assert((await scan()).waiting);
  owner.close();
  await new Promise((r) => setTimeout(r, 50));
  await assert.rejects(scan());
  const verify = (members) =>
    checkMembers(c, { members, token: c.activation.token });
  assert.throws(() => verify(members.slice(1)));
  assert.throws(() => verify([...members, members[0]]));
  assert.throws(() =>
    verify([{ ...members[0], label: "Other" }, ...members.slice(1)]),
  );
  assert.throws(() =>
    deviceLink(invite.link.replace(/until=\d+/, "until=1000000000000")),
  );
  assert.throws(() => deviceLink("https://invalid.example"));
});

test("an edit sends only what changed, and two edits merge from the older version", async (t) => {
  const { dir, devices, activation } = fixture(t);
  const host = await startPairedServer({ dir });
  defer(t, () => host.close());
  const server = "http://127.0.0.1:" + host.port;
  async function device(i) {
    const c = { ...devices[i], activation, server, relay: socketUrl(server) };
    const link = await connectPaired(
      c,
      () => {},
      () => {},
    );
    defer(t, link.close);
    const files = new Map(),
      records = new Map(),
      asked = [];
    const d = { files, asked, link, tamper: (reply) => reply };
    const replica = await currentReplica(c, {
      mode: "paired",
      store: {
        has: (k) => records.has(k),
        read: (k) => records.get(k),
        write: async (k, v) => void records.set(k, v),
        remove: async (k) => void records.delete(k),
        list: (dir) =>
          [...records.keys()]
            .filter((k) => k.startsWith(dir + "/"))
            .map((k) => k.slice(dir.length + 1)),
      },
      disk: {
        scan: async () => [...files.keys()],
        read: async (k) => files.get(k),
        async replace(k, _expected, bytes, before) {
          before();
          files.set(k, bytes);
        },
        async trashVerified(k) {
          files.delete(k);
        },
      },
      remote: {
        ...link,
        async snapshot(...args) {
          const reply = await link.snapshot(...args);
          if (reply.snapshot) asked.push(reply.snapshot);
          return d.tamper(reply);
        },
      },
    });
    d.sync = async () => {
      let result;
      do result = await replica.sync();
      while (result.more);
      assert.deepEqual(result.review, []);
    };
    d.editing = replica.editing;
    d.put = (path, text) => files.set(path, Buffer.from(text));
    await d.sync();
    return d;
  }
  const [mac, phone] = [await device(1), await device(2)];
  for (let i = 0; i < 100; i++) mac.put(i + ".md", "a\n\nb\n\nc\n");
  await mac.sync();
  await phone.sync();
  const settle = async () => {
    for (const d of [mac, phone, mac]) await d.sync();
    assert.deepEqual(
      [...mac.files].map(([k, v]) => k + v).sort(),
      [...phone.files].map(([k, v]) => k + v).sort(),
    );
  };
  await settle();

  mac.asked.length = phone.asked.length = 0;
  mac.put("1.md", "a\n\nb\n\nc1\n");
  await phone.editing("1.md");
  phone.put("1.md", "a1\n\nb\n\nc\n");
  await mac.sync();
  assert.equal(mac.asked.length, 0);
  await phone.sync();
  assert.equal(phone.asked.length, 1);
  assert.equal(phone.asked[0].rows.length, 1);
  assert.equal(phone.files.get("1.md").toString(), "a1\n\nb\n\nc1\n");
  assert.equal(await phone.link.base("0".repeat(64)), undefined);

  // A wrong list of changes is detected and replaced by the complete one.
  mac.put("2.md", "a\n\nb\n\nc\n");
  await mac.sync();
  mac.put("3.md", "changed");
  await mac.sync();
  phone.asked.length = 0;
  phone.tamper = (reply) => {
    if (reply.snapshot?.since !== undefined) reply.snapshot.rows = [];
    return reply;
  };
  await phone.sync();
  assert.equal(phone.asked[0].since !== undefined, true);
  assert.equal(phone.asked[1].rows.length, 101);
  assert.equal(phone.files.get("3.md").toString(), "changed");
  await settle();
});
