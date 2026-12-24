import test from "node:test";
import assert from "node:assert/strict";
import { watchDeletions } from "../plugin/deletions.ts";

const path = "test.md";

test("native prompt cancellation, failure, rename and unload never authorize deletion", async () => {
  const file = { path };
  let confirm;
  const manager = {
    promptForDeletion: () =>
      new Promise((resolve) => {
        confirm = resolve;
      }),
  };
  const approved = [];
  const stop = watchDeletions(
    manager,
    () => ({ path }),
    (row) => approved.push(row),
  );
  const cancel = manager.promptForDeletion(file);
  confirm(false);
  assert.equal(await cancel, false);
  const moved = manager.promptForDeletion(file);
  file.path = "new.md";
  confirm(true);
  await moved;
  file.path = path;
  const pending = manager.promptForDeletion(file);
  const previous = manager.promptForDeletion;
  const outer = (f) => previous.call(manager, f);
  manager.promptForDeletion = outer;
  stop();
  confirm(true);
  await pending;
  assert.equal(manager.promptForDeletion, outer);
  assert.deepEqual(approved, []);
  const failed = {
    async promptForDeletion() {
      throw Error("Failed");
    },
  };
  watchDeletions(
    failed,
    () => ({ path }),
    (row) => approved.push(row),
  );
  await assert.rejects(failed.promptForDeletion(file), /Failed/);
  assert.deepEqual(approved, []);
});
