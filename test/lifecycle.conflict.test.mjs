import test from "node:test";
import assert from "node:assert/strict";
import { renameSync, unlinkSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { lab, settle, originals } from "./replicas.mjs";
import { read, scan } from "../shared/node-disk.mjs";
import { open, seal } from "../shared/box.mjs";

async function shared(t, path, base) {
  const group = lab(t);
  const {
    devices: [a, b, c],
  } = group;
  a.put(path, base);
  await a.push();
  await b.pull();
  await c.pull();
  return { ...group, file: a.files.disk.get(path).file };
}

async function move(x, path, dest) {
  renameSync(join(x.dir, path), join(x.dir, dest));
  await x.files.sync({ moves: [[path, dest]] });
}

async function remove(x, path) {
  const body = x.files.disk.get(path).body;
  unlinkSync(join(x.dir, path));
  await x.push(path);
  await x.files.confirmDelete(path, body);
}

for (const [from, to] of [
  ["Day.md", "Export.txt"],
  ["Day.md", "Map.excalidraw.md"],
]) {
  test(
    "changing format preserves the combined bytes on rename and replay · " + to,
    async (t) => {
      const base = "Trip to Rome\nTrain at noon\n";
      const group = await shared(t, from, base);
      const {
        devices: [a, b, c],
        devices,
        file,
      } = group;
      const left = base.replace("Rome", "Florence"),
        right = base.replace("noon", "ten");
      a.put(from, left);
      b.put(from, right);
      await a.push();
      await b.push();
      const merged = "Trip to Florence\nTrain at ten\n";
      if (to.endsWith(".txt")) {
        await c.pull();
        assert.equal(c.get(from), merged);
      } // The other rename happens offline, before either edit arrives.
      await move(c, from, to);
      await settle(group);
      for (const x of devices) {
        assert.equal(x.get(to), merged);
        assert.equal(x.get(from), undefined);
        assert.equal(
          x.files.history.collaborative(x.files.disk.get(to)),
          false,
        );
        originals(x, file, [base, left, right]);
      }
    },
  );
}

for (const [path, base, left, right] of [
  ["Weekly.md", "Title\nDraft\n", "Plan\nDraft\n", "Title\nEdited\n"],
  [
    "Map.canvas",
    '{"nodes":[],"edges":[]}',
    '{"nodes":[{"id":"a"}],"edges":[]}',
    '{"nodes":[{"id":"b"}],"edges":[]}',
  ],
  ["Clip.png", Buffer.alloc(10), Buffer.alloc(8193, 1), Buffer.alloc(8193, 2)],
]) {
  test(
    "delete after observing one branch leaves the unseen branch and both originals · " +
      path,
    async (t) => {
      const group = await shared(t, path, base);
      const {
        devices: [a, b, c],
        devices,
        file,
      } = group;
      b.put(path, left);
      await b.push();
      await a.pull();
      c.put(path, right);
      await c.push();
      await remove(a, path);
      await settle(group);
      for (const x of devices) {
        assert(read(x.dir, path).equals(Buffer.from(right)));
        originals(x, file, [base, left, right]);
      }
      // Restore the deleted branch twice without overwriting the survivor.
      const rev = [...b.files.history.revisions.values()].find(
        (r) => r.device === b.conf.device && r.kind === "edit",
      );
      const first = await b.files.restore(rev.id);
      const second = await b.files.restore(rev.id);
      assert.equal(new Set([first, second, path]).size, 3);
      await settle(group);
      for (const x of devices) {
        assert(read(x.dir, path).equals(Buffer.from(right)));
        for (const p of [first, second])
          assert(read(x.dir, p).equals(Buffer.from(left)));
      }
    },
  );
}

test("an explicit removal on all devices is idempotent and the old ID cannot delete a recreation", async (t) => {
  const path = "Daily.md";
  const group = await shared(t, path, "yesterday");
  const {
    devices: [a, b, c],
    devices,
    file,
    serverFrames,
  } = group;
  for (const x of devices) await remove(x, path);
  const old = serverFrames.slice();
  a.put(path, "today");
  await a.push();
  for (const f of old.reverse()) c.files.accept(f);
  await settle(group);
  for (const x of devices) {
    assert.equal(x.get(path), "today");
    assert.notEqual(x.files.disk.get(path).file, file);
    originals(x, file, ["yesterday"]);
  }
});

test("independent Field notes documents survive a first sync and restart", async (t) => {
  const group = lab(t);
  const [a, b] = group.devices;
  for (const client of group.devices) client.conf.note = "";
  const path = "Field notes.md";
  a.put(path, "from phone");
  b.put(path, "from laptop");
  await a.push();
  await b.push();
  await settle(group);
  for (const x of group.devices)
    assert.deepEqual(
      scan(x.dir)
        .map((p) => x.get(p))
        .sort(),
      ["from laptop", "from phone"],
    );
});

test("two offline renames collide with an independent new file and all three IDs survive", async (t) => {
  const group = lab(t);
  const {
    devices: [a, b, c],
    devices,
  } = group;
  const dest = "Shared.md";
  a.put("Left.md", "west");
  a.put("Right.md", "east");
  await a.push();
  await b.pull();
  await c.pull();
  await move(a, "Left.md", dest);
  await move(b, "Right.md", dest);
  c.put(dest, "north");
  await c.push(dest);
  await settle(group);
  for (const x of devices) {
    assert.deepEqual(
      scan(x.dir)
        .map((p) => x.get(p))
        .sort(),
      ["east", "north", "west"],
    );
    assert.equal(
      new Set([...x.files.disk.values()].map((r) => r.file)).size,
      3,
    );
  }
});

test("an unexpected plugin rewrite after a crash is based on the last displayed bytes", async (t) => {
  const path = "Logs/Day.md",
    base = "Weather: dry\nOwner: Maya\n";
  const group = await shared(t, path, base);
  const {
    devices: [a, b, c],
    devices,
    serverFrames,
    file,
  } = group;
  const first = base.replace("dry", "rain");
  const local = base.replace("Maya", "Leo");
  a.put(path, first);
  await a.push();
  b.files.accept(serverFrames.at(-1)); // durable history, no projection yet
  b.files = b.start();
  b.put(path, local);
  await b.push();
  await c.pull();
  await settle(group);
  for (const x of devices) {
    assert.equal(x.get(path), "Weather: rain\nOwner: Leo\n");
    originals(x, file, [base, first, local]);
  }
});

test("crash between installing merged bytes and checkpoint does not reimport the merge", async (t) => {
  const path = "Plan.md",
    base = "Start today\nEnd Monday";
  const group = await shared(t, path, base);
  const {
    devices: [a, b, c],
    serverFrames,
    file,
  } = group;
  const left = base.replace("today", "Sunday"),
    right = base.replace("Monday", "Tuesday");
  a.put(path, left);
  b.put(path, right);
  await a.push();
  await b.push();
  const prior = readFileSync(c.files.store.path(c.files.state));
  await c.pull();
  writeFileSync(c.files.store.path(c.files.state), prior);
  c.files = c.start();
  await c.push();
  assert.equal(serverFrames.length, 3);
  await settle(group);
  assert.equal(c.get(path), "Start Sunday\nEnd Tuesday");
  originals(c, file, [base, left, right]);
});

test("a missing piece or parent rejects the entire batch and a valid retry still works", async (t) => {
  const group = lab(t);
  const {
    devices: [a, b, c],
    serverFrames,
  } = group;
  a.put("One.md", "original");
  await a.push();
  const [initial] = serverFrames;
  a.put("One.md", "new");
  a.put("Two.pdf", Buffer.alloc(8193, 7));
  await a.push("One.md", "Two.pdf");
  const [, part, batch] = serverFrames;
  assert.equal(open(a.conf, batch).ops.length, 2);
  b.files.accept(initial);
  c.files.accept(part);
  for (const x of [b, c]) {
    const n = x.files.history.revisions.size;
    assert.throws(() => x.files.accept(batch), /Invalid file event/);
    assert.equal(x.files.history.revisions.size, n);
    assert(!x.files.history.seen.has(batch.id));
    x.files = x.start();
  }
  await settle(group);
  assert.equal(c.get("One.md"), "new");
  assert(read(b.dir, "Two.pdf").equals(Buffer.alloc(8193, 7)));
});

test("a signed but internally inconsistent Markdown patch cannot replace known good bytes", async (t) => {
  const path = "Note.md";
  const {
    devices: [a, b],
    serverFrames,
  } = await shared(t, path, "safe version");
  a.put(path, "new content");
  await a.push();
  const payload = open(a.conf, serverFrames.at(-1));
  payload.ops[0].data.hash = "0".repeat(64);
  b.files.accept(seal(a.conf, "change", payload));
  await b.files.sync();
  assert.equal(b.get(path), "safe version");
  assert(b.files.held.has(path));
  b.files = b.start();
  await b.files.sync();
  assert.equal(b.get(path), "safe version");
  assert(b.files.held.has(path));
});
