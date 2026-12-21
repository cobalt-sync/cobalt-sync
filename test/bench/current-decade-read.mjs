// Run the actual snapshot receiver from a previously checked inventory. Every
// body comes from SQLite. The vault is in memory, the encrypted journal on disk.
import assert from "node:assert/strict";
import { pipeline } from "node:stream/promises";
import { build } from "esbuild";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  mkdtempSync,
  rmSync,
  cpSync,
  writeFileSync,
  createWriteStream,
} from "node:fs";
import {
  mkdir,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { openCurrent } from "../lab-store.mjs";
import { currentReplica } from "../../shared/current-replica.mjs";
import { packPage } from "../../shared/current-pages.mjs";
import { stamp, hash, commitment } from "../../shared/current-wire.mjs";
import { fixture } from "./current-fixture.mjs";

const elapsed = (start) => Math.round((performance.now() - start) * 100) / 100;
export async function measure(home, { owner, client, snapshot, report }) {
  const { count, year } = report;
  const tmp = mkdtempSync(join(home, "read-"));
  const module = join(tmp, "store.mjs");
  await build({
    entryPoints: ["plugin/adapter-store.ts"],
    platform: "node",
    format: "esm",
    outfile: module,
    bundle: true,
  });
  const { AdapterStore } = await import(pathToFileURL(module));
  const db = openCurrent(join(home, count + ".sqlite"), {
    space: owner.space,
    keys: owner.keys,
  });
  const actual = new Set(snapshot.rows.map((row) => row[2]));
  assert.equal(actual.size, count);
  const root = commitment(snapshot);
  const diskFiles = new Map(),
    seen = new Set();
  let objects = 0,
    bytesRead = 0,
    records = 0,
    comparisons = 0,
    scans = 0,
    confirms = 0,
    downloads = 0;
  const remote = {
    snapshot(challenge, known) {
      const proof = stamp(owner, "author", [challenge, root]);
      if (known === root) {
        confirms++;
        return { proof, unchanged: true };
      }
      downloads++;
      return { proof, snapshot };
    },
    release() {},
    read(items) {
      const page = packPage((kind, key) => {
        assert.equal(kind, "body");
        assert.ok(actual.has(key));
        return db.read(kind, key);
      }, items);
      let i = 0;
      for (
        let offset = 0;
        offset < page.length;
        offset += 4 + page.readUInt32BE(offset)
      ) {
        const key = items[i++][1];
        assert.ok(!seen.has(key));
        seen.add(key);
        objects++;
      }
      return page;
    },
  };
  const adapter = {
    async list(key) {
      const entries = await readdir(join(tmp, key), { withFileTypes: true });
      const path = (e) => key + "/" + e.name;
      return {
        files: entries.filter((e) => e.isFile()).map(path),
        folders: entries.filter((e) => e.isDirectory()).map(path),
      };
    },
    async exists(key) {
      try {
        await stat(join(tmp, key));
        return true;
      } catch (e) {
        if (e.code === "ENOENT") return false;
        throw e;
      }
    },
    async stat(key) {
      return { type: "file", size: (await stat(join(tmp, key))).size };
    },
    async read(key) {
      const s = await readFile(join(tmp, key), "utf8");
      records++;
      bytesRead += Buffer.byteLength(s);
      return s;
    },
    mkdir: (key) => mkdir(join(tmp, key), { recursive: true }),
    write: (key, s) => writeFile(join(tmp, key), s),
    remove: (key) => rm(join(tmp, key)),
    rename: (a, b) => rename(join(tmp, a), join(tmp, b)),
  };
  const disk = {
    async matches(path, digest) {
      comparisons++;
      return hash(diskFiles.get(path)) === digest;
    },
    async scan() {
      scans++;
      return [...diskFiles.keys()];
    },
    async read(path) {
      return diskFiles.get(path);
    },
    async replace(path, expected, data, guard) {
      guard();
      assert.equal(expected, undefined);
      assert.ok(!diskFiles.has(path));
      diskFiles.set(path, Buffer.from(data));
    },
  };
  const open = async () =>
    currentReplica(client, {
      store: await AdapterStore.load(adapter, "projection"),
      remote,
      disk,
    });
  try {
    global.gc?.();
    const start = performance.now();
    const result = await (await open()).sync();
    const joinMs = elapsed(start);
    assert.equal(result.writes, count);
    assert.equal(result.review.length, 0);
    assert.equal(objects, count);
    assert.equal(diskFiles.size, count);
    const note = fixture(0, report.day * 2);
    assert.equal(diskFiles.get(note.path).toString(), note.text);
    assert.equal(diskFiles.get("Attachments/36.pdf").length, 12 * 2 ** 20);
    assert.equal(
      [...diskFiles.values()].reduce((total, b) => total + b.length, 0),
      report.raw,
    );
    global.gc?.();
    const samples = [];
    let last;
    for (let i = 0; i < 9; i++) {
      records = bytesRead = comparisons = scans = 0;
      const before = performance.now();
      last = await open();
      const first = await last.start(new Set([note.path]));
      samples.push(elapsed(before));
      assert.ok(
        first.checking &&
          !first.writes &&
          !first.published &&
          !first.review.length,
      );
      assert.equal(first.files, count);
      assert.equal(comparisons, 1);
      assert.equal(scans, 0);
      assert.equal(records, 2);
      assert.equal(downloads, 1);
    }
    const stageVault = process.argv.includes("--stage-vault");
    const stageYear = process.argv.includes("--fresh-only") ? 0 : 10;
    if (
      year === stageYear &&
      (stageVault || process.argv.includes("--stage"))
    ) {
      const staged = join(home, "payload", "stage" + count);
      // Only retain a single fixture mode for this generated size.
      for (const name of ["vault.bin", "sizes.json", "active.md"])
        rmSync(join(staged, name), { force: true });
      cpSync(join(tmp, "projection"), join(staged, "projection"), {
        recursive: true,
      });
      if (stageVault) {
        // Send one sequential file to Xcode. The iOS test unpacks it into
        // individual files in the disposable container before any timings.
        await pipeline(
          diskFiles.values(),
          createWriteStream(join(staged, "vault.bin"), { mode: 0o600 }),
        );
        writeFileSync(
          join(staged, "sizes.json"),
          JSON.stringify(
            [...diskFiles].map(([path, bytes]) => ({
              path,
              size: bytes.length,
            })),
          ),
        );
      } else writeFileSync(join(staged, "active.md"), note.text);
      writeFileSync(
        join(staged, "fixture.json"),
        JSON.stringify({
          count,
          root,
          client,
          owner,
          path: note.path,
          stageVault,
        }),
        { mode: 0o600 },
      );
    }
    const startBytes = bytesRead,
      startRecords = records;
    const audit = performance.now();
    const done = await last.audit();
    const auditMs = elapsed(audit);
    assert.equal(done.checking, false);
    assert.equal(done.published, 0);
    assert.equal(done.review.length, 0);
    assert.equal(scans, 1);
    assert.equal(comparisons, count + 1);
    assert.equal(downloads, 1);
    assert.equal(objects, count);
    return {
      ...report,
      joinMs,
      startMs: samples,
      medianMs: [...samples].sort((a, b) => a - b)[4],
      startRecords,
      startBytes,
      comparedOnStart: 1,
      auditMs,
      audited: comparisons - 1,
      objects,
      downloads,
      confirms,
    };
  } finally {
    db.close();
    rmSync(tmp, { recursive: true, force: true });
  }
}
