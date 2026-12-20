// A year of heavy use on a simulated clock. An in-memory relay keeps the
// ordered feed. Each device runs the real sync engine and on-disk store.
//
//   node test/sim/year.mjs [--days 365] [--edits 150] [--notes 120] [--seed 7] [--out dir]
//
// Devices: Mac and Windows (daily sessions), iPhone (short sessions, cold
// launches, offline spells of up to a week), an iPad that joins mid-year,
// and a Reference device that keeps full history and never compacts. Every
// week all online devices sync and their vaults must match the Reference
// byte for byte. After the year, the iPhone goes offline for 40 days to
// show the one case compaction cannot handle on its own yet.
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  statSync,
  rmSync,
  renameSync,
  existsSync,
  realpathSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { performance } from "node:perf_hooks";
import { randomBytes as noise } from "node:crypto";
import { generateKeyPair, randomBytes } from "../../shared/crypto.mjs";
import { id } from "../../shared/wire.mjs";
import { seal } from "../../shared/box.mjs";
import { digest, SyncLimitError } from "../../shared/files.mjs";
import { read, scan, NodeDisk } from "../../shared/node-disk.mjs";
import { History } from "../../shared/history.mjs";
import { VaultSync } from "../../shared/vault.mjs";
import { AdapterStore } from "../../plugin/adapter-store.ts";
import { diskAdapter } from "../disk-adapter.mjs";

const arg = (name, fallback) => {
  const i = process.argv.indexOf("--" + name);
  return i < 0 ? fallback : process.argv[i + 1];
};
const DAYS = Number(arg("days", 365));
const EDITS = Number(arg("edits", 150));
const SEED = Number(arg("seed", 7));
const NOTES = Number(arg("notes", 120));
const JOIN = Number(arg("join", 180));
const OUT = arg("out", mkdtempSync(join(tmpdir(), "cobalt-year-")));
mkdirSync(OUT, { recursive: true });
const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cobalt-year-run-")));

// Simulated clock. Everything the engine stamps uses Date.now().
let clock = Date.parse("2027-01-04T07:00:00Z");
Date.now = () => Math.round(clock);
const minutes = (n) => (clock += Math.round(n * 60000));
const dayStart = (d) => Date.parse("2027-01-04T00:00:00Z") + d * 86400000;

// Reproducible randomness.
let state = SEED >>> 0;
const rand = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (list) => list[Math.floor(rand() * list.length)];
// Most edits go to a few hot notes.
const hot = (list) => list[Math.floor(list.length * Math.pow(rand(), 3))];
const words =
  "plan meeting draft idea follow up review budget design client launch notes summary research call todo friday quarter".split(
    " ",
  );
const sentence = () =>
  Array.from({ length: 4 + Math.floor(rand() * 10) }, () => pick(words)).join(
    " ",
  );

// One vault, five devices.
const space = id(),
  secret = randomBytes(32).toString("base64"),
  keys = {},
  people = {};
const names = ["Mac", "Windows", "iPhone", "iPad", "Reference"];
const confs = names.map((name) => {
  const device = id(),
    pair = generateKeyPair();
  keys[device] = pair.publicKey;
  people[device] = { name, tone: "iris" };
  return { space, device, keys, people, secret, privateKey: pair.privateKey };
});

const relay = { frames: [], bytes: 0 };
let retries = 0;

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
  let bytes = 0,
    count = 0;
  if (!existsSync(dir)) return { bytes, count };
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const sub = walk(path);
      bytes += sub.bytes;
      count += sub.count;
    } else {
      bytes += statSync(path).size;
      count++;
    }
  }
  return { bytes, count };
}

