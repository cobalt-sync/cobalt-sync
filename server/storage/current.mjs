// Isolated alpha SQLite storage. No filesystem, network or key access beyond
// this database and the caller's fixed public roster. All times are server ms.
import { memberShape, publicMember } from "../../shared/pairing.mjs";
import { DatabaseSync } from "node:sqlite";
import { id, validId } from "../../shared/wire.mjs";
import {
  check,
  commitment,
  count,
  hash,
  inspect,
  inspectHead,
  maxUpload,
  publication,
} from "../../shared/current-wire.mjs";

const schema = `
CREATE TABLE IF NOT EXISTS alpha (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1), space TEXT, epoch INTEGER,
  sequence INTEGER, names INTEGER, approved INTEGER, cutoff INTEGER, window INTEGER
);
CREATE TABLE IF NOT EXISTS publications (
  seq INTEGER PRIMARY KEY, digest TEXT NOT NULL UNIQUE, packet BLOB NOT NULL
);
CREATE TABLE IF NOT EXISTS objects (
  digest TEXT PRIMARY KEY, slot TEXT NOT NULL, body BLOB NOT NULL,
  created INTEGER NOT NULL REFERENCES publications(seq),
  removed INTEGER REFERENCES publications(seq), retired INTEGER
);
CREATE INDEX IF NOT EXISTS obsolete ON objects(retired,removed) WHERE removed IS NOT NULL;
CREATE INDEX IF NOT EXISTS superseded ON objects(removed);
CREATE INDEX IF NOT EXISTS original ON objects(created);
CREATE INDEX IF NOT EXISTS timeline ON objects(slot,created DESC);
CREATE TABLE IF NOT EXISTS current (
  slot TEXT PRIMARY KEY, digest TEXT NOT NULL UNIQUE REFERENCES objects(digest), batch TEXT NOT NULL, author TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS transfer ON current(batch,slot,digest,author);
CREATE TABLE IF NOT EXISTS receipts (
  device TEXT PRIMARY KEY, counter INTEGER NOT NULL, request TEXT NOT NULL, seq INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS holds (token TEXT PRIMARY KEY, seq INTEGER, expires INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS expiry ON holds(expires);
CREATE TABLE IF NOT EXISTS paired_members (
  device TEXT PRIMARY KEY, member TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS signed_head (
  singleton INTEGER PRIMARY KEY CHECK(singleton=1),
  token TEXT NOT NULL, root TEXT NOT NULL, proof BLOB NOT NULL
);
`;

