// The vault folder itself: replacing, renaming and recovering files.
import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IndexedFiles } from "../shared/current-files.mjs";
import { digest } from "../shared/files.mjs";
import { lock, nativeDisk, ObsidianDisk } from "./obsidian-disk.mjs";

async function folder(t, mobile) {
  const dir = mkdtempSync(join(tmpdir(), "cobalt-disk-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const made = await nativeDisk(dir, mobile);
  return {
    ...made,
    dir,
    put: (name, text) => writeFileSync(made.local(name), text),
    get: (name) => readFileSync(made.local(name), "utf8"),
  };
}
const hash = (text) => digest(Buffer.from(text));

test("a save by another program during a replacement survives", async (t) => {
  const { disk, put, get } = await folder(t);
  put("Plan.md", "base");
  await assert.rejects(
    disk.replace("Plan.md", hash("base"), Buffer.from("remote"), () =>
      put("Plan.md", "outside"),
    ),
  );
  assert.equal(get("Plan.md"), "outside");
  assert.deepEqual(await disk.scan(), ["Plan.md"]);
});

for (const installed of [false, true])
  test(
    "an interrupted replacement keeps the other save, installed=" + installed,
    async (t) => {
      const { disk, dir, put, get } = await folder(t);
      const marker = ".cobalt-swap-" + crypto.randomUUID() + ".json";
      put(marker, JSON.stringify({ leaf: "Plan.md", expected: hash("base") }));
      put(marker + ".old", "external");
      put(installed ? "Plan.md" : marker + ".new", "remote");
      const found = await new ObsidianDisk(disk.app, ".obsidian").scan();
      assert.deepEqual(
        found.map(get).sort(),
        installed ? ["external", "remote"] : ["external"],
      );
      assert.equal(
        readdirSync(dir).some((name) => name.startsWith(".cobalt-")),
        false,
      );
    },
  );

test("names spelled in another Unicode form are found, edited and recased", async (t) => {
  const { disk, dir, put, get } = await folder(t);
  const path = "Café.md",
    raw = path.normalize("NFD"),
    next = "CAFÉ.md";
  put(raw, "first\r\nlast");
  assert.deepEqual(await disk.scan(), [path]);
  assert.equal((await disk.read(path)).toString(), "first\r\nlast");
  await disk.replace(
    path,
    hash("first\r\nlast"),
    Buffer.from("changed"),
    () => {},
  );
  assert.equal(get(raw), "changed");
  await disk.recase(path, next);
  assert.deepEqual(await disk.scan(), [next]);
  assert.equal((await disk.read(next)).toString(), "changed");
  assert.equal(
    readdirSync(dir).filter((name) => name.endsWith(".md")).length,
    1,
  );
});

test("a locked file is left alone and can be replaced later", async (t) => {
  const { disk, put, get, local } = await folder(t);
  put("Locked.md", "first");
  const replace = () =>
    disk.replace("Locked.md", hash("first"), Buffer.from("second"), () => {});
  if (process.platform === "win32") {
    const unlock = await lock(local("Locked.md"));
    try {
      await assert.rejects(replace());
    } finally {
      await unlock();
    }
    await disk.scan();
    assert.equal(get("Locked.md"), "first");
  }
  await replace();
  assert.equal(get("Locked.md"), "second");
});

test("changing only the case of a name on a phone never removes the file", async (t) => {
  const { adapter, disk, put, local } = await folder(t, true);
  put("plan.md", "keep this");
  // Phones ignore case, whatever the disk under this test does.
  let current = "plan.md",
    removals = 0;
  const actual = (p) => (p.toLowerCase() === "plan.md" ? current : p);
  for (const key of ["stat", "exists", "readBinary"]) {
    const read = adapter[key];
    adapter[key] = (p) => read(actual(p));
  }
  adapter.rename = async (from, to) => {
    renameSync(local(actual(from)), local(to));
    current = to;
  };
  const removed = () => removals++;
  adapter.remove = removed;
  disk.app.fileManager = { trashFile: removed };
  await disk.recase("plan.md", "Plan.md");
  assert.equal(removals, 0);
  assert.deepEqual(await disk.scan(), ["Plan.md"]);
  assert.equal((await disk.read("Plan.md")).toString(), "keep this");
});

test("the path index releases names and counts shared folders through moves", () => {
  const files = new IndexedFiles();
  files.set("a", { path: "Folder.md/One.md" });
  files.set("b", { path: "Folder.md/Sub/Two.md" });
  assert.throws(() => files.set("a", { path: "FOLDER.md" }), /claimed/);
  files.set("b", { path: "Other.md" });
  files.set("a", { path: "FOLDER.md" });
  assert.throws(
    () => files.set("c", { path: "Folder.md/Sub/More.md" }),
    /claimed/,
  );
  files.set("a", { path: "folder.MD" });
  files.delete("a");
  files.set("c", { path: "Folder.md/Sub/More.md" });
  files.clear();
  files.set("d", { path: "Folder.md" });
  assert.equal(files.size, 1);
});