class Device {
  constructor(index, { compact = true } = {}) {
    this.name = names[index];
    this.conf = confs[index];
    this.home = join(root, this.name);
    this.dir = join(this.home, "Vault");
    mkdirSync(this.dir, { recursive: true });
    this.compactOn = compact;
    this.outbox = [];
    this.cursor = 0;
    this.online = true;
    this.held = "";
    this.loads = [];
    this.compactions = 0;
    this.peak = 0;
  }
  sample() {
    this.peak = Math.max(this.peak, this.store?.bytes ?? 0);
  }
  async start() {
    // One store per folder: let the last session's background work finish.
    if (this.files) {
      await this.history.indexing.catch(() => {});
      await this.store.checkpoint();
    }
    const began = performance.now();
    this.store = await AdapterStore.load(diskAdapter(this.home), "state");
    this.history = await History.load(this.conf, this.store);
    this.files = new VaultSync(
      this.conf,
      this.store,
      new StatDisk(this.dir),
      (payload) => {
        const frame = seal(this.conf, "change", payload);
        this.outbox.push(frame);
        return frame;
      },
      this.history,
    );
    const load = performance.now() - began;
    this.loads.push(load);
    return load;
  }
  // Exchange with the relay, as the channel does.
  async connect() {
    if (!this.online || this.held) return;
    for (const frame of this.outbox) {
      relay.frames.push(frame);
      relay.bytes += JSON.stringify(frame).length;
    }
    this.outbox = [];
    // As the channel does: one server page of 64 at a time, letting local
    // writes and indexing settle before the next page.
    while (this.cursor < relay.frames.length) {
      for (const frame of relay.frames.slice(this.cursor, this.cursor + 64)) {
        try {
          this.files.accept(frame);
        } catch (error) {
          if (!(error instanceof SyncLimitError)) throw error;
          this.held = error.message;
          return;
        }
        this.cursor++;
      }
      await this.store.checkpoint();
      await this.history.indexing?.catch(() => {});
    }
    await this.sync();
    this.sample();
  }
  // As the plugin does: a sync that reached history still loading from
  // disk is retried once it has loaded. Moves are applied before that.
  async sync(options = {}) {
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.files.sync(options);
      } catch (error) {
        if (attempt > 20 || !/not loaded/.test(String(error?.message)))
          throw error;
        retries++;
        await new Promise((r) => setTimeout(r, 20));
        options = { ...options, moves: [] };
      }
    }
  }
  async edit(path, text) {
    mkdirSync(dirname(join(this.dir, path)), { recursive: true });
    writeFileSync(join(this.dir, path), text);
    await this.sync({ paths: [path] });
    await this.connect();
    this.sample();
  }
  async remove(path) {
    rmSync(join(this.dir, path), { force: true });
    await this.sync({ all: true });
    // A single deletion is published at once. A group asks first.
    for (const path of [...this.files.missing]) {
      const row = this.files.disk.get(path);
      if (row) await this.files.confirmDelete(path, row.body);
    }
    await this.connect();
  }
  async rename(from, to) {
    mkdirSync(dirname(join(this.dir, to)), { recursive: true });
    renameSync(join(this.dir, from), join(this.dir, to));
    await this.sync({ moves: [[from, to]] });
    await this.connect();
  }
  // At the end of a session, as the plugin does when idle and current.
  async idle() {
    await this.connect();
    await this.sync({ all: true });
    await this.connect();
    await this.store.checkpoint();
  }
  notes() {
    return scan(this.dir).filter((p) => p.endsWith(".md"));
  }
  vault() {
    return Object.fromEntries(
      scan(this.dir)
        .sort()
        .map((p) => [p, digest(read(this.dir, p))]),
    );
  }
  stats() {
    const state = walk(join(this.home, "state"));
    return {
      stateMB: +(state.bytes / 1048576).toFixed(2),
      stateFiles: state.count,
      revisions: this.history.revisions.size,
      memoryMB: +((this.store.bytes ?? 0) / 1048576).toFixed(2),
      peakMB: +(this.peak / 1048576).toFixed(2),
      compactions: this.compactions,
      loadMs: Math.round(this.loads.at(-1) ?? 0),
    };
  }
}

const [mac, win, phone, ipad, ref] = [0, 1, 2, 3, 4].map(
  (i) => new Device(i, { compact: i !== 4 }),
);
const active = [mac, win, phone, ref];
for (const d of active) await d.start();

