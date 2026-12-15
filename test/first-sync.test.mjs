import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  compareFiles,
  applyFirstSync,
  ReviewError,
} from "../shared/first-sync.mjs";
import { maxBytes } from "../shared/files.mjs";
import { lab, settle, originals } from "./replicas.mjs";

function setup(t) {
  const world = lab(t);
  const {
    devices: [a, b, c],
    serverFrames,
  } = world;
  const receive = () => {
    for (const frame of serverFrames) b.files.accept(frame);
  };
  const preview = () => {
    b.files.awaitingFirstSync = true;
    receive();
    return compareFiles(b.files);
  };
  const approve = (
    plan,
    choices = {},
    ready = () => true,
    busy = () => false,
  ) =>
    applyFirstSync(
      b.files,
      plan,
      new Map(Object.entries(choices)),
      ready,
      busy,
    );
  const finish = async () => {
    await b.push();
    await settle(world);
  };
  return { a, b, c, serverFrames, preview, approve, finish, receive };
}

async function remove(device, path) {
  const row = device.files.disk.get(path);
  unlinkSync(join(device.dir, path));
  await device.push();
  await device.files.confirmDelete(path, row.body);
}

test("first sync blocks early capture, adopts identical notes and transfers only new files", async (t) => {
  const { a, b, serverFrames, preview, approve, finish } = setup(t);
  for (const d of [a, b]) {
    d.put("Plans/Trip.md", "Trip\r\n🚆");
    d.put("Empty.md", "");
  }
  a.put("Map.pdf", Buffer.alloc(16000, 37));
  b.put("Phone.md", "Trip\r\n🚆");
  b.put("cobalt-sync-recovery.txt", "private");
  b.put(".config/skip.md", "private");
  await a.push();
  const n = serverFrames.length;
  b.files.awaitingFirstSync = true;
  await b.files.sync({ all: true, project: false });
  const plan = await preview();
  assert.equal(plan.needsReview, true);
  assert.equal(plan.matches.length, 2);
  assert.deepEqual(plan.uploads, ["Phone.md"]);
  assert.deepEqual([...plan.downloads], ["Map.pdf"]);
  assert.equal(plan.questions.length, 0);
  await b.push();
  assert.equal(serverFrames.length, n);
  assert.equal(b.get("Map.pdf"), undefined);
  assert.equal(b.files.store.has(b.files.state), false);
  await approve(plan);
  await finish();
  assert.equal(serverFrames.length, n + 1);
  assert.equal(a.files.history.files.size, 4);
  assert.equal(a.get("Phone.md"), "Trip\r\n🚆");
  assert.equal(existsSync(join(a.dir, "cobalt-sync-recovery.txt")), false);
});

test("known ancestors update in place, including a moved and edited file and a multipart attachment", async (t) => {
  const { a, b, serverFrames, preview, approve, finish } = setup(t);
  for (const d of [a, b]) {
    d.put("Old.md", "old");
    d.put("Same.md", "before");
    d.put("Photo.png", Buffer.alloc(810000, 255));
  }
  await a.push();
  renameSync(join(a.dir, "Old.md"), join(a.dir, "New.md"));
  await a.files.sync({ moves: [["Old.md", "New.md"]] });
  a.put("New.md", "updated");
  a.put("Same.md", "after");
  a.put("Photo.png", Buffer.alloc(14000, 2));
  await a.push();
  const n = serverFrames.length;
  const plan = await preview();
  assert.equal(plan.needsReview, false);
  assert.equal(plan.updates.length, 3);
  assert.equal(plan.downloads.size, 0);
  assert.deepEqual(plan.questions, []);
  await approve(plan);
  await finish();
  assert.equal(b.get("Old.md"), undefined);
  assert.equal(b.get("New.md"), "updated");
  assert.equal(b.get("Same.md"), "after");
  assert.deepEqual(await b.files.io.read("Photo.png"), Buffer.alloc(14000, 2));
  assert.equal(serverFrames.length, n);
  originals(b, b.files.disk.get("Same.md").file, ["before", "after"]);
});

