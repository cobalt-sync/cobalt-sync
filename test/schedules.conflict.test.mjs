import test from "node:test";
import assert from "node:assert/strict";
import { renameSync } from "node:fs";
import { join } from "node:path";
import * as Y from "yjs";
import { lab, originals, settle } from "./replicas.mjs";
import { scan } from "../shared/node-disk.mjs";

// Deterministic workload and network decisions. Never seed the production
// signature keys, actor IDs, revision IDs or nonces to make a test reproduce.
function random(seed) {
  let state = seed;
  const int = (n) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * n);
  };
  function shuffle(values) {
    const out = values.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = int(i + 1);
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  }
  return { int, shuffle };
}

function live(x, path, find, insert) {
  const row = x.files.disk.get(path);
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, x.files.history.note(row).state);
    const text = doc.getText("body");
    const pos = text.toString().indexOf(find);
    assert(pos >= 0);
    let update;
    doc.once("update", (u) => (update = u));
    doc.transact(() => {
      text.delete(pos, find.length);
      text.insert(pos, insert);
    });
    x.files.edit(row, update, text.toString());
  } finally {
    doc.destroy();
  }
}

// A branch is a FIFO of dependent events. Interleave only independent
// branches. Some devices process intermediate states, others skip the last
// events until retry. No untrusted child is accepted before its parent.
async function deliver(x, branches, rng, trace) {
  const queues = branches.map((b) => b.slice());
  const plan = [];
  for (;;) {
    const active = queues.flatMap((q, i) => (q.length ? [i] : []));
    if (!active.length) break;
    const i = active[rng.int(active.length)];
    plan.push([i, queues[i].shift()]);
  }
  const crash = rng.int(plan.length);
  const limit = 1 + rng.int(plan.length);
  const schedule = [];
  trace.push(schedule);
  for (const [index, [i, frame]] of plan.slice(0, limit).entries()) {
    const repeated = rng.int(2);
    const project = rng.int(2);
    schedule.push([i, !!repeated, !!project, crash === index]);
    x.files.accept(frame);
    if (repeated) x.files.accept(frame);
    if (project) await x.files.sync({ budget: 1 });
    if (crash === index) x.files = x.start();
  }
}

async function run(t, seed, trace) {
  const rng = random(seed);
  const group = lab(t);
  const { devices, serverFrames } = group;
  const eol = seed % 2 ? "\n" : "\r\n";
  const line = (s) => s + eol;
  let folder = "Journal";
  const note = () => folder + "/Log.md";
  const data = () => folder + "/Points.json";
  const fields = ["alfa", "bravo", "charlie"];
  const render = (values) =>
    line("# Log") +
    line("") +
    line("Crew:: " + values[0]) +
    line("- [ ] " + values[1] + " 📅 2026-12-01") +
    line("## " + values[2]) +
    line("![[Media/Sunrise.png|640]]");
  const notes = [render(fields)];
  const snapshots = [JSON.stringify({ position: [0, 0] })];
  const a = devices[0];
  a.put(note(), notes[0]);
  a.put(data(), snapshots[0]);
  await a.push();
  for (const x of devices) await x.pull();
  const noteId = a.files.disk.get(note()).file;
  const dataId = a.files.disk.get(data()).file;

  for (let round = 1; round <= 3; round++) {
    const roles = rng.shuffle(["editor", "plugin", "writer"]);
    const order = rng.shuffle([0, 1, 2]);
    const mover = rng.int(3);
    const next = "Log " + round + " 🧭";
    const changed = fields.map(
      (_, i) => "v" + round + "d" + i + "s" + rng.int(99999),
    );
    const branches = [[], [], []];
    const step = { round, roles, order, mover, changed, deliveries: [] };
    trace.push(step);
    for (const i of order) {
      const x = devices[i];
      const start = serverFrames.length;
      const local = fields.slice();
      local[i] = changed[i];
      notes.push(render(local));
      const json = JSON.stringify({ position: [round, i], source: roles[i] });
      snapshots.push(json);
      const writes = rng.shuffle([
        [note(), render(local)],
        [data(), json],
      ]);
      if (roles[i] === "editor") live(x, note(), fields[i], local[i]);
      // A plugin notifies each save separately, an external writer is
      // discovered at rescan, and the editor's delayed save is an echo.
      for (const [name, value] of writes) {
        x.put(name, value);
        if (roles[i] === "plugin") await x.push(name);
      }
      if (roles[i] === "writer") await x.push();
      if (roles[i] === "editor") await x.push(...writes.map(([name]) => name));
      if (i === mover) {
        renameSync(join(x.dir, folder), join(x.dir, next));
        await x.files.sync({ moves: [[folder, next]] });
      }
      branches[i] = serverFrames.slice(start);
    }
    for (const x of devices) await deliver(x, branches, rng, step.deliveries);
    folder = next;
    fields.splice(0, 3, ...changed);
    // Fill the omitted tail from the durable feed. Every expected line is
    // calculated from the independent model above, never from a replica.
    for (const x of devices) {
      await x.pull();
      assert.deepEqual(scan(x.dir).sort(), [note(), data()]);
      assert.equal(x.get(note()), render(fields));
      assert(snapshots.slice(-3).includes(x.get(data())));
      assert.equal(x.get(data()), a.get(data()));
      assert.equal(x.files.disk.get(note()).file, noteId);
      assert.equal(x.files.disk.get(data()).file, dataId);
    }
  }
  await settle(group);
  for (const x of devices) {
    originals(x, noteId, notes);
    originals(x, dataId, snapshots);
  }
}

const start = Number(process.env.COBALT_SYNC_SEED ?? 1);
const count = Number(
  process.env.COBALT_SYNC_CASES ?? (process.env.COBALT_SYNC_SEED === undefined ? 6 : 1),
);
assert(
  Number.isInteger(start) && start >= 0 && start <= 0xffffffff,
  "Use an unsigned 32-bit COBALT_SYNC_SEED",
);
assert(
  Number.isInteger(count) && count > 0 && count <= 10000,
  "COBALT_SYNC_CASES must be 1–10000",
);
for (let i = 0; i < count; i++) {
  const seed = (start + i) >>> 0;
  test(
    "editor + plugin + external saves through partitions, directory moves and restarts · seed " +
      seed,
    async (t) => {
      const trace = [];
      try {
        await run(t, seed, trace);
      } catch (error) {
        t.diagnostic("COBALT_SYNC_SEED=" + seed + " COBALT_SYNC_CASES=1");
        t.diagnostic(JSON.stringify(trace));
        throw error;
      }
    },
  );
}