// Starting vault: 120 notes in folders, a few attachments.
const folders = ["Projects", "Meetings", "Journal", "Areas/Home", "Areas/Work"];
for (let i = 0; i < NOTES; i++)
  await mac.edit(
    pick(folders) + "/Note " + i + ".md",
    "# Note " + i + "\n\n" + sentence() + "\n",
  );
for (let i = 0; i < 4; i++)
  await mac.edit(
    "Attachments/Photo " + i + ".jpg",
    noise(200000 + Math.floor(rand() * 600000)),
  );
for (const d of active) await d.idle();

const log = [];
const events = { offlineSpells: 0, conflicts: 0, renames: 0, deletes: 0 };
let created = NOTES,
  attachments = 4;

function change(text) {
  const lines = text.split("\n");
  const r = rand();
  if (r < 0.55 || lines.length < 4) lines.push(sentence());
  else if (r < 0.85) lines[1 + Math.floor(rand() * (lines.length - 1))] = sentence();
  else lines.splice(1 + Math.floor(rand() * (lines.length - 1)), 1);
  // Keep notes to a realistic size.
  while (lines.join("\n").length > 24000) lines.splice(2, 1);
  return lines.join("\n");
}
async function session(device, edits) {
  clock = Math.max(clock, device.next ?? clock);
  // Phones cold-launch every session. Desktops once a day.
  if (device === phone || device.launched !== Math.floor(clock / 86400000)) {
    device.launched = Math.floor(clock / 86400000);
    await device.start();
  }
  await device.connect();
  for (let i = 0; i < edits; i++) {
    minutes(1 + rand() * 6);
    const notes = device.notes();
    const path = hot(notes);
    const now = read(device.dir, path)?.toString() ?? "";
    await device.edit(path, change(now));
  }
  await device.idle();
}

