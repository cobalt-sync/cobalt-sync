// Offline, operator-controlled handoff for the built-in SQLite + local blob
// layout. No plugin credentials or private keys ever enter this module.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  lstatSync,
} from "node:fs";
import { sha256Hex } from "../shared/crypto.mjs";
import { validId, id } from "../shared/wire.mjs";
import { publicMember, recoveryHash } from "../shared/pairing.mjs";
import {
  check,
  commitment,
  hash,
  isHash,
  publication,
  maxUpload,
} from "../shared/current-wire.mjs";
import {
  migrationRoster,
  planId,
  unanimous,
  verifySeal,
  verifySource,
  returnTarget,
} from "../shared/migration-wire.mjs";
import { openCurrent } from "./storage/current.mjs";

function open(path, readOnly = false) {
  check(lstatSync(path).isFile(), "Missing migration database");
  const db = new DatabaseSync(path, { readOnly });
  db.exec("PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL");
  return db;
}
function tx(db, run) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = run();
    db.exec("COMMIT");
    return value;
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}
function describe(db, owner, token, rehearsal = false) {
  check(
    db.prepare("PRAGMA user_version").get().user_version === 3,
    "Expected the built-in beta server",
  );
  const record = db.prepare(
    "SELECT data FROM records WHERE kind='meta' AND id=?",
  );
  const meta = (name) => JSON.parse(record.get(name)?.data ?? "null");
  const { chain = [], pending } = meta("epochs") ?? {};
  check(!pending, "Finish device removal before migration");
  check(
    isHash(chain.at(-1)?.recovery ?? meta("recovery")?.hash),
    "Missing recovery records",
  );
  const members = new Map();
  for (const { data } of db
    .prepare("SELECT data FROM records WHERE kind='member'")
    .all()) {
    const member = JSON.parse(data);
    check(!members.has(member.device), "Duplicate member");
    members.set(member.device, member);
  }
  for (const m of chain.at(-1)?.after ?? [])
    members.set(m.device, { ...members.get(m.device), ...m });
  const plan = {
    ...(rehearsal ? { rehearsal: true } : {}),
    space: meta("space")?.space,
    epoch: chain.length,
    owner,
    token,
    head: db.prepare("SELECT coalesce(max(seq),0) AS n FROM events").get().n,
    members: [...members.values()]
      .map(publicMember)
      .sort((a, b) => (a.device < b.device ? -1 : 1)),
  };
  migrationRoster(plan);
  return plan;
}
export function handoffLocked(dir) {
  const db = open(join(dir, "events.sqlite"), true);
  try {
    return !!locked(db);
  } finally {
    db.close();
  }
}
function locked(db) {
  return db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='cobalt_migration'",
    )
    .get();
}
export function planMigration(dir, owner) {
  const db = open(join(dir, "events.sqlite"), true);
  try {
    check(!locked(db), "Beta is already frozen");
    return describe(db, owner, id());
  } finally {
    db.close();
  }
}

const triggers = ["events", "records"].flatMap((table) =>
  ["INSERT", "UPDATE", "DELETE"].map((verb) => [
    table,
    verb,
    "cobalt_frozen_" + table + "_" + verb,
  ]),
);

// One integrity pass during backup only. New devices never traverse the log.
// Copy only immutable pieces referenced by the consistent database copy.
function backup(dir, dest, db, plan, source) {
  mkdirSync(dest, { mode: 0o700 });
  const path = join(dest, "events.sqlite");
  db.prepare("VACUUM INTO ?").run(path);
  const copy = open(path, true);
  try {
    check(
      copy.prepare("PRAGMA integrity_check").get().integrity_check === "ok",
      "Invalid beta backup",
    );
    check(
      planId(describe(copy, plan.owner, plan.token, plan.rehearsal)) ===
        planId(plan),
      "Beta changed before backup",
    );
    let seq = 0,
      head = "";
    for (const event of copy
      .prepare("SELECT seq,id,frame,hash,size FROM events ORDER BY seq")
      .iterate()) {
      check(
        event.seq === ++seq && validId(event.id) && isHash(event.hash),
        "Damaged beta index",
      );
      let text = event.frame;
      if (text === null) {
        const piece = join(
          "blobs",
          event.id.slice(0, 2),
          event.id + "-" + event.hash + ".frame",
        );
        const file = join(dir, piece);
        check(lstatSync(file).isFile(), "Expected a local blob");
        text = readFileSync(file, "utf8");
        mkdirSync(join(dest, "blobs", event.id.slice(0, 2)), {
          recursive: true,
          mode: 0o700,
        });
        writeFileSync(join(dest, piece), text, {
          mode: 0o600,
          flag: "wx",
          flush: true,
        });
        check(
          sha256Hex(readFileSync(join(dest, piece))) === event.hash,
          "Invalid blob backup",
        );
      }
      check(
        Buffer.byteLength(text) === event.size &&
          sha256Hex(text) === event.hash,
        "Damaged beta frame",
      );
      const frame = JSON.parse(text);
      check(
        frame.id === event.id &&
          frame.space === plan.space &&
          typeof frame.sig === "string",
        "Wrong beta frame",
      );
      head = sha256Hex(head, frame.sig);
    }
    check(
      seq === plan.head && head === source[1],
      "Devices disagree with beta history",
    );
  } finally {
    copy.close();
  }
}

