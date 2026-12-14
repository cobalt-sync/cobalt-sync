import pg from "pg";

// Optional event index in an existing PostgreSQL server (DATABASE_URL).
// Tables are prefixed so they can share a database with other apps.
//
// Ordering matters: a reader must never see seq 5 committed before seq 4,
// or a client could skip 4 forever. Every insert takes one transaction-scoped
// advisory lock, so commit order equals sequence order, even across servers.
const schema = 3;
const lockKey = 0x74616e64; // "tand"

export async function postgresLog(url) {
  const pool = new pg.Pool({ connectionString: url, max: 4 });
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock($1)", [lockKey]);
    await client.query(
      "CREATE TABLE IF NOT EXISTS tandem_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)",
    );
    const row = await client.query(
      "SELECT value FROM tandem_meta WHERE key='schema'",
    );
    const version = Number(row.rows[0]?.value ?? 0);
    if (version > schema)
      throw Error(
        `Database schema ${version} is newer than this server (${schema})`,
      );
    await client.query(
      `CREATE TABLE IF NOT EXISTS tandem_events(
        seq BIGINT PRIMARY KEY,
        id TEXT UNIQUE NOT NULL,
        hash TEXT NOT NULL,
        size INTEGER NOT NULL,
        frame TEXT)`,
    );
    await client.query(
      `CREATE TABLE IF NOT EXISTS tandem_records(
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        data TEXT NOT NULL,
        expires BIGINT,
        added BIGSERIAL,
        PRIMARY KEY(kind, id))`,
    );
    await client.query(
      "INSERT INTO tandem_meta(key,value) VALUES('schema',$1) ON CONFLICT(key) DO UPDATE SET value=$1",
      [String(schema)],
    );
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  const rows = (r) => r.rows.map((x) => ({ ...x, seq: Number(x.seq) }));
  return {
    kind: "postgres",
    async head() {
      const r = await pool.query(
        "SELECT COALESCE(MAX(seq),0) AS seq FROM tandem_events",
      );
      return Number(r.rows[0].seq);
    },
    async page(after, limit) {
      return rows(
        await pool.query(
          "SELECT seq,id,hash,size,frame FROM tandem_events WHERE seq>$1 ORDER BY seq LIMIT $2",
          [after, limit],
        ),
      );
    },
    async find(id) {
      return rows(
        await pool.query("SELECT seq,hash FROM tandem_events WHERE id=$1", [
          id,
        ]),
      )[0];
    },
    async insert(id, hash, size, frame) {
      const c = await pool.connect();
      try {
        await c.query("BEGIN");
        await c.query("SELECT pg_advisory_xact_lock($1)", [lockKey]);
        const r = await c.query(
          // Under the lock, MAX+1 is safe and gapless (a sequence would skip
          // numbers on refused duplicates).
          `INSERT INTO tandem_events(seq,id,hash,size,frame)
           SELECT COALESCE(MAX(seq),0)+1, $1, $2, $3, $4 FROM tandem_events
           ON CONFLICT(id) DO NOTHING RETURNING seq`,
          [id, hash, size, frame],
        );
        await c.query("COMMIT");
        return r.rows.length ? Number(r.rows[0].seq) : null;
      } catch (error) {
        await c.query("ROLLBACK").catch(() => {});
        throw error;
      } finally {
        c.release();
      }
    },
    async external() {
      return (
        await pool.query(
          "SELECT id,hash FROM tandem_events WHERE frame IS NULL",
        )
      ).rows;
    },
    records: {
      async get(kind, id) {
        const r = await pool.query(
          "SELECT data FROM tandem_records WHERE kind=$1 AND id=$2 AND (expires IS NULL OR expires>$3)",
          [kind, id, Date.now()],
        );
        return r.rows[0] && JSON.parse(r.rows[0].data);
      },
      async list(kind) {
        const r = await pool.query(
          "SELECT data FROM tandem_records WHERE kind=$1 AND (expires IS NULL OR expires>$2) ORDER BY added",
          [kind, Date.now()],
        );
        return r.rows.map((row) => JSON.parse(row.data));
      },
      async put(kind, id, data, expires = null) {
        await pool.query(
          `INSERT INTO tandem_records(kind,id,data,expires) VALUES($1,$2,$3,$4)
           ON CONFLICT(kind,id) DO UPDATE SET data=EXCLUDED.data, expires=EXCLUDED.expires`,
          [kind, id, JSON.stringify(data), expires],
        );
      },
      async add(kind, id, data, expires = null) {
        await pool.query(
          "DELETE FROM tandem_records WHERE expires IS NOT NULL AND expires<=$1",
          [Date.now()],
        );
        const r = await pool.query(
          "INSERT INTO tandem_records(kind,id,data,expires) VALUES($1,$2,$3,$4) ON CONFLICT(kind,id) DO NOTHING",
          [kind, id, JSON.stringify(data), expires],
        );
        return r.rowCount === 1;
      },
      async take(kind, id) {
        const r = await pool.query(
          "DELETE FROM tandem_records WHERE kind=$1 AND id=$2 AND (expires IS NULL OR expires>$3) RETURNING data",
          [kind, id, Date.now()],
        );
        return r.rows[0] && JSON.parse(r.rows[0].data);
      },
      async remove(kind, id) {
        await pool.query("DELETE FROM tandem_records WHERE kind=$1 AND id=$2", [
          kind,
          id,
        ]);
      },
    },
    close: () => pool.end(),
  };
}
