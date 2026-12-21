import test from "node:test";
import assert from "node:assert/strict";
import { scheduleBackups } from "../server/snapshot-schedule.mjs";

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
