import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clients } from "../scripts/fixtures.mjs";
import { openCurrent } from "./lab-store.mjs";
import { signMember } from "../shared/pairing.mjs";
import { id } from "../shared/wire.mjs";
import { hash, stamp, commitment } from "../shared/current-wire.mjs";
import {
  IndexedFiles,
  prepareBatch,
  signSuccessor,
} from "../shared/current-client.mjs";
import { certificateId } from "../shared/activation-identity.mjs";
import { openVault } from "../server/snapshot-vault.mjs";
import { backupPaired, inspectCopy } from "../server/paired-backup.mjs";
import { startPairedServer } from "../server/paired-host.mjs";

test("a standalone vault requires signed writes and restores from one database", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cobalt-vault-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { devices, roster } = clients(3);
  const [c] = devices;
  const members = devices.map((d) =>
    signMember(d.space, d.secret, {
      device: d.device,
      key: d.keys[d.device],
      role: "owner",
      label: "Lab",
      ...d.people[d.device],
    }),
  );
  const token = id();
  const plan = {
    space: c.space,
    token,
    epoch: 0,
    owner: c.device,
    members,
    head: 0,
  };
  const initial = commitment({ sequence: 0, names: 0, rows: [] });
  const profiles = Buffer.from("profiles");
  const signatures = devices.map((d) =>
    stamp(d, "migration-ready", [
      certificateId(plan),
      0,
      0,
      initial,
      hash(profiles),
    ]).toString("base64"),
  );
  const file = join(dir, "vault.sqlite");
  openCurrent(file, roster).close();
  const db = new DatabaseSync(file);
  try {
    db.exec(
      "CREATE TABLE vault_identity(singleton INTEGER PRIMARY KEY, roster TEXT, signatures TEXT, profiles BLOB, recovery TEXT); CREATE TABLE signed_head(singleton INTEGER PRIMARY KEY,token TEXT,root TEXT,proof BLOB); CREATE TABLE paired_members(device TEXT PRIMARY KEY,member TEXT);",
    );
    db.prepare("INSERT INTO vault_identity VALUES (1,?,?,?,?)").run(
      JSON.stringify(plan),
      JSON.stringify(signatures),
      profiles,
      hash(profiles),
    );
    db.prepare("INSERT INTO signed_head VALUES (1,?,?,?)").run(
      token,
      initial,
      Buffer.alloc(0),
    );
  } finally {
    db.close();
  }
  const store = openVault(dir).openActive();
  try {
    const view = { sequence: 0, names: 0, files: new IndexedFiles() };
    const device = { ...c, activation: { token, initial } };
    const write = prepareBatch(device, 1, view, [
      { slot: id(), value: { path: "Test.md", text: "saved" } },
    ]);
    assert.throws(() => store.publish(write));
    write.head = signSuccessor(device, view, initial, write.packet);
    assert.equal(store.publish(write), 1);
    assert.equal(store.publish(write), 1);
  } finally {
    store.close();
  }
  const copy = join(dir, "restored");
  const report = backupPaired(dir, copy);
  assert.equal(report.files, 1);
  assert.equal(report.sequence, 1);
  const server = await startPairedServer({ dir: copy });
  try {
    assert.equal(
      (await fetch("http://127.0.0.1:" + server.port + "/health")).status,
      204,
    );
  } finally {
    await server.close();
  }
  assert.deepEqual(inspectCopy(copy), report);
  const corrupt = new DatabaseSync(join(copy, "vault.sqlite"));
  try {
    corrupt.exec("UPDATE objects SET body=x'00'");
  } finally {
    corrupt.close();
  }
  assert.throws(() => inspectCopy(copy), /Damaged snapshot object/);
});
