import { join } from "node:path";
import { validId } from "../../shared/wire.mjs";
import { sha256 } from "./hash.mjs";
import { sqliteLog } from "./sqlite-log.mjs";
import { localBlobs } from "./local-blobs.mjs";
import { IntegrityError } from "../core/errors.mjs";

export { IntegrityError };

// The server's durable state: an append-only log of encrypted, signed frames.
//
//   log    sequence, id, SHA-256, size, and frames up to 64 KiB
//          built in: SQLite in <data>/events.sqlite · optional: PostgreSQL
//   blobs  larger frames (file pieces), keyed by id and content hash
//          built in: files in <data>/blobs · optional: S3-compatible
//
// Sequences are gapless and commit in order: clients require each event to
// be exactly the previous sequence plus one.
//
// The server cannot read any frame. It stores each exactly as received,
// records its hash, and checks it on every read, so a damaged or swapped
// piece is reported instead of served. Content-addressed keys mean a forged
// retry can never overwrite a stored piece.
export const inlineLimit = 64 * 1024;

const keyOf = (id, hash) => {
  if (!validId(id)) throw Error("Invalid frame id");
  return id + "-" + hash;
};

/**
 * Only the database: records and sequence, no file pieces and no cleanup.
 * For the `cobalt-sync` command, which runs beside a live server.
 */
export async function openLog(o) {
  return o.databaseUrl
    ? await (await import("./postgres-log.mjs")).postgresLog(o.databaseUrl)
    : sqliteLog(o.dir);
}

export async function openStorage(o) {
  const log = await openLog(o);
  const blobs = o.blobUrl
    ? (await import("./s3-blobs.mjs")).s3Blobs({ url: o.blobUrl, ...o.s3 })
    : localBlobs(o.blobs ?? join(o.dir, "blobs"));

  // Startup check: drop crash leftovers, count pieces that should exist.
  const external = await log.external();
  const keys = new Set(external.map((r) => keyOf(r.id, r.hash)));
  if (blobs.adopt)
    for (const r of external) await blobs.adopt(r.id, keyOf(r.id, r.hash));
  const removed = await blobs.sweep(keys);
  let missing = 0;
  if (blobs.kind === "local")
    for (const key of keys) if (!(await blobs.has(key))) missing++;

  async function load(row) {
    const text = row.frame ?? (await blobs.get(keyOf(row.id, row.hash)));
    if (text === undefined)
      throw new IntegrityError(`Missing stored frame for event ${row.seq}`);
    if (Buffer.byteLength(text) !== row.size || sha256(text) !== row.hash)
      throw new IntegrityError(`Stored frame for event ${row.seq} is damaged`);
    return text;
  }

  return {
    log: log.kind,
    blobs: blobs.kind,
    health: { removed, missing },
    head: () => log.head(),
    /**
     * Frames after `after`, oldest first, each verified. A page holds up to
     * `limit` frames and about `budget` bytes, and always at least one frame.
     */
    async since(after, limit = 64, budget = 8 * 1024 * 1024) {
      const rows = await log.page(after, limit);
      let count = 0,
        bytes = 0;
      while (
        count < rows.length &&
        (!count || bytes + rows[count].size <= budget)
      )
        bytes += rows[count++].size;
      return Promise.all(
        rows
          .slice(0, count)
          .map(async (r) => ({ seq: r.seq, frame: await load(r) })),
      );
    },
    /**
     * Append a frame once. An identical retry returns the original sequence;
     * different bytes under the same id are refused (null).
     * @returns {Promise<{ seq: number, fresh: boolean } | null>}
     */
    async append(id, text) {
      const hash = sha256(text);
      const size = Buffer.byteLength(text);
      const prior = await log.find(id);
      if (prior)
        return prior.hash === hash ? { seq: prior.seq, fresh: false } : null;
      const external = size > inlineLimit;
      const key = keyOf(id, hash);
      // The piece is durable before the row that points to it.
      if (external) await blobs.put(key, text);
      const seq = await log.insert(id, hash, size, external ? null : text);
      if (seq !== null) return { seq, fresh: true };
      // Lost a race for this id. Keep the piece only if it is the winner's.
      const winner = await log.find(id);
      if (winner?.hash === hash) return { seq: winner.seq, fresh: false };
      if (external) await blobs.remove(key);
      return null;
    },
    /** Small keyed documents: members, invites, setup codes, sessions. */
    records: log.records,
    /** Built-in backups cover the SQLite index only. */
    backup: log.backup ? (dest) => log.backup(dest) : undefined,
    async close() {
      await log.close();
      await blobs.close();
    },
  };
}
