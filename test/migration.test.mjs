import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { lab } from "./replicas.mjs";
import { fixture } from "./bench/current-fixture.mjs";
import { openStorage } from "../server/storage/index.mjs";
import { openVault } from "../server/core/vault.mjs";
import { applyMembers } from "../shared/join.mjs";
import { advanceEpoch, createRotation } from "../shared/rotation.mjs";
import { openCurrent } from "../server/storage/current.mjs";
import { startSyncServer } from "../server/sync-server.mjs";
import { config } from "../server/config.mjs";
import { generateKeyPair } from "../shared/crypto.mjs";
import {
  activatePaired,
  migrateOnLoopback,
  rehearseServer,
} from "../shared/migration-link.mjs";
import { backupPaired } from "../server/paired-backup.mjs";
import { checkReceipt } from "../server/check-rehearsal.mjs";
import { migrationRelay } from "../server/migration-relay.mjs";
import { prepareReturn, approveReturn } from "../shared/migration-return.mjs";
import { currentRelay } from "../server/current-relay.mjs";
import { FeedGuard } from "../shared/feed.mjs";
import { id } from "../shared/wire.mjs";
import { randomBytes } from "../shared/crypto.mjs";
import { NodeStore } from "../shared/node-store.mjs";
import {
  signMember,
  recoveryHash,
  recoveryAuth,
  vaultSecret,
} from "../shared/pairing.mjs";
import {
  applyPublication,
  authorSource,
  prepareBatch,
} from "../shared/current-client.mjs";
import { connectCurrent } from "../shared/current-socket.mjs";
import { packPage } from "../shared/current-pages.mjs";
import { currentReplica } from "../shared/current-replica.mjs";
import { hash, inspect, stamp } from "../shared/current-wire.mjs";
import {
  prepareWriter,
  approveSource,
  exportSnapshot,
  verifySnapshot,
  confirmActivation,
} from "../shared/migration-client.mjs";
import {
  migrationRoster,
  planId,
  verifySource,
} from "../shared/migration-wire.mjs";
import {
  beginMigration,
  planMigration,
  resumeMigration,
} from "../server/migration.mjs";

async function setup(t, count = 3, { allOwners = false } = {}) {
  const cleanup = [];
  const { devices, serverFrames } = lab({ after: (fn) => cleanup.push(fn) });
  const [a, b, c] = devices,
    owner = a.conf.device;
  const dir = join(a.home, "beta-server");
  const store = await openStorage({ dir });
  const live = new Set([store]);
  t.after(async () => {
    try {
      for (const handle of [...live].reverse()) await handle.close();
    } finally {
      for (const fn of cleanup) fn();
    }
  });
  const vault = await openVault({ records: store.records });
  const root = randomBytes(32).toString("base64");
  const { space } = a.conf;
  const recovery = recoveryHash(recoveryAuth(space, root));
  for (const d of devices) {
    const { device, keys, people } = d.conf;
    d.conf.secret = vaultSecret(space, root);
    const member = signMember(space, d.conf.secret, {
      device,
      key: keys[device],
      ...people[device],
      label: "Test device",
      role: d === a || allOwners ? "owner" : "member",
    });
    if (d === a || allOwners) d.conf.ownerRoot = root;
    if (d === a) {
      const { code } = await vault.newSetupCode();
      await vault.claim({ space, member, code, recovery });
    } else await store.records.put("member", device, member);
  }
  const originals = new Map();
  for (let i = 0; i < count; i++) {
    const f = fixture(i, 0);
    const bytes = f.bytes ?? Buffer.from(f.text);
    originals.set(f.path, bytes);
    a.put(f.path, bytes);
  }
  await a.push();
  const inputs = devices.map((d) => ({
    files: d.files,
    disk: d.files.io,
    index: new NodeStore(join(d.home, "upgrade-preview")),
    assertIdle() {
      assert(!this.editing, "Editor has pending changes");
    },
    confirmedFeed() {
      return this.feed;
    },
  }));
  async function settle() {
    for (const d of devices) await d.pull();
    for (const f of serverFrames.slice(await store.head()))
      await store.append(f.id, JSON.stringify(f));
    for (const input of inputs) {
      const guard = new FeedGuard(input.files.c, input.files.store);
      for (const f of serverFrames) assert(guard.advance(f));
      input.feed = { size: guard.cursor, hash: guard.hash };
    }
  }
  await settle();
  const plan = () => planMigration(dir, owner);
  const approve = (p) => Promise.all(inputs.map((d) => approveSource(d, p)));
  function track(x) {
    live.add(x);
    return x;
  }
  function close(x) {
    x.close();
    live.delete(x);
  }
  const begin = (p, proofs) => track(beginMigration(dir, p, proofs));
  return {
    a,
    b,
    c,
    dir,
    devices,
    serverFrames,
    inputs,
    originals,
    store,
    owner,
    plan,
    approve,
    settle,
    begin,
    close,
    track,
    recovery,
  };
}

