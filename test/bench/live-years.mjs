// One frequently edited Markdown note, independently of the SQLite timing.
// node test/bench/live-years.mjs [--out report.json]
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { seed, type, integrate } from "../model/live-note.mjs";

const out = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : null;
const lines = Array.from(
  { length: 32 },
  (_, i) =>
    "- [ ] Check field item " + String(i).padStart(2, "0") + " · 000000",
);
const length = Buffer.byteLength(lines.join("\n"));
let current = seed(lines.join("\n"));
const results = {
  textBytes: length,
  daysPerYear: 365,
  editsPerDay: 50,
  years: [],
};
let serial = 0;
for (let year = 1; year <= 5; year++) {
  let resets = 0,
    peak = 0;
  const times = [];
  for (let day = 0; day < 365; day++) {
    for (let n = 0; n < 50; n++) {
      serial++;
      const i = (serial * 13) % lines.length;
      const at = i * (lines[0].length + 1) + lines[0].length - 6;
      const value = String(serial).padStart(6, "0");
      const before = current.generation;
      const start = performance.now();
      const edit = type(current, (body) => {
        body.delete(at, 6);
        body.insert(at, value);
      });
      current = integrate(current, edit);
      times.push(performance.now() - start);
      if (current.generation !== before) resets++;
      lines[i] = lines[i].slice(0, -6) + value;
      assert.equal(current.text, lines.join("\n"));
      peak = Math.max(peak, current.state.byteLength);
      assert.ok(peak <= 4096 + 4 * length);
    }
  }
  times.sort((a, b) => a - b);
  const p = (q) => +times[Math.ceil(times.length * q) - 1].toFixed(4);
  const row = {
    year,
    serial,
    resets,
    peakBytes: peak,
    p50Ms: p(0.5),
    p95Ms: p(0.95),
    p99Ms: p(0.99),
  };
  results.years.push(row);
  console.log(row);
  if (out) writeFileSync(out, JSON.stringify(results, null, 2) + "\n");
}