test("a missing local path never means delete, a known deletion never silently comes back", async (t) => {
  const { a, b, preview, approve, finish } = setup(t);
  a.put("Gone.md", "was here");
  a.put("Removed.md", "original");
  a.put("Shared.md", "present");
  await a.push();
  await remove(a, "Gone.md");
  await remove(a, "Removed.md");
  b.put("Gone.md", "was here");
  b.put("Removed.md", "new edits");
  const plan = await preview();
  assert.deepEqual(
    plan.questions.map((q) => q.kind),
    ["removed", "removed"],
  );
  await assert.rejects(approve(plan, { "Gone.md": "synced" }), ReviewError);
  assert.equal(b.get("Gone.md"), "was here");
  await approve(plan, { "Gone.md": "synced", "Removed.md": "keep" });
  await finish();
  assert.equal(b.get("Shared.md"), "present");
  assert.equal(b.get("Gone.md"), undefined);
  assert.equal(a.get("Removed.md"), "new edits");
});

test("unrelated same-name edits keep both by choice, without clobbering occupied names", async (t) => {
  const { a, b, preview, approve, finish } = setup(t);
  a.put("Trip.md", "train");
  a.put("Trip (this device).md", "reserved");
  a.put("Guide.pdf", "shared");
  await a.push();
  b.put("Trip.md", "car");
  b.put("Trip (this device 2).md", "also reserved");
  b.put("Guide.pdf", "local");
  const plan = await preview();
  assert.equal(plan.questions[1].copy, "Trip (this device 3).md");
  await approve(plan, { "Trip.md": "keep", "Guide.pdf": "synced" });
  await finish();
  assert.equal(a.get("Trip (this device 3).md"), "car");
  assert.equal(b.get("Trip (this device).md"), "reserved");
  assert.equal(b.get("Trip.md"), "train");
  assert.equal(b.get("Guide.pdf"), "shared");
});

test("a recycled name and a changed copy at an old name require decisions", async (t) => {
  const { a, b, preview, approve, finish } = setup(t);
  a.put("Old.md", "v1");
  a.put("Again.md", "archived");
  await a.push();
  await remove(a, "Again.md");
  renameSync(join(a.dir, "Old.md"), join(a.dir, "New.md"));
  await a.files.sync({ moves: [["Old.md", "New.md"]] });
  a.put("Again.md", "unrelated");
  await a.push();
  b.put("Old.md", "local edit");
  b.put("Again.md", "archived");
  const plan = await preview();
  assert.deepEqual(
    plan.questions.map((q) => q.kind),
    ["different", "moved"],
  );
  await approve(plan, { "Old.md": "keep", "Again.md": "keep" });
  await finish();
  assert.equal(a.get("Old.md"), "local edit");
  assert.equal(a.get("New.md"), "v1");
  assert.equal(b.get("Again (this device).md"), "archived");
});

test("offline, open editor, changed disk and changed feed all invalidate a destructive choice", async (t) => {
  const { a, b, preview, approve, receive } = setup(t);
  a.put("Note.md", "remote");
  await a.push();
  b.put("Note.md", "local");
  const plan = await preview(),
    choices = { "Note.md": "synced" };
  await assert.rejects(
    approve(plan, choices, () => false),
    ReviewError,
  );
  await assert.rejects(
    approve(
      plan,
      choices,
      () => true,
      (p) => p === "Note.md",
    ),
    /unsaved changes/,
  );
  b.put("New.md", "new");
  await assert.rejects(approve(plan, choices), ReviewError);
  unlinkSync(join(b.dir, "New.md"));
  b.put("Note.md", "newer");
  await assert.rejects(approve(plan, choices), ReviewError);
  b.put("Note.md", "local");
  a.put("Note.md", "changed remotely");
  await a.push();
  receive();
  await assert.rejects(approve(plan, choices), ReviewError);
  assert.equal(b.get("Note.md"), "local");
  assert.equal(b.files.store.has(b.files.state), false);
});

test("interrupted rename keeps its source and can be retried after a restart", async (t) => {
  const { a, b, preview, approve, finish } = setup(t);
  a.put("A.md", "v1");
  b.put("A.md", "v1");
  await a.push();
  renameSync(join(a.dir, "A.md"), join(a.dir, "B.md"));
  await a.files.sync({ moves: [["A.md", "B.md"]] });
  const plan = await preview();
  b.files.io.replace = async () => {
    throw Error("No space");
  };
  await assert.rejects(approve(plan), /No space/);
  assert.equal(b.get("A.md"), "v1");
  b.files = b.start();
  await approve(await preview());
  await finish();
  assert.equal(b.get("B.md"), "v1");
  assert.equal(b.get("A.md"), undefined);
});

