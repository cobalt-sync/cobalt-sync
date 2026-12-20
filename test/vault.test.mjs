import test from "node:test";
import assert from "node:assert/strict";
import {
  readFileSync,
  writeFileSync,
  renameSync,
  unlinkSync,
  linkSync,
  symlinkSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { lab } from "./replicas.mjs";
import * as Y from "yjs";
import { seal, open } from "../shared/box.mjs";
import { FeedGuard } from "../shared/feed.mjs";
import { NodeStore } from "../shared/node-store.mjs";
import { supported, digest } from "../shared/files.mjs";
import { read, scan } from "../shared/node-disk.mjs";
import { id } from "../shared/wire.mjs";

test("per-file history replays encrypted demo edits, deduplicates echoes and recovers a separate copy", async (t) => {
  const {
    devices: [a, b],
  } = lab(t);
  const author = new Y.Doc();
  Y.applyUpdate(author, Buffer.from(a.conf.seed, "base64"));
  const text = author.getText("body");
  const original = text.toString();
  a.conf.note = "Field notes.md";
  b.conf.note = a.conf.note;
  a.put(a.conf.note, original);
  for (const [i, word] of [
    "Picking up film.",
    " Meet at the dock.",
  ].entries()) {
    let delta;
    author.once("update", (u) => (delta = Buffer.from(u).toString("base64")));
    text.insert(text.length, word);
    const frame = seal(i ? b.conf : a.conf, "change", {
      type: "text",
      note: a.conf.note,
      at: Date.now(),
      update: delta,
    });
    a.files.accept(frame);
    a.files.accept(frame);
    b.files.accept(frame);
  }
  a.files = a.start();
  assert.equal(a.files.history.seeded.length, 2);
  const versions = a.files.history.seedVersions(new Set([-1, 0, 1]));
  assert.equal(versions.get(-1).toString(), original);
  assert.equal(versions.get(1).toString(), text.toString());
  const name = await a.files.saveCopy(a.conf.note, versions.get(0), true);
  assert.equal(name, "Field notes (restored).md");
  assert.equal(a.get(name), original + "Picking up film.");
  assert.equal(readFileSync(join(a.dir, a.conf.note), "utf8"), original);
  await b.pull();
  assert.equal(b.get(name), a.get(name));
  assert(
    !a.files.history.store.read(a.files.history.seeded[0].source).includes(
      "Picking up film.",
    ),
  );
  author.destroy();
});

test("returning devices detect a truncated or reordered server feed", async (t) => {
  const {
    devices: [a, b],
  } = lab(t);
  const checkpoint = () => new FeedGuard(a.conf, new NodeStore(a.home));
  const frames = [a, b, a].map((x, i) => seal(x.conf, "change", { i }));
  const first = checkpoint();
  for (const f of frames) assert(first.advance(f));
  first.commit();
  const next = checkpoint();
  assert(!next.allows(2));
  assert(next.allows(3));
  for (const f of frames) assert(next.advance(f));
  const fork = checkpoint();
  assert(fork.advance(frames[1]));
  assert(fork.advance(frames[0]));
  assert(!fork.advance(frames[2]));
  assert.throws(() => new FeedGuard(b.conf, new NodeStore(a.home)));
});

test("authenticated vault paths exclude hidden, unsafe and linked content", async (t) => {
  const {
    devices: [a, b],
    serverFrames,
  } = lab(t);
  for (const path of [
    "../bad.txt",
    "file.exe",
    "../notes/a.md",
    "/abs.txt",
    "dir//bad.pdf",
    "AUX .txt",
    "test.pdf.",
    "a:b.png",
    "a\\b.txt",
    "file.svg",
    ".obsidian/plugins/x/main.json",
    "dir/.key.md",

    "COM¹.txt",
    "NUL.png",
    "LPT3/test.md",
  ])
    assert.equal(supported(path), false, path);
  assert(supported("Field NOTES.md"));
  a.put(".obsidian/app.json", "never");
  a.put("Travel/Beach 🐚.canvas", "CANVAS");
  a.put("x.pdf", "private");
  linkSync(join(a.dir, "x.pdf"), join(a.dir, "y.pdf"));
  symlinkSync(
    b.dir,
    join(a.dir, "loop"),
    process.platform === "win32" ? "junction" : "dir",
  );
  assert.throws(() => read(a.dir, "loop/other.md"));
  assert.throws(() => read(a.dir, "x.pdf"));
  await a.push();
  await b.pull();
  assert.deepEqual(scan(b.dir), ["Travel/Beach 🐚.canvas"]);
  assert.deepEqual([...a.files.held].sort(), ["x.pdf", "y.pdf"]);
  const p = open(a.conf, serverFrames[0]);
  const rev = id();
  p.ops.push({ ...p.ops[0], file: rev, id: rev, path: "../escape.md" });
  const fresh = lab(t).devices[0];
  assert.throws(() => fresh.files.accept(seal(fresh.conf, "change", p)));
  assert.equal(fresh.files.history.revisions.size, 0);
});

test("a folder rename merges with an offline edit, repeated feed and cold boot", async (t) => {
  const {
    devices: [a, b, c],
    serverFrames,
  } = lab(t);
  a.put("Old/Trip/one.md", "book the ferry");
  a.put("Old/two.base", "two");
  await a.push();
  await b.pull();
  renameSync(join(a.dir, "Old"), join(a.dir, "New"));
  await a.files.sync({ moves: [["Old", "New"]] });
  b.put("Old/Trip/one.md", "book the train");
  await b.push();
  await b.pull();
  await a.pull();
  await c.pull();
  for (const x of [a, b, c]) {
    x.files = x.start();
    await x.pull();
    await x.push();
    assert.equal(x.get("Old/Trip/one.md"), undefined);
    assert.equal(x.get("New/Trip/one.md"), "book the train");
    assert.equal(x.get("New/two.base"), "two");
    assert.equal(x.files.missing.size, 0);
  }
  assert.equal(serverFrames.length, 3);
});

test("disappearance stays local, explicit deletion cannot erase an unseen edit, history restores", async (t) => {
  const {
    devices: [a, b, c],
    serverFrames,
  } = lab(t);
  const name = "Board.base";
  a.put(name, "draft");
  await a.push();
  await b.pull();
  const first = a.files.disk.get(name).body;
  unlinkSync(join(a.dir, name));
  await a.push();
  assert.equal(serverFrames.length, 1);
  await a.files.undoMissing(name, first);
  assert.equal(a.get(name), "draft");
  unlinkSync(join(a.dir, name));
  await a.push();
  b.put(name, "revised");
  await b.push();
  await a.pull();
  assert(a.files.missing.has(name));
  await a.files.confirmDelete(name, first);
  for (const x of [a, b, c]) {
    await x.pull();
    assert.equal(x.get(name), "revised");
  }
  const second = c.files.disk.get(name).body;
  unlinkSync(join(c.dir, name));
  await c.push();
  await c.files.confirmDelete(name, second);
  for (const x of [a, b, c]) {
    await x.pull();
    assert.equal(x.get(name), undefined);
  }
  assert.equal(await c.files.restore(first), name);
  for (const x of [a, b, c]) {
    await x.pull();
    assert.equal(x.get(name), "draft");
  }
  assert.equal(await a.files.restore(second), "Board (restored).base");
  await b.pull();
  assert.equal(b.get("Board (restored).base"), "revised");
});

test("unreported competing writes and same-name imports keep both originals", async (t) => {
  const {
    devices: [a, b, c],
  } = lab(t);
  const path = "Board.canvas";
  a.put(path, "first");
  await a.push();
  await b.pull();
  b.put(path, "branch b");
  a.put(path, "branch a");
  await a.push();
  await b.pull();
  await a.pull();
  await c.pull();
  for (const x of [a, b, c]) {
    assert(!x.files.held.size);
    assert.equal(x.get(path), a.get(path));
    const heads = [...x.files.history.files.values()][0].bodies;
    assert.deepEqual(
      [...heads].map((r) => x.files.history.bytes(r).toString()).sort(),
      ["branch a", "branch b"],
    );
  }
  assert.equal(a.files.disk.get(path).others.length, 1);
  a.put(path, "new version");
  await a.push();
  for (const x of [a, b, c]) {
    await x.pull();
    assert.equal(x.get(path), "new version");
    assert.equal(x.files.disk.get(path).others, undefined);
  }
  a.put("Clip.png", "one");
  await a.push();
  b.put("Clip.png", "two");
  await b.push();
  await a.pull();
  await b.pull();
  await c.pull();
  for (const x of [a, b, c]) {
    const images = scan(x.dir).filter((p) => p.endsWith(".png"));
    assert.deepEqual(images.map((p) => x.get(p)).sort(), ["one", "two"]);
    assert.equal(x.get("Clip.png"), a.get("Clip.png"));
  }
});

test("partial transfer never exposes a file, damaged chunks fail before replacement", async (t) => {
  const {
    devices: [a, b, c],
    serverFrames,
  } = lab(t);
  const name = "Study/Morning.pdf";
  const data = randomBytes(5 * 1024 * 1024 + 17);
  a.put(name, data);
  await a.push();
  for (const event of serverFrames.slice(0, -1)) b.files.accept(event);
  await b.files.sync();
  assert.equal(b.get(name), undefined);
  await b.pull();
  assert.deepEqual(read(b.dir, name), data);
  for (const event of serverFrames) c.files.accept(event);
  const part = c.files.store.path([...c.files.history.pieces.values()][0].path);
  const original = readFileSync(part);
  writeFileSync(part, JSON.stringify({ ...JSON.parse(original), sig: "bad" }));
  await c.files.sync();
  assert.equal(c.get(name), undefined);
  assert(c.files.held.has(name));
  writeFileSync(part, original);
  await c.files.sync();
  assert.deepEqual(read(c.dir, name), data);
  a.put(name, "replaced");
  await a.push();
  await b.pull();
  assert.equal(b.get(name), "replaced");
  for (const f of serverFrames) assert(!JSON.stringify(f).includes("Morning.pdf"));
  for (const name of readdirSync(join(b.home, "journal")))
    assert(!readFileSync(join(b.home, "journal", name)).includes("Morning.pdf"));
});

test("bounded projections resume mid-import, missing mounts never publish removals", async (t) => {
  const {
    devices: [a, b],
    serverFrames,
  } = lab(t);
  for (let i = 0; i < 60; i++) a.put("Many/File " + i + ".md", "page " + i);
  await a.files.sync({ all: true, budget: 3 });
  assert(a.files.scanning);
  while (a.files.scanning || a.files.pending) await a.files.sync({ budget: 3 });
  for (const event of serverFrames) b.files.accept(event);
  await b.files.sync({ budget: 3 });
  assert.equal(b.files.disk.size, 3);
  const count = serverFrames.length;
  b.files = b.start();
  await b.files.sync({ all: true, budget: 3 });
  while (b.files.scanning || b.files.pending) await b.files.sync({ budget: 3 });
  assert.equal(scan(b.dir).length, 60);
  rmSync(join(b.home, "journal"), { recursive: true });
  b.files = b.start();
  await b.push();
  assert.equal(b.files.disk.size, 60);
  renameSync(b.dir, join(b.home, "not-mounted"));
  await assert.rejects(() => b.push());
  assert.equal(serverFrames.length, count);
});

test("a held open note releases on close, competing renames retain both paths", async (t) => {
  const {
    devices: [a, b, c],
    serverFrames,
  } = lab(t);
  a.put("Reef.md", "first");
  await a.push();
  await b.pull();
  a.put("Reef.md", "next");
  await a.push();
  for (const f of serverFrames) b.files.accept(f);
  await b.files.sync({ busy: new Set(["Reef.md"]) });
  assert.equal(b.get("Reef.md"), "first");
  assert(b.files.held.has("Reef.md"));
  await b.files.sync();
  assert.equal(b.get("Reef.md"), "next");
  for (const [x, to] of [
    [a, "Pier.md"],
    [b, "Beach.md"],
  ]) {
    renameSync(join(x.dir, "Reef.md"), join(x.dir, to));
    await x.files.sync({ moves: [["Reef.md", to]] });
  }
  for (const x of [a, b, c]) await x.pull();
  const names = [...a.files.history.files.values()][0].names;
  assert.equal(names.size, 2);
  const winner = scan(a.dir)[0];
  for (const x of [a, b, c]) {
    assert.deepEqual(scan(x.dir), [winner]);
    assert.equal(x.get(winner), "next");
    assert(!x.files.held.size);
  }
  renameSync(join(b.dir, winner), join(b.dir, "Harbor.md"));
  await b.files.sync({ moves: [[winner, "Harbor.md"]] });
  for (const x of [a, b, c]) {
    await x.pull();
    assert.equal(x.get("Harbor.md"), "next");
    assert.equal([...x.files.history.files.values()][0].names.size, 1);
  }
});

test("three offline saves combine distant changes, repeated delivery, restart and subsequent delete", async (t) => {
  const {
    devices: [a, b, c],
    serverFrames,
  } = lab(t);
  const path = "Trip/Journal.md";
  const original =
    "Morning walk 🚲\r\n\r\nLunch at noon.\r\n\r\nReturn by train.\r\n";
  a.put(path, original);
  await a.push();
  await b.pull();
  await c.pull();
  a.put(path, original.replace("Morning", "Early").replace("train", "boat"));
  await a.push();
  b.put(path, original.replace("noon", "one"));
  await b.push();
  c.put(path, original + "Good night 🌙\r\n");
  await c.push();
  const expected =
    "Early walk 🚲\r\n\r\nLunch at one.\r\n\r\nReturn by boat.\r\nGood night 🌙\r\n";
  for (const x of [a, b, c]) {
    for (const frame of [...serverFrames].slice(1).reverse()) x.files.accept(frame);
    await x.pull();
    x.files = x.start();
    await x.push();
    await x.pull();
    assert.equal(x.get(path), expected);
    assert(!x.files.held.size);
  }
  assert.equal(serverFrames.length, 4);
  c.put(path, expected + "Next day.");
  await c.push();
  await a.pull();
  await b.pull();
  assert.equal(a.get(path), expected + "Next day.");
  a.put(path, "Here. " + expected + "Next day.");
  await a.push();
  b.put(path, expected + "Next day. Later.");
  await b.push();
  await c.pull();
  await a.pull();
  await b.pull();
  assert.equal(c.get(path), "Here. " + expected + "Next day. Later.");
  unlinkSync(join(c.dir, path));
  await c.push();
  await c.files.confirmDelete(path, c.files.disk.get(path).body);
  for (const x of [a, b, c]) {
    await x.pull();
    assert.equal(x.get(path), undefined);
  }
});

test("same-token saved replacements stay readable, identical inserts do not duplicate", async (t) => {
  const {
    devices: [a, b, c],
  } = lab(t);
  for (const [i, base, left, right, choices] of [
    [
      1,
      "Ferry at ten",
      "Ferry at eleven",
      "Ferry at twelve",
      ["Ferry at eleven", "Ferry at twelve"],
    ],
    [2, "Log", "Log 🎵", "Log 🎵", ["Log 🎵"]],
    [
      3,
      "A day in June",
      "Maya’s plan",
      "Leo’s plan",
      ["Leo’s plan", "Maya’s plan"],
    ],
    [
      4,
      "One line",
      "One line\nA",
      "One line\nB",
      ["One line\nA\nB", "One line\nB\nA"],
    ],
  ]) {
    const path = i + ".md";
    a.put(path, base);
    await a.push();
    await b.pull();
    await c.pull();
    a.put(path, left);
    b.put(path, right);
    await a.push();
    await b.push();
    for (const x of [a, b, c]) {
      await x.pull();
      assert(choices.includes(x.get(path)), x.get(path));
      assert.equal(x.get(path), a.get(path));
      // A corrective child supersedes the heads. Both signed originals
      // must still be recoverable through the conflict history.
      const file = x.files.disk.get(path).file;
      const history = x.files.history;
      const histories = [...history.conflictCopies(file)].map((id) =>
        history.bytes(id).toString(),
      );
      assert(histories.includes(left) && histories.includes(right));
    }
  }
});

test("unannounced external edits use the old disk base, even after a remote update", async (t) => {
  const {
    devices: [a, b, c],
  } = lab(t);
  const path = "Book.md";
  a.put(path, "Chapter one\nEnd.");
  await a.push();
  await b.pull();
  b.put(path, "Chapter one\nEnd. Local appendix.");
  a.put(path, "Chapter two\nEnd.");
  await a.push();
  await b.pull();
  await a.pull();
  await c.pull();
  for (const x of [a, b, c])
    assert.equal(x.get(path), "Chapter two\nEnd. Local appendix.");
});

test("live replacement of the same range stays coherent after a late child arrives", async (t) => {
  const {
    devices: [a, b, c],
    serverFrames,
  } = lab(t);
  const path = "Slate.md";
  a.put(path, "Ferry at noon.");
  await a.push();
  await b.pull();
  await c.pull();
  const local = (x, row, from, length, value) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, x.files.history.note(row).state);
    const text = doc.getText("body");
    let change;
    doc.once("update", (u) => (change = u));
    doc.transact(() => {
      if (length) text.delete(from, length);
      text.insert(from, value);
    });
    const result = x.files.edit(row, change, text.toString());
    doc.destroy();
    return result;
  };
  const first = local(a, a.files.disk.get(path), 9, 4, "eleven");
  local(b, b.files.disk.get(path), 9, 4, "nine");
  await c.pull();
  const agreed = c.get(path);
  assert(["Ferry at eleven.", "Ferry at nine."].includes(agreed));
  local(a, first, 0, 0, "Note: ");
  for (const x of [b, c, a]) {
    await x.pull();
    x.files = x.start();
    await x.push();
    assert.equal(x.get(path), "Note: " + agreed);
  }
  assert.equal(serverFrames.length, 4);
});

