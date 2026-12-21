// node --expose-gc test/bench/retained-years.mjs [--smoke] [--out results.json]
// Isolated synthetic vault. Only aggregate measurements leave the temp directory.
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dailyEdits, fixture, size } from "./current-fixture.mjs";
import { generateKeyPair, randomBytes } from "../../shared/crypto.mjs";
import { id } from "../../shared/wire.mjs";
import { maxChanges, hash } from "../../shared/current-wire.mjs";
import {
  IndexedFiles,
  applyPublication,
  prepareBatch,
  approveJoin,
  approveRetention,
  attestCheckpoint,
  receive,
  receiveCheckpoint,
} from "../../shared/current-client.mjs";
import { openCurrent } from "../lab-store.mjs";

const smoke = process.argv.includes("--smoke");
const out = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : null;
const DAY = 86400000,
  windowDays = 30,
  retentionMs = windowDays * DAY;
const years = smoke ? 2 : 5,
  days = smoke ? 33 : 365;
const writers = 5,
  initial = smoke ? 200 : 20000,
  final = smoke ? 300 : 50000;
const clock = () => performance.now();
const round = (n) => Math.round(n * 1000) / 1000;
function summary(values) {
  const v = values.slice().sort((a, b) => a - b);
  const p = (n) => round(v[Math.ceil(n * v.length) - 1]);
  return { n: v.length, p50: p(0.5), p95: p(0.95), max: p(1) };
}
const space = id(),
  secret = randomBytes(32).toString("base64"),
  keys = {};
const [owner, witness, reader, ...authors] = Array.from(
  { length: writers + 3 },
  () => {
    const device = id(),
      pair = generateKeyPair();
    keys[device] = pair.publicKey;
    return {
      space,
      secret,
      keys,
      device,
      privateKey: pair.privateKey,
      counter: 0,
      rev: 0,
    };
  },
);
const roster = { space, keys };
const report = {
  node: process.version,
  smoke,
  years,
  daysPerYear: days,
  writers,
  changesPerWriterDay: 20,
  windowDays,
  checkpoints: [],
  edits: [],
};
function record(section, data) {
  report[section].push(data);
  if (out) writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify({ section, ...data }));
}
const fs = statfsSync(tmpdir());
assert.ok(
  fs.bavail * fs.bsize > (smoke ? 0.25 : 3) * 2 ** 30,
  "Low free disk space",
);
const home = mkdtempSync(join(tmpdir(), "cobalt-retention-")),
  path = join(home, "bench.sqlite");
let now = Date.UTC(2021, 0, 1),
  rawBytes = 0,
  images = 0,
  removed = 0;
const db = openCurrent(path, roster, { now: () => now, retentionMs });
const empty = () => ({ files: new IndexedFiles(), names: 0, sequence: 0 });
const primary = empty(),
  peer = empty(),
  slots = [];

