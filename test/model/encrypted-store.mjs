import { IndexedFiles } from "../../shared/current-files.mjs";
export { IndexedFiles };
// An isolated vertical slice for small files. Uses Cobalt's current encrypted
// frames plus a signed conditional write. No plugin, network or production DB.
import { DatabaseSync } from "node:sqlite";
import { seal, open } from "../../shared/box.mjs";
import { digest, supported } from "../../shared/files.mjs";
import {
  authentic,
  validId,
  signature,
  validSignature,
} from "../../shared/wire.mjs";

const encode = (data) => Buffer.from(JSON.stringify(data));
const writeBytes = ({
  space,
  device,
  epoch,
  counter,
  slot,
  expected,
  names,
  next,
}) =>
  encode([
    "alpha/write",
    space,
    device,
    epoch,
    counter,
    slot,
    expected,
    names,
    next,
  ]);

// A slot is a random public handle. Only clients can open its path and bytes.
export function prepare(c, counter, view, slot, value) {
  const old = view.files.get(slot);
  if (!old && value === null) throw Error("Unknown deletion");
  let frame = null;
  if (value !== null) {
    const binary = Buffer.isBuffer(value.bytes);
    if (binary === (typeof value.text === "string") || !supported(value.path))
      throw Error("Invalid file");
    if (old?.path !== value.path) view.files.check(slot, value.path);
    const payload = binary
      ? { bytes: value.bytes.toString("base64") }
      : { text: value.text };
    frame = seal(c, "change", { slot, path: value.path, ...payload });
  }
  const write = {
    space: c.space,
    device: c.device,
    epoch: c.epoch ?? 0,
    counter,
    slot,
    expected: old?.version ?? null,
    names: old && old.path === value?.path ? null : view.names,
    next: frame ? digest(encode(frame)) : null,
  };
  return { ...write, frame, sig: signature(c.privateKey, writeBytes(write)) };
}

function pinBytes(space, epoch, snapshot) {
  return encode([
    "alpha/pin",
    space,
    epoch,
    snapshot.sequence,
    snapshot.names,
    snapshot.rows,
  ]);
}

// The inviter pins the inventory from its own verified local state. It must
// never sign an arbitrary manifest supplied by the server during pairing.
export function pin(c, verified) {
  return signature(c.privateKey, pinBytes(c.space, c.epoch ?? 0, verified));
}

export function restore(c, inviter, proof, snapshot, read) {
  if (
    !validSignature(
      c.keys[inviter],
      pinBytes(c.space, c.epoch ?? 0, snapshot),
      proof,
    )
  )
    throw Error("Unexpected inventory");
  const files = new IndexedFiles();
  for (const [slot, version] of snapshot.rows) {
    const bytes = read(version);
    if (!bytes || digest(bytes) !== version) throw Error("Bad object");
    const frame = JSON.parse(bytes);
    const row = open(c, frame);
    if (
      frame.kind !== "change" ||
      (typeof row.text === "string") === (typeof row.bytes === "string") ||
      row.slot !== slot ||
      files.has(slot) ||
      !supported(row.path)
    )
      throw Error("Invalid file");
    if (typeof row.bytes === "string") {
      const body = Buffer.from(row.bytes, "base64");
      if (body.toString("base64") !== row.bytes) throw Error("Invalid bytes");
      files.set(slot, { version, path: row.path, bytes: body });
    } else {
      files.set(slot, { version, path: row.path, text: row.text });
    }
  }
  return { files, names: snapshot.names };
}

// The store has only public keys. The SQLite transaction serializes the
// final checks and writes. There is no writer lock across a network call.
export function connect(path, roster, { rowid = false } = {}) {
  const db = new DatabaseSync(path);
  db.exec(`
    PRAGMA busy_timeout=15000;
    PRAGMA journal_mode=WAL;
    PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS objects (hash TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS current (slot TEXT PRIMARY KEY, hash TEXT NOT NULL REFERENCES objects(hash))
      ${rowid ? "" : "WITHOUT ROWID"};
    CREATE TABLE IF NOT EXISTS receipts (device TEXT PRIMARY KEY, counter INTEGER, request TEXT, sequence INTEGER);
    CREATE TABLE IF NOT EXISTS vault (space TEXT PRIMARY KEY, epoch INTEGER, sequence INTEGER, names INTEGER);
  `);
  if (!db.prepare("SELECT 1 FROM vault").get())
    db.prepare("INSERT INTO vault VALUES (?, ?, 0, 0)").run(
      roster.space,
      roster.epoch ?? 0,
    );
  const state = db.prepare("SELECT * FROM vault");
  if (
    state.get().space !== roster.space ||
    state.get().epoch !== (roster.epoch ?? 0)
  ) {
    db.close();
    throw Error("Wrong vault");
  }

  function transaction(begin, fn) {
    db.exec(begin);
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  return {
    close: () => db.close(),
    get: (hash) =>
      db.prepare("SELECT body FROM objects WHERE hash=?").get(hash)?.body,
    snapshot() {
      return transaction("BEGIN", () => {
        const { sequence, names } = state.get();
        const rows = db
          .prepare("SELECT slot, hash FROM current ORDER BY slot")
          .all()
          .map(({ slot, hash }) => [slot, hash]);
        return { sequence, names, rows };
      });
    },
    publish(write) {
      const {
        space,
        epoch,
        device,
        slot,
        counter,
        expected,
        names,
        next,
        frame,
      } = write;
      const bytes = writeBytes(write);
      if (
        !validId(device) ||
        !validId(slot) ||
        !Number.isSafeInteger(counter) ||
        !validSignature(roster.keys[device], bytes, write.sig) ||
        (next === null
          ? frame != null
          : !authentic(roster, frame) ||
            frame.kind !== "change" ||
            frame.device !== device ||
            (frame.epoch ?? 0) !== epoch ||
            digest(encode(frame)) !== next)
      )
        throw Error("Invalid write");
      return transaction("BEGIN IMMEDIATE", () => {
        const vault = state.get();
        if (vault.space !== space || vault.epoch !== epoch)
          throw Error("Wrong vault");
        const prior = db
          .prepare("SELECT * FROM receipts WHERE device=?")
          .get(device);
        const request = digest(bytes);
        if (prior?.request === request) return prior.sequence;
        if ((prior?.counter ?? 0) + 1 !== counter)
          throw Error("Counter reused or skipped");
        const actual =
          db.prepare("SELECT hash FROM current WHERE slot=?").get(slot)?.hash ??
          null;
        if (actual !== expected || (names !== null && names !== vault.names))
          return false;
        if (names === null && (!actual || !next))
          throw Error("Missing name check");
        if (next === null)
          db.prepare("DELETE FROM current WHERE slot=?").run(slot);
        else {
          db.prepare("INSERT OR IGNORE INTO objects VALUES (?, ?)").run(
            next,
            JSON.stringify(frame),
          );
          db.prepare("INSERT OR REPLACE INTO current VALUES (?, ?)").run(
            slot,
            next,
          );
        }
        const sequence = vault.sequence + 1;
        db.prepare("UPDATE vault SET sequence=?, names=names+?").run(
          sequence,
          Number(names !== null),
        );
        db.prepare("INSERT OR REPLACE INTO receipts VALUES (?, ?, ?, ?)").run(
          device,
          counter,
          request,
          sequence,
        );
        return sequence;
      });
    },
  };
}
