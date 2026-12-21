// Synthetic current-state workload. Writes only to an isolated, generated
// directory. Keep the private fixture keys out of benchmark evidence.
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  statfsSync,
  rmSync,
  existsSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { clients } from "../../scripts/fixtures.mjs";
import { openCurrent } from "../lab-store.mjs";
import {
  IndexedFiles,
  applyPublication,
  prepareBatch,
  inventory,
} from "../../shared/current-client.mjs";
import { id } from "../../shared/wire.mjs";
import { fixture, size } from "./current-fixture.mjs";

const small = process.argv.includes("--smoke");
const fresh = process.argv.includes("--fresh-only");
const sizeFlag = process.argv.indexOf("--size");
const sizes = (small ? [500, 1000] : [50000, 100000]).filter(
  (n) => sizeFlag < 0 || n === Number(process.argv[sizeFlag + 1]),
);
assert.ok(sizes.length, "Unsupported fixture size");
assert.ok(
  !(fresh && process.argv.includes("--final-only")),
  "Choose one checkpoint",
);
const years = small ? 1 : 10;
const days = small ? 5 : 365;
const flag = process.argv.indexOf("--resume");
const stage =
  process.argv.includes("--stage") || process.argv.includes("--stage-vault");
assert.ok(!stage || !small, "Use the full decade workload for the iOS fixture");
assert.ok(
  !(flag >= 0 && process.argv.includes("--seed-only")),
  "Seed a new workload before resuming it",
);
mkdirSync(".lab", { recursive: true, mode: 0o700 });
const prefix = resolve(".lab/decade-");
const home = flag < 0 ? mkdtempSync(prefix) : resolve(process.argv[flag + 1]);
assert.equal(home.slice(0, -6), prefix);
console.log("Workload directory", home);
function space() {
  const fs = statfsSync(home);
  assert.ok(
    fs.bavail * fs.bsize > 5 * 2 ** 30,
    "Insufficient free disk for synthetic history",
  );
}
function seed(count) {
  const {
    devices: [owner, reader],
    roster,
  } = clients();
  const client = { ...reader, inviter: owner.device };
  let day = 0;
  const db = openCurrent(join(home, count + ".sqlite"), roster, {
    now: () => day * 86400000,
  });
  const slots = Array.from({ length: count }, () => id());
  const view = { files: new IndexedFiles(), names: 0, sequence: 0 };
  const revisions = new Uint32Array(count);
  let edits = 0,
    photoEdits = 0,
    largeEdits = 0,
    raw = 0,
    images = 0;
  const value = (i, r) => {
    // Repeated, multi-megabyte PDF-sized binary payloads alongside actual PNGs.
    if (i === 16 || i === 36)
      return {
        path: "Attachments/" + i + ".pdf",
        bytes: Buffer.alloc(
          i === 16 ? 4 * 1024 * 1024 : 12 * 1024 * 1024,
          r % 251,
        ),
      };
    return fixture(i, r);
  };
  function batch(indices, initial = false) {
    const changes = indices.map((i) => {
      const item = value(i, initial ? 0 : ++revisions[i]);
      if (initial) {
        raw += size(item);
        if (item.path.endsWith(".png")) images++;
      } else {
        edits++;
        if (item.path.endsWith(".png")) photoEdits++;
        if (item.path.endsWith(".pdf")) largeEdits++;
      }
      return { slot: slots[i], value: item };
    });
    const write = prepareBatch(owner, view.sequence + 1, view, changes);
    const seq = db.publish(write);
    assert.equal(seq, view.sequence + 1);
    applyPublication(owner, view, seq, write);
  }
  function record(year) {
    const snapshot = db.snapshot();
    assert.deepEqual(snapshot, inventory(view));
    const report = {
      count,
      year,
      day,
      edits,
      photoEdits,
      largeEdits,
      images,
      raw,
      sequence: view.sequence,
    };
    writeFileSync(
      join(home, count + "-" + year + ".json"),
      JSON.stringify({ owner, client, snapshot, report, active: slots[0] }),
      { mode: 0o600 },
    );
    console.log(JSON.stringify(report));
  }
  try {
    for (let start = 0; start < count; start += 64) {
      if (start % 6400 === 0) space();
      batch(
        Array.from(
          { length: Math.min(64, count - start) },
          (_, j) => j + start,
        ),
        true,
      );
    }
    record(0);
    if (fresh) return;
    let random = 98711;
    const pick = (n) => {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0;
      return Math.floor((random / 4294967296) * n);
    };
    for (let year = 1; year <= years; year++) {
      space();
      for (let d = 0; d < days; d++) {
        day++;
        for (let half = 0; half < 2; half++) {
          const indices = new Set([0]);
          if (!half && d === 0) indices.add(year % 2 === 1 ? 16 : 36);
          const choose = (offset) => (2 + pick(count / 20 - 2)) * 20 + offset;
          for (let i = 0; i < (half ? 2 : 3); i++)
            indices.add(choose(18 + pick(2)));
          indices.add(choose(17));
          while (indices.size < 50) indices.add(choose(pick(17)));
          batch([...indices]);
        }
      }
      if (year === 1 || year === 5 || year === years) record(year);
      else console.log("Completed year", year, "for", count);
    }
  } finally {
    db.close();
  }
}
if (flag < 0) for (const count of sizes) seed(count);
if (!process.argv.includes("--seed-only")) {
  const { measure } = await import("./current-decade-read.mjs");
  const results = [];
  const out = process.argv.indexOf("--out");
  const checkpoints = fresh
    ? [0]
    : small
      ? [0, 1]
      : process.argv.includes("--final-only")
        ? [10]
        : [0, 1, 5, 10];
  for (const count of sizes)
    for (const year of checkpoints) {
      const file = join(home, count + "-" + year + ".json");
      assert.ok(existsSync(file));
      const row = await measure(home, JSON.parse(readFileSync(file, "utf8")));
      results.push(row);
      console.log(JSON.stringify(row));
      if (out >= 0)
        writeFileSync(
          process.argv[out + 1],
          JSON.stringify({ node: process.version, results }, null, 2) + "\n",
        );
    }
  if (flag < 0 && !stage) rmSync(home, { recursive: true, force: true });
}
