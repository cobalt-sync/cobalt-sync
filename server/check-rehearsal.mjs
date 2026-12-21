// A receipt proves a completed copy check only. Never translate it into
// permission to pause or start a writer. Print counts, never public keys,
// signed messages, names, profile contents or vault identifiers.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { lstatSync, readFileSync } from "node:fs";
import { checkRehearsal } from "./migration.mjs";
import { validId } from "../shared/wire.mjs";
import {
  check,
  commitment,
  hash,
  publication,
  unanimous,
} from "../shared/current-wire.mjs";
import {
  migrationRoster,
  verifySource,
  verifySeal,
} from "../shared/migration-wire.mjs";

export function checkReceipt(dir, owner, token, options) {
  check(validId(owner) && validId(token), "Expected an owner and attempt ID");
  const copy = join(dir, "rehearsal-" + token);
  const target = join(copy, "migration-" + token);
  const receipt = join(target, "rehearsed.json");
  const path = join(target, "current.sqlite");
  check(
    lstatSync(copy).isDirectory() &&
      lstatSync(target).isDirectory() &&
      lstatSync(receipt).isFile() &&
      lstatSync(path).isFile(),
  );
  const { plan, approvals, ready } = JSON.parse(readFileSync(receipt, "utf8"));
  check(
    plan.token === token && plan.owner === owner && plan.rehearsal === true,
    "Wrong rehearsal",
  );
  const roster = migrationRoster(plan);
  const devices = Object.keys(roster.keys).length;
  check(
    approvals.length === devices && ready.length === devices,
    "Missing signatures",
  );
  const decode = (p) => Buffer.from(p, "base64");
  const source = verifySource(plan, approvals.map(decode));
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    const gate = db.prepare("SELECT * FROM handoff WHERE singleton=1").get();
    check(
      gate.token === token &&
        gate.owner === owner &&
        gate.phase === "aborted" &&
        !gate.ready,
      "Unexpected copy writer",
    );
    const state = db.prepare("SELECT * FROM alpha WHERE singleton=1").get();
    check(state.space === plan.space && state.epoch === plan.epoch);
    const rows = [];
    const packets = db.prepare(
      "SELECT seq,digest,packet FROM publications ORDER BY seq",
    );
    const body = db.prepare(
      "SELECT body FROM objects WHERE digest=? AND slot=?",
    );
    const live = db.prepare(
      "SELECT batch,digest,author FROM current WHERE slot=?",
    );
    let seq = 0;
    for (const record of packets.iterate()) {
      check(
        record.seq === ++seq && hash(record.packet) === record.digest,
        "Damaged publication",
      );
      const { device, counter, ops } = publication(roster, record.packet);
      check(device === owner && counter === seq, "Wrong snapshot author");
      for (const [slot, prior, key] of ops) {
        const row = live.get(slot);
        check(
          prior === null &&
            key &&
            row?.batch === record.digest &&
            row.digest === key &&
            row.author === owner,
          "Changed snapshot row",
        );
        check(
          hash(body.get(key, slot).body) === key,
          "Damaged snapshot object",
        );
        rows.push([record.digest, slot, key, owner]);
      }
    }
    check(
      seq === state.sequence &&
        rows.length === db.prepare("SELECT COUNT(*) AS n FROM current").get().n,
    );
    rows.sort(([a, x], [b, y]) =>
      a === b ? (x < y ? -1 : x > y ? 1 : 0) : a < b ? -1 : 1,
    );
    const root = commitment({ ...state, rows });
    check(root === gate.root, "Changed snapshot");
    const expected = verifySeal(plan, source, root, gate.profiles, gate.seal);
    unanimous(roster, "migration-rehearsal", ready.map(decode), expected);
    checkRehearsal(dir, plan, options);
    return { devices, head: plan.head, files: rows.length, verified: true };
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try {
    console.log(
      JSON.stringify(
        checkReceipt(
          process.env.DATA_DIR ?? "/data",
          process.env.COBALT_REHEARSAL_OWNER,
          process.argv[2],
        ),
      ),
    );
  } catch {
    console.error("No matching verified rehearsal for the current beta vault.");
    process.exitCode = 1;
  }
}