test("three enrolled clients migrate at one checkpoint, restore and keep editing without a reset", async (t) => {
  const s = await setup(t, 260);
  const { a, b, c, inputs, devices, dir, originals, store } = s;
  const from = fixture(0, 0).path,
    to = "Moved note.md";
  const slot = a.files.disk.get(from).file;
  renameSync(join(b.dir, from), join(b.dir, to));
  await b.files.sync({ moves: [[from, to]] });
  originals.set(to, originals.get(from));
  originals.delete(from);
  c.files.setPhoto(Buffer.alloc(96 * 96 * 4, 13).toString("base64"));
  await s.settle();
  const p = s.plan(),
    proofs = await s.approve(p),
    roster = migrationRoster(p);
  let migration = s.begin(p, proofs);
  assert.equal(migration.phase, "staging");
  const backup = s.track(
    await openStorage({ dir: join(migration.folder, "backup") }),
  );
  assert.equal(await backup.head(), p.head);
  assert.equal(backup.health.missing, 0);
  assert.equal((await backup.records.get("meta", "recovery")).hash, s.recovery);
  assert.equal((await backup.records.list("member")).length, 3);
  // A beta process already running, and one restarted during the upgrade.
  await assert.rejects(store.append(id(), "late"), /frozen/);
  const old = s.track(await openStorage({ dir }));
  await assert.rejects(old.append(id(), "late"), /frozen/);
  await assert.rejects(old.records.remove("member", a.conf.device), /frozen/);
  assert.equal(await old.head(), p.head);
  await assert.rejects(
    exportSnapshot(inputs[1], p, proofs, migration.transfer),
    /owner/,
  );
  const root = await exportSnapshot(inputs[0], p, proofs, migration.transfer);
  assert.equal(migration.phase, "sealed");
  assert(!readFileSync(join(migration.folder, "current.sqlite")).includes(to));
  s.close(migration);
  migration = s.track(resumeMigration(dir));
  const { transfer } = migration;
  const journals = devices.map(
    (d) => new NodeStore(join(d.home, "current", p.token)),
  );
  const results = [];
  for (const [i, input] of inputs.entries()) {
    const result = await verifySnapshot(
      input,
      p,
      proofs,
      transfer,
      journals[i],
    );
    results.push(result);
    assert.equal(result.view.files.size, 260);
    assert.equal(result.view.files.get(slot).path, to);
    assert(!journals[i].read("projection.json").includes(to));
    for (const [path, data] of originals)
      assert.deepEqual(readFileSync(join(devices[i].dir, path)), data);
  }
  const ready = results.map((r) => r.proof);
  assert.throws(() => migration.activate(ready.slice(1)), /every active/);
  assert.throws(
    () => migration.activate([ready[1], ready[1], ready[2]]),
    /Duplicate/,
  );
  assert.throws(() => migration.activate(proofs));
  assert.throws(() => migration.openActive(), /not been activated/);
  const preopened = s.track(
    openCurrent(join(migration.folder, "current.sqlite"), roster),
  );
  const initial = results[1].view;
  const write = prepareBatch(b.conf, 1, initial, [
    { slot, value: { path: to, text: "premature" } },
  ]);
  assert.throws(() => preopened.publish(write), /disabled/);
  migration.activate(ready);
  assert.equal(transfer.certificate().root, root);
  assert.throws(() => transfer.stage(write), /closed/);
  assert.throws(() => migration.abort(), /Reconcile/);
  s.close(migration);
  migration = s.track(resumeMigration(dir));
  assert.equal(migration.phase, "active");
  await assert.rejects(store.append(id(), "late"), /frozen/);
  const db = s.track(migration.openActive());
  // A trusted peer signs its own verified view. The relay only receives
  // sealed batches and public credentials.
  const cfg = await Promise.all(
    inputs.map((d, i) =>
      confirmActivation(d, p, proofs, migration.transfer, journals[i]),
    ),
  );
  for (const [i, client] of cfg.entries())
    assert.equal(client.device, devices[i].conf.device);
  const peer = results[2].view;
  let bodiesRequested = 0;
  const remote = {
    snapshot: authorSource(cfg[2], peer, () => db.snapshot(60000)),
    read(items) {
      bodiesRequested += items.filter(([kind]) => kind === "body").length;
      return packPage(db.read, items);
    },
    release: db.release,
    publish(write) {
      const seq = db.publish(write);
      if (seq > peer.sequence) applyPublication(cfg[2], peer, seq, write);
      return seq;
    },
  };
  const relay = s.track(await currentRelay(roster, remote));
  async function connect(i) {
    const config = { ...cfg[i], inviter: cfg[2].device, port: relay.port };
    const socket = s.track(
      await connectCurrent(
        config,
        () => {},
        () => {},
      ),
    );
    return currentReplica(config, {
      store: journals[i],
      disk: inputs[i].disk,
      remote: socket,
    });
  }
  const left = await connect(0),
    right = await connect(1);
  for (const client of [left, right]) {
    const first = await client.sync();
    assert.deepEqual(first.review, []);
    assert.equal(first.writes + first.published, 0);
  }
  assert.equal(bodiesRequested, 0);
  a.put(to, "Owner edited after activation");
  assert.equal((await left.sync()).published, 1);
  assert.equal((await right.sync()).writes, 1);
  assert.equal(b.get(to), "Owner edited after activation");
  b.put(to, "Phone edited after activation");
  assert.equal((await right.sync()).published, 1);
  assert.equal((await left.sync()).writes, 1);
  assert.equal(a.get(to), "Phone edited after activation");
  assert.equal(await store.head(), p.head);
  assert.throws(() => migration.abort(), /Reconcile/);
  t.diagnostic(
    "260 files, 26 PNGs, profile and rename. No file writes or body downloads on first sync. Both directions synced after activation.",
  );
});

test("same-size edits, missing peers, replayed attestations and queued work fail closed", async (t) => {
  const s = await setup(t, 20);
  const { inputs, devices } = s;
  const p = s.plan(),
    proofs = await s.approve(p),
    roster = migrationRoster(p);
  const original = verifySource(p, proofs);
  assert.throws(() => s.begin(p, proofs.slice(0, 2)), /every active/);
  assert.throws(
    () => s.begin(p, [proofs[0], proofs[0], proofs[1]]),
    /Duplicate/,
  );
  assert.throws(() => s.begin(s.plan(), proofs), /Wrong source/);
  inputs[0].editing = true;
  await assert.rejects(approveSource(inputs[0], p), /pending/);
  inputs[0].editing = false;
  await s.a.files.store.write("outbox/waiting", "unconfirmed");
  await assert.rejects(approveSource(inputs[0], p), /Pending/);
  await s.a.files.store.remove("outbox/waiting");
  const next = fixture(18, 1);
  s.a.put(next.path, next.bytes);
  await s.a.push(next.path);
  await s.settle();
  assert.throws(() => s.begin(p, proofs), /changed/);
  const newer = s.plan(),
    updated = await s.approve(newer);
  assert.notEqual(verifySource(newer, updated)[2], original[2]);
  const mismatch = stamp(devices[1].conf, "migration-source", [
    planId(newer),
    inputs[1].feed.hash,
    original[2],
  ]);
  assert.throws(
    () => s.begin(newer, [updated[0], mismatch, updated[2]]),
    /disagree/,
  );
  const fake = updated.map((_, i) =>
    stamp(devices[i].conf, "migration-source", [
      planId(newer),
      "f".repeat(64),
      original[2],
    ]),
  );
  assert.throws(() => s.begin(newer, fake), /disagree with beta/);
  assert.equal(s.plan().head, newer.head);
  const editedPlan = structuredClone(p);
  editedPlan.members[0].name = "Wrong name";
  await assert.rejects(approveSource(inputs[0], editedPlan), /roster/);
  assert.equal(inspect(roster, "migration-source", proofs[0]).device, s.owner);
});

