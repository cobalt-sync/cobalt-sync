import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import {
  chmodSync,
  existsSync,
  linkSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
  readFileSync,
  lstatSync,
} from "node:fs";
import { id } from "../shared/wire.mjs";
import { normalCode, newSetupCode, codeHash } from "../shared/pairing.mjs";
import { same } from "../shared/crypto.mjs";
import { certificateId, vaultRoster } from "../shared/activation-identity.mjs";
import {
  check,
  commitment,
  hash,
  isHash,
  unanimous,
} from "../shared/current-wire.mjs";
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
`;

// Opt-in initialization only. A lost mount or a damaged database must never
// cause the service to offer an unauthenticated first-owner path.
export function prepareSetup(dir) {
  const path = join(dir, "setup-code.txt");
  // Nothing was linked as the vault yet, so an unfinished one holds nothing.
  for (const name of readdirSync(dir))
    if (/^creating-[0-9a-f]{48}\.sqlite(-journal)?$/.test(name))
      unlinkSync(join(dir, name));
  // A new Linux volume or a Mac folder may already hold these.
  const usual = ["setup-code.txt", "lost+found", ".DS_Store"];
  const other = () => readdirSync(dir).find((name) => !usual.includes(name));
  const empty = () => !other();
  check(
    empty(),
    "Setup needs an empty data folder. Found " + other() + " in " + dir + ".",
  );
  if (!existsSync(path))
    writeFileSync(path, newSetupCode() + "\n", {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
  check(lstatSync(path).isFile(), "Invalid setup file");
  const secret = normalCode(readFileSync(path, "utf8"));
  check(secret, "Invalid setup code");
  let busy = false,
    attempts = 0,
    until = 0;
  return async function claim(req, res, open) {
    const reply = (status, obj) =>
      res
        .writeHead(status, { "content-type": "application/json" })
        .end(JSON.stringify(obj));
    if (Date.now() > until) {
      attempts = 0;
      until = Date.now() + 60000;
    }
    if (++attempts > 12)
      return reply(429, { error: "Wait a minute before trying again." });
    try {
      const parts = [];
      let size = 0;
      for await (const part of req) {
        check((size += part.length) <= 65536);
        parts.push(part);
      }
      const { code, plan, proof, recovery, probe } = JSON.parse(
        Buffer.concat(parts).toString(),
      );
      check(!busy && empty() && same(codeHash(secret), codeHash(code)));
      if (probe === true) return reply(200, { empty: true });
      check(isHash(recovery));
      const roster = vaultRoster(plan);
      check(plan.head === 0 && plan.epoch === 0 && plan.members.length === 1);
      const initial = commitment({ sequence: 0, names: 0, rows: [] });
      const profiles = Buffer.from(recovery);
      unanimous(
        roster,
        "migration-ready",
        [Buffer.from(proof, "base64")],
        [certificateId(plan), 0, 0, initial, hash(profiles)],
      );
      busy = true;
      // Publish a complete, signed database without ever replacing a file.
      const temporary = join(dir, "creating-" + id() + ".sqlite");
      try {
        const db = new DatabaseSync(temporary);
        chmodSync(temporary, 0o600);
        try {
          db.exec(
            "PRAGMA synchronous=FULL; BEGIN IMMEDIATE;" +
              schema +
              `
          CREATE TABLE vault_identity(singleton INTEGER PRIMARY KEY, roster TEXT, signatures TEXT, profiles BLOB, recovery TEXT);
          CREATE TABLE signed_head(singleton INTEGER PRIMARY KEY,token TEXT,root TEXT,proof BLOB);
          CREATE TABLE paired_members(device TEXT PRIMARY KEY,member TEXT);`,
          );
          db.prepare("INSERT INTO alpha VALUES(1,?,0,0,0,0,NULL,NULL)").run(
            plan.space,
          );
          db.prepare("INSERT INTO vault_identity VALUES (1,?,?,?,?)").run(
            JSON.stringify(plan),
            JSON.stringify([proof]),
            profiles,
            recovery,
          );
          db.prepare("INSERT INTO signed_head VALUES (1,?,?,?)").run(
            plan.token,
            initial,
            Buffer.alloc(0),
          );
          db.exec("COMMIT");
        } finally {
          db.close();
        }
        linkSync(temporary, join(dir, "vault.sqlite"));
      } finally {
        unlinkSync(temporary);
        busy = false;
      }
      unlinkSync(path);
      await open();
      reply(200, { token: plan.token, initial });
    } catch {
      reply(403, {
        error:
          "Could not set up this server. Check the setup code and whether the vault already exists.",
      });
    }
  };
}