function save(writer, changes, times) {
  const start = clock();
  const write = prepareBatch(writer, ++writer.counter, primary, changes);
  const seq = db.publish(write);
  times.push(clock() - start);
  assert.equal(seq, primary.sequence + 1);
  const batch = hash(write.packet);
  // Project the known successful originals on one device. Its peer receives
  // only the wire representation and independently verifies the full batch.
  for (const [j, { slot, value, index, rev }] of changes.entries()) {
    const version = hash(write.bodies[j]);
    primary.files.set(slot, {
      ...value,
      version,
      batch,
      author: writer.device,
    });
    Object.assign(slots[index], { version, rev });
  }
  if (writer === owner) primary.names++;
  primary.sequence = seq;
  applyPublication(witness, peer, seq, write);
}
function grow(n) {
  const times = [];
  while (slots.length < n) {
    const changes = [];
    while (changes.length < maxChanges && slots.length < n) {
      const index = slots.length,
        slot = id(),
        value = fixture(index, 0);
      rawBytes += size(value);
      if (value.bytes) images++;
      slots.push({ slot });
      changes.push({ index, slot, value, rev: 0 });
    }
    save(owner, changes, times);
  }
  return summary(times);
}
function editYear(year) {
  const schedules = authors.map((_, p) =>
    dailyEdits(slots.length, writers, p, year),
  );
  const times = [],
    maintenance = [];
  const start = clock();
  for (let day = 1; day <= days; day++) {
    now += DAY;
    for (const [p, writer] of authors.entries()) {
      const changes = new Map();
      function flush() {
        save(writer, [...changes.values()], times);
        changes.clear();
      }
      for (const index of schedules[p]()) {
        // A repeated save always gets its own version, even within a day.
        if (changes.has(index)) flush();
        const rev = ++writer.rev;
        changes.set(index, {
          index,
          rev,
          slot: slots[index].slot,
          value: fixture(index, rev),
        });
      }
      flush();
    }
    if (day % windowDays === 0 || day === days) {
      const t = clock();
      db.confirm([
        approveRetention(owner, primary, retentionMs, now),
        approveRetention(witness, peer, retentionMs, now),
      ]);
      let count;
      while ((count = db.collect(512))) removed += count;
      maintenance.push(clock() - t);
      const total = ((year - 1) * days + day) * writers * 20;
      assert.equal(removed, Math.max(0, total - windowDays * writers * 20));
      assert.equal(db.stats().objects, slots.length + total - removed);
    }
  }
  assert.equal(
    authors.reduce((n, w) => n + w.rev, 0),
    year * days * writers * 20,
  );
  record("edits", {
    year,
    elapsedMs: round(clock() - start),
    batchMs: summary(times),
    maintenanceMs: summary(maintenance),
  });
}
function measure(mode, rounds) {
  const times = [],
    pinTimes = [],
    inventoryTimes = [];
  let encoded, bodyBytes, batchBytes, batches;
  const current = new Set(slots.map((s) => s.version));
  const expectedBatches = new Set(
    Array.from(primary.files.values(), (f) => f.batch),
  );
  for (let r = 0; r < rounds; r++) {
    global.gc?.();
    const connection = openCurrent(path, roster, { now: () => now });
    const seen = new Set(),
      packets = new Set();
    const challenge = id();
    const tp = clock();
    const proofs =
      mode === "originals"
        ? [approveJoin(owner, primary, challenge)]
        : [
            attestCheckpoint(owner, primary, challenge),
            attestCheckpoint(witness, peer, challenge),
          ];
    pinTimes.push(clock() - tp);
    const t = clock();
    const snapshot = connection.snapshot(DAY);
    inventoryTimes.push(clock() - t);
    try {
      bodyBytes = 0;
      batchBytes = 0;
      function read(kind, key) {
        const bytes = connection.read(kind, key);
        if (kind === "body") {
          assert.ok(
            current.has(key) && !seen.has(key),
            "Old or duplicate body",
          );
          seen.add(key);
          bodyBytes += bytes.length;
        } else {
          assert.ok(
            expectedBatches.has(key) && !packets.has(key),
            "Unreferenced or duplicate proof",
          );
          packets.add(key);
          batchBytes += bytes.length;
        }
        return bytes;
      }
      const result =
        mode === "originals"
          ? receive(
              reader,
              { inviter: owner.device, proof: proofs[0], challenge, snapshot },
              read,
            )
          : receiveCheckpoint(
              reader,
              {
                peers: [owner.device, witness.device],
                proofs,
                challenge,
                snapshot,
              },
              read,
            );
      times.push(clock() - t);
      assert.equal(result.files.size, slots.length);
      assert.equal(seen.size, slots.length);
      batches = packets.size;
      assert.equal(batches, mode === "originals" ? expectedBatches.size : 0);
      for (const [i, { slot, version, rev }] of slots.entries()) {
        const file = result.files.get(slot),
          original = fixture(i, rev);
        assert.equal(file.version, version);
        assert.equal(file.path, original.path);
        if (original.bytes)
          assert.ok(file.bytes.equals(original.bytes), "PNG mismatch at " + i);
        else assert.equal(file.text, original.text);
      }
      encoded =
        bodyBytes +
        batchBytes +
        Buffer.byteLength(JSON.stringify(snapshot)) +
        proofs.reduce((n, p) => n + p.length, 0);
    } finally {
      connection.release(snapshot.lease);
      connection.close();
    }
  }
  return {
    encoded,
    bodyBytes,
    batchBytes,
    batches,
    reads: slots.length,
    historyReads: 0,
    joinMs: times.map(round),
    medianMs: summary(times).p50,
    inventoryMs: summary(inventoryTimes).p50,
    pinMs: summary(pinTimes).p50,
  };
}
function checkpoint(year, createBatchMs) {
  const originals = measure("originals", 1);
  const checkpoint = measure("checkpoint", smoke ? 1 : 3);
  const disk =
    statSync(path).size +
    (statSync(path + "-wal", { throwIfNoEntry: false })?.size ?? 0);
  const stats = db.stats();
  assert.equal(stats.holds, 0);
  assert.equal(stats.files, slots.length);
  record("checkpoints", {
    year,
    ...stats,
    images,
    sequence: primary.sequence,
    rawBytes,
    removed,
    disk,
    createBatchMs,
    originals,
    checkpoint,
  });
}
try {
  checkpoint(0, grow(initial));
  for (let y = 1; y <= years; y++) {
    editYear(y);
    checkpoint(y);
  }
  checkpoint(years, grow(final));
} finally {
  db.close();
  rmSync(home, { recursive: true, force: true });
}