test("interrupted import can be abandoned after restart without touching beta", async (t) => {
  const s = await setup(t, 70);
  const p = s.plan(),
    proofs = await s.approve(p);
  const first = s.begin(p, proofs);
  let sent = 0;
  await assert.rejects(
    exportSnapshot(s.inputs[0], p, proofs, {
      ...first.transfer,
      stage(write) {
        if (sent++) throw Error("disconnected");
        return first.transfer.stage(write);
      },
    }),
    /disconnected/,
  );
  s.close(first);
  const restored = s.track(resumeMigration(s.dir));
  assert.equal(restored.phase, "staging");
  restored.abort();
  assert.throws(() => restored.activate([]), /sealed/);
  assert.throws(() => s.begin(p, proofs), /EEXIST/);
  s.b.put("after.md", "draft retained");
  await s.b.push("after.md");
  await s.settle();
  assert(s.plan().head > p.head);
  assert.equal(s.a.get("after.md"), "draft retained");
});

test("corrupt data, stale disks or failed journal storage cannot approve a switch", async (t) => {
  const s = await setup(t);
  const p = s.plan(),
    proofs = await s.approve(p);
  const m = s.begin(p, proofs);
  await exportSnapshot(s.inputs[0], p, proofs, m.transfer);
  const d = s.inputs[1],
    store = new NodeStore(join(s.b.home, "new"));
  const verify = (remote = m.transfer) =>
    verifySnapshot(d, p, proofs, remote, store);
  await assert.rejects(
    verify({
      ...m.transfer,
      batch(i) {
        const write = m.transfer.batch(i);
        write.bodies[0][0] ^= 1;
        return write;
      },
    }),
    /Bad body/,
  );
  await assert.rejects(
    verify({
      ...m.transfer,
      download() {
        const bundle = m.transfer.download();
        bundle.profiles[0] ^= 1;
        return bundle;
      },
    }),
    /export/,
  );
  const file = fixture(0, 0);
  s.b.put(file.path, "Keep this unsaved draft");
  await assert.rejects(verify(), /differs/);
  assert.equal(s.b.get(file.path), "Keep this unsaved draft");
  s.b.put(file.path, file.text);
  const write = store.write.bind(store);
  store.write = () => {
    throw Error("Out of storage");
  };
  await assert.rejects(verify(), /storage/);
  store.write = write;
  const ready = [];
  for (const x of s.inputs)
    ready.push(
      (
        await verifySnapshot(
          x,
          p,
          proofs,
          m.transfer,
          new NodeStore(join(x.files.store.home, "new")),
        )
      ).proof,
    );
  const corrupt = new DatabaseSync(join(m.folder, "current.sqlite"));
  corrupt.exec("UPDATE objects SET body=zeroblob(length(body))");
  corrupt.close();
  assert.throws(() => m.activate(ready), /Damaged/);
  m.abort();
  assert.equal(s.plan().head, p.head);
});

test("the loopback operator separates a rehearsal from a three-device activation", async (t) => {
  const s = await setup(t, 24);
  for (const activate of [false, true]) {
    const relay = await migrationRelay(s.dir, s.owner, { activate });
    try {
      const results = await Promise.all(
        s.inputs.map((d, i) =>
          migrateOnLoopback(
            d,
            relay.port,
            (token) =>
              new NodeStore(join(s.devices[i].home, "candidate-" + token)),
            { activate },
          ),
        ),
      );
      assert.equal(new Set(results.map((x) => x.token)).size, 1);
      for (const r of results)
        assert.equal(r.phase, activate ? "active" : "rehearsed");
    } finally {
      await relay.close();
    }
    if (!activate) assert(s.plan().head > 0);
  }
  const active = s.track(resumeMigration(s.dir));
  assert.equal(active.phase, "active");
  assert.equal(s.track(active.openActive()).stats().files, 24);
});

test("a rehearsal client cannot authorize a switch and losing a peer thaws beta", async (t) => {
  const s = await setup(t);
  const relay = await migrationRelay(s.dir, s.owner, { activate: true });
  try {
    const outcomes = await Promise.allSettled(
      s.inputs.map((d, i) =>
        migrateOnLoopback(
          d,
          relay.port,
          (token) =>
            new NodeStore(join(s.devices[i].home, "candidate-" + token)),
          { activate: i !== 1 },
        ),
      ),
    );
    assert(outcomes.every((x) => x.status === "rejected"));
    assert.equal(relay.phase, "aborted");
  } finally {
    await relay.close();
  }
  assert(s.plan().head > 0);
});

test("empty vault excludes a removed member and refuses a pending key rotation", async (t) => {
  const s = await setup(t, 0);
  const records = s.store.records;
  const removed = s.c.conf.device;
  const old = await records.get("member", removed);
  await records.put("meta", "epochs", { chain: [], pending: removed });
  assert.throws(() => s.plan(), /device removal/);
  await records.remove("meta", "epochs");
  await records.put("member", removed, { ...old, removed: Date.now() });
  const plan = s.plan();
  assert.equal(plan.head, 0);
  assert.equal(migrationRoster(plan).keys[removed], undefined);
  await assert.rejects(approveSource(s.inputs[2], plan), /roster/);
  const devices = s.inputs.slice(0, 2);
  const proofs = await Promise.all(devices.map((d) => approveSource(d, plan)));
  const m = s.begin(plan, proofs);
  await exportSnapshot(devices[0], plan, proofs, m.transfer);
  const ready = await Promise.all(
    devices.map((d, i) =>
      verifySnapshot(
        d,
        plan,
        proofs,
        m.transfer,
        new NodeStore(join(s.devices[i].home, "current")),
      ),
    ),
  );
  m.activate(ready.map((r) => r.proof));
  const current = s.track(m.openActive());
  assert.equal(current.stats().files, 0);
  const change = [{ slot: id(), value: { path: "first.md", text: "First" } }];
  assert.throws(
    () => current.publish(prepareBatch(s.c.conf, 1, ready[0].view, change)),
    /Untrusted/,
  );
  assert.equal(
    current.publish(prepareBatch(s.b.conf, 1, ready[1].view, change)),
    1,
  );
});

