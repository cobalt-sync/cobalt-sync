// Isolate sorted inventory reads from encryption, body reads and history.
// node test/bench/current-inventory.mjs [--out report.json]
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { digest } from "../../shared/files.mjs";

const out = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : null;
const home = mkdtempSync(join(tmpdir(), "cobalt-inventory-"));
const db = new DatabaseSync(join(home, "inventory.sqlite"));
const slots = Array.from({ length: 20000 }, (_, i) =>
  digest("slot" + i).slice(0, 48),
);
const tables = ["ordinary", "clustered"];
const results = [];
try {
  db.exec("PRAGMA journal_mode=WAL");
  const writers = tables.map((table, i) => {
    db.exec(
      "CREATE TABLE " +
        table +
        " (slot TEXT PRIMARY KEY, hash TEXT NOT NULL)" +
        (i ? " WITHOUT ROWID" : ""),
    );
    return db.prepare("INSERT OR REPLACE INTO " + table + " VALUES (?, ?)");
  });
  let seed = 7;
  for (let year = 0; year <= 5; year++) {
    db.exec("BEGIN");
    for (let i = 0; i < (year ? 36500 : 20000); i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const index = !year
        ? i
        : i % 20 < 8
          ? Math.floor(i / 20) % 5
          : Math.floor((seed / 4294967296) * slots.length);
      const hash = digest(year + "/" + i);
      for (const stmt of writers) stmt.run(slots[index], hash);
    }
    db.exec("COMMIT");
    const ms = { ordinary: [], clustered: [] };
    for (let trial = 0; trial < 14; trial++) {
      let expected;
      for (const table of trial % 2 ? tables.slice().reverse() : tables) {
        const t = performance.now();
        const rows = db
          .prepare("SELECT slot, hash FROM " + table + " ORDER BY slot")
          .all()
          .map(({ slot, hash }) => [slot, hash]);
        const elapsed = performance.now() - t;
        if (trial >= 2) ms[table].push(elapsed);
        assert.equal(rows.length, slots.length);
        if (expected) assert.deepEqual(rows, expected);
        expected = rows;
      }
    }
    const median = (v) => {
      const a = v.sort((x, y) => x - y);
      return +((a[5] + a[6]) / 2).toFixed(3);
    };
    results.push({
      year,
      ordinaryMs: median(ms.ordinary),
      clusteredMs: median(ms.clustered),
    });
  }
  console.table(results);
  if (out) writeFileSync(out, JSON.stringify(results, null, 2) + "\n");
} finally {
  db.close();
  rmSync(home, { recursive: true, force: true });
}
