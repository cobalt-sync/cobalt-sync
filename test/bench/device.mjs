// Device benchmark: how each operation's cost changes as history grows.
//
//   node --expose-gc test/bench/device.mjs --notes 1000 --steps 2000,10000,40000 --out file.json
//
// One author device writes the vault's history. A measuring device follows it.
// At each step the measuring device is restarted cold and timed on every
// routine operation. A fresh device then joins from the start of the log.
// Runs the real engine and on-disk store. Nothing is mocked except the relay.
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, statSync, existsSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { randomBytes as noise } from "node:crypto";
import { generateKeyPair, randomBytes } from "../../shared/crypto.mjs";
import { id } from "../../shared/wire.mjs";
import { seal } from "../../shared/box.mjs";
import { NodeDisk } from "../../shared/node-disk.mjs";
import { History } from "../../shared/history.mjs";
import { VaultSync } from "../../shared/vault.mjs";
import { AdapterStore } from "../../plugin/adapter-store.ts";
import { diskAdapter } from "../disk-adapter.mjs";

const arg = (name, fallback) => {
  const i = process.argv.indexOf("--" + name);
  return i < 0 ? fallback : process.argv[i + 1];
};
const NOTES = Number(arg("notes", 1000));
const STEPS = String(arg("steps", "2000,10000")).split(",").map(Number);
const OUT = arg("out", "");
const JOIN = arg("join", "yes") !== "no";
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cobalt-bench-")));

let state = 11;
const rand = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const words = "plan meeting draft idea follow up review budget design client launch notes summary research call todo".split(" ");
const sentence = () => Array.from({ length: 6 + Math.floor(rand() * 8) }, () => words[Math.floor(rand() * words.length)]).join(" ");

const space = id(), secret = randomBytes(32).toString("base64"), keys = {}, people = {};
const confs = ["Author", "Measured", "Joiner"].map((name) => {
  const device = id(), pair = generateKeyPair();
  keys[device] = pair.publicKey;
  people[device] = { name, tone: "iris" };
  return { space, device, keys, people, secret, privateKey: pair.privateKey };
});
const relay = [];

class StatDisk extends NodeDisk {
  async stat(name) {
    try {
      const info = statSync(join(this.root, name));
      return info.isFile() ? { size: info.size, mtime: info.mtimeMs } : undefined;
    } catch {
      return undefined;
    }
  }
}
function walk(dir) {
  let bytes = 0, count = 0;
  if (!existsSync(dir)) return { bytes, count };
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) { const s = walk(p); bytes += s.bytes; count += s.count; }
    else { bytes += statSync(p).size; count++; }
  }
  return { bytes, count };
}
const heap = () => { globalThis.gc?.(); return process.memoryUsage().heapUsed; };
const mb = (n) => +(n / 1048576).toFixed(2);

class Device {
  constructor(index) {
    this.conf = confs[index];
    this.home = join(root, this.conf.people?.[this.conf.device]?.name ?? String(index), String(index));
    this.dir = join(this.home, "Vault");
    mkdirSync(this.dir, { recursive: true });
    this.cursor = 0;
    this.peak = 0;
  }
  async start() {
    if (this.files) {
      await this.history.indexing?.catch(() => {});
      await this.history.cleaning;
      await this.store.checkpoint();
    }
    const adapter = diskAdapter(this.home);
    this.io = { writes: 0, bytes: 0, reads: 0 };
    adapter.reads = { push() {} };
    const io = this.io, write = adapter.write, read = adapter.read;
    adapter.write = (k, t) => { io.writes++; io.bytes += Buffer.byteLength(t); return write(k, t); };
    adapter.read = (k) => { io.reads++; return read.call(adapter, k); };
    const t0 = performance.now();
    this.store = await AdapterStore.load(adapter, "state");
    this.history = await History.load(this.conf, this.store);
    this.files = new VaultSync(this.conf, this.store, new StatDisk(this.dir), (payload) => {
      const frame = seal(this.conf, "change", payload);
      relay.push(frame);
      return frame;
    }, this.history);
    return performance.now() - t0;
  }
  sample() {
    this.peak = Math.max(this.peak, this.store?.bytes ?? 0);
    this.heapPeak = Math.max(this.heapPeak ?? 0, process.memoryUsage().heapUsed);
  }
  async sync(options = {}) {
    for (let attempt = 0; ; attempt++) {
      try { return await this.files.sync(options); }
      catch (error) {
        if (attempt > 50 || !/not loaded/.test(String(error?.message))) throw error;
        await new Promise((r) => setTimeout(r, 10));
        options = { ...options, moves: [] };
      }
    }
  }
  async pull() {
    while (this.cursor < relay.length) {
      this.files.accept(relay[this.cursor++]);
      // One server page at a time: the channel waits for storage to settle.
      if (this.cursor % 64 === 0) { await this.store.settled(); await this.sync(); this.sample(); }
    }
    await this.sync();
    this.sample();
  }
  async edit(path, text) {
    mkdirSync(dirname(join(this.dir, path)), { recursive: true });
    writeFileSync(join(this.dir, path), text);
    await this.sync({ paths: [path] });
    this.cursor = relay.length; // the author's own frames
  }
}

const author = new Device(0), measured = new Device(1);
await author.start();
await measured.start();