test("180 offline editor transactions across three devices survive reordered sibling branches, retry and cold recovery", async (t) => {
  const { devices, serverFrames } = lab(t);
  const path = "Daily.md";
  const tokens = [];
  devices[0].put(path, "# Log\n");
  await devices[0].push();
  for (const x of devices) await x.pull();
  for (let round = 0; round < 20; round++) {
    const groups = [];
    for (const [i, x] of devices.entries()) {
      let row = x.files.disk.get(path);
      const doc = new Y.Doc();
      Y.applyUpdate(doc, x.files.history.note(row).state);
      const body = doc.getText("body");
      const start = serverFrames.length;
      for (let j = 0; j < 3; j++) {
        let update;
        const token = "[" + round + "-" + i + "-" + j + "🗺]";
        tokens.push(token);
        doc.once("update", (u) => {
          update = u;
        });
        body.insert(body.length, token);
        row = x.files.edit(row, update, body.toString());
      }
      doc.destroy();
      groups.push(serverFrames.slice(start));
    }
    for (const [index, x] of devices.entries()) {
      for (let n = 0; n < 3; n++)
        for (const f of groups[(index + round + n) % 3]) {
          x.files.accept(f);
          x.files.accept(f);
        }
      await x.files.sync();
      await x.push();
      assert.equal(x.files.held.size, 0);
      assert.equal(x.files.missing.size, 0);
      assert.equal(x.get(path), devices[0].get(path));
    }
    if (round % 5 === 4) devices[1].files = devices[1].start();
  }
  assert.equal(serverFrames.length, 181);
  for (const x of devices) {
    x.files = x.start();
    await x.pull();
    await x.push();
    const text = x.get(path);
    for (const token of tokens)
      assert.equal(text.split(token).length, 2, token);
    assert.equal(text.length, tokens.join("").length + 6);
    assert.equal(
      x.files.history.content(x.files.disk.get(path)).toString(),
      text,
    );
  }
  assert.equal(serverFrames.length, 181);
});