test("a missing attachment in the source backup never freezes the beta server", async (t) => {
  const s = await setup(t, 20);
  const plan = s.plan(),
    proofs = await s.approve(plan);
  const db = new DatabaseSync(join(s.dir, "events.sqlite"), { readOnly: true });
  const piece = db
    .prepare("SELECT id,hash FROM events WHERE frame IS NULL LIMIT 1")
    .get();
  db.close();
  assert(piece);
  const source = join(
    s.dir,
    "blobs",
    piece.id.slice(0, 2),
    piece.id + "-" + piece.hash + ".frame",
  );
  renameSync(source, source + ".held");
  assert.throws(() => s.begin(plan, proofs), /ENOENT/);
  renameSync(source + ".held", source);
  s.a.put("still-writable.md", "beta");
  await s.a.push("still-writable.md");
  await s.settle();
  assert(s.plan().head > plan.head);
});

async function rotatedSetup(t) {
  const s = await setup(t, 20, { allOwners: true });
  const { space, secret } = s.a.conf;
  const retired = id();
  const member = signMember(space, secret, {
    device: retired,
    key: generateKeyPair().publicKey,
    role: "owner",
    label: "Retired",
    name: "Maya",
    tone: "iris",
  });
  const { records } = s.store;
  await records.put("member", retired, member);
  const vault = await openVault({ records });
  await vault.remove(s.owner, retired);
  const update = createRotation(s.a.conf, vault.roster(), retired);
  await vault.rotate(s.owner, update);
  for (const { conf } of s.devices) {
    Object.assign(conf, advanceEpoch(conf, [update], vault.roster()));
    assert.equal(applyMembers(conf, vault.roster()).untrusted, 0);
  }
  s.b.put("After rotation.md", "New epoch");
  await s.b.push("After rotation.md");
  await s.settle();
  const plan = s.plan();
  assert.equal(plan.epoch, 1);
  assert.equal(plan.members.length, 4);
  assert.equal(migrationRoster(plan).keys[retired], undefined);
  assert.equal(Object.keys(migrationRoster(plan).keys).length, 3);
  assert.deepEqual(
    new Set(s.serverFrames.map((f) => f.epoch ?? 0)),
    new Set([0, 1]),
  );
  return s;
}

function pointAtServer(s, port) {
  for (const {
    files: { c },
  } of s.inputs) {
    c.server = "http://127.0.0.1:" + port;
    c.relay = "ws://127.0.0.1:" + port + "/v1";
  }
}
function runRehearsal(s) {
  return s.inputs.map((d, i) =>
    rehearseServer(
      d,
      (token) => new NodeStore(join(s.devices[i].home, "rehearsal-" + token)),
    ),
  );
}

test("three owners rehearse both key epochs without readmitting a retired device", async (t) => {
  const s = await rotatedSetup(t);
  const before = s.plan();
  const server = await startSyncServer({
    storage: s.store,
    rehearsal: { dir: s.dir, owner: s.owner },
  });
  pointAtServer(s, server.port);
  try {
    const done = await Promise.all(runRehearsal(s));
    for (const result of done)
      assert.deepEqual(result, { phase: "rehearsed", token: done[0].token });
    assert.equal(s.plan().head, before.head);
    assert.deepEqual(s.plan().members, before.members);
    assert.throws(() => resumeMigration(s.dir), /not frozen/);
  } finally {
    await server.close();
  }
});

test("server rehearsal keeps the original writable, verifies the copy on all devices, and preserves recovery", async (t) => {
  const s = await setup(t, 26);
  const server = await startSyncServer({
    storage: s.store,
    rehearsal: { dir: s.dir, owner: s.owner },
  });
  pointAtServer(s, server.port);
  const before = s.plan();
  let token;
  try {
    const done = await Promise.all(runRehearsal(s));
    token = done[0].token;
    for (const d of done) assert.deepEqual(d, { phase: "rehearsed", token });
    assert.equal(s.plan().head, before.head);
    assert.equal(server.vault.roster().length, 3);
    assert.throws(() => resumeMigration(s.dir), /not frozen/);
    const dir = join(s.dir, "rehearsal-" + token);
    const signed = JSON.parse(
      readFileSync(join(dir, "migration-" + token, "rehearsed.json")),
    );
    assert.deepEqual(checkReceipt(s.dir, s.owner, token), {
      devices: 3,
      head: before.head,
      files: 26,
      verified: true,
    });
    assert.throws(
      () => checkReceipt(s.dir, s.b.conf.device, token),
      /Wrong rehearsal/,
    );
    const decodeVote = (v) => Buffer.from(v, "base64");
    const source = verifySource(signed.plan, signed.approvals.map(decodeVote));
    const roster = migrationRoster(signed.plan);
    assert.equal(signed.plan.token, token);
    assert(signed.plan.rehearsal);
    const signers = new Set();
    for (const packet of signed.ready.map(decodeVote)) {
      const { device, data } = inspect(roster, "migration-rehearsal", packet);
      assert.deepEqual(data.slice(0, 3), source);
      signers.add(device);
    }
    assert.deepEqual(signers, new Set(Object.keys(roster.keys)));
    const copy = await openStorage({ dir });
    try {
      assert.equal(await copy.head(), before.head);
      const auth = recoveryAuth(before.space, s.a.conf.ownerRoot);
      const vault = await openVault({ records: copy.records });
      const member = signMember(before.space, s.a.conf.secret, {
        device: id(),
        key: generateKeyPair().publicKey,
        role: "owner",
        label: "Replacement",
        name: "Maya",
        tone: "iris",
      });
      await assert.rejects(
        vault.recover({ auth: "wrong", member }),
        /doesn’t match/,
      );
      await vault.recover({ auth, member });
      assert.equal(vault.roster().length, 4);
      assert.equal(s.plan().members.length, 3);
      let cursor = 0;
      while (cursor < before.head) {
        const batch = await s.store.since(cursor);
        assert.ok(batch.length);
        assert.deepEqual(await copy.since(cursor), batch);
        cursor = batch.at(-1).seq;
      }
      assert.equal(cursor, before.head);
    } finally {
      await copy.close();
    }
    s.a.put("Later.md", "New beta edit");
    await s.a.push("Later.md");
    await s.settle();
    assert(s.plan().head > before.head);
    assert.equal(s.b.get("Later.md"), "New beta edit");
    assert.throws(() => checkReceipt(s.dir, s.owner, token), /Beta changed/);
    assert(
      checkReceipt(s.dir, s.owner, token, { allowNewEdits: true }).verified,
    );
    const corrupted = new DatabaseSync(
      join(dir, "migration-" + token, "current.sqlite"),
    );
    corrupted.exec("UPDATE objects SET body=zeroblob(length(body))");
    corrupted.close();
    assert.throws(
      () => checkReceipt(s.dir, s.owner, token),
      /Damaged snapshot object/,
    );
  } finally {
    await server.close();
  }
});

