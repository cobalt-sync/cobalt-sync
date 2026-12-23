// Run outside the sync request path. No device secrets, enrollment or
// connection to a remote vault. A failed check leaves an unmarked copy.
import { memberShape } from "../shared/pairing.mjs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { writeFileSync, mkdirSync, lstatSync } from "node:fs";
import {
  check,
  commitment,
  hash,
  publication,
  verifyHead,
} from "../shared/current-wire.mjs";
import { readAccess } from "./storage/current.mjs";
import { readIdentity } from "./snapshot-vault.mjs";
export function inspectCopy(dir) {
  const db = new DatabaseSync(join(dir, "vault.sqlite"), { readOnly: true });
  try {
    db.exec("BEGIN");
    const { roster, initial, plan } = readIdentity(db);
    const token = plan.token;
    check(
      db.prepare("PRAGMA integrity_check").get().integrity_check === "ok" &&
        !db.prepare("PRAGMA foreign_key_check").get(),
      "Damaged snapshot database",
    );
    for (const row of db.prepare("SELECT * FROM paired_members").iterate()) {
      const m = JSON.parse(row.member);
      check(
        memberShape(m) &&
          m.device === row.device &&
          !m.removed &&
          m.role === "owner" &&
          !roster.keys[m.device] &&
          !Object.values(roster.keys).includes(m.key),
        "Invalid recovery member",
      );
      roster.keys[m.device] = m.key;
    }
    readAccess(db, roster.keys);
    const state = db.prepare("SELECT * FROM alpha").get();
    const signed = db.prepare("SELECT * FROM signed_head").get();
    check(
      signed?.token === token &&
        state.space === plan.space &&
        state.epoch === plan.epoch,
      "Unexpected paired archive",
    );
    // The signed head covers the complete inventory. Every current file must
    // match it, its own publication and the exact bytes its author signed.
    const { sequence, names } = state;
    const read = db.prepare("SELECT * FROM objects WHERE digest=?");
    const source = db.prepare(
      "SELECT seq,packet FROM publications WHERE digest=?",
    );
    const rows = [];
    let batch, group;
    for (const row of db
      .prepare("SELECT * FROM current ORDER BY batch,slot")
      .iterate()) {
      if (row.batch !== batch) {
        const saved = source.get((batch = row.batch));
        check(saved && hash(saved.packet) === batch, "Damaged snapshot packet");
        group = { seq: saved.seq, ...publication(roster, saved.packet) };
      }
      const obj = read.get(row.digest);
      check(
        obj?.slot === row.slot &&
          obj.removed === null &&
          hash(obj.body) === row.digest,
        "Damaged snapshot object",
      );
      check(
        obj.created === group.seq &&
          group.device === row.author &&
          group.ops.some(
            ([slot, , next]) => slot === row.slot && next === row.digest,
          ),
        "Wrong current revision",
      );
      rows.push([batch, row.slot, row.digest, row.author]);
    }
    const { objects } = db
      .prepare("SELECT count(*) AS objects FROM objects WHERE removed IS NULL")
      .get();
    check(objects === rows.length, "Incomplete archive");
    for (const r of db.prepare("SELECT * FROM receipts").iterate())
      check(
        roster.keys[r.device] && r.counter > 0 && r.seq <= sequence,
        "Damaged writer receipt",
      );
    const root = commitment({ sequence, names, rows });
    check(root === signed.root, "Incomplete inventory");
    verifyHead(
      { ...roster, activation: { token, initial } },
      signed.proof,
      root,
    );
    return {
      sequence,
      files: rows.length,
      objects,
      root,
    };
  } finally {
    db.close();
  }
}
export function backupPaired(dir, destination) {
  const path = join(dir, "vault.sqlite");
  check(lstatSync(path).isFile(), "Missing vault");
  mkdirSync(destination, { mode: 0o700 });
  const source = new DatabaseSync(path, { readOnly: true });
  try {
    source.prepare("VACUUM INTO ?").run(join(destination, "vault.sqlite"));
  } finally {
    source.close();
  }
  // A server started from this copy can tell returning devices what it held,
  // so they can put back everything newer.
  const copy = new DatabaseSync(join(destination, "vault.sqlite"));
  try {
    copy.exec(
      "DROP TABLE IF EXISTS restored; CREATE TABLE restored AS SELECT slot,digest FROM current",
    );
  } finally {
    copy.close();
  }
  const result = inspectCopy(destination);
  writeFileSync(
    join(destination, "verified.json"),
    JSON.stringify(result) + "\n",
    { flag: "wx", mode: 0o600, flush: true },
  );
  return result;
}