test("2,048 existing notes, offline disk edits, fresh restore and restart, no write loop", async (t) => {
  const {
    devices: [a, b, c],
    serverFrames,
  } = lab(t);
  for (let i = 0; i < 2048; i++)
    a.put(
      "Archive/" + (i % 32) + "/Note " + i + ".md",
      "# Note " + i + "\n![[study.png]]\n",
    );
  await a.push();
  assert(serverFrames.length < 30);
  await b.pull();
  assert.equal(scan(b.dir).length, 2048);
  b.put("Archive/1/Note 1.md", "changed while closed");
  b.files = b.start();
  await b.push();
  await a.pull();
  await c.pull();
  const count = serverFrames.length;
  for (const x of [a, b, c]) {
    await x.push();
    await x.pull();
    assert.equal(x.files.disk.size, 2048);
    assert.equal(x.files.held.size, 0);
    assert.equal(x.get("Archive/1/Note 1.md"), "changed while closed");
  }
  const hash = (x) =>
    digest(
      Buffer.from(
        scan(x.dir)
          .sort()
          .map((name) => name + "\0" + x.get(name))
          .join("\0"),
      ),
    );
  assert.equal(hash(a), hash(c));
  assert.equal(hash(b), hash(c));
  assert.equal(serverFrames.length, count);
});
