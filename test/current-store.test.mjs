import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { generateKeyPair, randomBytes } from "../shared/crypto.mjs";
import { id } from "../shared/wire.mjs";
import {
  IndexedFiles,
  connect,
  pin,
  prepare,
  restore,
} from "./model/encrypted-store.mjs";

function lab(t) {
  const dir = mkdtempSync(join(tmpdir(), "cobalt-current-"));
  const path = join(dir, "alpha.sqlite");
  const space = id(),
    keys = {},
    secret = randomBytes(32).toString("base64");
  const clients = Array.from({ length: 6 }, () => {
    const { publicKey, privateKey } = generateKeyPair();
    const device = id();
    keys[device] = publicKey;
    return { device, space, keys, secret, privateKey };
  });
  const roster = { space, keys };
  const db = connect(path, roster);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const local = { files: new IndexedFiles(), names: 0, sequence: 0 };
  // Independent view of successful writes, used by the device approving
  // a join. Don't make a signature over the server response the oracle.
  function save(write, value, via = db) {
    assert.equal(via.publish(write), local.sequence + 1);
    local.sequence++;
    if (write.names !== null) local.names++;
    if (value === null) local.files.delete(write.slot);
    else local.files.set(write.slot, { ...value, version: write.next });
  }
  function checkpoint() {
    const rows = [...local.files]
      .map(([k, v]) => [k, v.version])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const proof = pin(clients[0], {
      sequence: local.sequence,
      names: local.names,
      rows,
    });
    const snapshot = db.snapshot();
    return (get = db.get, offered = snapshot) =>
      restore(clients[5], clients[0].device, proof, offered, get);
  }
  return { path, roster, clients, db, local, save, checkpoint };
}

test("encrypted SQLite saves on five files survive a join pinned mid-batch", (t) => {
  const { clients, db, local, save, checkpoint, path, roster } = lab(t);
  const slots = clients.slice(0, 5).map(() => id());
  slots.forEach((slot, i) => {
    const value = {
      path: "Northern coast/" + i + ".md",
      text: "Ferry at noon " + i,
    };
    save(prepare(clients[i], 1, local, slot, value), value);
  });
  const writes = slots.map((slot, i) => {
    const value = {
      path: local.files.get(slot).path,
      text: "Ferry at ten " + i,
    };
    return [prepare(clients[i], 2, local, slot, value), value];
  });
  const peer = connect(path, roster);
  try {
    save(...writes[0], peer);
    save(...writes[1]);
    const resume = checkpoint(),
      expected = structuredClone(local.files);
    for (const [op, value] of writes.slice(2)) save(op, value, peer);
    assert.deepEqual(new Map(resume().files), expected);
    assert.deepEqual(checkpoint()().files, local.files);
    assert.equal(db.snapshot().sequence, 10);
    assert.equal(db.publish(writes[0][0]), 6);
  } finally {
    peer.close();
  }
  const disk = new DatabaseSync(path);
  try {
    disk.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    const text = readFileSync(path).toString("latin1");
    for (const marker of ["Northern coast", "Ferry at", clients[0].secret])
      assert.ok(!text.includes(marker));
  } finally {
    disk.close();
  }
});

test("a stale writer cannot overwrite a new version or claim a conflicting name", (t) => {
  const {
    clients: [mac, phone],
    db,
    local,
    save,
    checkpoint,
  } = lab(t);
  const slot = id();
  const old = { path: "Week.md", text: "draft" };
  const competing = prepare(phone, 1, local, id(), {
    path: "WEEK.md",
    text: "other",
  });
  save(prepare(mac, 1, local, slot, old), old);
  assert.equal(db.publish(competing), false);
  assert.throws(
    () => prepare(phone, 1, local, id(), { path: "WEEK.md", text: "other" }),
    /claimed/,
  );
  const lateDelete = prepare(phone, 1, local, slot, null);
  const lateEdit = prepare(phone, 1, local, slot, { ...old, text: "late" });
  const current = { ...old, text: "edited" };
  save(prepare(mac, 2, local, slot, current), current);
  assert.equal(db.publish(lateDelete), false);
  assert.equal(db.publish(lateEdit), false);
  assert.deepEqual(checkpoint()().files, local.files);
  save(prepare(phone, 1, local, slot, null), null);
  assert.equal(checkpoint()().files.size, 0);
});

