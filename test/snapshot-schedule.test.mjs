import test from "node:test";
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { lastBackup, scheduleBackups } from "../server/snapshot-schedule.mjs";

function clock() {
  let next,
    now = 0;
  return {
    setTimeout(fn, delay) {
      assert(!next && delay > 0 && delay <= 2_147_483_647);
      next = { fn, delay };
      return next;
    },
    clearTimeout(timer) {
      assert.equal(timer, next);
      next = undefined;
    },
    tick() {
      const task = next;
      next = undefined;
      now += task.delay;
      task.fn();
      return now;
    },
    pending: () => !!next,
  };
}

test("initial backup waits for a delayed first setup and starts a fresh daily interval", () => {
  const time = clock();
  let ready = false,
    count = 0;
  const stop = scheduleBackups(
    { hours: 24, keep: 7 },
    () => ready,
    () => count++,
    time,
  );
  assert.equal(time.tick(), 60000);
  assert.equal(count, 0);
  ready = true;
  assert.equal(time.tick(), 120000);
  assert.equal(count, 1);
  assert.equal(time.tick(), 120000 + 86400000);
  assert.equal(count, 2);
  stop();
  assert(!time.pending());
});
test("a failed backup is tried again within the hour", () => {
  const time = clock();
  let count = 0;
  const stop = scheduleBackups(
    { hours: 24, keep: 7 },
    () => true,
    (failed) => ++count === 1 && failed(),
    time,
  );
  assert.equal(time.tick(), 60000);
  assert.equal(time.tick(), 60000 + 3600000);
  assert.equal(count, 2);
  assert.equal(time.tick(), 60000 + 3600000 + 86400000);
  stop();
});
test("a 720-hour interval takes thirty days without overflowing the timer", () => {
  const time = clock();
  let count = 0;
  const stop = scheduleBackups(
    { hours: 720, keep: 1 },
    () => true,
    () => count++,
    time,
  );
  time.tick();
  for (let day = 1; day < 30; day++) time.tick();
  assert.equal(count, 1);
  assert.equal(time.tick(), 60000 + 30 * 86400000);
  assert.equal(count, 2);
  stop();
  assert(!time.pending());
});
test("zero retention or frequency disables automatic copies", () => {
  for (const config of [
    { hours: 0, keep: 7 },
    { hours: 24, keep: 0 },
  ]) {
    const time = clock();
    scheduleBackups(
      config,
      () => true,
      () => assert.fail(),
      time,
    )();
    assert(!time.pending());
  }
});
test("a restart resumes the daily interval instead of adding another copy", () => {
  const hour = 3600000;
  for (const [age, wait] of [
    [2 * hour, 22 * hour],
    [30 * hour, 60000],
    [-5 * hour, 24 * hour],
  ]) {
    const time = clock();
    let count = 0;
    const stop = scheduleBackups(
      { hours: 24, keep: 7 },
      () => true,
      () => count++,
      time,
      Date.now() - age,
    );
    assert(Math.abs(time.tick() - wait) < 5000);
    assert.equal(count, 1);
    stop();
  }
});
test("failed and interrupted copies are removed while verified ones stay", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cobalt-backups-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "snapshots");
  const good = join(out, "snapshot-1700000000000");
  const partial = join(out, "snapshot-1700000000001");
  const other = join(out, "my-own-copy");
  for (const path of [good, partial, other])
    mkdirSync(path, { recursive: true });
  writeFileSync(join(good, "verified.json"), "{}");
  writeFileSync(join(partial, "vault.sqlite"), "partial");
  assert.equal(lastBackup(out), 1700000000000);
  assert.equal(lastBackup(join(dir, "missing")), 0);
  writeFileSync(join(dir, "vault.sqlite"), "damaged");
  const failure = await new Promise((resolve) => {
    const worker = new Worker(
      new URL("../server/snapshot-backup-worker.mjs", import.meta.url),
      { workerData: { dir, out, keep: 7 } },
    );
    worker.once("error", resolve);
    worker.once("message", () => resolve());
  });
  assert(failure);
  assert.deepEqual(readdirSync(out).sort(), [
    "my-own-copy",
    "snapshot-1700000000000",
  ]);
  assert(existsSync(join(good, "verified.json")));
});
