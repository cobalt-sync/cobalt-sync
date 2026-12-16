import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync, writeFileSync, renameSync, readdirSync } from "node:fs";
import { lab } from "./replicas.mjs";
import { nativeDisk, lock, ObsidianDisk } from "./obsidian-disk.mjs";
import { digest } from "../shared/files.mjs";

test("external save after final read survives displacement", async (t) => {
  const [a] = lab(t).devices;
  const { disk, local } = await nativeDisk(a);
  a.put("Plan.md", "base");
  await assert.rejects(
    disk.replace(
      "Plan.md",
      digest(Buffer.from("base")),
      Buffer.from("remote"),
      () => a.put("Plan.md", "outside"),
    ),
  );
  assert.equal(readFileSync(local("Plan.md"), "utf8"), "outside");
  assert.deepEqual(await disk.scan(), ["Plan.md"]);
});

for (const installed of [false, true])
  test(
    "interrupted replace recovers displaced save, installed=" + installed,
    async (t) => {
      const [a] = lab(t).devices;
      const { disk, local } = await nativeDisk(a);
      const marker = ".cobalt-swap-" + crypto.randomUUID() + ".json";
      a.put(
        marker,
        JSON.stringify({
          leaf: "Plan.md",
          expected: digest(Buffer.from("base")),
        }),
      );
      a.put(marker + ".old", "external");
      if (installed) a.put("Plan.md", "remote");
      else a.put(marker + ".new", "remote");
      const restart = new ObsidianDisk(disk.app, ".obsidian");
      const found = await restart.scan();
      assert.deepEqual(
        found.map((p) => readFileSync(local(p), "utf8")).sort(),
        installed ? ["external", "remote"] : ["external"],
      );
      assert.equal(
        readdirSync(a.dir).some((p) => p.startsWith(".cobalt-")),
        false,
      );
      a.files.io = restart;
      await a.push();
      assert.equal(a.files.disk.size, found.length);
    },
  );

test("NFD scan, NFC edits and case-only rename converge", async (t) => {
  const [a, b] = lab(t).devices;
  const { local } = await nativeDisk(a),
    remote = await nativeDisk(b);
  const path = "Café.md",
    raw = path.normalize("NFD"),
    next = "CAFÉ.md";
  a.put(raw, "first\r\nlast");
  await a.push();
  await b.pull();
  assert.deepEqual([...a.files.disk.keys()], [path]);
  assert.equal((await remote.disk.read(path)).toString(), "first\r\nlast");
  a.put(raw, "changed\r\nlast");
  await a.push(raw);
  renameSync(local(raw), local(next.normalize("NFD")));
  await a.files.sync({ paths: [raw, next], moves: [[raw, next]] });
  await b.pull();
  await a.pull();
  assert.deepEqual(await remote.disk.scan(), [next]);
  assert.equal((await remote.disk.read(next)).toString(), "changed\r\nlast");
  assert.equal(b.files.history.files.size, 1);
  assert.deepEqual([...b.files.disk.keys()], [next]);
});

test("locked replacement backs off without starving another path", async (t) => {
  const [a, b] = lab(t).devices;
  const { disk, local } = await nativeDisk(b);
  const path = "Locked.md";
  a.put(path, "first");
  await a.push();
  await b.pull();
  a.put(path, "second");
  await a.push();
  const unlock =
    process.platform === "win32" ? await lock(local(path)) : async () => {};
  const replace = disk.replace.bind(disk);
  let attempts = 0,
    locked = true;
  disk.replace = async (name, ...args) => {
    if (name === path) {
      attempts++;
      if (locked && process.platform !== "win32") throw Error("locked");
    }
    return replace(name, ...args);
  };
  try {
    await b.pull();
    assert(b.files.held.has(path));
    a.put("Other.md", "ok");
    await a.push();
    await b.pull();
    assert.equal(b.get("Other.md"), "ok");
    assert.equal(attempts, 1);
  } finally {
    locked = false;
    await unlock();
  }
  b.files.writeRetries.get(path).at = 0;
  await b.pull();
  assert.equal(b.get(path), "second");
  assert.equal(b.files.held.size, 0);
});

test("mobile case-only rename never removes the shared file", async (t) => {
  const [a, b] = lab(t).devices;
  const desktop = await nativeDisk(a);
  const { adapter, disk } = await nativeDisk(b, true);
  const from = "plan.md",
    to = "Plan.md";
  a.put(from, "keep this");
  await a.push();
  await b.pull();

  let current = from,
    removals = 0;
  const actual = (p) => (p.toLowerCase() === from ? current : p);
  for (const key of ["stat", "exists", "readBinary"]) {
    const read = adapter[key];
    adapter[key] = (p) => read(actual(p));
  }
  const rename = adapter.rename;
  adapter.rename = async (src, dest) => {
    await rename(actual(src), dest);
    current = dest;
  };

  const removed = () => {
    removals++;
  };
  adapter.remove = removed;
  disk.app.fileManager = { trashFile: removed };
  assert.equal((await disk.read(to)).toString(), "keep this");
  renameSync(desktop.local(from), desktop.local(to));
  await a.push();
  await b.pull();
  assert.equal(removals, 0);
  assert.deepEqual(await disk.scan(), [to]);
  assert.equal((await disk.read(to)).toString(), "keep this");
  assert.deepEqual([...b.files.disk.keys()], [to]);
});
