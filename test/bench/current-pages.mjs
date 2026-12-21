// A client, an approving device and a synthetic relay in one Node process.
// Only ciphertext and public snapshot rows traverse the loopback socket.
// node --expose-gc test/bench/current-pages.mjs [--smoke] [--out file.json]
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocket, WebSocketServer } from "ws";
import { clients } from "../../scripts/fixtures.mjs";
import { id } from "../../shared/wire.mjs";
import { maxChanges } from "../../shared/current-wire.mjs";
import {
  IndexedFiles,
  prepareBatch,
  applyPublication,
  attestAuthor,
} from "../../shared/current-client.mjs";
import { packPage, openDownload } from "../../shared/current-pages.mjs";
import { openCurrent } from "../lab-store.mjs";
import { fixture, size } from "./current-fixture.mjs";

const smoke = process.argv.includes("--smoke");
const out = process.argv.includes("--out")
  ? process.argv[process.argv.indexOf("--out") + 1]
  : null;
const files = smoke ? 300 : 5000;
const {
  devices: [writer, reader],
  roster,
} = clients(2);
const slots = Array.from({ length: files }, () => id());
const source = { files: new IndexedFiles(), names: 0, sequence: 0 };
const home = mkdtempSync(join(tmpdir(), "cobalt-pages-"));
const db = openCurrent(join(home, "pages.sqlite"), roster);
const token = id();
const relay = new WebSocketServer({
  host: "127.0.0.1",
  port: 0,
  maxPayload: 32768,
  perMessageDeflate: false,
  verifyClient: ({ req }) => req.headers.authorization === "Bearer " + token,
});
relay.on("connection", (socket) => {
  socket.on("error", () => socket.terminate());
  socket.on("message", (bytes) => {
    try {
      const q = JSON.parse(bytes.toString());
      socket.send(
        q === "snapshot"
          ? JSON.stringify(db.snapshot(60000))
          : packPage(db.read, q),
      );
    } catch {
      socket.close(1008);
    }
  });
});
const report = {
  node: process.version,
  smoke,
  files,
  images: files / 10,
  rawBytes: 0,
  results: [],
};
function replace(start, count, rev) {
  const changes = Array.from({ length: count }, (_, j) => ({
    slot: slots[start + j],
    value: fixture(start + j, rev),
  }));
  const write = prepareBatch(writer, source.sequence + 1, source, changes);
  const seq = db.publish(write);
  applyPublication(writer, source, seq, write);
  if (!rev) for (const change of changes) report.rawBytes += size(change.value);
}

async function run(scenario, refresh, cache = new Map()) {
  global.gc?.();
  const client = new WebSocket("ws://127.0.0.1:" + relay.address().port, {
    headers: { authorization: "Bearer " + token },
    perMessageDeflate: false,
  });
  let requests = 0,
    requestBytes = 0,
    downloadBytes = 0,
    pages = 0;
  function ask(query) {
    const text = JSON.stringify(query);
    requestBytes += Buffer.byteLength(text);
    requests++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        client.terminate();
      }, 15000);
      function end() {
        clearTimeout(timer);
        client.off("close", failed);
        client.off("error", failed);
        client.off("message", receive);
      }
      function failed() {
        end();
        reject(Error("Loopback disconnected"));
      }
      function receive(bytes) {
        end();
        downloadBytes += bytes.length;
        resolve(bytes);
      }
      client.once("close", failed);
      client.once("error", failed);
      client.once("message", receive);
      client.send(text);
    });
  }
  let snapshot;
  try {
    await once(client, "open");
    // Pairing exchanges the challenge and signed commitment separately.
    const challenge = id(),
      proof = attestAuthor(writer, source, challenge);
    const start = performance.now();
    snapshot = JSON.parse((await ask("snapshot")).toString());
    const previous = cache.size;
    const result = await refresh(
      { snapshot, inviter: writer.device, proof, challenge },
      (items) => {
        assert.ok(items.every(([kind]) => kind === "body"));
        pages++;
        return ask(items);
      },
      cache,
    );
    const elapsedMs = +(performance.now() - start).toFixed(3);
    assert.deepEqual(result, source);
    assert.equal(
      cache.size - previous,
      ["oneChange", "cacheOnly"].includes(scenario) ? 1 : files,
    );
    assert.ok(pages < files / 10);
    const row = {
      scenario,
      publications: source.sequence,
      requests,
      pages,
      objects: cache.size - previous,
      downloadBytes,
      requestBytes,
      approvalBytes: proof.length,
      elapsedMs,
    };
    report.results.push(row);
    console.log(JSON.stringify(row));
    return cache;
  } finally {
    if (snapshot) db.release(snapshot.lease);
    client.terminate();
  }
}
try {
  await once(relay, "listening");
  for (let i = 0; i < files; i += maxChanges)
    replace(i, Math.min(files - i, maxChanges), 0);
  const rounds = smoke ? 1 : 3;
  for (let i = 0; i < rounds; i++)
    await run("fresh", openDownload(reader, "author"));
  // Force the maximum fragmentation of current proofs: one publication per file.
  for (let i = 0; i < files; i++) replace(i, 1, 1);
  let refresh, cache;
  for (let i = 0; i < rounds; i++) {
    refresh = openDownload(reader, "author");
    cache = await run("individualEdits", refresh);
  }
  for (let i = 0; i < rounds; i++) {
    replace(0, 1, i + 2);
    // Both readers ask for the very same changed object and inventory.
    // Alternate order to reduce bias from connection and OS caches.
    const cached = () =>
      run("cacheOnly", openDownload(reader, "author"), cache);
    if (i % 2 === 0) await cached();
    await run("oneChange", refresh);
    if (i % 2 === 1) await cached();
  }
  if (out) writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
} finally {
  for (const client of relay.clients) client.terminate();
  relay.close();
  db.close();
  rmSync(home, { recursive: true, force: true });
}
