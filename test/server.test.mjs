import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  openStorage,
  inlineLimit,
  IntegrityError,
} from "../server/storage/index.mjs";
import { backupNow } from "../server/backups.mjs";
import { config, describe } from "../server/config.mjs";
import { parseMounts, mountOf, classify } from "../server/filesystem.mjs";
import { id } from "../shared/wire.mjs";

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), "cobalt-sync-server-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const frame = (size, fill = "x") => JSON.stringify({ box: fill.repeat(size) });
const blobFiles = (dir) =>
  readdirSync(join(dir, "blobs"), { recursive: true }).filter((f) =>
    f.endsWith(".frame"),
  );

// The same contract runs against every backend combination. External ones
// run only when a throwaway service is provided:
//   COBALT_SYNC_TEST_PG=postgres://localhost:5433/postgres
//   COBALT_SYNC_TEST_S3=http://user:pass@127.0.0.1:9000/bucket
const pg = process.env.COBALT_SYNC_TEST_PG;
const s3 = process.env.COBALT_SYNC_TEST_S3 && new URL(process.env.COBALT_SYNC_TEST_S3);
let schemas = 0;
async function postgresFor(t) {
  // One schema per test keeps tests independent in one database.
  const { default: pgLib } = await import("pg");
  const schema = `cobalt_sync_test_${process.pid}_${++schemas}`;
  const admin = new pgLib.Client({ connectionString: pg });
  await admin.connect();
  await admin.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
    await admin.end();
  });
  const url = new URL(pg);
  url.searchParams.set("options", `-c search_path=${schema}`);
  return url.toString();
}
const s3For = () => ({
  blobUrl: `s3:/${s3.pathname}/test-${process.pid}-${id()}`,
  s3: {
    endpoint: s3.origin,
    region: "us-east-1",
    accessKeyId: decodeURIComponent(s3.username),
    secretAccessKey: decodeURIComponent(s3.password),
  },
});
const backends = [
  { name: "sqlite + files", open: async (t) => ({ dir: temp(t) }) },
  pg && {
    name: "postgres + files",
    open: async (t) => ({ dir: temp(t), databaseUrl: await postgresFor(t) }),
  },
  s3 && {
    name: "sqlite + s3",
    open: async (t) => ({ dir: temp(t), ...s3For() }),
  },
  pg &&
    s3 && {
      name: "postgres + s3",
      open: async (t) => ({
        dir: temp(t),
        databaseUrl: await postgresFor(t),
        ...s3For(),
      }),
    },
].filter(Boolean);

// Close the log before dropping schemas and deleting files (Windows locks SQLite).
async function backend(t, b) {
  const cleanup = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
  });
  const storage = await openStorage(
    await b.open({ after: (fn) => cleanup.push(fn) }),
  );
  cleanup.push(() => storage.close());
  return storage;
}

for (const b of backends) {
  test(`${b.name}: small frames inline, large ones stored and verified`, async (t) => {
    const s = await backend(t, b);
    const small = frame(100),
      large = frame(inlineLimit + 10);
    assert.deepEqual(await s.append(id(), small), { seq: 1, fresh: true });
    assert.deepEqual(await s.append(id(), large), { seq: 2, fresh: true });
    assert.deepEqual(
      (await s.since(0)).map((r) => r.frame),
      [small, large],
    );
    assert.deepEqual(
      (await s.since(1)).map((r) => r.seq),
      [2],
    );
    assert.equal(await s.head(), 2);
  });

  test(`${b.name}: a retry keeps its sequence, a forged retry changes nothing`, async (t) => {
    const s = await backend(t, b);
    const small = id(),
      large = id();
    await s.append(small, frame(10));
    await s.append(large, frame(inlineLimit + 1));
    assert.deepEqual(await s.append(small, frame(10)), {
      seq: 1,
      fresh: false,
    });
    assert.deepEqual(await s.append(large, frame(inlineLimit + 1)), {
      seq: 2,
      fresh: false,
    });
    assert.equal(await s.append(small, frame(11)), null);
    // Same id, different large bytes: must not touch the stored piece.
    assert.equal(await s.append(large, frame(inlineLimit + 1, "y")), null);
    assert.equal(await s.head(), 2);
    assert.equal((await s.since(0))[1].frame, frame(inlineLimit + 1));
  });

  test(`${b.name}: concurrent appends get gapless, ordered sequences`, async (t) => {
    const s = await backend(t, b);
    const frames = Array.from({ length: 24 }, (_, i) =>
      frame(i % 4 ? 50 : inlineLimit + i),
    );
    const ids = frames.map(() => id());
    // The same id twice at once: exactly one wins.
    const results = await Promise.all([
      ...frames.map((f, i) => s.append(ids[i], f)),
      s.append(ids[0], frames[0]),
    ]);
    const seqs = results
      .slice(0, 24)
      .map((r) => r.seq)
      .sort((x, y) => x - y);
    assert.deepEqual(
      seqs,
      Array.from({ length: 24 }, (_, i) => i + 1),
    );
    assert.equal(results.filter((r) => r.fresh).length, 24);
    const all = [];
    for (let after = 0; ;) {
      const page = await s.since(after);
      if (!page.length) break;
      all.push(...page);
      after = page.at(-1).seq;
    }
    assert.equal(all.length, 24);
  });

  test(`${b.name}: ids are validated before touching storage`, async (t) => {
    const s = await backend(t, b);
    await assert.rejects(
      s.append("../../etc/passwd", frame(inlineLimit + 1)),
      /Invalid frame id/,
    );
    assert.equal(await s.head(), 0);
  });
}

