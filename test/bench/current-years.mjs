// node --expose-gc test/bench/current-years.mjs [--smoke] [--rowid] [--out results.json]
// Only generated data in a new temporary SQLite database. Checkpoint output
// contains counts/timings and no vault, key, file or machine identifiers.
import assert from "node:assert/strict";
import {
  mkdtempSync,
  rmSync,
  statfsSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixture, kind, size, dailyEdits } from "./current-fixture.mjs";
import { Worker, isMainThread, workerData } from "node:worker_threads";
import { generateKeyPair, randomBytes } from "../../shared/crypto.mjs";
import { id } from "../../shared/wire.mjs";
import {
  IndexedFiles,
  connect,
  pin,
  prepare,
  restore,
} from "../model/encrypted-store.mjs";

const smoke = process.argv.includes("--smoke");
const rowid = process.argv.includes("--rowid"); // Original inventory layout.
const years = smoke ? 2 : 5;
const days = smoke ? 3 : 365;
const sizes = smoke ? [100, 200] : [1000, 5000, 10000, 20000];
const finalSize = smoke ? 300 : 50000;
const writers = 5;
const clock = () => performance.now();
const round = (n) => Math.round(n * 1000) / 1000;
function summary(values) {
  const v = values.slice().sort((a, b) => a - b);
  const p = (n) => round(v[Math.ceil(n * v.length) - 1]);
  return { n: v.length, p50: p(0.5), p95: p(0.95), p99: p(0.99), max: p(1) };
}

function sample(log, key, ms) {
  (log[key] ??= []).push(ms);
}

function editYear({
  path,
  roster,
  writer,
  partition,
  year,
  slots,
  start,
  days,
}) {
  const db = connect(path, roster);
  const view = { files: new IndexedFiles(), names: 0 };
  const times = {},
    changes = new Map();
  let counter = start;
  const nextDay = dailyEdits(slots.length, writers, partition, year);
  // Every author owns disjoint groups. All five write the same DB through
  // separate connections. No clock delays, user typing, or network sleeps.
  try {
    for (let day = 0; day < days; day++) {
      for (const i of nextDay()) {
        const slot = slots[i].slot;
        const value = fixture(i, ++counter);
        if (!view.files.has(slot))
          view.files.set(slot, { path: value.path, version: slots[i].version });
        const t = clock();
        const op = prepare(writer, counter, view, slot, value);
        const signed = clock();
        assert.ok(db.publish(op));
        const end = clock();
        const type = kind(i);
        sample(times, type, end - t);
        sample(times, type + "Prepare", signed - t);
        sample(times, type + "Publish", end - signed);
        view.files.set(slot, { path: value.path, version: op.next });
        changes.set(i, { version: op.next, rev: counter });
      }
    }
    return { times, changes, counter };
  } finally {
    db.close();
  }
}

