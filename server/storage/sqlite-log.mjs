import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./hash.mjs";

// Built-in event index. One file, no server, durable before each receipt.
const schema = 3;

function migrate(db) {
  const version = db.prepare("PRAGMA user_version").get().user_version;
  if (version > schema)
    throw Error(
      `Database schema ${version} is newer than this server (${schema})`,
    );
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, frame TEXT, hash TEXT, size INTEGER)",
    );
    const columns = db.prepare("PRAGMA table_info(events)").all();
    // v0, the first lab build: every frame inline (NOT NULL), no hash or size.
    // SQLite cannot drop NOT NULL in place, so copy into a new table.
    if (!columns.some((c) => c.name === "hash")) {
      db.exec(
        "CREATE TABLE events_v2(seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, frame TEXT, hash TEXT, size INTEGER)",
      );
      const copy = db.prepare(
        "INSERT INTO events_v2(seq,id,frame,hash,size) VALUES(?,?,?,?,?)",
      );
      for (const row of db.prepare("SELECT seq, id, frame FROM events").all())
        copy.run(
          row.seq,
          row.id,
          row.frame,
          sha256(row.frame),
          Buffer.byteLength(row.frame),
        );
      db.exec("DROP TABLE events; ALTER TABLE events_v2 RENAME TO events");
    }
    // v3: small records (members, invites, sessions) beside the log.
    db.exec(
      "CREATE TABLE IF NOT EXISTS records(kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, expires INTEGER, PRIMARY KEY(kind,id))",
    );
    db.exec(`PRAGMA user_version=${schema}`);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function sqliteLog(dir) {
  mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(dir, "events.sqlite"));
  db.exec(
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;",
  );
  try {
    migrate(db);
  } catch (error) {
    db.close();
    throw error;
  }
  const q = {
    head: db.prepare("SELECT COALESCE(MAX(seq),0) AS seq FROM events"),
    page: db.prepare(
      "SELECT seq,id,hash,size,frame FROM events WHERE seq>? ORDER BY seq LIMIT ?",
    ),
    find: db.prepare("SELECT seq,hash FROM events WHERE id=?"),
    insert: db.prepare(
      "INSERT INTO events(id,hash,size,frame) VALUES(?,?,?,?)",
    ),
    external: db.prepare("SELECT id,hash FROM events WHERE frame IS NULL"),
    get: db.prepare(
      "SELECT data FROM records WHERE kind=? AND id=? AND (expires IS NULL OR expires>?)",
    ),
    list: db.prepare(
      "SELECT data FROM records WHERE kind=? AND (expires IS NULL OR expires>?) ORDER BY rowid",
    ),
    put: db.prepare(
      "INSERT INTO records(kind,id,data,expires) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data, expires=excluded.expires",
    ),
    add: db.prepare(
      "INSERT INTO records(kind,id,data,expires) VALUES(?,?,?,?) ON CONFLICT(kind,id) DO NOTHING",
    ),
    take: db.prepare(
      "DELETE FROM records WHERE kind=? AND id=? AND (expires IS NULL OR expires>?) RETURNING data",
    ),
    remove: db.prepare("DELETE FROM records WHERE kind=? AND id=?"),
    prune: db.prepare(
      "DELETE FROM records WHERE expires IS NOT NULL AND expires<=?",
    ),
  };
  const parse = (row) => (row ? JSON.parse(row.data) : undefined);
  return {
    kind: "sqlite",
    head: async () => q.head.get().seq,
    page: async (after, limit) => q.page.all(after, limit),
    find: async (id) => q.find.get(id),
    /** @returns {Promise<number | null>} null when the id already exists */
    async insert(id, hash, size, frame) {
      try {
        return Number(q.insert.run(id, hash, size, frame).lastInsertRowid);
      } catch (error) {
        if (/UNIQUE/.test(error.message)) return null;
        throw error;
      }
    },
    external: async () => q.external.all(),
    records: {
      get: async (kind, id) => parse(q.get.get(kind, id, Date.now())),
      list: async (kind) => q.list.all(kind, Date.now()).map(parse),
      put: async (kind, id, data, expires = null) => {
        q.put.run(kind, id, JSON.stringify(data), expires);
      },
      /** Insert only if absent (or expired). @returns {Promise<boolean>} */
      add: async (kind, id, data, expires = null) => {
        q.prune.run(Date.now());
        return q.add.run(kind, id, JSON.stringify(data), expires).changes === 1;
      },
      /** Remove and return, atomically: one-time codes and invites. */
      take: async (kind, id) => parse(q.take.get(kind, id, Date.now())),
      remove: async (kind, id) => {
        q.remove.run(kind, id);
      },
    },
    /**
     * Consistent, compacted copy. Synchronous on purpose: node:sqlite's async
     * backup can stall until other I/O wakes the event loop.
     */
    backup(dest) {
      if (existsSync(dest)) throw Error("Backup destination exists");
      db.prepare("VACUUM INTO ?").run(dest);
    },
    close: async () => db.close(),
  };
}