const encode = (proofs) =>
  JSON.stringify(proofs.map((p) => Buffer.from(p).toString("base64")));
const decode = (text) => JSON.parse(text).map((p) => Buffer.from(p, "base64"));
const location = (dir, token) => join(dir, "migration-" + token);

export function beginMigration(dir, plan, proofs) {
  check(plan.rehearsal === undefined, "Rehearsal cannot freeze beta");
  return prepare(dir, plan, proofs);
}

// This runs in a worker. A full history and blob check must not block the
// ordinary sync socket. Only the newly created copy can ever be fenced.
export function copyForRehearsal(dir, plan, proofs) {
  check(plan.rehearsal === true, "Expected a rehearsal plan");
  const source = verifySource(plan, proofs);
  const copy = join(dir, "rehearsal-" + plan.token);
  const beta = open(join(dir, "events.sqlite"), true);
  try {
    check(!locked(beta), "Beta is already frozen");
    backup(dir, copy, beta, plan, source);
  } finally {
    beta.close();
  }
  prepare(copy, plan, proofs).close();
  return copy;
}

export function checkRehearsal(dir, plan, { allowNewEdits = false } = {}) {
  check(plan.rehearsal === true, "Expected a rehearsal plan");
  const current = planMigration(dir, plan.owner);
  check(
    current.head >= plan.head &&
      planId({
        ...current,
        head: allowNewEdits ? plan.head : current.head,
        token: plan.token,
        rehearsal: true,
      }) === planId(plan),
    "Beta changed during rehearsal",
  );
}

function prepare(dir, plan, proofs) {
  const source = verifySource(plan, proofs),
    roster = migrationRoster(plan);
  const beta = open(join(dir, "events.sqlite"));
  const folder = location(dir, plan.token);
  try {
    check(!locked(beta), "Beta is already frozen");
    const version = () =>
      beta.prepare("PRAGMA data_version").get().data_version;
    const before = version();
    check(
      planId(describe(beta, plan.owner, plan.token, plan.rehearsal)) ===
        source[0],
      "Beta or membership changed",
    );
    // Each token is single use, including aborted and incomplete attempts.
    mkdirSync(folder, { mode: 0o700 });
    if (!plan.rehearsal)
      backup(dir, join(folder, "backup"), beta, plan, source);
    const path = join(folder, "current.sqlite");
    openCurrent(path, roster).close();
    const target = open(path);
    try {
      target.exec(`CREATE TABLE handoff(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        token TEXT, phase TEXT, owner TEXT, keys TEXT, root TEXT, profiles BLOB, seal BLOB, ready TEXT)`);
      target
        .prepare(
          "INSERT INTO handoff(singleton,token,phase,owner,keys) VALUES(1,?,'staging',?,?)",
        )
        .run(
          plan.token,
          plan.owner,
          JSON.stringify(Object.entries(roster.keys).sort()),
        );
    } finally {
      target.close();
    }
    tx(beta, () => {
      check(
        version() === before &&
          !locked(beta) &&
          planId(describe(beta, plan.owner, plan.token, plan.rehearsal)) ===
            source[0],
        "Beta changed while backing up",
      );
      beta.exec(
        "CREATE TABLE cobalt_migration(token TEXT PRIMARY KEY, plan TEXT, proofs TEXT)",
      );
      beta
        .prepare("INSERT INTO cobalt_migration VALUES(?,?,?)")
        .run(plan.token, JSON.stringify(plan), encode(proofs));
      for (const [table, verb, name] of triggers)
        beta.exec(`CREATE TRIGGER ${name} BEFORE ${verb} ON ${table}
          BEGIN SELECT RAISE(ABORT,'Beta frozen for migration'); END`);
    });
  } finally {
    beta.close();
  }
  return resumeMigration(dir);
}