async function main() {
  const out = process.argv.includes("--out")
    ? process.argv[process.argv.indexOf("--out") + 1]
    : null;
  const space = id(),
    secret = randomBytes(32).toString("base64"),
    keys = {};
  const [owner, reader, ...authors] = Array.from(
    { length: writers + 2 },
    () => {
      const device = id(),
        pair = generateKeyPair();
      keys[device] = pair.publicKey;
      return { space, secret, keys, device, privateKey: pair.privateKey };
    },
  );
  const roster = { space, keys };
  const report = {
    node: process.version,
    smoke,
    rowid,
    years,
    daysPerYear: days,
    writers,
    changesPerWriterDay: 20,
    checkpoints: [],
    edits: [],
  };
  function record(section, data) {
    report[section].push(data);
    if (out) writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
    console.log(JSON.stringify({ section, ...data }));
  }
  function checkSpace() {
    const fs = statfsSync(tmpdir());
    assert.ok(
      fs.bavail * fs.bsize > (smoke ? 1 : 8) * 2 ** 30,
      "Low free disk space",
    );
  }
  checkSpace();
  const home = mkdtempSync(join(tmpdir(), "cobalt-years-"));
  const path = join(home, "bench.sqlite");
  const db = connect(path, roster, { rowid });
  const slots = [];
  const view = { files: new IndexedFiles(), names: 0 };
  let sequence = 0,
    rawBytes = 0,
    images = 0;
  const counters = authors.map(() => 0);
  function grow(n) {
    checkSpace();
    const times = {};
    while (slots.length < n) {
      const index = slots.length,
        slot = id(),
        value = fixture(index, 0);
      const start = clock();
      const op = prepare(owner, index + 1, view, slot, value);
      assert.equal(db.publish(op), ++sequence);
      sample(times, kind(index), clock() - start);
      slots.push({ slot, version: op.next, rev: 0 });
      view.files.set(slot, { path: value.path, version: op.next });
      view.names++;
      rawBytes += size(value);
      if (value.bytes) images++;
      if (slots.length % 5000 === 0) console.log("Seeded", slots.length);
    }
    return Object.fromEntries(
      Object.entries(times).map(([key, v]) => [key, summary(v)]),
    );
  }
  function measure(year, rounds, creates) {
    checkSpace();
    const rows = slots
      .map((s) => [s.slot, s.version])
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const allowed = new Set(rows.map(([, hash]) => hash));
    const times = [],
      snapshots = [],
      pins = [];
    let encoded;
    for (let r = 0; r < rounds; r++) {
      global.gc?.();
      const connection = connect(path, roster);
      try {
        const seen = new Set();
        const tp = clock();
        const proof = pin(owner, { sequence, names: view.names, rows });
        pins.push(clock() - tp);
        const t0 = clock();
        const snapshot = connection.snapshot();
        snapshots.push(clock() - t0);
        let bytes = 0;
        const result = restore(
          reader,
          owner.device,
          proof,
          snapshot,
          (hash) => {
            assert.ok(
              allowed.has(hash) && !seen.has(hash),
              "Unexpected body read",
            );
            seen.add(hash);
            const text = connection.get(hash);
            bytes += Buffer.byteLength(text);
            return text;
          },
        );
        const elapsed = clock() - t0;
        assert.equal(seen.size, slots.length);
        assert.equal(result.files.size, slots.length);
        let actualBytes = 0;
        for (const [index, { slot, rev, version }] of slots.entries()) {
          const actual = result.files.get(slot),
            expected = fixture(index, rev);
          assert.equal(actual.version, version);
          assert.equal(actual.path, expected.path);
          if (expected.bytes)
            assert.ok(
              actual.bytes.equals(expected.bytes),
              "PNG mismatch at " + index,
            );
          else assert.equal(actual.text, expected.text);
          actualBytes += size(actual);
        }
        assert.equal(actualBytes, rawBytes);
        encoded =
          bytes +
          Buffer.byteLength(JSON.stringify(snapshot)) +
          Buffer.byteLength(proof);
        times.push(elapsed);
        console.log(
          "Verified",
          slots.length,
          "files, year",
          year,
          "round",
          r + 1,
          "ms",
          Math.round(elapsed),
        );
      } finally {
        connection.close();
      }
    }
    const disk =
      statSync(path).size +
      (statSync(path + "-wal", { throwIfNoEntry: false })?.size ?? 0);
    record("checkpoints", {
      year,
      files: slots.length,
      images,
      sequence,
      rawBytes,
      encoded,
      disk,
      historyReads: 0,
      reads: slots.length,
      joinMs: times.map(round),
      medianMs: summary(times).p50,
      inventoryMs: summary(snapshots).p50,
      pinMs: summary(pins).p50,
      createMs: creates,
    });
  }
  try {
    for (const n of sizes) {
      const creates = grow(n);
      measure(0, smoke ? 1 : n === sizes.at(-1) ? 3 : 1, creates);
    }
    for (let year = 1; year <= years; year++) {
      checkSpace();
      const started = clock();
      const data = await Promise.all(
        authors.map(
          (writer, partition) =>
            new Promise((resolve, reject) => {
              const w = new Worker(new URL(import.meta.url), {
                workerData: {
                  path,
                  roster,
                  writer,
                  partition,
                  year,
                  slots,
                  start: counters[partition],
                  days,
                },
              });
              let result;
              w.once("message", (v) => {
                result = v;
              });
              w.once("error", reject);
              w.once("exit", (code) =>
                code || !result
                  ? reject(Error("Writer failed: " + code))
                  : resolve(result),
              );
            }),
        ),
      );
      const all = {};
      for (const [partition, { counter, times, changes }] of data.entries()) {
        assert.equal(counter - counters[partition], days * 20);
        counters[partition] = counter;
        sequence += days * 20;
        for (const [i, change] of changes) Object.assign(slots[i], change);
        for (const [key, v] of Object.entries(times))
          (all[key] ??= []).push(...v);
      }
      record("edits", {
        year,
        elapsedMs: round(clock() - started),
        ms: Object.fromEntries(
          Object.entries(all).map(([k, v]) => [k, summary(v)]),
        ),
      });
      measure(year, smoke ? 1 : 3);
    }
    measure(years, smoke ? 1 : 2, grow(finalSize));
  } finally {
    db.close();
    rmSync(home, { recursive: true, force: true });
  }
}

if (isMainThread) await main();
else {
  const { parentPort } = await import("node:worker_threads");
  parentPort.postMessage(editYear(workerData));
}