test("rehearsal permission cannot be replayed as a live freeze, even for the same roster and feed", async (t) => {
  const s = await setup(t);
  const plan = s.plan();
  const shadow = { ...plan, rehearsal: true };
  const proofs = await s.approve(shadow);
  assert.throws(() => s.begin(shadow, proofs), /Rehearsal/);
  assert.throws(() => s.begin(plan, proofs), /checkpoint/);
  assert.equal(s.plan().head, plan.head);
});

test("the in-app switch requires a current signed receipt and a dedicated loopback host", async (t) => {
  const s = await setup(t);
  const transition = { owner: s.owner, token: id() };
  const options = { dir: s.dir, transition };
  for (const other of [
    { host: "0.0.0.0" },
    { storage: s.store },
    { trustProxy: true },
    { publicUrl: "https://vault.example" },
    { rehearsal: { dir: s.dir, owner: s.owner } },
  ])
    await assert.rejects(
      startSyncServer({ ...options, ...other }),
      /dedicated local/,
    );
  await assert.rejects(startSyncServer(options), /ENOENT/);
  const server = await startSyncServer({
    storage: s.store,
    rehearsal: { dir: s.dir, owner: s.owner },
  });
  try {
    pointAtServer(s, server.port);
    await assert.rejects(
      activatePaired(s.inputs[0], transition.token, assert.fail, assert.fail),
      /closed/,
    );
    s.a.conf.server = "https://vault.example";
    s.a.conf.relay = "wss://vault.example/v1";
    assert.throws(
      () =>
        activatePaired(s.inputs[0], transition.token, assert.fail, assert.fail),
      /Missing local rehearsal/,
    );
    assert.throws(() => resumeMigration(s.dir), /not frozen/);
  } finally {
    await server.close();
  }
});

test("operator must opt in and clients cannot be redirected", async (t) => {
  const s = await setup(t);
  const env = {
    COBALT_REHEARSAL_OWNER: s.owner,
    DATA_DIR: s.dir,
    PUBLIC_URL: "https://vault.example",
  };
  assert.deepEqual(config(env).rehearsal, { dir: s.dir, owner: s.owner });
  assert.equal(config({}).rehearsal, undefined);
  for (const wrong of [
    { BLOB_DIR: "/somewhere" },
    { DATABASE_URL: "postgres://localhost/test" },
    { PUBLIC_URL: "http://127.0.0.1" },
    { COBALT_REHEARSAL_OWNER: "yes" },
  ])
    assert.throws(() => config({ ...env, ...wrong }), /Rehearsal/);
  const server = await startSyncServer({ storage: s.store });
  try {
    pointAtServer(s, server.port);
    await assert.rejects(rehearseServer(s.inputs[0], assert.fail), /closed/);
    s.a.conf.relay = "wss://elsewhere.example/v1";
    assert.throws(() => rehearseServer(s.inputs[0], assert.fail), /paired/);
    s.a.conf.server = "http://192.168.0.2";
    s.a.conf.relay = "ws://192.168.0.2/v1";
    assert.throws(() => rehearseServer(s.inputs[0], assert.fail), /HTTPS/);
  } finally {
    await server.close();
  }
});

test("an edit during export survives and cancels the server rehearsal", async (t) => {
  const s = await setup(t, 12);
  const server = await startSyncServer({
    storage: s.store,
    rehearsal: { dir: s.dir, owner: s.owner },
  });
  try {
    pointAtServer(s, server.port);
    const before = s.plan();
    let scans = 0,
      edited = false;
    // The owner reads the files first for source approval, then to export.
    // Another device can keep uploading while the copy is staged.
    s.inputs[0].progress = (done) => {
      if (done === 1) scans++;
    };
    s.inputs[0].yieldWork = async () => {
      if (edited || scans !== 2) return;
      edited = true;
      assert.equal(s.plan().head, before.head);
      s.b.put("During.md", "Do not lose this edit");
      await s.b.push("During.md");
      await s.settle();
    };
    const results = await Promise.allSettled(runRehearsal(s));
    assert(edited);
    assert(results.every((r) => r.status === "rejected"));
    assert(s.plan().head > before.head);
    assert.equal(s.c.get("During.md"), "Do not lose this edit");
    assert.throws(() => resumeMigration(s.dir), /not frozen/);
    const retry = await Promise.all(runRehearsal(s));
    for (const row of retry)
      assert.deepEqual(row, { phase: "rehearsed", token: retry[0].token });
  } finally {
    await server.close();
  }
});

test("return to beta after edits requires unanimous replay and survives interruption between writer changes", async (t) => {
  await exerciseReturn(await setup(t, 20));
});

test("rollback preserves both epochs and keeps the removed owner out after restart", async (t) => {
  const s = await rotatedSetup(t);
  const before = s.plan();
  await exerciseReturn(s);
  assert.deepEqual(s.plan().members, before.members);
  assert.equal(s.plan().epoch, before.epoch);
  for (const d of s.devices)
    assert.equal(d.get("After rotation.md"), "New epoch");
});

