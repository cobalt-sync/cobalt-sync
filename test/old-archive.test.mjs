import test from "node:test";
import assert from "node:assert/strict";
import { removeOldArchive } from "../shared/old-archive.mjs";

const home = ".obsidian/plugins/cobalt-sync";
const state = home + "/state";
function disk(paths, { deny } = {}) {
  const files = new Set(paths);
  const inside = (dir) => [...files].filter((p) => p.startsWith(dir + "/"));
  return {
    files,
    async exists(dir) {
      return inside(dir).length > 0;
    },
    async list(dir) {
      if (deny === dir) throw Error("Unreadable");
      const rest = inside(dir).map((p) => p.slice(dir.length + 1).split("/"));
      const names = (nested) => [
        ...new Set(
          rest
            .filter((p) => p.length > 1 === nested && p[0] !== ".keep")
            .map((p) => dir + "/" + p[0]),
        ),
      ];
      return { files: names(false), folders: names(true) };
    },
    async rmdir(dir, recursive) {
      assert.equal(recursive, true);
      for (const path of inside(dir)) files.delete(path);
    },
  };
}
const kept = [
  home + "/main.js",
  home + "/writer/writer.json",
  home + "/current-" + "a".repeat(48) + "/projection.json",
];
// ".keep" stands for an empty folder.
const old = [
  state + "/feed.json",
  state + "/history/000000000001.json",
  state + "/outbox/.keep",
  state + "/drafts/.keep",
];

test("the old engine's history is removed and nothing else", async () => {
  for (const paths of [old, old.slice(0, 2)]) {
    const adapter = disk([...kept, ...paths]);
    assert.equal(await removeOldArchive(adapter, home), true);
    assert.deepEqual([...adapter.files], kept);
    assert.equal(await removeOldArchive(adapter, home), false);
  }
});

test("an unsent edit, an unreadable folder or another plugin keeps the archive", async () => {
  for (const unsent of [
    state + "/outbox/000000000001-a.json",
    state + "/outbox/000000000001-a.json.tmp",
    state + "/drafts/a.json",
    state + "/drafts/nested/a.json",
  ]) {
    const paths = [...kept, ...old, unsent];
    const adapter = disk(paths);
    assert.equal(await removeOldArchive(adapter, home), false);
    assert.deepEqual([...adapter.files], paths);
  }
  const adapter = disk(old, { deny: state + "/outbox" });
  await assert.rejects(removeOldArchive(adapter, home));
  assert.equal(adapter.files.size, old.length);
  assert.equal(await removeOldArchive(disk(old), ".obsidian"), false);
  assert.equal(await removeOldArchive(disk(old), undefined), false);
});