const started = performance.now();
for (let day = 0; day < DAYS; day++) {
  const weekday = new Date(dayStart(day)).getUTCDay();
  const work = weekday > 0 && weekday < 6;
  const total = Math.round(EDITS * (work ? 1 : 0.5) * (0.6 + rand() * 0.8));
  // iPhone offline spells of 1 to 6 days.
  if (phone.online && rand() < 0.04) {
    phone.online = false;
    phone.backOn = day + 1 + Math.floor(rand() * 6);
    events.offlineSpells++;
  }
  if (!phone.online && day >= phone.backOn) phone.online = true;
  if (day === JOIN) {
    // A new device joins and downloads the whole feed (no snapshots yet).
    clock = dayStart(day) + 7 * 3600000;
    const began = performance.now();
    await ipad.start();
    await ipad.connect();
    await ipad.idle();
    events.ipadJoinMs = Math.round(performance.now() - began);
    events.ipadJoinFrames = relay.frames.length;
    active.push(ipad);
  }
  clock = dayStart(day) + (8 + rand()) * 3600000;
  if (work) await session(mac, Math.round(total * 0.5));
  // Phone: a few short sessions through the day, sometimes offline.
  for (let s = 0; s < 3; s++) {
    clock = dayStart(day) + (9 + s * 4 + rand() * 3) * 3600000;
    await session(phone, Math.round(total * 0.07));
  }
  if (active.includes(ipad) && rand() < 0.3) {
    clock = dayStart(day) + (13 + rand() * 3) * 3600000;
    await session(ipad, Math.round(total * 0.1));
  }
  clock = dayStart(day) + (19 + rand()) * 3600000;
  await session(win, Math.round(total * (work ? 0.3 : 0.7)));

  // New notes, attachments, renames and deletes.
  const actor = () => pick(active.filter((d) => d.online && !d.held));
  for (let i = 0; i < 3; i++) {
    minutes(3);
    const d = actor();
    await d.edit(pick(folders) + "/Note " + created++ + ".md", "# New\n\n" + sentence());
  }
  if (day % 7 === 2) {
    const d = actor();
    await d.edit(
      "Attachments/Photo " + attachments++ + ".jpg",
      noise(100000 + Math.floor(rand() * 1400000)),
    );
  }
  if (day % 7 === 4) {
    const d = actor();
    const from = pick(d.notes());
    await d.rename(from, from.replace(/\.md$/, " renamed.md"));
    events.renames++;
  }
  if (day % 7 === 5) {
    const d = actor();
    await d.remove(pick(d.notes()));
    events.deletes++;
  }
  // Concurrent edits to one note while the phone is offline.
  if (!phone.online && rand() < 0.5) {
    const shared = pick(mac.notes().filter((p) => existsSync(join(phone.dir, p))));
    await mac.edit(shared, change(read(mac.dir, shared).toString()));
    await phone.edit(shared, change(read(phone.dir, shared).toString()));
    events.conflicts++;
  }

  // Weekly check: everyone online syncs, then all vaults must match.
  if (day % 7 === 6 || day === DAYS - 1) {
    clock = dayStart(day) + 23 * 3600000;
    for (let round = 0; round < 3; round++)
      for (const d of active) await d.idle();
    const expected = JSON.stringify(ref.vault());
    const mismatched = active
      .filter((d) => d !== ref && d.online && !d.held)
      .filter((d) => JSON.stringify(d.vault()) !== expected)
      .map((d) => d.name);
    for (const name of mismatched) {
      const d = active.find((x) => x.name === name),
        want = ref.vault(),
        got = d.vault();
      const paths = [...new Set([...Object.keys(want), ...Object.keys(got)])].filter(
        (p) => want[p] !== got[p],
      );
      console.log(
        name,
        paths.length,
        "differ;",
        "held:",
        JSON.stringify([...d.files.held].map((p) => [p, d.files.problems?.get?.(p)])),
        "pending:",
        d.files.pending,
        "first:",
        paths.slice(0, 5).join(", "),
      );
    }
    await ref.start();
    const row = {
      day: day + 1,
      date: new Date(clock).toISOString().slice(0, 10),
      relayFrames: relay.frames.length,
      relayMB: +(relay.bytes / 1048576).toFixed(1),
      files: Object.keys(ref.vault()).length,
      mismatched,
      retries,
      held: active.filter((d) => d.held).map((d) => d.name),
      devices: Object.fromEntries(active.map((d) => [d.name, d.stats()])),
      elapsedMin: +((performance.now() - started) / 60000).toFixed(1),
    };
    log.push(row);
    writeFileSync(join(OUT, "weeks.json"), JSON.stringify(log, null, 1));
    const m = row.devices.Mac,
      p = row.devices.iPhone,
      r = row.devices.Reference;
    console.log(
      `${row.date} day ${row.day}: ${row.relayFrames} frames, ${row.files} files | ` +
        `Mac ${m.stateMB} MB ${m.revisions} rev load ${m.loadMs} ms peak ${m.peakMB} MB | ` +
        `iPhone ${p.stateMB} MB load ${p.loadMs} ms peak ${p.peakMB} MB | ` +
        `Reference ${r.stateMB} MB ${r.revisions} rev load ${r.loadMs} ms peak ${r.peakMB} MB` +
        (mismatched.length ? " | MISMATCH " + mismatched : "") +
        (row.held.length ? " | HELD " + row.held : "") +
        ` | ${row.elapsedMin} min`,
    );
    if (mismatched.length) process.exitCode = 1;
  }
}

// Epilogue: the iPhone is offline for 40 days and edits a note.
const epilogue = {};
{
  phone.online = false;
  const path = pick(phone.notes().filter((p) => existsSync(join(mac.dir, p))));
  clock += 3600000;
  await phone.edit(path, change(read(phone.dir, path).toString()));
  for (let day = 0; day < 40; day++) {
    clock += 86400000;
    await mac.edit(path, change(read(mac.dir, path).toString()));
    await mac.idle();
    await win.idle();
  }
  phone.online = true;
  await phone.idle();
  await mac.idle();
  epilogue.macHeld = mac.held;
  epilogue.windowsHeld = win.held;
}
writeFileSync(
  join(OUT, "summary.json"),
  JSON.stringify({ days: DAYS, edits: EDITS, seed: SEED, events, epilogue }, null, 1),
);
console.log(JSON.stringify({ events, epilogue }, null, 1));
console.log("Results in " + OUT);
rmSync(root, { recursive: true, force: true });
