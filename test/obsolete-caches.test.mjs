import test from "node:test";
import assert from "node:assert/strict";
import { retireCaches } from "../shared/obsolete-caches.mjs";
test("only completed scratch indexes go to local trash", async () => {
  const home = ".obsidian/plugins/cobalt-sync";
  const scratch = home + "/migration-" + "a".repeat(48);
  const check = home + "/upgrade-preview";
  const archives = [
    "current-" + "a".repeat(48),
    "state",
    "writer",
    "migration-other",
  ].map((n) => home + "/" + n);
  const contents = new Map([
    [home, { folders: [scratch, check, ...archives, "../upgrade-preview"] }],
    [scratch, { files: [scratch + "/projection.json"], folders: [] }],
    [
      check,
      { files: [check + "/inventory.json"], folders: [check + "/index"] },
    ],
    [
      check + "/index",
      { files: [check + "/index/000000000000.json"], folders: [] },
    ],
  ]);
  const trash = [];
  const adapter = {
    list(path) {
      assert(contents.has(path));
      return contents.get(path);
    },
    trashLocal(path) {
      trash.push(path);
    },
  };
  await retireCaches(adapter, home);
  assert.deepEqual(trash, [scratch, check]);
  trash.length = 0;
  contents.get(scratch).files.push(scratch + "/draft.md");
  contents.get(check + "/index").files.push(check + "/index/unknown.json");
  await retireCaches(adapter, home);
  assert.deepEqual(trash, []);
});
