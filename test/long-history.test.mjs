// A note whose history is larger than the device's memory budget must still
// be rebuilt by a device that joins later, with competing versions too.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { diskAdapter } from "./disk-adapter.mjs";
import { lab } from "./replicas.mjs";
import { AdapterStore } from "../plugin/adapter-store.ts";
import { digest } from "../shared/files.mjs";
import { History } from "../shared/history.mjs";
import { VaultSync } from "../shared/vault.mjs";
import { read, scan, NodeDisk } from "../shared/node-disk.mjs";
import { seal } from "../shared/box.mjs";

const words = "plan call notes idea draft budget review follow".split(" ");
// Each edit changes one line, as typing does.
const lines = Array.from(
  { length: 120 },
  (_, n) => words[n % words.length] + " " + n,
);
const text = (i) => {
  const copy = [...lines];
  for (let k = 0; k <= i; k++)
    copy[(k * 13) % copy.length] = words[k % words.length] + " edit " + k;
  return copy.join("\n") + "\n";
};

test("a joining device rebuilds a long history under a small memory budget", async (t) => {
  const {
    devices: [a, b, c],
    serverFrames,
  } = lab(t);
  a.put("Long.md", text(0));
  await a.push();
  await b.pull();
  for (let i = 1; i <= 300; i++) {
    a.put("Long.md", text(i));
    await a.push();
  }
  // Competing versions of the same note.
  await b.pull();
  a.put("Long.md", text(500) + "from a\n");
  b.put("Long.md", text(500) + "from b\n");
  await a.push();
  await b.push();

  mkdirSync(c.dir, { recursive: true });
  const open = async () => {
    const store = await AdapterStore.load(diskAdapter(c.home), "state");
    const history = await History.load(c.conf, store);
    history.residentBytes = history.holdingBytes = 64 * 1024;
    const files = new VaultSync(
      c.conf,
      store,
      new NodeDisk(c.dir),
      (p) => {
        const f = seal(c.conf, "change", p);
        serverFrames.push(f);
        return f;
      },
      history,
    );
    return { store, history, files };
  };
  // Download everything, then restart: every frame is on disk only.
  let { store, history, files } = await open();
  for (const f of serverFrames) files.accept(f);
  await history.indexing?.catch(() => {});
  await store.checkpoint();
  ({ store, history, files } = await open());
  for (let round = 0; round < 4; round++) await files.sync();
  assert.ok(
    history.residentSize <= 64 * 1024 + 64 * 1024,
    "memory budget kept",
  );
  for (const x of [a, b]) {
    for (const f of serverFrames) x.files.accept(f);
    await x.files.sync();
    await x.files.sync();
  }
  const snapshot = (dir) =>
    scan(dir)
      .sort()
      .map((p) => [p, digest(read(dir, p))]);
  assert.deepEqual([...files.held], []);
  assert.deepEqual(snapshot(c.dir), snapshot(a.dir));
  assert.deepEqual(snapshot(b.dir), snapshot(a.dir));
});
