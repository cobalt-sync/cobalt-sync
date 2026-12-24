// Signed snapshot storage. All writes must extend this vault’s current inventory.
import { VaultError } from "../core/error.mjs";
import { memberShape, publicMember } from "../../shared/pairing.mjs";
import { DatabaseSync } from "node:sqlite";
import { id, validId } from "../../shared/wire.mjs";
import {
  check,
  commitment,
  count,
  hash,
  inspectHead,
  maxUpload,
  publication,
} from "../../shared/current-wire.mjs";

// Removed devices stay on the list, since their key still proves the files
// they wrote.
export const maxDevices = 100;

export function openCurrent(path, roster, token) {
  const now = Date.now;
  check(validId(token) && validId(roster.space) && count(roster.epoch));
  const db = new DatabaseSync(path);
  function transaction(fn, begin = "BEGIN IMMEDIATE") {
    db.exec(begin);
    try {
      const result = fn();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      // On a full disk SQLite has already rolled back.
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }
  try {
    db.exec("PRAGMA busy_timeout=15000; PRAGMA foreign_keys=ON;");
    db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;");
    check(
      db.prepare("SELECT token FROM signed_head").get()?.token === token,
      "Wrong vault",
    );
    roster = { ...roster, keys: { ...roster.keys } };
  } catch (error) {
    db.close();
    throw error;
  }
  const enrolled = [];
  {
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

  // The vault keeps current files only. A replaced version goes away at once,
  // unless a download that started earlier still reads it. A deleted file
  // leaves one empty row, so other devices can be told that it is gone.
  const dead = db.prepare(
    `SELECT digest,slot,created,removed FROM objects o
      WHERE removed IS NOT NULL
        AND (length(body)>0 OR slot IN (SELECT slot FROM current))
        AND NOT EXISTS (SELECT 1 FROM holds WHERE expires>?
          AND (seq IS NULL OR (seq>=o.created AND seq<o.removed)))
      ORDER BY removed`,
  );
  const drop = db.prepare("DELETE FROM objects WHERE digest=?");
  const empty = db.prepare("UPDATE objects SET body=x'' WHERE digest=?");
  // Only a vault that was started from a backup has this.
  const backup =
    db.prepare("SELECT 1 FROM sqlite_master WHERE name='restored'").get() &&
    db.prepare("SELECT slot,digest FROM restored");
  const later = db.prepare(
    "SELECT 1 FROM objects WHERE slot=? AND created>? LIMIT 1",
  );
  const unused = db.prepare(
    `DELETE FROM publications WHERE seq=?1
      AND NOT EXISTS (SELECT 1 FROM objects WHERE created=?1)
      AND NOT EXISTS (SELECT 1 FROM objects WHERE removed=?1)`,
  );
  function discard() {
    const rows = dead.all(now());
    for (const { digest, slot, created } of rows)
      if (later.get(slot, created)) drop.run(digest);
      else empty.run(digest);
    for (const { created, removed } of rows) {
      unused.run(created);
      unused.run(removed);
    }
    return rows.length;
  }

  function view() {
    const { sequence, names } = state.get();
    return {
      sequence,
      names,
      rows: inventory.all().map((r) => [r.batch, r.slot, r.digest, r.author]),
    };
  }

  // Only the files touched after a sequence the device has already verified.
  // It rebuilds the full inventory and checks that against the signed head.
  const touched = db.prepare(
    `SELECT t.slot,c.batch,c.digest,c.author FROM
      (SELECT slot FROM objects WHERE created>?1
        UNION SELECT slot FROM objects WHERE removed>?1) t
      LEFT JOIN current c ON c.slot=t.slot ORDER BY c.batch,t.slot`,
  );
  function changesSince(since) {
    const { sequence, names } = state.get();
    const rows = [],
      gone = [];
    for (const r of touched.iterate(since))
      if (r.batch) rows.push([r.batch, r.slot, r.digest, r.author]);
      else gone.push(r.slot);
    return { sequence, names, since, rows, gone };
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
      const last = prior.get(device);
      const head = signed.get();
      check(
        head?.token === token && write.head instanceof Uint8Array,
        "Missing signed publication",
      );
      const nextHead = inspectHead(roster, write.head, head.token);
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
      discard();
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
  // A slow download keeps its view for as long as it is still reading.
  const extend = db.prepare("UPDATE holds SET expires=? WHERE token=?");
  function pairedSnapshot(knownRoot, ttl, since, device) {
    return transaction(() => {
      const head = signed.get();
      check(head?.token === token, "Missing signed inventory");
      const proof = Buffer.from(head.proof);
      if (knownRoot === head.root) return { unchanged: true, proof };
      let snapshot;
      if (knownRoot && since < state.get().sequence)
        snapshot = changesSince(since);
      else {
        snapshot = view();
        check(commitment(snapshot) === head.root, "Damaged signed inventory");
        if (backup)
          snapshot.restored = backup.all().map((r) => [r.slot, r.digest]);
      }
      // A device that has published more than this knows about a restore.
      snapshot.counter = prior.get(device)?.counter ?? 0;
      snapshot.lease = hold(snapshot.sequence, ttl);
      return { snapshot, proof };
    });
  }

  return {
    close: () => db.close(),
    // Security policy belongs to the vault, including every verified backup.
    // Existing snapshots do not need a schema write just to open them.
    securityState: () => readAccess(db, roster.keys),
    saveSecurity(policy) {
      transaction(() => {
        db.exec(
          "CREATE TABLE IF NOT EXISTS snapshot_access(singleton INTEGER PRIMARY KEY CHECK(singleton=1), policy TEXT NOT NULL)",
        );
        db.prepare("INSERT OR REPLACE INTO snapshot_access VALUES(1,?)").run(
          JSON.stringify(policy),
        );
      });
    },
    overview() {
      return {
        sequence: state.get().sequence,
        files: db.prepare("SELECT count(*) AS n FROM current").get().n,
      };
    },
    enrollments: () => enrolled.map((m) => ({ ...m })),
    enroll(member) {
      if (enrolled.length >= maxDevices)
        throw new VaultError(
          409,
          "This vault has reached its limit of " + maxDevices + " devices.",
        );
      check(
        memberShape(member) &&
          !member.removed &&
          member.role === "owner" &&
          !roster.keys[member.device] &&
          !Object.values(roster.keys).includes(member.key),
        "Invalid new owner",
      );
      const m = publicMember({ ...member, added: Date.now(), seen: undefined });
      transaction(() => {
        check(signed.get()?.token === token, "Inactive writer");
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
    pairedSnapshot,
    renew: (token, ttl) => extend.run(now() + ttl, token),
    holdHistory: (ttl) => transaction(() => hold(null, ttl)),
    release: (token) =>
      transaction(() => {
        const { changes } = db
          .prepare("DELETE FROM holds WHERE token=?")
          .run(token);
        if (changes) discard();
        return changes === 1;
      }),
    // Once after an update from a version that kept everything. The file
    // keeps its size, and later versions reuse the freed space.
    tidy: () => transaction(() => discard()),
    read(kind, key) {
      check(kind === "body" || kind === "batch");
      const bytes = (kind === "body" ? body : packet).get(key)?.bytes;
      return bytes?.length
        ? Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : undefined;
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

// Old vaults have no policy table until the first sign-in method is saved.
// Once present, require the complete policy on startup and backup validation.
export function readAccess(db, keys) {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='snapshot_access'",
      )
      .get()
  )
    return { removed: [], passkeys: [] };
  const policy = JSON.parse(
    db.prepare("SELECT policy FROM snapshot_access WHERE singleton=1").get()
      .policy,
  );
  const { passkeys, removed, totp, kitUntil } = policy;
  check(
    (kitUntil === undefined || count(kitUntil)) &&
      Array.isArray(passkeys) &&
      passkeys.length <= 12 &&
      passkeys.every(
        (k) =>
          typeof k.id === "string" &&
          k.id.length &&
          typeof k.publicKey === "string" &&
          k.publicKey.length &&
          count(k.counter),
      ) &&
      Array.isArray(removed) &&
      removed.every((d) => validId(d) && keys[d]) &&
      (totp == null ||
        (typeof totp.secret === "string" &&
          /^[A-Z2-7]{32}$/.test(totp.secret) &&
          count(totp.step) &&
          count(totp.confirmed))),
    "Invalid vault security settings",
  );
  return policy;
}
