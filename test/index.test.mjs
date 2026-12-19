// The saved history index must restore exactly what a full check of every
// frame builds, and must never be trusted over the frames themselves.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  statSync,
  utimesSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { diskAdapter } from "./disk-adapter.mjs";
import { lab } from "./replicas.mjs";
import { AdapterStore } from "../plugin/adapter-store.ts";
import { digest } from "../shared/files.mjs";
import { History } from "../shared/history.mjs";

const picture = Buffer.alloc(300 * 1024, 7);

// Two devices write notes, edits, moves, removals and attachments.
async function busy(t, rounds = 150) {
  const {
    devices: [a, b, c],
    serverFrames,
  } = lab(t);
  a.put("Notes/Plan.md", "# Plan\n\nstart\n");
  a.put("Notes/Long.md", "line\n".repeat(4000));
  a.put("Files/Picture.png", picture);
  await a.push();
  await b.pull();
  const more = async (rounds, from = 0) => {
    for (let i = from; i < from + rounds; i++) {
      const x = i % 3 ? a : b;
      await x.pull();
      x.put(
        "Notes/Plan.md",
        "# Plan\n\nstart\n" + "edit " + i + "\n".repeat(1 + (i % 4)),
      );
      if (i % 25 === 0) x.put("Notes/Extra " + i + ".md", "extra " + i);
      if (i % 40 === 7) x.put("Files/Picture.png", Buffer.alloc(300 * 1024, i));
      await x.push();
      if (i === 60) {
        rmSync(join(a.dir, "Notes/Extra 0.md"), { force: true });
        await a.files.sync({ all: true });
      }
    }
  };
  await more(rounds);
  return { conf: c.conf, frames: serverFrames, more: (n) => more(n, 1000) };
}
async function open(dir, conf) {
  const adapter = diskAdapter(dir);
  const store = await AdapterStore.load(adapter, "state");
  const startup = adapter.reads.length;
  const history = await History.load(conf, store);
  const reads = adapter.reads.slice(startup);
  // Frames covered by the index at startup, before it is saved again.
  const start = history.indexed;
  await history.indexing.catch(() => {});
  await store.checkpoint();
  return { adapter, store, history, reads, start };
}
const indexFiles = (dir) => readdirSync(join(dir, "state", "index"));
function dropIndex(dir) {
  rmSync(join(dir, "state", "index"), { recursive: true, force: true });
}
function picture_(history) {
  return JSON.stringify({
    count: history.count,
    seen: [...history.seen],
    revisions: [...history.revisions.values()],
    files: [...history.files].map(([k, v]) => [k, [...v.names], [...v.bodies]]),
    pieces: [...history.pieces],
    profiles: [...history.profiles],
    seeded: history.seeded,
  });
}
async function contents(history) {
  const out = [];
  for (const rev of history.revisions.values()) {
    if (rev.size === undefined) continue;
    const bytes = await history.loadBytes(rev.id);
    assert.equal(digest(bytes), rev.hash);
    out.push(rev.id);
  }
  return out;
}
async function receive(t, conf, frames) {
  const dir = mkdtempSync(join(tmpdir(), "cobalt-index-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = await open(dir, conf);
  for (const frame of frames) first.history.add(frame);
  await first.history.indexing;
  await first.store.checkpoint();
  return dir;
}

test("a restart from the saved index equals a full check of every frame", async (t) => {
  const { conf, frames, more } = await busy(t, 300);
  assert(frames.length > 280, "enough frames for two index batches");
  const dir = await receive(t, conf, frames);
  // Frames are indexed as they arrive.
  assert.equal(indexFiles(dir).length, 2);
  dropIndex(dir);

  const full = await open(dir, conf);
  assert.equal(full.start, 0);
  const expected = picture_(full.history);
  const ids = await contents(full.history);
  // The checked frames are indexed again right after startup.
  assert.equal(full.history.indexed, 256);
  assert.equal(indexFiles(dir).length, 2);

  const fast = await open(dir, conf);
  assert.equal(fast.start, 256);
  assert.equal(picture_(fast.history), expected);
  // Startup reads the index and the frames after it, not indexed frames.
  const history = fast.reads.filter((p) =>
    /^state\/(history|pieces)\//.test(p),
  );
  assert.equal(history.length, frames.length - 256);
  assert(history.every((p) => Number(p.slice(-17, -5)) > 256));
  assert.deepEqual(await contents(fast.history), ids);
  await contents(fast.history);

  // Frames that arrive later are checked in full, then join the index.
  const before = frames.length;
  await more(140);
  for (const frame of frames.slice(before)) fast.history.add(frame);
  await fast.store.checkpoint();
  const live = picture_(fast.history);
  await fast.history.saveIndex();
  await fast.store.checkpoint();
  const again = await open(dir, conf);
  assert(again.start >= 384);
  assert.equal(picture_(again.history), live);
  await contents(again.history);

  // Damage to a later batch keeps the batches before it.
  const names = indexFiles(dir).sort();
  const last = join(dir, "state", "index", names.at(-1));
  writeFileSync(last, "{");
  const partial = await open(dir, conf);
  assert.equal(partial.start, Number(names.at(-2).slice(0, 12)));
  assert.equal(picture_(partial.history), live);
  await contents(partial.history);
});

test("a damaged index is discarded and every frame is checked instead", async (t) => {
  const { conf, frames } = await busy(t, 140);
  const dir = await receive(t, conf, frames);
  dropIndex(dir);
  const full = await open(dir, conf);
  const expected = picture_(full.history);
  const [name] = indexFiles(dir);
  const path = join(dir, "state", "index", name);
  const frame = JSON.parse(readFileSync(path, "utf8"));
  frame.box =
    frame.box.slice(0, 40) +
    (frame.box[40] === "A" ? "B" : "A") +
    frame.box.slice(41);
  writeFileSync(path, JSON.stringify(frame));
  const next = await open(dir, conf);
  assert.equal(next.start, 0);
  assert.equal(picture_(next.history), expected);
  await contents(next.history);
  // The index is written again from the checked frames.
  assert.equal((await open(dir, conf)).start, 128);
});

test("an index from another format version is rebuilt without signature checks", async (t) => {
  const { conf, frames } = await busy(t, 140);
  const dir = await receive(t, conf, frames);
  const { sealLocal, openLocal } = await import("../shared/local.mjs");
  const [name] = indexFiles(dir);
  const path = join(dir, "state", "index", name);
  const record = openLocal(conf, "index/" + name, readFileSync(path, "utf8"));
  record.v = 0;
  writeFileSync(path, sealLocal(conf, "index/" + name, record));
  let trusted = 0,
    checked = 0;
  const add = History.prototype.add;
  History.prototype.add = function (frame, replay, ok) {
    if (replay) ok ? trusted++ : checked++;
    return add.call(this, frame, replay, ok);
  };
  t.after(() => (History.prototype.add = add));
  const next = await open(dir, conf);
  History.prototype.add = add;
  assert.equal(next.start, 0);
  // Every hot frame of the old batch is decrypted only.
  assert(trusted > 100, String(trusted));
  assert(checked < frames.length - 120, String(checked));
  await contents(next.history);
  assert.equal((await open(dir, conf)).start, 128);
});

test("a history frame changed on disk is not accepted through the index", async (t) => {
  const { conf, frames } = await busy(t, 140);
  const dir = await receive(t, conf, frames);
  // Swap an indexed frame for another validly signed frame.
  const a = join(dir, "state", "history", "000000000010.json"),
    b = join(dir, "state", "history", "000000000011.json");
  writeFileSync(a, readFileSync(b));
  const next = await open(dir, conf);
  await assert.rejects(
    next.history.hydrate(["history/000000000010.json"]),
    /changed on disk/,
  );
  await assert.rejects(contents(next.history));
});

test("a saved note state replaces replaying the note's whole history", async (t) => {
  const { conf, frames, more } = await busy(t, 160);
  const dir = await receive(t, conf, frames);
  const first = await open(dir, conf);
  const plan = [...first.history.revisions.values()].find(
    (r) => r.path === "Notes/Plan.md",
  ).file;
  const row = (history) => {
    const [body, ...others] = [...history.files.get(plan).bodies];
    return { file: plan, path: "Notes/Plan.md", body, others };
  };
  assert.deepEqual(first.history.saved(row(first.history)), []);
  assert(!first.history.ready(row(first.history)));
  await first.history.warm(row(first.history));
  assert(first.history.ready(row(first.history)));
  const built = first.history.note(row(first.history));
  await first.store.checkpoint();
  assert.equal(readdirSync(join(dir, "state", "notes")).length, 1);

  const next = await open(dir, conf);
  let replayed = 0;
  const read = next.history.readFrame.bind(next.history);
  next.history.readFrame = (path) => (replayed++, read(path));
  assert.equal(next.history.saved(row(next.history)).length, 1);
  await next.history.warm(row(next.history));
  assert.deepEqual(next.history.saved(row(next.history)), []);
  const restored = next.history.note(row(next.history));
  assert.equal(replayed, 0);
  assert.deepEqual(restored.bytes, built.bytes);
  assert.equal(restored.crlf, built.crlf);
  assert.deepEqual([...restored.effects.keys()], [...built.effects.keys()]);

  // Later edits apply to the restored state and still match their signed
  // hashes, on this device and on one that replays everything.
  const before = frames.length;
  await more(50);
  for (const frame of frames.slice(before)) next.history.add(frame);
  replayed = 0;
  const later = next.history.note(row(next.history));
  assert(replayed > 0 && replayed <= 60);
  await next.store.checkpoint();
  // A device that replays every edit from the start builds the same note.
  const otherDir = await receive(t, conf, frames);
  dropIndex(otherDir);
  const other = await open(otherDir, conf);
  assert.deepEqual(later.bytes, other.history.note(row(other.history)).bytes);
  // The two newest saved states of the note are kept.
  assert(readdirSync(join(dir, "state", "notes")).length <= 2);

  // A damaged saved state is removed and the note is rebuilt from history.
  const [name] = readdirSync(join(dir, "state", "notes"));
  const path = join(dir, "state", "notes", name);
  const frame = JSON.parse(readFileSync(path, "utf8"));
  frame.box =
    frame.box.slice(0, 40) +
    (frame.box[40] === "A" ? "B" : "A") +
    frame.box.slice(41);
  writeFileSync(path, JSON.stringify(frame));
  const last = await open(dir, conf);
  await last.history.warm(row(last.history));
  assert.deepEqual(last.history.note(row(last.history)).bytes, later.bytes);
});

test("a scan reads only files whose size or modified time changed", async (t) => {
  const {
    devices: [a, b],
  } = lab(t);
  // Give the test disk the size and time lookup the plugin's disks have.
  let reads = [];
  const watch = (device) => {
    const io = device.files.io,
      read = io.read.bind(io);
    io.read = (path) => (reads.push(path), read(path));
    io.stat = async (path) => {
      try {
        const info = statSync(join(device.dir, path));
        return { size: info.size, mtime: info.mtimeMs };
      } catch {
        return undefined;
      }
    };
  };
  watch(a);
  for (let i = 0; i < 30; i++) a.put("Notes/N" + i + ".md", "note " + i);
  await a.push();
  // The first scan after a capture confirms each file and remembers it.
  reads = [];
  await a.push();
  assert.equal(reads.length, 30);
  reads = [];
  await a.push();
  assert.deepEqual(reads, []);

  // A changed file is read again, with a new size or only a new time.
  a.put("Notes/N3.md", "note 3 is longer now");
  const same = join(a.dir, "Notes/N4.md");
  writeFileSync(same, "NOTE 4");
  utimesSync(same, new Date(), new Date(Date.now() + 5000));
  reads = [];
  await a.push();
  assert.deepEqual(reads.sort(), ["Notes/N3.md", "Notes/N4.md"]);
  await b.pull();
  assert.equal(b.get("Notes/N3.md"), "note 3 is longer now");
  assert.equal(b.get("Notes/N4.md"), "NOTE 4");

  // The memory survives a restart.
  await a.push();
  a.files = a.start();
  watch(a);
  reads = [];
  await a.push();
  assert.deepEqual(reads, []);

  // A file this device rewrote for a remote change is read once more.
  b.put("Notes/N5.md", "changed elsewhere");
  await b.push("Notes/N5.md");
  await a.pull();
  assert.equal(a.get("Notes/N5.md"), "changed elsewhere");
  reads = [];
  await a.push();
  assert.deepEqual(reads, ["Notes/N5.md"]);
  reads = [];
  await a.push();
  assert.deepEqual(reads, []);

  // A deleted file is still noticed.
  rmSync(join(a.dir, "Notes/N6.md"));
  await a.push();
  assert.deepEqual([...a.files.missing], ["Notes/N6.md"]);
});

test("a read that reaches a frame not loaded yet loads it for the retry", async (t) => {
  const { conf, frames } = await busy(t, 140);
  const dir = await receive(t, conf, frames);
  const next = await open(dir, conf);
  // The long note's first body is stored in several hot pieces.
  const rev = [...next.history.revisions.values()].find(
    (r) => r.path === "Notes/Long.md" && !r.patch && r.size > 8192,
  );
  assert(rev && next.history.digests.has(rev.source));
  let bytes,
    tries = 0;
  while (!bytes && tries < 5) {
    tries++;
    try {
      bytes = next.history.bytes(rev.id);
    } catch (error) {
      assert.match(String(error.message), /not loaded/);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  assert(bytes && tries > 1 && tries < 5, String(tries));
  assert.equal(digest(bytes), rev.hash);
});
