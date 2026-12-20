import test from "node:test";
import assert from "node:assert/strict";
import {
  appendFileSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { lab } from "./replicas.mjs";
import { sealLocal } from "../shared/local.mjs";

const journal = (x) => join(x.home, "journal");
const names = (x) => readdirSync(journal(x)).sort();
const rows = (files) =>
  [...files.disk.values()].map((r) => r.path + ":" + r.body).sort();

test("each save appends only what changed, and a restart restores it", async (t) => {
  const {
    devices: [a],
  } = lab(t);
  for (let i = 0; i < 300; i++) a.put("Notes/" + i + ".md", "note " + i);
  await a.push();
  const [checkpoint] = names(a).filter((n) => n.endsWith(".json"));
  const log = join(journal(a), checkpoint.replace(".json", ".log"));
  const before = statSync(log, { throwIfNoEntry: false })?.size ?? 0;
  a.put("Notes/7.md", "edited");
  await a.push();
  // One short line, not the 300-row checkpoint.
  const added = statSync(log).size - before;
  assert(added > 0 && added < 4096, String(added));
  const expected = rows(a.files);
  a.files = a.start();
  assert.deepEqual(rows(a.files), expected);
});

test("only a device that never synced is offered first sync", async (t) => {
  const {
    devices: [a],
  } = lab(t);
  assert.equal(a.files.loaded, false);
  a.put("One.md", "one");
  await a.push();
  a.files = a.start();
  assert.equal(a.files.loaded, true);
});

test("a torn last line is ignored, and the next save starts a new checkpoint", async (t) => {
  const {
    devices: [a],
  } = lab(t);
  a.put("One.md", "one");
  await a.push();
  a.put("Two.md", "two");
  await a.push();
  const expected = rows(a.files);
  const [log] = names(a).filter((n) => n.endsWith(".log"));
  appendFileSync(join(journal(a), log), '{"local":1,"box":"AAAA');
  a.files = a.start();
  assert.deepEqual(rows(a.files), expected);
  a.put("Three.md", "three");
  await a.push();
  // The edit after the torn line survives the next restart.
  const later = rows(a.files);
  a.files = a.start();
  assert.deepEqual(rows(a.files), later);
  assert(later.some((r) => r.startsWith("Three.md:")));
  assert(!names(a).includes(log));
});

test("a log rewrites its checkpoint once it outgrows it, and older files go", async (t) => {
  const {
    devices: [a],
  } = lab(t);
  a.put("Busy.md", "start");
  await a.push();
  for (let i = 0; i < 400; i++) {
    a.put("Busy.md", "edit " + i);
    await a.push();
  }
  const files = names(a);
  // One checkpoint and at most its log remain.
  assert(files.length <= 2, files.join());
  const expected = rows(a.files);
  a.files = a.start();
  assert.deepEqual(rows(a.files), expected);
});

test("a beta.9 projection and marks file are read, then replaced", async (t) => {
  const {
    devices: [a],
  } = lab(t);
  for (let i = 0; i < 5; i++) a.put("Old " + i + ".md", "text " + i);
  await a.push();
  const expected = rows(a.files);
  // Write the old layout: one projection.json, marks.json, no journal.
  const legacy = {
    type: "projection",
    count: a.files.history.count,
    rows: [...a.files.disk.values()],
  };
  writeFileSync(
    join(a.home, "projection.json"),
    sealLocal(a.files.c, "projection.json", legacy),
  );
  writeFileSync(
    join(a.home, "marks.json"),
    sealLocal(a.files.c, "marks.json", { type: "marks", rows: [] }),
  );
  rmSync(journal(a), { recursive: true });
  a.files = a.start();
  // An upgraded device has synced before: no first-sync review.
  assert.equal(a.files.loaded, true);
  assert.deepEqual(rows(a.files), expected);
  a.put("New.md", "new");
  await a.push();
  assert.throws(() => readFileSync(join(a.home, "projection.json")));
  assert.throws(() => readFileSync(join(a.home, "marks.json")));
  const later = rows(a.files);
  a.files = a.start();
  assert.deepEqual(rows(a.files), later);
});