test("a damaged or missing file piece is reported, never served", async (t) => {
  const dir = temp(t);
  const s = await openStorage({ dir });
  await s.append(id(), frame(inlineLimit + 1));
  const [file] = blobFiles(dir);
  const path = join(dir, "blobs", file);
  writeFileSync(path, readFileSync(path, "utf8").replace("xxxx", "yyyy"));
  await assert.rejects(s.since(0), IntegrityError);
  rmSync(path);
  await assert.rejects(s.since(0), /Missing stored frame/);
  await s.close();
  const again = await openStorage({ dir });
  assert.equal(again.health.missing, 1);
  await again.close();
});

test("unfinished files from a crash are swept on start", async (t) => {
  const dir = temp(t);
  await (await openStorage({ dir })).close();
  const shard = join(dir, "blobs", "ab");
  mkdirSync(shard);
  writeFileSync(join(shard, "ab" + "0".repeat(46) + ".frame.x.tmp"), "partial");
  writeFileSync(join(shard, "ab" + "1".repeat(46) + ".frame"), "orphan");
  const s = await openStorage({ dir });
  assert.deepEqual(s.health, { removed: 2, missing: 0 });
  assert.deepEqual(readdirSync(shard), []);
  await s.close();
});

test("earlier lab databases upgrade in place without losing events", async (t) => {
  // v0: every frame inline, no hash. v1: hash and size, pieces named by id.
  const dir = temp(t);
  const old = new DatabaseSync(join(dir, "events.sqlite"));
  old.exec(
    "CREATE TABLE events(seq INTEGER PRIMARY KEY, id TEXT UNIQUE NOT NULL, frame TEXT NOT NULL)",
  );
  const ids = [id(), id()];
  for (const key of ids)
    old.prepare("INSERT INTO events(id,frame) VALUES(?,?)").run(key, frame(20));
  old.close();
  const s = await openStorage({ dir });
  assert.equal(await s.head(), 2);
  assert.equal((await s.since(0)).length, 2);
  assert.deepEqual(await s.append(ids[0], frame(20)), { seq: 1, fresh: false });
  // Simulate a v1 piece: rename a stored piece to its old id-only name.
  const big = id();
  await s.append(big, frame(inlineLimit + 1));
  await s.close();
  const [file] = blobFiles(dir);
  renameSync(
    join(dir, "blobs", file),
    join(dir, "blobs", big.slice(0, 2), big + ".frame"),
  );
  const db = new DatabaseSync(join(dir, "events.sqlite"));
  db.exec("PRAGMA user_version=1");
  db.close();
  const upgraded = await openStorage({ dir });
  assert.deepEqual(upgraded.health, { removed: 0, missing: 0 });
  assert.equal((await upgraded.since(2))[0].frame, frame(inlineLimit + 1));
  await upgraded.close();
  const after = new DatabaseSync(join(dir, "events.sqlite"));
  assert.equal(after.prepare("PRAGMA user_version").get().user_version, 3);
  after.close();
});

