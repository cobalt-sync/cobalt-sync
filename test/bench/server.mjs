// Server storage benchmark: does each request get slower as the log grows?
//
//   node test/bench/server.mjs --steps 10000,100000,300000 --out file.json
//
// Appends synthetic frames of realistic size (one in a hundred is a large
// file piece stored outside the database) and times append, duplicate
// check, pulls at the start, middle and end of the log, the server's
// startup check, records, and a backup.
import { mkdtempSync, writeFileSync, rmSync, statSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { randomBytes } from "node:crypto";
import { openStorage } from "../../server/storage/index.mjs";
import { id } from "../../shared/wire.mjs";

const arg = (name, fallback) => {
  const i = process.argv.indexOf("--" + name);
  return i < 0 ? fallback : process.argv[i + 1];
};
const STEPS = String(arg("steps", "10000,100000")).split(",").map(Number);
const OUT = arg("out", "");
const dir = mkdtempSync(join(tmpdir(), "cobalt-server-bench-"));
const small = randomBytes(3000).toString("base64"); // ~4 KB, like a signed edit
const large = randomBytes(150000).toString("base64"); // ~200 KB file piece
const frame = (n) => JSON.stringify({ id: id(), n, body: n % 100 === 0 ? large : small });
const median = (list) => { const s = [...list].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };
const ms = (n) => +n.toFixed(3);
function size(path) {
  let total = 0;
  for (const e of readdirSync(path, { withFileTypes: true }))
    total += e.isDirectory() ? size(join(path, e.name)) : statSync(join(path, e.name)).size;
  return total;
}

let storage = await openStorage({ dir });
let count = 0;
const ids = [];
const results = [];
for (const step of STEPS) {
  const t0 = performance.now();
  while (count < step) {
    const text = frame(count);
    const fid = JSON.parse(text).id;
    await storage.append(fid, text);
    if (count % 997 === 0) ids.push([fid, text]);
    count++;
  }
  const fill = performance.now() - t0;
  // Append latency at this size.
  const append = [];
  for (let i = 0; i < 200; i++) {
    const text = frame(count);
    const t = performance.now();
    await storage.append(JSON.parse(text).id, text);
    append.push(performance.now() - t);
    count++;
  }
  // Retried frame (duplicate check by id).
  const dup = [];
  for (let i = 0; i < 50; i++) {
    const [fid, text] = ids[Math.floor(Math.random() * ids.length)];
    const t = performance.now();
    await storage.append(fid, text);
    dup.push(performance.now() - t);
  }
  // Pull a page of 64 at the start, middle and end.
  const pull = async (after) => {
    const times = [];
    for (let i = 0; i < 20; i++) {
      const t = performance.now();
      await storage.since(after, 64);
      times.push(performance.now() - t);
    }
    return median(times);
  };
  const head = await storage.head();
  const pullStart = await pull(1), pullMiddle = await pull(Math.floor(head / 2)), pullEnd = await pull(head - 64);
  const headTimes = [];
  for (let i = 0; i < 50; i++) { const t = performance.now(); await storage.head(); headTimes.push(performance.now() - t); }
  // Records (members, sessions): add prunes expired rows first.
  const recordTimes = [];
  for (let i = 0; i < 50; i++) { const t = performance.now(); await storage.records.add("bench", id(), { i }, Date.now() + 60000); recordTimes.push(performance.now() - t); }
  // Restart: the startup check runs again.
  await storage.close();
  const r0 = performance.now();
  storage = await openStorage({ dir });
  const startupMs = performance.now() - r0;
  // Backup.
  const dest = join(dir, "backup-" + step + ".sqlite");
  const b0 = performance.now();
  storage.backup?.(dest);
  const backupMs = performance.now() - b0;
  const backupMB = statSync(dest).size / 1048576;
  rmSync(dest);
  const row = {
    frames: head,
    storeMB: +(size(dir) / 1048576).toFixed(1),
    appendMs: ms(median(append)),
    retryMs: ms(median(dup)),
    pullStartMs: ms(pullStart),
    pullMiddleMs: ms(pullMiddle),
    pullEndMs: ms(pullEnd),
    headMs: ms(median(headTimes)),
    recordAddMs: ms(median(recordTimes)),
    startupMs: Math.round(startupMs),
    backupMs: Math.round(backupMs),
    backupMB: +backupMB.toFixed(1),
    fillSeconds: Math.round(fill / 1000),
  };
  results.push(row);
  console.log(JSON.stringify(row));
  if (OUT) writeFileSync(OUT, JSON.stringify(results, null, 1));
}
await storage.close();
rmSync(dir, { recursive: true, force: true });