test("unreadable or case-ambiguous files halt the preview without changing anything", async (t) => {
  const { a, b, preview } = setup(t);
  a.put("Notes.md", "a");
  await a.push();
  b.put("notes.md", "b");
  await assert.rejects(preview(), /Rename/);
  b.put("Huge.pdf", Buffer.alloc(maxBytes + 1));
  await assert.rejects(preview(), /Huge.pdf/);
  assert.equal(b.get("notes.md"), "b");
});

test("empty first sync checkpoints once, returning devices still capture offline edits", async (t) => {
  const { a, b, preview, approve, finish } = setup(t);
  const empty = await preview();
  assert.equal(empty.needsReview, false);
  await approve(empty);
  b.files = b.start();
  assert.ok(b.files.store.has(b.files.state));
  a.put("List.md", "first\nlast");
  await a.push();
  await b.pull();
  b.files = b.start();
  a.put("List.md", "top\nfirst\nlast");
  b.put("List.md", "first\nlast\nbottom");
  await a.push();
  await b.push();
  await b.pull();
  await finish();
  assert.equal(b.get("List.md"), "top\nfirst\nlast\nbottom");
});

test("a failed replacement after Keep both reuses the verified backup on restart", async (t) => {
  const { a, b, preview, approve, finish } = setup(t);
  a.put("Pages.md", "server");
  b.put("Pages.md", "local");
  await a.push();
  const plan = await preview(),
    choices = { "Pages.md": "keep" };
  const replace = b.files.io.replace.bind(b.files.io);
  b.files.io.replace = async (path, ...args) => {
    if (path === "Pages.md") throw Error("Interrupted");
    return replace(path, ...args);
  };
  await assert.rejects(approve(plan, choices), /Interrupted/);
  assert.equal(b.get("Pages.md"), "local");
  assert.equal(b.get("Pages (this device).md"), "local");
  b.files = b.start();
  await approve(await preview(), choices);
  await finish();
  assert.equal(a.files.disk.size, 2);
  assert.equal(a.get("Pages (this device).md"), "local");
  assert.equal(b.get("Pages.md"), "server");
});

test("a failed local checkpoint cannot release an upload, even when a sync is queued", async (t) => {
  const { a, b, preview, approve, serverFrames } = setup(t);
  a.put("Server.md", "ready");
  b.put("Phone.md", "private");
  await a.push();
  const plan = await preview(),
    count = serverFrames.length;
  b.files.store.write = async () => {
    throw Error("full");
  };
  await assert.rejects(approve(plan), /full/);
  await b.push();
  assert.equal(serverFrames.length, count);
  assert.equal(b.files.awaitingFirstSync, true);
  assert.equal(b.get("Phone.md"), "private");
});

test("a late feed or disconnection during verification cannot authorize an outdated plan", async (t) => {
  const { a, b, preview, approve, receive } = setup(t);
  a.put("Shared.txt", "remote");
  b.put("Shared.txt", "mine");
  await a.push();
  const plan = await preview();
  const read = b.files.io.read.bind(b.files.io);
  a.put("Shared.txt", "newer");
  await a.push();
  b.files.io.read = async (p) => {
    receive();
    return read(p);
  };
  await assert.rejects(approve(plan, { "Shared.txt": "synced" }), ReviewError);
  assert.equal(b.get("Shared.txt"), "mine");
  const next = await preview();
  let connected = true;
  b.files.io.read = async (p) => {
    connected = false;
    return read(p);
  };
  await assert.rejects(
    approve(next, { "Shared.txt": "synced" }, () => connected),
    ReviewError,
  );
  assert.equal(b.get("Shared.txt"), "mine");
});

test("auto-pairing never approves uploads to an empty remote vault", async (t) => {
  const { b, preview, serverFrames } = setup(t);
  b.files.c.reviewUploads = true;
  b.put("Welcome.md", "my own notes");
  const plan = await preview();
  assert.equal(plan.needsReview, true);
  assert.deepEqual(plan.uploads, ["Welcome.md"]);
  await b.push();
  assert.equal(serverFrames.length, 0);
});

