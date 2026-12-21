// The vault signs its initial inventory once. Each new writer extends that
// inventory in the same transaction as the corresponding publication.
import { DatabaseSync } from "node:sqlite";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { recoveryHash } from "../shared/pairing.mjs";
import {
  check,
  hash,
  isHash,
  inspect,
  unanimous,
  verifyHead,
  commitment,
} from "../shared/current-wire.mjs";
import { vaultRoster, certificateId } from "../shared/activation-identity.mjs";
import { openCurrent } from "./storage/current.mjs";

export function readIdentity(db) {
  const record = db
    .prepare("SELECT * FROM vault_identity WHERE singleton=1")
    .get();
  check(record && isHash(record.recovery), "Missing recovery identity");
  const plan = JSON.parse(record.roster);
  const roster = vaultRoster(plan);
  const ready = JSON.parse(record.signatures).map((p) =>
    Buffer.from(p, "base64"),
  );
  const { data } = inspect(roster, "migration-ready", ready[0]);
  check(
    Array.isArray(data) &&
      data.length === 5 &&
      data[0] === certificateId(plan) &&
      isHash(data[3]) &&
      hash(record.profiles) === data[4],
    "Wrong vault identity",
  );
  unanimous(roster, "migration-ready", ready, data);
  return { plan, roster, ready, initial: data[3], recovery: record.recovery };
}

export function openVault(dir) {
  const path = join(dir, "vault.sqlite");
  check(lstatSync(path).isFile(), "Expected a vault file");
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("BEGIN");
    const { plan, roster, ready, initial, recovery } = readIdentity(db);
    const head = db
      .prepare("SELECT * FROM signed_head WHERE singleton=1")
      .get();
    const state = db.prepare("SELECT * FROM alpha WHERE singleton=1").get();
    check(
      head.token === plan.token &&
        state.space === plan.space &&
        state.epoch === plan.epoch,
      "Wrong vault",
    );
    const keys = { ...roster.keys };
    for (const row of db.prepare("SELECT * FROM paired_members").iterate()) {
      const member = JSON.parse(row.member);
      check(
        member.device === row.device &&
          !keys[member.device] &&
          !Object.values(keys).includes(member.key),
        "Duplicate device",
      );
      keys[member.device] = member.key;
    }
    const rows = db
      .prepare(
        "SELECT batch,slot,digest,author FROM current ORDER BY batch,slot",
      )
      .all()
      .map((r) => [r.batch, r.slot, r.digest, r.author]);
    check(commitment({ ...state, rows }) === head.root, "Damaged inventory");
    verifyHead(
      { ...roster, keys, activation: { token: plan.token, initial } },
      head.proof,
      head.root,
    );
    return {
      plan,
      ready,
      initial,
      checkRecovery(auth) {
        check(
          isHash(auth) && recoveryHash(auth) === recovery,
          "Invalid recovery credential",
        );
      },
      openActive: () => openCurrent(path, roster, plan.token),
    };
  } finally {
    db.close();
  }
}
