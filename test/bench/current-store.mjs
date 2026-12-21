// Local encrypted SQLite read and verification cost. No networking, UI or
// vault projection. Run with node test/bench/current-store.mjs.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { clients } from "../../scripts/fixtures.mjs";
import { id } from "../../shared/wire.mjs";
import {
  IndexedFiles,
  connect,
  pin,
  prepare,
  restore,
} from "../model/encrypted-store.mjs";

const {
  devices: [owner, reader],
  roster,
} = clients();
const home = mkdtempSync(join(tmpdir(), "cobalt-current-bench-"));
const path = join(home, "model.sqlite");
const db = connect(path, roster);
const view = { files: new IndexedFiles(), names: 0, sequence: 0 };

function write(slot, value) {
  const op = prepare(owner, view.sequence + 1, view, slot, value);
  assert.equal(db.publish(op), view.sequence + 1);
  view.sequence++;
  if (op.names !== null) view.names++;
  view.files.set(slot, { ...value, version: op.next });
}

function measure(edits) {
  const rows = [...view.files]
    .map(([key, v]) => [key, v.version])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const proof = pin(owner, {
    sequence: view.sequence,
    names: view.names,
    rows,
  });
  const allowed = new Set(rows.map(([, hash]) => hash));
  const samples = [];
  let bytes;
  for (let round = 0; round < 5; round++) {
    const connection = connect(path, roster);
    try {
      const seen = new Set();
      let total = 0;
      const start = performance.now();
      const snapshot = connection.snapshot();
      const result = restore(reader, owner.device, proof, snapshot, (hash) => {
        assert.ok(allowed.has(hash) && !seen.has(hash));
        seen.add(hash);
        const text = connection.get(hash);
        total += Buffer.byteLength(text);
        return text;
      });
      samples.push(Math.round(performance.now() - start));
      assert.deepEqual(result.files, view.files);
      assert.equal(seen.size, rows.length);
      bytes =
        total +
        Buffer.byteLength(JSON.stringify(snapshot)) +
        Buffer.byteLength(proof);
    } finally {
      connection.close();
    }
  }
  console.log(
    JSON.stringify({
      edits,
      objects: rows.length,
      bytes,
      samples,
      medianMs: [...samples].sort((a, b) => a - b)[2],
    }),
  );
  return bytes;
}

try {
  const slots = Array.from({ length: 1000 }, () => id());
  for (const [i, slot] of slots.entries())
    write(slot, {
      path: "Bench/" + i + ".md",
      text: "# Note " + i + "\nDay 00000",
    });
  const baseline = measure(0);
  for (let i = 1; i <= 30000; i++) {
    write(slots[0], {
      path: "Bench/0.md",
      text: "# Note 0\nDay " + String(i).padStart(5, "0"),
    });
    if (i === 2000 || i === 30000)
      assert.ok(Math.abs(measure(i) - baseline) <= 8);
  }
} finally {
  db.close();
  rmSync(home, { recursive: true, force: true });
}