async function exerciseReturn(s) {
  const initialFiles = s.a.files.disk.size;
  const p = s.plan(),
    proofs = await s.approve(p),
    m = s.begin(p, proofs);
  const root = await exportSnapshot(s.inputs[0], p, proofs, m.transfer);
  const journals = s.devices.map(
    (d) => new NodeStore(join(d.home, "live-current")),
  );
  const verified = await Promise.all(
    s.inputs.map((input, i) =>
      verifySnapshot(input, p, proofs, m.transfer, journals[i]),
    ),
  );
  m.activate(verified.map((v) => v.proof));
  const db = s.track(m.openActive());
  const cfg = await Promise.all(
    s.inputs.map((d, i) =>
      confirmActivation(d, p, proofs, m.transfer, journals[i]),
    ),
  );
  const clients = await Promise.all(
    cfg.map(async (c, i) => {
      const peer = (i + 1) % cfg.length;
      const remote = {
        snapshot: authorSource(cfg[peer], verified[peer].view, () =>
          db.snapshot(60000),
        ),
        read: (items) => packPage(db.read, items),
        release: db.release,
        publish(write) {
          const seq = db.publish(write);
          for (const v of verified) applyPublication(c, v.view, seq, write);
          return seq;
        },
      };
      return currentReplica(
        { ...c, inviter: cfg[peer].device },
        { store: journals[i], disk: s.inputs[i].disk, remote },
      );
    }),
  );
  const note = fixture(0, 0).path;
  const image = fixture(18, 1);
  s.a.put(note, "Changed on the snapshot engine");
  s.a.put(image.path, image.bytes);
  s.a.put("New.md", "Created on the snapshot engine");
  assert((await clients[0].sync()).published);
  for (const client of clients)
    assert.deepEqual((await client.sync()).review, []);
  const scratch = () => new NodeStore(join(s.a.home, "scratch-" + id()));
  const propose = () => prepareReturn(s.inputs[0], p, journals[0], scratch());
  const approve = (i, frames) =>
    approveReturn(s.inputs[i], p, journals[i], scratch(), root, frames);
  const first = await propose();
  assert(first.length > 0);
  await assert.rejects(approve(1, []), /Incomplete|match/);
  s.b.put(note, "Unsaved draft");
  await assert.rejects(approve(1, first), /Unsynced/);
  s.b.put(note, "Changed on the snapshot engine");
  const stale = await Promise.all([0, 1, 2].map((i) => approve(i, first)));
  s.c.put(note, "Final edit before rollback");
  assert((await clients[2].sync()).published);
  assert.throws(() => m.prepareReturn(first, stale), /disagree/);
  assert.equal(m.phase, "active");
  for (const client of clients)
    assert.deepEqual((await client.sync()).review, []);
  const frames = await propose();
  const votes = await Promise.all([0, 1, 2].map((i) => approve(i, frames)));
  assert.throws(() => m.prepareReturn(frames, votes.slice(1)), /every active/);
  assert.throws(
    () => m.prepareReturn(frames.toReversed().concat(frames), votes),
    /Invalid return/,
  );
  m.prepareReturn(frames, votes);
  assert.equal(m.phase, "returning");
  const change = prepareBatch(s.b.conf, 100, verified[1].view, [
    { slot: id(), value: { path: "Late.md", text: "Late" } },
  ]);
  assert.throws(() => db.publish(change), /disabled/);
  await assert.rejects(s.store.append(id(), "late"), /frozen/);
  s.close(m);
  const restarted = s.track(resumeMigration(s.dir));
  assert.equal(restarted.phase, "returning");
  assert.throws(() => restarted.abort(), /Reconcile/);
  assert.equal(restarted.finishReturn(), p.head + frames.length);
  assert.throws(() => db.publish(change), /disabled/);
  assert.equal(s.plan().head, p.head + frames.length);
  const tail = await s.store.since(p.head);
  assert.deepEqual(
    tail.map((r) => r.frame),
    frames,
  );
  s.serverFrames.push(...tail.map((r) => JSON.parse(r.frame)));
  for (const d of s.devices) {
    d.files = d.start();
    for (const r of tail) d.files.accept(JSON.parse(r.frame));
    await d.push();
    assert.equal(d.get(note), "Final edit before rollback");
    assert.equal(d.get("New.md"), "Created on the snapshot engine");
    assert.deepEqual(await d.files.io.read(image.path), image.bytes);
    assert.equal(d.files.held.size + d.files.missing.size, 0);
    assert.equal(d.files.disk.size, initialFiles + 1);
    assert.equal(s.serverFrames.length, p.head + frames.length);
  }
  s.b.put(note, "After the return");
  await s.b.push(note);
  await s.settle();
  assert.equal(s.c.get(note), "After the return");
}