// Starting vault.
const folders = ["Projects", "Meetings", "Journal", "Areas/Home", "Areas/Work"];
const paths = [], texts = new Map();
const t0 = performance.now();
for (let i = 0; i < NOTES; i++) {
  const p = folders[i % folders.length] + "/Note " + i + ".md";
  paths.push(p);
  texts.set(p, "# Note " + i + "\n\n" + sentence() + "\n" + sentence() + "\n");
  mkdirSync(dirname(join(author.dir, p)), { recursive: true });
  writeFileSync(join(author.dir, p), texts.get(p));
}
for (let i = 0; i < 4; i++) {
  mkdirSync(join(author.dir, "Attachments"), { recursive: true });
  writeFileSync(join(author.dir, "Attachments", "Photo " + i + ".jpg"), noise(200000 + Math.floor(rand() * 600000)));
}
await author.sync({ all: true });
author.cursor = relay.length;
await measured.pull();
console.error(`seeded ${NOTES} notes in ${Math.round((performance.now() - t0) / 1000)} s, ${relay.length} frames`);

// Edits go mostly to a few hot notes, as in real use.
const hot = () => paths[Math.floor(paths.length * Math.pow(rand(), 3))];
function change(p) {
  const lines = texts.get(p).split("\n");
  if (rand() < 0.6 || lines.length < 6) lines.push(sentence());
  else lines[2 + Math.floor(rand() * (lines.length - 3))] = sentence();
  // Keep hot notes at a realistic size.
  while (lines.length > 400) lines.splice(2, 1);
  const text = lines.join("\n");
  texts.set(p, text);
  return text;
}

async function timed(fn) {
  const t = performance.now();
  await fn();
  return performance.now() - t;
}
const median = (list) => { const s = [...list].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

const results = [];
let made = 0;
for (const step of STEPS) {
  const g0 = performance.now();
  while (relay.length < step) {
    const p = hot();
    await author.edit(p, change(p));
    // The bench disk is synchronous and the author edits far faster than a
    // person. Let its queued storage writes finish, as they do between edits.
    await author.store.settled();
    made++;
    if (made % 200 === 0) { await measured.pull(); }
    if (made % 2000 === 0) console.error(`  ${relay.length} frames, ${Math.round((performance.now() - g0) / 1000)} s`);
  }
  await measured.pull();
  await measured.history.indexing?.catch(() => {});
  await measured.store.checkpoint();

  // 1. Cold start, then the startup check of every file.
  const startMs = await measured.start();
  const readsAtStart = measured.io.reads;
  const scanMs = await timed(() => measured.sync({ all: true }));

  // 2. Local edits on hot notes.
  const editMs = [], editBytes = [], editWrites = [];
  for (let i = 0; i < 20; i++) {
    const p = hot();
    const before = { ...measured.io };
    editMs.push(await timed(async () => {
      writeFileSync(join(measured.dir, p), change(p));
      await measured.sync({ paths: [p] });
    }));
    await measured.store.checkpoint();
    editBytes.push(measured.io.bytes - before.bytes);
    editWrites.push(measured.io.writes - before.writes);
  }
  // The author picks those up so both stay in step.
  author.cursor = Math.min(author.cursor, relay.length);
  await author.pull();
  measured.cursor = relay.length;

  // 3. Incoming changes, one at a time.
  const inMs = [], inBytes = [];
  for (let i = 0; i < 20; i++) {
    const p = hot();
    await author.edit(p, change(p));
    const before = measured.io.bytes;
    inMs.push(await timed(async () => {
      while (measured.cursor < relay.length) measured.files.accept(relay[measured.cursor++]);
      await measured.sync();
    }));
    await measured.store.checkpoint();
    inBytes.push(measured.io.bytes - before);
  }
  const disk = walk(join(measured.home, "state"));
  const row = {
    notes: NOTES,
    frames: relay.length,
    startupMs: Math.round(startMs),
    startupReads: readsAtStart,
    startupCheckMs: Math.round(scanMs),
    editMs: +median(editMs).toFixed(1),
    editKB: +(median(editBytes) / 1024).toFixed(1),
    editWrites: median(editWrites),
    incomingMs: +median(inMs).toFixed(1),
    incomingKB: +(median(inBytes) / 1024).toFixed(1),
    stateMB: mb(disk.bytes),
    stateFiles: disk.count,
    pinnedMB: mb(measured.store.bytes ?? 0),
    heapMB: mb(heap()),
  };

  // 4. A new device joins and replays the whole log.
  if (JOIN) {
    const joiner = new Device(2);
    joiner.home = join(root, "join-" + step);
    joiner.dir = join(joiner.home, "Vault");
    mkdirSync(joiner.dir, { recursive: true });
    await joiner.start();
    const h0 = heap();
    try {
      row.joinMs = Math.round(await timed(() => joiner.pull()));
      row.joinPinnedPeakMB = mb(joiner.peak);
      row.joinHeapPeakMB = mb(Math.max(0, joiner.heapPeak - h0));
      // The new device must end with exactly the author's files.
      await author.pull();
      const { scan, read } = await import("../../shared/node-disk.mjs");
      const { digest } = await import("../../shared/files.mjs");
      const files = (d) => Object.fromEntries(scan(d.dir).map((p) => [p, digest(read(d.dir, p))]));
      const want = files(author), got = files(joiner);
      row.joinMismatch = [...new Set([...Object.keys(want), ...Object.keys(got)])].filter((p) => want[p] !== got[p]).length;
    } catch (error) {
      row.joinError = String(error?.message ?? error).slice(0, 120);
    }
    await joiner.history?.indexing?.catch(() => {});
    await joiner.store?.checkpoint().catch(() => {});
    rmSync(joiner.home, { recursive: true, force: true });
  }
  results.push(row);
  console.log(JSON.stringify(row));
  if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 1));
}
await author.history.indexing?.catch(() => {});
await measured.history.indexing?.catch(() => {});
await author.store.checkpoint();
await measured.store.checkpoint();
rmSync(root, { recursive: true, force: true });
