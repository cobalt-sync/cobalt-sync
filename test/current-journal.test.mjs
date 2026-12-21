import assert from "node:assert/strict";
import test from "node:test";
import { clients } from "../scripts/fixtures.mjs";
import { journal } from "../shared/current-journal.mjs";

function setup(count = 512) {
  const {
    devices: [owner],
  } = clients(1);
  const files = new Map();
  const store = {
    has: (key) => files.has(key),
    read: (key) => files.get(key),
    async write(key, value) {
      files.set(key, value);
    },
    async remove(key) {
      files.delete(key);
    },
  };
  const open = (options = {}, subtle = crypto.subtle) =>
    journal(owner, { ...store, ...options }, subtle);
  const rows = Array.from({ length: count }, (_, i) => [
    "slot" + i,
    { path: "Secret " + i + ".md", revision: 0 },
  ]);
  return {
    open,
    files,
    store,
    state: { rows, sequence: 1, names: 1, held: [], counter: 0 },
  };
}
test("hundreds of edits to the same note keep one small encrypted change record", async () => {
  const { open, files, state } = setup();
  const j = open();
  await j.save(state);
  const base = files.get("projection-0.json");
  assert.ok(base && !base.includes("Secret"));
  let next = state;
  for (let revision = 1; revision <= 300; revision++) {
    const rows = next.rows.slice();
    rows[5] = ["slot5", { path: "Secret 5.md", revision }];
    next = { ...state, sequence: revision + 1, rows };
    await j.save(next);
    assert.equal(files.get("projection-0.json"), base);
    const head = files.get("projection.json");
    assert.ok(head.length < 1200 && !head.includes("Secret"));
  }
  assert.equal(files.size, 2);
  const reader = open({}, null);
  const fresh = await reader.load();
  assert.deepEqual(fresh, next);
  fresh.rows = [...fresh.rows, ["new", { path: "New.md", revision: 1 }]];
  await reader.save(fresh);
  assert.deepEqual(await open().load(), fresh);
});
test("interruptions before or after a journal rotation preserve a complete generation", async () => {
  for (const fail of ["projection-1.json", "projection.json", "remove"]) {
    const { open, files, store, state } = setup();
    await open().save(state);
    const broken = open({
      async write(key, text) {
        if (key === fail) throw Error("interrupted");
        return store.write(key, text);
      },
      async remove() {
        throw Error("interrupted");
      },
    });
    const old = await broken.load();
    const next = {
      ...old,
      sequence: 2,
      rows: old.rows.map(([slot, file]) => [slot, { ...file, revision: 2 }]),
    };
    await assert.rejects(broken.save(next), /interrupted/);
    assert.deepEqual(await open().load(), fail === "remove" ? next : state);
    if (fail === "projection.json") {
      files.set("projection-0.json", files.get("projection-1.json"));
      await assert.rejects(open().load());
    }
  }
});
test("a stale baseline cannot be paired with a later head even after the slot is reused", async () => {
  const { open, files, state } = setup();
  const j = open();
  await j.save(state);
  const original = files.get("projection-0.json");
  for (const revision of [1, 2]) {
    await j.save({
      ...state,
      sequence: revision + 1,
      rows: state.rows.map(([slot, file]) => [slot, { ...file, revision }]),
    });
  }
  assert.equal(files.size, 2);
  assert.equal((await open().load()).rows[0][1].revision, 2);
  files.set("projection-0.json", original);
  await assert.rejects(open().load());
});

test("a paged journal reads only the requested paths and gives newer edits precedence", async () => {
  const { open, files, state } = setup(1000);
  state.confirmedBy = "owner";
  const writer = open();
  await writer.save(state);
  const reads = [];
  const reopen = () =>
    open({
      async fetch(key) {
        reads.push(key);
        return files.get(key);
      },
    });
  const rows = state.rows.slice();
  rows[42] = ["slot42", { path: "Renamed.md", revision: 1 }];
  rows.push(["new", { path: "New.md", revision: 1 }]);
  const next = { ...state, sequence: 2, rows };
  await writer.save(next);
  assert.ok(
    [...files.values()].every(
      (s) => !s.includes("Secret") && !s.includes("Renamed"),
    ),
  );
  const j = reopen();
  assert.equal((await j.load({ lazy: true })).rows, undefined);
  assert.equal(j.count, 1001);
  const overlay = await j.lookup(["REnamed.md", "new.md"]);
  assert.deepEqual(overlay.get("RENAMED.MD"), rows[42]);
  assert.deepEqual(overlay.get("NEW.MD"), rows.at(-1));
  assert.deepEqual(reads, []);
  const page = await j.lookup(["Secret 100.md", "Secret 101.md"]);
  assert.equal(reads.length, 1);
  assert.deepEqual(page.get("SECRET 101.MD"), rows[101]);
  assert.equal((await j.lookup(["Secret 42.md"])).size, 0);
  assert.deepEqual(await j.materialize(), rows);
  for (const extra of [
    { pending: { packet: "pending" } },
    { held: ["held.md"] },
    { confirmedBy: undefined },
  ]) {
    await writer.save({ ...next, ...extra });
    assert.deepEqual((await reopen().load({ lazy: true })).rows, rows);
  }
});
test("crossing the paging threshold promotes the old baseline on the next save", async () => {
  const { open, files, state } = setup();
  const j = open();
  await j.save(state);
  const next = { ...state, rows: [...state.rows, ["new", { path: "New.md" }]] };
  await j.save(next);
  assert.equal(files.has("projection-0.json"), false);
  assert.equal(files.size, 4);
  assert.deepEqual(await open().load(), next);
});
test("a torn page rotation preserves the old generation and pages cannot be swapped or replayed", async () => {
  const { open, files, store, state } = setup(600);
  state.confirmedBy = "owner";
  await open().save(state);
  const first = "index/000000000000.json";
  const stale = files.get(first);
  const broken = open({
    async write(k, value) {
      if (k === "index/000000000003.json") throw Error("interrupted");
      await store.write(k, value);
    },
  });
  const rewrite = (revision) => ({
    ...state,
    rows: state.rows.map(([slot, file]) => [slot, { ...file, revision }]),
  });
  await broken.load();
  await assert.rejects(broken.save(rewrite(1)), /interrupted/);
  assert.deepEqual(await open().load(), state);
  const writer = open();
  await writer.load();
  await writer.save(rewrite(1));
  const next = rewrite(2);
  await writer.save(next);
  assert.deepEqual(await open().load(), next);
  for (const invalid of [stale, files.get("index/000000000002.json")]) {
    files.set(first, invalid);
    const reader = open();
    await reader.load({ lazy: true });
    await assert.rejects(reader.lookup(["Secret 0.md"]));
    await assert.rejects(reader.materialize());
  }
});

test("a failed page read drains the group and a retry loads a complete index", async () => {
  const { open, store, state } = setup(1000);
  state.confirmedBy = "owner";
  await open().save(state);
  let reads = 0,
    active = 0;
  const reader = open({
    async fetch(key) {
      active++;
      try {
        if (++reads === 2) throw Error("unavailable page");
        await new Promise((resolve) => setTimeout(resolve, 3));
        return store.read(key);
      } finally {
        active--;
      }
    },
  });
  await reader.load({ lazy: true });
  await assert.rejects(reader.materialize(), /unavailable page/);
  assert.equal(active, 0);
  assert.equal(reads, 4);
  assert.deepEqual(await reader.materialize(), state.rows);
});