test("paired devices take turns offline and recover the signed writer after restart without a live signing peer", async (t) => {
  const { startPairedServer } = await import("../server/paired-host.mjs");
  const { connectPaired, recoverDecision } =
    await import("../shared/current-socket.mjs");
  const { readWriter, commitWriter, pairedConfig } =
    await import("../shared/paired-state.mjs");
  const { signSuccessor } = await import("../shared/current-client.mjs");
  const s = await rotatedSetup(t);
  const plan = s.plan();
  const proofs = await s.approve(plan);
  const m = s.begin(plan, proofs);
  const root = await exportSnapshot(s.inputs[0], plan, proofs, m.transfer);
  const projection = (i) =>
    new NodeStore(join(s.devices[i].home, "current-" + plan.token));
  const routing = (i) => new NodeStore(join(s.devices[i].home, "writer"));
  const verified = await Promise.all(
    s.inputs.map((d, i) =>
      verifySnapshot(d, plan, proofs, m.transfer, projection(i)),
    ),
  );
  await assert.rejects(startPairedServer({ dir: s.dir }), /not active/);
  // The paired URL is fixed for all restarts, just as it is behind TLS.
  const { createServer } = await import("node:http");
  const reserve = createServer();
  await new Promise((resolve) => reserve.listen(0, "127.0.0.1", resolve));
  const { port } = reserve.address();
  await new Promise((resolve) => reserve.close(resolve));
  pointAtServer(s, port);
  const votes = verified.map((x) => x.proof);
  for (const [i, d] of s.devices.entries()) {
    assert.equal(readWriter(d.conf, routing(i)), undefined);
    await prepareWriter(d.conf, routing(i), projection(i), plan, votes[i]);
    const pending = readWriter(d.conf, routing(i));
    assert.throws(() => pairedConfig(d.conf, pending), /Waiting/);
    await assert.rejects(
      commitWriter(d.conf, routing(i), projection(i), votes.slice(1)),
      /every active/,
    );
  }
  m.activate(votes, { paired: true });
  const active = m.openActive();
  const forged = prepareBatch(
    s.a.conf,
    verified[0].view.sequence + 1,
    verified[0].view,
    [{ slot: id(), value: { path: "Extra.md", text: "forged" } }],
  );
  assert.throws(() => active.publish(forged), /publication mode/);
  const valid = {
    ...s.a.conf,
    activation: { token: plan.token, initial: root },
  };
  const correct = signSuccessor(valid, verified[0].view, root, forged.packet);
  const bad = stamp(valid, "paired-head", [
    plan.token,
    root,
    hash(forged.packet),
    root,
  ]);
  assert.throws(() => active.publish({ ...forged, head: bad }), /successor/);
  assert.equal(active.snapshot().sequence, verified[0].view.sequence);
  active.close();
  s.close(m);
  const note = fixture(0, 0).path;
  const run = async (i, work, dir = s.dir) => {
    // Each connection uses a newly opened host, journal and replica. No
    // other device or network signer is available at any point.
    const host = await startPairedServer({ dir, port });
    const c = s.devices[i].conf;
    let link;
    try {
      const route = readWriter(c, routing(i));
      if (route.phase === "pending") {
        const receipt = await recoverDecision(c, route.token);
        await commitWriter(c, routing(i), projection(i), receipt);
      }
      const config = pairedConfig(c, readWriter(c, routing(i)));
      assert.equal(Object.keys(config.keys).length, 3);
      link = await connectPaired(
        config,
        () => {},
        () => {},
      );
      const open = (remote = link) =>
        currentReplica(config, {
          disk: s.inputs[i].disk,
          store: projection(i),
          remote,
          mode: "paired",
        });
      await work(open, link, config);
    } finally {
      link?.close();
      await host.close();
    }
  };
  await run(0, async (open, link) => {
    const client = await open({
      ...link,
      async publish(w) {
        const seq = await link.publish(w);
        assert(seq);
        throw Error("Lost signed receipt");
      },
    });
    assert.deepEqual((await client.sync()).review, []);
    s.a.put(note, "Edit from device one");
    await assert.rejects(client.sync(), /Lost signed receipt/);
  });
  await run(0, async (open) =>
    assert.deepEqual((await (await open()).sync()).review, []),
  );
  await run(1, async (open, link) => {
    await assert.rejects(
      async () =>
        (
          await open({
            ...link,
            async snapshot(...args) {
              const snap = await link.snapshot(...args);
              return { ...snap, proof: correct };
            },
          })
        ).sync(),
      /Unconfirmed inventory/,
    );
    const client = await open();
    assert.deepEqual((await client.sync()).review, []);
    assert.equal(s.b.get(note), "Edit from device one");
    s.b.put("From B.md", "Edit from device two");
    assert.equal((await client.sync()).published, 1);
  });
  // The third device only sees the two post-switch edits from a restored
  // backup. No live host or files from its original directory are available.
  const destination = join(s.a.home, "restored-" + id());
  const report = backupPaired(s.dir, destination);
  assert.equal(report.betaHead, plan.head);
  assert.equal(report.sequence, verified[0].view.sequence + 2);
  assert.equal(report.files, verified[0].view.files.size + 1);
  assert.equal(report.objects, report.files + 1);
  assert.deepEqual(
    JSON.parse(readFileSync(join(destination, "verified.json"))),
    report,
  );
  assert.throws(() => backupPaired(s.dir, destination), /EEXIST/);
  await run(
    2,
    async (open) => {
      assert.deepEqual((await (await open()).sync()).review, []);
      assert.equal(s.c.get(note), "Edit from device one");
      assert.equal(s.c.get("From B.md"), "Edit from device two");
    },
    destination,
  );
  const broken = new DatabaseSync(
    join(destination, "migration-" + plan.token, "current.sqlite"),
  );
  broken.exec(
    "UPDATE objects SET body=zeroblob(length(body)) WHERE removed IS NOT NULL",
  );
  broken.close();
  const rejected = join(s.b.home, "rejected-" + id());
  assert.throws(
    () => backupPaired(destination, rejected),
    /Damaged snapshot object/,
  );
  assert.throws(() => readFileSync(join(rejected, "verified.json")), /ENOENT/);
  await run(2, async (open, link) => {
    const client = await open({
      ...link,
      read: assert.fail,
      async snapshot(...args) {
        const result = await link.snapshot(...args);
        assert.equal(result.unchanged, true);
        return result;
      },
    });
    assert.equal((await client.start(new Set([note]))).writes, 0);
  });
  const { recover } = await import("../shared/join.mjs");
  const { recoveryKey } = await import("../shared/pairing.mjs");
  const { NodeDisk } = await import("../shared/node-disk.mjs");
  const { mkdirSync } = await import("node:fs");
  const { restoreWriter } = await import("../shared/paired-state.mjs");
  const host = await startPairedServer({ dir: s.dir, port });
  let fresh;
  try {
    const server = s.a.conf.server;
    const http = async (path, body) => {
      const res = await fetch(server + path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      return { status: res.status, json: await res.json() };
    };
    const enroll = (key) => recover({ server, http, key, name: "Replacement" });
    await assert.rejects(
      enroll(recoveryKey(randomBytes(32).toString("base64"))),
    );
    const d = await enroll(recoveryKey(s.a.conf.ownerRoot));
    const home = join(s.b.home, "replacement");
    const root = join(home, "vault");
    mkdirSync(root, { recursive: true });
    const disk = new NodeDisk(root);
    const store = new NodeStore(join(home, "current"));
    const routes = new NodeStore(join(home, "writer"));
    const config = pairedConfig(d, await restoreWriter(d, routes, store));
    await assert.rejects(restoreWriter(d, routes, store), /new recovered/);
    fresh = await connectPaired(
      config,
      () => {},
      () => {},
    );
    const client = await currentReplica(config, {
      disk,
      store,
      remote: fresh,
      mode: "paired",
    });
    assert.deepEqual((await client.sync()).review, []);
    assert.equal(
      readFileSync(join(root, note), "utf8"),
      "Edit from device one",
    );
    assert.equal(
      readFileSync(join(root, "From B.md"), "utf8"),
      "Edit from device two",
    );
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(root, "Replacement.md"), "First edit");
    assert.equal((await client.sync()).published, 1);
  } finally {
    fresh?.close();
    await host.close();
  }
  await run(0, async (open) => {
    assert.deepEqual((await (await open()).sync()).review, []);
    assert.equal(s.a.get("Replacement.md"), "First edit");
  });
  assert.equal(
    backupPaired(s.dir, join(s.a.home, "enrolled-" + id())).files,
    report.files + 1,
  );
  assert.equal(await s.store.head(), plan.head);
  await assert.rejects(s.store.append(id(), "forbidden"), /frozen/);
});

