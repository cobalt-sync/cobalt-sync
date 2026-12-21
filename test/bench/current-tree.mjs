// Local, warm metadata comparison. No relay, disk, file bodies or simulated RTT.
// node test/bench/current-tree.mjs [--out evidence/current-tree.json]
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { clients } from "../../scripts/fixtures.mjs";
import { inventory, confirmAuthor } from "../../shared/current-client.mjs";
import {
  commitment,
  hash,
  json,
  stamp,
  maxChanges,
} from "../../shared/current-wire.mjs";
import { id } from "../../shared/wire.mjs";
import { InventoryTree } from "../model/current-tree.mjs";

const {
  devices: [owner, reader],
} = clients();
const client = { ...reader, inviter: owner.device };
const out = process.argv.indexOf("--out");
const sizes = process.argv.includes("--smoke") ? [1000] : [1000, 10000, 100000];
const results = [];
const millis = (start) => +(performance.now() - start).toFixed(3);
const median = (xs) =>
  xs.slice().sort((a, b) => a - b)[Math.floor(xs.length / 2)];
for (const count of sizes) {
  const view = { files: new Map(), sequence: 0, names: 0 };
  const slots = Array.from({ length: count }, (_, i) =>
    hash(json(["slot", i])).slice(0, 48),
  );
  function edit(offset, n) {
    const rows = [];
    let batch;
    for (let i = 0; i < n; i++) {
      if (i % maxChanges === 0) batch = hash(json(["batch", ++view.sequence]));
      // Coprime stride gives distinct slots for each offline window.
      const slot = slots[(offset + i * 7919) % count];
      const version = hash(json([batch, slot]));
      view.files.set(slot, { batch, version, author: owner.device });
      rows.push([batch, slot, version, owner.device]);
    }
    return rows;
  }
  edit(0, count);
  view.names = view.sequence;
  const initial = inventory(view);
  const started = performance.now();
  const author = new InventoryTree(initial);
  const buildMs = millis(started);
  const copy = new InventoryTree(initial);
  const trials = [];
  for (const changed of [1, 100, Math.floor(count / 10), count].filter(
    (n, i, all) => all.indexOf(n) === i,
  )) {
    const observations = [];
    const repeats = changed === 1 ? 11 : 1;
    for (let i = changed === 1 ? -2 : 0; i < repeats; i++) {
      const rows = edit((i + 2) * 2377, changed);
      const challenge = id();
      let flat;
      function full() {
        const before = performance.now();
        const snapshot = inventory(view);
        const proof = stamp(owner, "author", [challenge, commitment(snapshot)]);
        const message = json(snapshot);
        const decoded = JSON.parse(message);
        confirmAuthor(client, challenge, proof, commitment(decoded));
        flat = {
          ms: millis(before),
          bytes: message.length + proof.length,
          rows: decoded.rows.length,
        };
      }
      let tree;
      function incremental() {
        const before = performance.now();
        const rehashed = author.update(view, rows);
        const proof = author.proof(owner, challenge);
        const stats = copy.pull(client, challenge, proof, (p) =>
          author.read(p),
        );
        tree = {
          ms: millis(before),
          ...stats,
          bytes: stats.bytes + proof.length,
          rehashed,
        };
      }
      if (i % 2) {
        full();
        incremental();
      } else {
        incremental();
        full();
      }
      if (changed === 1) assert.equal(tree.rehashed, 5);
      if (i >= 0) observations.push({ flat, tree });
    }
    const golden = inventory(view);
    assert.deepEqual(author.snapshot(), golden);
    assert.deepEqual(copy.snapshot(), golden);
    const summary = (key) =>
      Object.fromEntries(
        Object.keys(observations[0][key]).map((k) => [
          k,
          median(observations.map((o) => o[key][k])),
        ]),
      );
    const trial = {
      changed,
      repeats,
      flat: summary("flat"),
      tree: summary("tree"),
      observations,
    };
    console.log(
      count,
      JSON.stringify({ changed, flat: trial.flat, tree: trial.tree }),
    );
    trials.push(trial);
  }
  results.push({ count, buildMs, trials });
}
if (out >= 0)
  writeFileSync(
    process.argv[out + 1],
    JSON.stringify(
      {
        node: process.version,
        scope:
          "Warm in-process metadata, author update and receiver verification. JSON payloads plus binary signature packet. Excludes connection, requests, framing, file bodies, persistence and initial tree builds. Timings for one edit are medians after two warmups. Larger windows are single trials with the net updates applied together.",
        results,
      },
      null,
      2,
    ) + "\n",
  );