export function openCurrent(
  path,
  roster,
  { now = Date.now, retentionMs = null, importToken } = {},
) {
  check(validId(roster.space) && count(roster.epoch ?? 0));
  check(retentionMs === null || (count(retentionMs) && retentionMs > 0));
  const db = new DatabaseSync(path);
  function transaction(fn, begin = "BEGIN IMMEDIATE") {
    db.exec(begin);
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  try {
    db.exec("PRAGMA busy_timeout=15000; PRAGMA foreign_keys=ON;");
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all();
    check(
      !tables.length || tables.some((t) => t.name === "alpha"),
      "Expected a separate alpha database",
    );
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    transaction(() => {
      db.exec(schema);
      db.prepare(
        "INSERT OR IGNORE INTO alpha VALUES (1,?,?,0,0,0,NULL,NULL)",
      ).run(roster.space, roster.epoch ?? 0);
      const row = db.prepare("SELECT space,epoch FROM alpha").get();
      check(
        row.space === roster.space && row.epoch === (roster.epoch ?? 0),
        "Wrong vault",
      );
    });
  } catch (error) {
    db.close();
    throw error;
  }
  // A staged database may outlive its importer. Check the persisted writer
  // role inside each commit, including on already open connections.
  const gate = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='handoff'",
    )
    .get()
    ? db.prepare("SELECT token,phase,owner,keys FROM handoff WHERE singleton=1")
    : undefined;
  if (gate || importToken !== undefined) {
    try {
      const row = gate?.get();
      check(
        row &&
          (importToken === undefined || row.token === importToken) &&
          row.keys === JSON.stringify(Object.entries(roster.keys).sort()),
        "Wrong migration roster",
      );
      roster = {
        space: roster.space,
        epoch: roster.epoch,
        keys: { ...roster.keys },
      };
    } catch (error) {
      db.close();
      throw error;
    }
  }
  const enrolled = [];
  if (gate && !importToken) {
    try {
      for (const row of db.prepare("SELECT * FROM paired_members").iterate()) {
        const m = JSON.parse(row.member);
        check(
          m.device === row.device &&
            !roster.keys[m.device] &&
            memberShape(m) &&
            !m.removed &&
            m.role === "owner",
          "Invalid recovery device",
        );
        roster.keys[m.device] = m.key;
        enrolled.push(m);
      }
    } catch (e) {
      db.close();
      throw e;
    }
  }
  const state = db.prepare("SELECT * FROM alpha");
  const signed = db.prepare(
    "SELECT token,root,proof FROM signed_head WHERE singleton=1",
  );
  const updateSigned = db.prepare(
    "UPDATE signed_head SET root=?,proof=? WHERE singleton=1",
  );
  const inventory = db.prepare(
    "SELECT batch,slot,digest,author FROM current ORDER BY batch,slot",
  );
  const latest = db.prepare("SELECT digest FROM current WHERE slot=?");
  const prior = db.prepare("SELECT * FROM receipts WHERE device=?");
  const insert = db.prepare(
    "INSERT INTO objects(digest,slot,body,created) VALUES(?,?,?,?)",
  );
  const retire = db.prepare(
    "UPDATE objects SET removed=?,retired=? WHERE digest=? AND removed IS NULL",
  );
  const change = db.prepare("INSERT OR REPLACE INTO current VALUES(?,?,?,?)");
  const erase = db.prepare("DELETE FROM current WHERE slot=?");
  const record = db.prepare("INSERT INTO publications VALUES(?,?,?)");
  const receipt = db.prepare("INSERT OR REPLACE INTO receipts VALUES(?,?,?,?)");
  const tick = db.prepare("UPDATE alpha SET sequence=?, names=names+?");
  const body = db.prepare("SELECT body AS bytes FROM objects WHERE digest=?");
  const packet = db.prepare(
    "SELECT packet AS bytes FROM publications WHERE digest=?",
  );

  function view() {
    const { sequence, names } = state.get();
    return {
      sequence,
      names,
      rows: inventory.all().map((r) => [r.batch, r.slot, r.digest, r.author]),
    };
  }

  function publish(write) {
    const batch = publication(roster, write.packet);
    const { device, counter, names, ops } = batch;
    check(Array.isArray(write.bodies));
    let i = 0,
      total = 0;
    for (const [, , next] of ops)
      if (next !== null) {
        const data = write.bodies[i++];
        check(
          data instanceof Uint8Array &&
            data.length >= 55 &&
            (total += data.length) <= maxUpload &&
            hash(data) === next,
          "Invalid body",
        );
      }
    check(i === write.bodies.length);
    const request = hash(write.packet);
    return transaction(() => {
      if (gate) {
        const migration = gate.get();
        if (importToken === undefined)
          check(migration?.phase === "active", "Current writes are disabled");
        else
          check(
            migration?.phase === "staging" &&
              migration.token === importToken &&
              migration.owner === device &&
              ops.every(([, old, next]) => old === null && next !== null),
            "Migration is closed or unauthorized",
          );
      }
      const last = prior.get(device);
      const head = gate ? signed.get() : undefined;
      check(
        !!head === (write.head !== undefined),
        "Unexpected snapshot publication mode",
      );
      const nextHead = head && inspectHead(roster, write.head, head.token);
      if (nextHead)
        check(
          nextHead.device === device && nextHead.request === request,
          "Wrong publication proof",
        );
      if (last?.request === request) return last.seq;
      if (nextHead && nextHead.previous !== head.root) return false;
      check((last?.counter ?? 0) + 1 === counter, "Counter reused or skipped");
      const meta = state.get();
      if (names !== null && names !== meta.names) return false;
      for (const [slot, expected] of ops)
        if ((latest.get(slot)?.digest ?? null) !== expected) return false;
      const seq = meta.sequence + 1,
        at = now();
      check(count(seq) && count(at));
      record.run(seq, request, write.packet);
      let index = 0;
      for (const [slot, expected, next] of ops) {
        if (expected !== null)
          check(retire.run(seq, at, expected).changes === 1);
        if (next === null) erase.run(slot);
        else {
          insert.run(next, slot, write.bodies[index++], seq);
          change.run(slot, next, request, device);
        }
      }
      tick.run(seq, Number(names !== null));
      if (nextHead) {
        check(
          commitment(view()) === nextHead.root,
          "Wrong successor inventory",
        );
        check(updateSigned.run(nextHead.root, write.head).changes === 1);
      }
      receipt.run(device, counter, request, seq);
      return seq;
    });
  }

  // A download pins the exact view it starts from. A backup or an open
  // dispute can freeze all reclamation, including older history.
  const expire = db.prepare("DELETE FROM holds WHERE expires<=?");
  function hold(seq, ttl) {
    const token = id(),
      at = now(),
      expiry = at + ttl;
    check(count(at) && count(ttl) && ttl > 0 && count(expiry));
    // Abandoned transfers must age out even with history collection off.
    expire.run(at);
    db.prepare("INSERT INTO holds VALUES (?,?,?)").run(token, seq, expiry);
    return token;
  }
  function snapshot(ttl = 0) {
    return transaction(
      () => {
        const result = view();
        if (ttl !== 0) result.lease = hold(result.sequence, ttl);
        return result;
      },
      ttl === 0 ? "BEGIN" : "BEGIN IMMEDIATE",
    );
  }
  function pairedSnapshot(knownRoot, ttl) {
    return transaction(() => {
      const current = gate?.get(),
        head = signed.get();
      check(
        current?.phase === "active" && head && current.token === head.token,
        "No active signed snapshot",
      );
      const proof = Buffer.from(head.proof);
      if (knownRoot === head.root) return { unchanged: true, proof };
      const snapshot = view();
      check(commitment(snapshot) === head.root, "Damaged signed inventory");
      snapshot.lease = hold(snapshot.sequence, ttl);
      return { snapshot, proof };
    });
  }

  // Both active devices must approve this exact inventory and recovery
  // window. Never advance the time boundary by replaying an old approval.
  function confirm(proofs) {
    check(
      retentionMs !== null && proofs.length === 2,
      "Retention disabled or unconfirmed",
    );
    const votes = proofs.map((p) => inspect(roster, "retention", p));
    check(
      votes[0].device !== votes[1].device &&
        roster.keys[votes[0].device] !== roster.keys[votes[1].device],
      "Need independent confirmations",
    );
    return transaction(() => {
      const snapshot = view(),
        root = commitment(snapshot);
      const asOf = votes[0].data?.[1];
      check(count(asOf) && asOf <= now(), "Invalid confirmation time");
      for (const { data } of votes)
        check(
          Array.isArray(data) &&
            data.length === 3 &&
            data[0] === retentionMs &&
            data[1] === asOf &&
            data[2] === root,
          "Retention checkpoint mismatch",
        );
      const old = state.get();
      const cutoff = asOf - retentionMs;
      check(
        snapshot.sequence > old.approved ||
          old.cutoff === null ||
          cutoff > old.cutoff,
        "Checkpoint already confirmed",
      );
      db.prepare("UPDATE alpha SET approved=?,cutoff=?,window=?").run(
        snapshot.sequence,
        cutoff,
        retentionMs,
      );
      return snapshot.sequence;
    });
  }

  const candidates = db.prepare(`
    SELECT digest,created,removed FROM objects AS o
    WHERE removed IS NOT NULL AND removed<=? AND retired<=?
      AND NOT EXISTS (SELECT 1 FROM current WHERE digest=o.digest)
      AND NOT EXISTS (SELECT 1 FROM holds WHERE seq>=o.created AND seq<o.removed)
    ORDER BY retired,removed LIMIT ?
  `);
  const discard = db.prepare("DELETE FROM objects WHERE digest=?");
  const discardProof = db.prepare(`DELETE FROM publications WHERE seq=?
    AND NOT EXISTS(SELECT 1 FROM objects WHERE created=publications.seq)
    AND NOT EXISTS(SELECT 1 FROM objects WHERE removed=publications.seq)`);
  function collect(limit = 256) {
    check(count(limit) && limit > 0 && limit <= 1024);
    if (retentionMs === null) return 0;
    return transaction(() => {
      const meta = state.get();
      if (meta.window !== retentionMs || meta.cutoff === null) return 0;
      const at = now();
      check(count(at));
      expire.run(at);
      if (db.prepare("SELECT 1 FROM holds WHERE seq IS NULL").get()) return 0;
      const rows = candidates.all(
        meta.approved,
        Math.min(meta.cutoff, at - retentionMs),
        limit,
      );
      const proofs = new Set();
      for (const row of rows) {
        discard.run(row.digest);
        proofs.add(row.created);
        proofs.add(row.removed);
      }
      for (const seq of proofs) discardProof.run(seq);
      return rows.length;
    });
  }

  return {
    close: () => db.close(),
    enrollments: () => enrolled.map((m) => ({ ...m })),
    enroll(member) {
      check(
        gate &&
          !importToken &&
          memberShape(member) &&
          !member.removed &&
          member.role === "owner" &&
          enrolled.length < 32 &&
          !roster.keys[member.device] &&
          !Object.values(roster.keys).includes(member.key),
        "Invalid new owner",
      );
      const m = publicMember({ ...member, added: Date.now(), seen: undefined });
      transaction(() => {
        check(gate.get().phase === "active" && signed.get(), "Inactive writer");
        db.prepare("INSERT INTO paired_members VALUES(?,?)").run(
          m.device,
          JSON.stringify(m),
        );
      });
      roster.keys[m.device] = m.key;
      enrolled.push(m);
      return m;
    },
    publish,
    snapshot,
    pairedSnapshot,
    confirm,
    collect,
    holdHistory: (ttl) => transaction(() => hold(null, ttl)),
    release: (token) =>
      db.prepare("DELETE FROM holds WHERE token=?").run(token).changes === 1,
    read(kind, key) {
      check(kind === "body" || kind === "batch");
      const bytes = (kind === "body" ? body : packet).get(key)?.bytes;
      return (
        bytes && Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
      );
    },
    history(slot, before = Number.MAX_SAFE_INTEGER, limit = 50) {
      check(
        validId(slot) &&
          count(before) &&
          count(limit) &&
          limit > 0 &&
          limit <= 100,
      );
      return db
        .prepare(
          `SELECT p.digest AS batch,o.digest AS version,o.created,o.retired
        FROM objects o JOIN publications p ON p.seq=o.created
        WHERE o.slot=? AND o.created<? ORDER BY o.created DESC LIMIT ?`,
        )
        .all(slot, before, limit);
    },
    stats() {
      return db
        .prepare(
          `SELECT (SELECT count(*) FROM current) AS files,
        (SELECT count(*) FROM objects) AS objects,
        (SELECT count(*) FROM publications) AS batches,
        (SELECT count(*) FROM holds) AS holds`,
        )
        .get();
    },
  };
}