// Exercise the complete writer handoff in-process with real SQLite files and
// signed sockets. No desktop app, display, keychain or personal vault required.
test("headless handoff uses the latest edit and syncs an image move and a confirmed deletion", async (t) => {
  const { startTransitionServer } =
    await import("../server/transition-host.mjs");
  const { pairedConfig, readWriter } =
    await import("../shared/paired-state.mjs");
  const { connectPaired } = await import("../shared/current-socket.mjs");
  const { watchDeletions } = await import("../plugin/deletions.ts");
  const { setTimeout: delay } = await import("node:timers/promises");
  const { existsSync } = await import("node:fs");
  const s = await setup(t, 20, { allOwners: true });
  const rehearsal = await startSyncServer({
    storage: s.store,
    rehearsal: { dir: s.dir, owner: s.owner },
  });
  const port = rehearsal.port;
  pointAtServer(s, port);
  let token;
  try {
    const receipts = await Promise.all(runRehearsal(s));
    token = receipts[0].token;
  } finally {
    await rehearsal.close();
  }
  const transition = { token, owner: s.owner };
  const env = {
    DATA_DIR: s.dir,
    PUBLIC_URL: "https://vault.example",
    COBALT_REHEARSAL_OWNER: s.owner,
    COBALT_TRANSITION_RECEIPT: token,
  };
  assert.deepEqual(config(env).transition, transition);
  assert(!config(env).rehearsal);
  assert.throws(() => config({ ...env, COBALT_REHEARSAL_OWNER: "" }));
  assert.throws(() => config({ ...env, COBALT_TRANSITION_RECEIPT: "bad" }));
  const launch = () =>
    startTransitionServer({
      dir: s.dir,
      port,
      transition,
      publicUrl: env.PUBLIC_URL,
      trustProxy: true,
    });
  let host = await launch();
  const links = [];
  try {
    const note = fixture(0, 0).path;
    s.a.put(note, "Changed after rehearsal");
    await s.a.push(note);
    await s.settle();
    const routes = s.devices.map((d) => new NodeStore(join(d.home, "writer")));
    const journals = s.devices.map(
      (d) => new NodeStore(join(d.home, "current")),
    );
    const votes = await Promise.all(
      s.inputs.map((input, i) =>
        activatePaired(
          input,
          token,
          () => journals[i],
          () => routes[i],
        ),
      ),
    );
    assert(votes.every((v) => v.phase === "active"));
    const until = Date.now() + 12000;
    for (;;) {
      const status = await fetch(s.a.conf.server + "/health").then(
        (r) => r.status,
        () => 0,
      );
      if (status === 204) break;
      assert(Date.now() < until, "Handoff did not start the snapshot endpoint");
      await delay(100);
    }
    async function replica(i) {
      const c = s.devices[i].conf;
      const conf = pairedConfig(c, readWriter(c, routes[i]));
      const link = await connectPaired(
        conf,
        () => {},
        () => {},
      );
      links.push(link);
      const disk = s.inputs[i].disk;
      disk.trashVerified = async (path, digest, guard) => {
        guard();
        assert.equal(hash(await disk.read(path)), digest);
        renameSync(
          join(s.devices[i].dir, path),
          join(s.devices[i].home, id() + ".trash"),
        );
      };
      return currentReplica(conf, {
        disk,
        remote: link,
        store: journals[i],
        mode: "paired",
      });
    }
    const [a, b] = await Promise.all([replica(0), replica(1)]);
    const [from, bytes] = [...s.originals].find(([p]) => p.endsWith(".png"));
    const moved = "A moved image.png";
    const old = await a.capture(from);
    renameSync(join(s.a.dir, from), join(s.a.dir, moved));
    await a.record(old, moved);
    assert.equal((await a.sync()).published, 1);
    assert.deepEqual((await b.sync()).review, []);
    assert.deepEqual(readFileSync(join(s.b.dir, moved)), bytes);
    assert(!existsSync(join(s.b.dir, from)));
    const manager = {
      async promptForDeletion({ path }) {
        renameSync(join(s.b.dir, path), join(s.b.home, "removed.png"));
        return true;
      },
    };
    let recorded;
    const stop = watchDeletions(
      manager,
      ({ path }) => ({ path, row: b.capture(path) }),
      (item) => {
        recorded = item.row.then((row) => b.record(row, null));
      },
    );
    assert(await manager.promptForDeletion({ path: moved }));
    stop();
    await recorded;
    assert.equal((await b.sync()).published, 1);
    assert.deepEqual((await a.sync()).review, []);
    assert(!existsSync(join(s.a.dir, moved)));
    for (const link of links.splice(0)) link.close();
    await host.close();
    host = await launch();
    const c = await replica(2);
    assert.deepEqual((await c.sync()).review, []);
    assert(!existsSync(join(s.c.dir, from)));
    assert(!existsSync(join(s.c.dir, moved)));
    assert.equal(s.c.get(note), "Changed after rehearsal");
    assert.equal(
      backupPaired(s.dir, join(s.a.home, "after-actions")).files,
      19,
    );
  } finally {
    for (const link of links) link.close();
    await host.close();
  }
});