test("a database from a newer server is refused", async (t) => {
  const dir = temp(t);
  const db = new DatabaseSync(join(dir, "events.sqlite"));
  db.exec("PRAGMA user_version=99");
  db.close();
  await assert.rejects(openStorage({ dir }), /newer than this server/);
});

test("backups are consistent copies and old ones are pruned", async (t) => {
  const dir = temp(t);
  const s = await openStorage({ dir });
  await s.append(id(), frame(30));
  const backups = join(dir, "backups");
  for (let day = 1; day <= 4; day++)
    backupNow(s, backups, 2, new Date(Date.UTC(2026, 0, day)));
  const kept = readdirSync(backups).sort();
  assert.deepEqual(kept, [
    "events-20260103T000000Z.sqlite",
    "events-20260104T000000Z.sqlite",
  ]);
  const copy = new DatabaseSync(join(backups, kept[1]), { readOnly: true });
  assert.equal(copy.prepare("SELECT COUNT(*) AS n FROM events").get().n, 1);
  copy.close();
  await s.close();
});

test("network filesystems are refused for the database, union mounts warned", () => {
  const mounts = parseMounts(
    [
      "22 1 0:21 / / rw - overlay overlay rw",
      "40 22 0:40 / /data rw - nfs4 nas:/cobalt-sync rw",
      "41 22 0:41 / /mnt/user rw - fuse.shfs shfs rw",
      "42 22 8:1 / /mnt/cache rw - btrfs /dev/sdb1 rw",
      "43 22 0:43 / /mnt/with\\040space rw - cifs //nas/x rw",
    ].join("\n"),
  );
  const at = (p) => classify(mountOf(p, mounts).type).level;
  assert.equal(at("/data"), "refuse");
  assert.equal(at("/data/sub"), "refuse");
  assert.equal(at("/database"), "ok");
  assert.equal(at("/mnt/user/appdata/cobalt-sync"), "warn");
  assert.equal(at("/mnt/cache/appdata/cobalt-sync"), "ok");
  assert.equal(at("/mnt/with space/x"), "refuse");
});

test("configuration has safe defaults and rejects bad numbers", () => {
  const c = config({});
  assert.equal(c.data, "/data");
  assert.equal(c.blobs, join("/data", "blobs"));
  assert.equal(c.host, "127.0.0.1");
  assert.equal(c.allowNetworkDatabase, false);
  assert.equal(config({ CONTAINER: "1" }).host, "0.0.0.0");
  assert.equal(config({ BLOB_DIR: "/mnt/big" }).blobs, "/mnt/big");
  assert.throws(() => config({ PORT: "99999" }), /PORT/);
  assert.throws(() => config({ BACKUP_KEEP: "-1" }), /BACKUP_KEEP/);
});

test("external services are opt-in, validated, and never logged with secrets", (t) => {
  const dir = temp(t);
  const secretFile = join(dir, "db");
  writeFileSync(secretFile, "postgres://cobalt-sync:hunter2@db:5432/cobalt-sync\n");
  const c = config({
    DATABASE_URL_FILE: secretFile,
    BLOB_URL: "s3://vault-pieces/cobalt-sync",
    S3_ENDPOINT: "http://minio:9000",
    S3_ACCESS_KEY_ID: "key",
    S3_SECRET_ACCESS_KEY: "secret",
  });
  assert.equal(c.databaseUrl, "postgres://cobalt-sync:hunter2@db:5432/cobalt-sync");
  assert.equal(c.s3.region, "us-east-1");
  const text = JSON.stringify(describe(c));
  assert.doesNotMatch(text, /hunter2|secret/);
  assert.match(text, /PostgreSQL postgres:\/\/cobalt-sync:\*\*\*@db:5432/);
  assert.throws(() => config({ DATABASE_URL: "mysql://x" }), /postgres/);
  assert.throws(() => config({ BLOB_URL: "s3://b" }), /S3_ACCESS_KEY_ID/);
  assert.throws(() => config({ BLOB_URL: "https://b" }), /s3:\/\//);
  assert.equal(config({}).databaseUrl, undefined);
});
