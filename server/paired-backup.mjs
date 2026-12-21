// Run outside the sync request path. No device secrets, enrollment or
// connection to a remote vault. A failed check leaves an unmarked copy.
import { memberShape } from "../shared/pairing.mjs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { writeFileSync } from "node:fs";
import {
  check,
  commitment,
  hash,
  publication,
  verifyHead,
} from "../shared/current-wire.mjs";
import { migrationRoster } from "../shared/migration-wire.mjs";
import { copyPairedArchive, resumeMigration } from "./migration.mjs";

function inspectCopy(dir) {
  const m = resumeMigration(dir);
  try {
    const { root: initial } = m.transfer.certificate();
    const roster = migrationRoster(m.plan);
    const token = m.plan.token;
    const db = new DatabaseSync(join(m.folder, "current.sqlite"), {
      readOnly: true,
    });
    try {
      db.exec("BEGIN");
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
      const state = db.prepare("SELECT * FROM alpha").get();
      const signed = db.prepare("SELECT * FROM signed_head").get();
      check(
        signed?.token === token &&
          state.space === m.plan.space &&
          state.epoch === m.plan.epoch,
        "Unexpected paired archive",
      );
      // In this fixed-roster build retention is off. Replay the signed
      // metadata into an independent inventory and verify every stored body,
      // including superseded versions needed to recover older work.
      check(state.cutoff === null, "Expected the complete archive");
      const files = new Map(),
        receipts = new Map();
      let sequence = 0,
        names = 0,
        objects = 0;
      const read = db.prepare(
        "SELECT slot,body,created,removed FROM objects WHERE digest=?",
      );
      const verifyRemoval = db.prepare(
        "SELECT removed FROM objects WHERE digest=?",
      );
      for (const { seq, digest, packet } of db
        .prepare("SELECT * FROM publications ORDER BY seq")
        .iterate()) {
        check(
          ++sequence === seq && hash(packet) === digest,
          "Damaged snapshot packet",
        );
        const p = publication(roster, packet);
        check(
          p.counter === (receipts.get(p.device)?.counter ?? 0) + 1 &&
            (p.names === null || p.names === names),
          "Damaged writer sequence",
        );
        receipts.set(p.device, { counter: p.counter, request: digest, seq });
        if (p.names !== null) names++;
        for (const [slot, previous, next] of p.ops) {
          check(
            (files.get(slot)?.digest ?? null) === previous,
            "Invalid revision ancestry",
          );
          if (previous)
            check(
              verifyRemoval.get(previous)?.removed === seq,
              "Incorrect revision boundary",
            );
          if (!next) {
            files.delete(slot);
            continue;
          }
          const obj = read.get(next);
          check(
            obj?.slot === slot &&
              obj.created === seq &&
              hash(obj.body) === next,
            "Damaged snapshot object",
          );
          objects++;
          files.set(slot, {
            batch: digest,
            digest: next,
            author: p.device,
            removed: obj.removed,
          });
        }
      }
      check(
        state.sequence === sequence &&
          state.names === names &&
          objects === db.prepare("SELECT count(*) AS n FROM objects").get().n,
        "Incomplete archive",
      );
      for (const r of db.prepare("SELECT * FROM receipts").iterate()) {
        const v = receipts.get(r.device);
        check(
          v &&
            r.counter === v.counter &&
            r.request === v.request &&
            r.seq === v.seq,
          "Damaged writer receipt",
        );
        receipts.delete(r.device);
      }
      check(!receipts.size, "Missing writer receipt");
      const rows = [];
      for (const { batch, slot, digest, author } of db
        .prepare("SELECT * FROM current ORDER BY batch,slot")
        .iterate()) {
        const saved = files.get(slot);
        check(
          saved?.batch === batch &&
            saved.author === author &&
            saved.digest === digest &&
            saved.removed === null,
          "Wrong current revision",
        );
        rows.push([batch, slot, digest, author]);
      }
      const root = commitment({ sequence, names, rows });
      check(
        files.size === rows.length && root === signed.root,
        "Incomplete inventory",
      );
      verifyHead(
        { ...roster, activation: { token, initial } },
        signed.proof,
        root,
      );
      return {
        betaHead: m.plan.head,
        sequence,
        files: files.size,
        objects,
        root,
      };
    } finally {
      db.close();
    }
  } finally {
    m.close();
  }
}

export function backupPaired(dir, destination) {
  copyPairedArchive(dir, destination);
  const result = inspectCopy(destination);
  writeFileSync(
    join(destination, "verified.json"),
    JSON.stringify(result) + "\n",
    { flag: "wx", mode: 0o600, flush: true },
  );
  return result;
}