// Copy the frozen beta archive including the writer fence, then take one
// consistent point-in-time snapshot of the active writer. The caller must
// independently verify the copy before declaring it ready for restoration.
export function copyPairedArchive(dir, destination) {
  const beta = open(join(dir, "events.sqlite"), true);
  try {
    check(locked(beta), "Expected a frozen beta archive");
    const row = beta.prepare("SELECT * FROM cobalt_migration").get();
    const plan = JSON.parse(row.plan);
    const source = verifySource(plan, decode(row.proofs));
    check(!plan.rehearsal && plan.token === row.token, "Wrong activation");
    const current = open(
      join(location(dir, plan.token), "current.sqlite"),
      true,
    );
    try {
      const active = () =>
        current
          .prepare("SELECT phase FROM handoff WHERE singleton=1 AND token=?")
          .get(plan.token)?.phase === "active";
      check(active(), "Expected the active snapshot writer");
      backup(dir, destination, beta, plan, source);
      const folder = location(destination, plan.token);
      mkdirSync(folder, { mode: 0o700 });
      current.prepare("VACUUM INTO ?").run(join(folder, "current.sqlite"));
      check(active() && locked(beta), "Writer changed during backup");
    } finally {
      current.close();
    }
  } finally {
    beta.close();
  }
}