test("an unsaved edit during the last disk read prevents replacement", async (t) => {
  const { a, b, preview, approve } = setup(t);
  a.put("Welcome.md", "synced");
  await a.push();
  b.put("Welcome.md", "saved");
  const plan = await preview();
  let typing = false;
  const replace = b.files.io.replace.bind(b.files.io);
  b.files.io.replace = async (path, expected, bytes, beforeWrite) => {
    typing = true;
    beforeWrite();
    return replace(path, expected, bytes);
  };
  await assert.rejects(
    approve(
      plan,
      { "Welcome.md": "synced" },
      () => true,
      (path, hash) => {
        assert.equal(hash, plan.local.get(path));
        return typing;
      },
    ),
    /unsaved changes/,
  );
  assert.equal(b.get("Welcome.md"), "saved");
  assert.equal(b.files.store.has(b.files.state), false);
});

test("a new owner with no remote history needs no conflict review", async (t) => {
  const { a, b, c, preview, approve, finish } = setup(t);
  b.put("Plan.md", "draft");
  const plan = await preview();
  assert.equal(plan.needsReview, false);
  await approve(plan);
  await b.push();
  await a.pull();
  assert.equal(a.get("Plan.md"), "draft");
  const remote = [...b.files.history.revisions.values()];
  assert.equal(remote.length, 1);
  await finish();
  assert.equal(c.get("Plan.md"), "draft");
});

test("identical files across multiple feed batches are adopted once, even with replayed frames", async (t) => {
  const { a, b, preview, approve, receive, serverFrames, finish } = setup(t);
  for (let i = 0; i < 105; i++) {
    const path = "Notes/" + i + ".md";
    a.put(path, "same");
    b.put(path, "same");
  }
  await a.push();
  assert.ok(serverFrames.length > 1);
  receive();
  const plan = await preview();
  assert.equal(plan.needsReview, false);
  assert.equal(plan.matches.length, 105);
  assert.equal(plan.uploads.length, 0);
  const n = serverFrames.length;
  await approve(plan);
  await finish();
  assert.equal(serverFrames.length, n);
});

test("a folder on one side cannot overwrite a file on the other", async (t) => {
  const { a, b, preview } = setup(t);
  a.put("Research.md", "a note");
  b.put("Research.md/Draft.md", "in a folder");
  await a.push();
  await assert.rejects(preview(), /file and a folder/);
  assert.equal(b.get("Research.md/Draft.md"), "in a folder");
});

test("a live attachment branch is never mistaken for a stale copy", async (t) => {
  const { a, b, c, preview, approve, finish } = setup(t);
  a.put("Diagram.png", "original");
  await a.push();
  await c.pull();
  a.put("Diagram.png", "left");
  c.put("Diagram.png", "right");
  await a.push();
  await c.push();
  await a.pull();
  const visible = a.get("Diagram.png");
  const alternate = visible === "left" ? "right" : "left";
  b.put("Diagram.png", alternate);
  const plan = await preview();
  assert.equal(plan.questions[0].kind, "different");
  await approve(plan, { "Diagram.png": "keep" });
  await finish();
  assert.equal(b.get("Diagram.png"), visible);
  assert.equal(a.get("Diagram (this device).png"), alternate);
});

test("a local writer racing the replacement keeps its new bytes", async (t) => {
  const { a, b, preview, approve } = setup(t);
  a.put("Log.md", "shared");
  b.put("Log.md", "local");
  await a.push();
  const plan = await preview();
  const replace = b.files.io.replace.bind(b.files.io);
  b.files.io.replace = async (...args) => {
    b.put("Log.md", "just typed");
    return replace(...args);
  };
  await assert.rejects(approve(plan, { "Log.md": "synced" }), /changed/);
  assert.equal(b.get("Log.md"), "just typed");
  assert.equal(b.files.store.has(b.files.state), false);
});

test("empty local vault downloads without review, then restarts with no edits", async (t) => {
  const { a, b, preview, approve, finish } = setup(t);
  a.put("Original.md", "welcome");
  await a.push();
  const plan = await preview();
  assert.equal(plan.needsReview, false);
  assert.equal(plan.downloads.size, 1);
  await approve(plan);
  b.files = b.start();
  await finish();
  assert.equal(b.get("Original.md"), "welcome");
});
