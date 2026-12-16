import assert from "node:assert/strict";
import {
  mkdtempSync,
  realpathSync,
  mkdirSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { clients } from "../scripts/fixtures.mjs";
import { seal } from "../shared/box.mjs";
import { digest } from "../shared/files.mjs";
import { read, scan, NodeDisk } from "../shared/node-disk.mjs";
import { NodeStore } from "../shared/node-store.mjs";
import { VaultSync } from "../shared/vault.mjs";

// Independent filesystem roots, keys, encrypted archives and checkpoints.
// Capture the sealed feed so tests can deliver causal branches in any order.
export function lab(t, engines = []) {
  const root = realpathSync.native(
    mkdtempSync(join(tmpdir(), "cobalt-sync-check-")),
  );
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const serverFrames = [];
  const devices = clients(3).devices.map((d, i) => {
    const home = join(root, "client-" + i);
    const dir = join(home, "Vault");
    mkdirSync(dir, { recursive: true });
    const conf = { ...d, root: dir };
    const start = () =>
      new (engines[i] ?? VaultSync)(conf, new NodeStore(home), new NodeDisk(dir), (p) => {
        const f = seal(conf, "change", p);
        serverFrames.push(f);
        return f;
      });
    return {
      conf,
      home,
      dir,
      start,
      files: start(),
      put(path, data) {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), data);
      },
      get(path) {
        return read(dir, path)?.toString();
      },
      async pull() {
        for (const f of serverFrames) this.files.accept(f);
        await this.files.sync();
      },
      async push(...paths) {
        await this.files.sync({ paths, all: !paths.length });
      },
    };
  });
  return { devices, serverFrames };
}

// Rejoin, replay, restart from disk, and scan for echoes. A shared bad
// projection would pass equality alone, so each case also supplies an oracle.
export async function settle({ devices, serverFrames }) {
  const count = serverFrames.length;
  let expected;
  for (const x of devices) {
    await x.pull();
    const snapshot = () =>
      scan(x.dir)
        .sort()
        .map((path) => [path, digest(read(x.dir, path))]);
    expected ??= snapshot();
    assert.deepEqual(snapshot(), expected, "replicas diverged");
    x.files = x.start();
    await x.pull();
    await x.push();
    await x.pull();
    assert.deepEqual(snapshot(), expected, "cold restart changed disk");
    assert.deepEqual([...x.files.missing], []);
    assert.deepEqual([...x.files.held], []);
    assert.equal(x.files.history.count, count, "incomplete archive");
    assert.equal(serverFrames.length, count, "replay or rescan emitted a write");
    assert.equal(x.files.pending, false);
  }
}

// Compare an independent multiset of original hashes, including repeated
// identical saves by separate devices. Read every revision after a cold boot.
export function originals(x, file, expected) {
  const actual = [...x.files.history.revisions.values()]
    .filter((r) => r.file === file && r.hash)
    .map((r) => digest(x.files.history.bytes(r.id)))
    .sort();
  assert.deepEqual(
    actual,
    expected.map((v) => digest(Buffer.from(v))).sort(),
    "missing, duplicate or damaged original",
  );
}