export function resumeMigration(dir) {
  const beta = open(join(dir, "events.sqlite"));
  let control, stage;
  try {
    check(locked(beta), "Beta is not frozen");
    const row = beta.prepare("SELECT * FROM cobalt_migration").get();
    const plan = JSON.parse(row.plan),
      proofs = decode(row.proofs);
    const source = verifySource(plan, proofs),
      roster = migrationRoster(plan);
    check(
      row.token === plan.token &&
        planId(describe(beta, plan.owner, plan.token, plan.rehearsal)) ===
          source[0],
      "Frozen source mismatch",
    );
    const folder = location(dir, plan.token),
      path = join(folder, "current.sqlite");
    control = open(path);
    const gate = control.prepare("SELECT * FROM handoff WHERE singleton=1");
    check(gate.get().token === plan.token, "Wrong migration target");
    stage = openCurrent(path, roster, { importToken: plan.token });
    const item = control.prepare(
      "SELECT digest,packet FROM publications WHERE seq=?",
    );
    function batch(seq) {
      const record = item.get(seq);
      check(
        record && hash(record.packet) === record.digest,
        "Damaged migration publication",
      );
      const packet = Buffer.from(record.packet);
      const parsed = publication(roster, packet);
      check(
        parsed.device === plan.owner && parsed.counter === seq,
        "Unexpected migration author",
      );
      const bodies = parsed.ops.map(([slot, old, key]) => {
        check(!old && key, "Expected a new file");
        const data = stage.read("body", key);
        check(data && hash(data) === key, "Damaged migration object");
        return data;
      });
      return { packet, bodies };
    }
    function sealed() {
      const current = gate.get();
      check(current.phase === "sealed", "Expected a sealed import");
      const snapshot = stage.snapshot();
      check(commitment(snapshot) === current.root, "Staged inventory changed");
      return {
        snapshot,
        profiles: Buffer.from(current.profiles),
        seal: Buffer.from(current.seal),
      };
    }
    function certificate() {
      const current = gate.get();
      check(current.phase === "active", "Migration has not been activated");
      const { root, profiles, seal, ready } = current;
      const target = verifySeal(plan, source, root, profiles, seal);
      unanimous(roster, "migration-ready", decode(ready), target);
      return {
        root,
        profiles: Buffer.from(profiles),
        seal: Buffer.from(seal),
        ready: decode(ready),
      };
    }
    // Only this narrow surface is used by the trusted clients. Administrative
    // controls and the database handles stay with the operator.
    const transfer = {
      stage: stage.publish,
      seal(profiles, seal) {
        check(
          profiles instanceof Uint8Array && profiles.length <= maxUpload,
          "Invalid encrypted profiles",
        );
        tx(control, () => {
          check(gate.get().phase === "staging", "Expected an open import");
          const root = commitment(stage.snapshot());
          verifySeal(plan, source, root, profiles, seal);
          control
            .prepare(
              "UPDATE handoff SET phase='sealed',root=?,profiles=?,seal=?",
            )
            .run(root, profiles, seal);
        });
      },
      download: sealed,
      batch,
      certificate,
    };
    return {
      plan,
      proofs,
      transfer,
      folder,
      get phase() {
        return gate.get().phase;
      },
      activate(ready, { paired = false } = {}) {
        check(!plan.rehearsal, "Cannot activate a rehearsal");
        tx(control, () => {
          const { snapshot, profiles, seal } = sealed();
          const target = verifySeal(
            plan,
            source,
            commitment(snapshot),
            profiles,
            seal,
          );
          unanimous(roster, "migration-ready", ready, target);
          // Validate durable receipts as well as bytes. An imported owner
          // must be able to sign its very next edit after activation.
          const receipts = control.prepare("SELECT * FROM receipts").all();
          const n = snapshot.sequence;
          check(
            n
              ? receipts.length === 1 &&
                  receipts[0].device === plan.owner &&
                  receipts[0].counter === n &&
                  receipts[0].seq === n &&
                  receipts[0].request === item.get(n)?.digest
              : !receipts.length,
            "Missing migration receipt",
          );
          check(
            triggers.every(([, , name]) =>
              beta
                .prepare(
                  "SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?",
                )
                .get(name),
            ),
            "Beta write fence missing",
          );
          for (let i = 1; i <= snapshot.sequence; i++) batch(i);
          if (paired)
            control
              .prepare("INSERT INTO signed_head VALUES(1,?,?,?)")
              .run(plan.token, commitment(snapshot), Buffer.alloc(0));
          control
            .prepare("UPDATE handoff SET phase='active',ready=?")
            .run(encode(ready));
        });
      },
      checkRecovery(auth) {
        check(
          gate.get().phase === "active" && isHash(auth),
          "Invalid recovery request",
        );
        const meta = (key) =>
          JSON.parse(
            beta
              .prepare("SELECT data FROM records WHERE kind='meta' AND id=?")
              .get(key)?.data ?? "null",
          );
        const stored = plan.epoch
          ? meta("epochs").chain.at(-1).recovery
          : meta("recovery").hash;
        check(stored === recoveryHash(auth), "Invalid recovery credential");
      },
      openActive() {
        certificate();
        return openCurrent(path, roster);
      },
      // Two durable steps. A restart in between leaves both engines
      // sealed, with everything needed to finish in the target database.
      prepareReturn(frames, approvals) {
        tx(control, () => {
          const { root } = certificate();
          check(
            !control.prepare("SELECT 1 FROM paired_members LIMIT 1").get(),
            "Reconcile recovery devices before rollback",
          );
          const target = returnTarget(
            plan,
            root,
            commitment(stage.snapshot()),
            frames,
          );
          unanimous(roster, "migration-return", approvals, target);
          const duplicate = beta.prepare("SELECT 1 FROM events WHERE id=?");
          for (const frame of frames)
            check(
              !duplicate.get(JSON.parse(frame).id),
              "Return frame already in beta",
            );
          control.exec(
            "CREATE TABLE return_bundle(frames TEXT, approvals TEXT)",
          );
          control
            .prepare("INSERT INTO return_bundle VALUES(?,?)")
            .run(JSON.stringify(frames), encode(approvals));
          control.exec("UPDATE handoff SET phase='returning'");
        });
      },
      finishReturn() {
        return tx(beta, () => {
          const current = gate.get();
          check(current.phase === "returning", "Expected a signed rollback");
          check(
            beta.prepare("SELECT token FROM cobalt_migration").get()?.token ===
              plan.token &&
              planId(describe(beta, plan.owner, plan.token)) === source[0],
            "Wrong beta fence",
          );
          const bundle = control.prepare("SELECT * FROM return_bundle").get();
          const frames = JSON.parse(bundle.frames);
          const target = returnTarget(
            plan,
            current.root,
            commitment(stage.snapshot()),
            frames,
          );
          unanimous(
            roster,
            "migration-return",
            decode(bundle.approvals),
            target,
          );
          for (const [, , name] of triggers) beta.exec("DROP TRIGGER " + name);
          // Inline even the encrypted pieces for this one-time transaction.
          // No external blob can go missing during the return to beta.
          const insert = beta.prepare(
            "INSERT INTO events(seq,id,frame,hash,size) VALUES(?,?,?,?,?)",
          );
          let seq = plan.head;
          for (const text of frames)
            insert.run(
              ++seq,
              JSON.parse(text).id,
              text,
              sha256Hex(text),
              Buffer.byteLength(text),
            );
          beta.exec("DROP TABLE cobalt_migration");
          return seq;
        });
      },
      abort() {
        // Disable the target durably FIRST. If interrupted the same operation
        // can finish thawing the source, but no other process can activate.
        tx(control, () => {
          check(
            ["staging", "sealed", "aborted"].includes(gate.get().phase),
            "Current engine active. Reconcile new writes before rollback.",
          );
          control.exec("UPDATE handoff SET phase='aborted'");
        });
        tx(beta, () => {
          check(
            beta.prepare("SELECT token FROM cobalt_migration").get()?.token ===
              plan.token,
            "Wrong beta fence",
          );
          for (const [, , name] of triggers) beta.exec("DROP TRIGGER " + name);
          beta.exec("DROP TABLE cobalt_migration");
        });
      },
      close() {
        stage.close();
        control.close();
        beta.close();
      },
    };
  } catch (e) {
    stage?.close();
    control?.close();
    beta.close();
    throw e;
  }
}