test("interruption rolls back the object, current slot and receipt together", (t) => {
  const {
    clients: [owner],
    db,
    path,
    roster,
    save,
    local,
  } = lab(t);
  const value = { path: "Day.md", text: "private" };
  const op = prepare(owner, 1, local, id(), value);
  const fault = new DatabaseSync(path);
  try {
    fault.exec(
      "CREATE TRIGGER fail BEFORE INSERT ON receipts BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    );
    assert.throws(() => db.publish(op), /interrupted/);
    assert.equal(db.get(op.next), undefined);
    assert.deepEqual(db.snapshot(), { sequence: 0, names: 0, rows: [] });
    fault.exec("DROP TRIGGER fail");
    save(op, value);
  } finally {
    fault.close();
  }
  const retry = connect(path, roster);
  try {
    assert.equal(retry.publish(op), 1);
    assert.throws(
      () =>
        retry.publish(
          prepare(owner, 1, local, id(), { path: "Other.md", text: "new" }),
        ),
      /Counter/,
    );
    assert.equal(retry.snapshot().sequence, 1);
  } finally {
    retry.close();
  }
});

test("an encrypted join checks the pinned inventory and every body", (t) => {
  const {
    clients: [owner],
    db,
    local,
    save,
    checkpoint,
  } = lab(t);
  const value = { path: "Day.md", text: "private" };
  const op = prepare(owner, 1, local, id(), value);
  assert.throws(() => db.publish({ ...op, slot: id() }), /Invalid write/);
  save(op, value);
  const read = checkpoint();
  assert.throws(
    () => read(db.get, { ...db.snapshot(), rows: [] }),
    /inventory/,
  );
  assert.throws(() => read(() => undefined), /Bad object/);
  assert.throws(() => read((hash) => db.get(hash) + " "), /Bad object/);
  assert.deepEqual(read().files, local.files);
});

test("encrypted binary replacements preserve all octets and an interrupted reader's old pin", (t) => {
  const {
    clients: [owner],
    local,
    save,
    checkpoint,
    db,
  } = lab(t);
  const slot = id(),
    path = "Media/Plan.png";
  const first = {
    path,
    bytes: Buffer.from(Array.from({ length: 256 }, (_, i) => i)),
  };
  save(prepare(owner, 1, local, slot, first), first);
  const pinned = checkpoint();
  const next = {
    path,
    bytes: Buffer.concat([Buffer.alloc(768 * 1024, 255), first.bytes]),
  };
  save(prepare(owner, 2, local, slot, next), next);
  assert.ok(pinned().files.get(slot).bytes.equals(first.bytes));
  assert.ok(checkpoint()().files.get(slot).bytes.equals(next.bytes));
  assert.throws(
    () => prepare(owner, 3, local, slot, { ...next, text: "ambiguous" }),
    /Invalid file/,
  );
  assert.equal(db.snapshot().sequence, 2);
});

test("the path index releases names and counts shared folders through moves", () => {
  const files = new IndexedFiles();
  files.set("a", { path: "Folder.md/One.md" });
  files.set("b", { path: "Folder.md/Sub/Two.md" });
  assert.throws(() => files.set("a", { path: "FOLDER.md" }), /claimed/);
  files.set("b", { path: "Other.md" });
  files.set("a", { path: "FOLDER.md" });
  assert.throws(
    () => files.set("c", { path: "Folder.md/Sub/More.md" }),
    /claimed/,
  );
  files.set("a", { path: "folder.MD" });
  files.delete("a");
  files.set("c", { path: "Folder.md/Sub/More.md" });
  files.clear();
  files.set("d", { path: "Folder.md" });
  assert.equal(files.size, 1);
});
