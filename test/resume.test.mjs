// A returning device resumes at its feed checkpoint instead of downloading
// and verifying the whole server feed again. The real plugin channel talks to
// a real sync server over a loopback WebSocket.
import { defer } from "./cleanup.mjs";
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { generateKeyPair, randomBytes } from "../shared/crypto.mjs";
import { seal } from "../shared/box.mjs";
import { openLocal } from "../shared/local.mjs";
import { id } from "../shared/wire.mjs";
import { FeedGuard } from "../shared/feed.mjs";
import { NodeStore } from "../shared/node-store.mjs";
import { startSyncServer } from "../server/sync-server.mjs";
import { openStorage } from "../server/storage/index.mjs";

globalThis.window = globalThis;
globalThis.__COBALT_FIXTURES__ = false;
const { Channel } = await import("../plugin/channel.ts");

function lab(t, count) {
  const dir = mkdtempSync(join(tmpdir(), "cobalt-resume-"));
  defer(t, () => rmSync(dir, { recursive: true, force: true }));
  const pair = generateKeyPair(),
    device = id(),
    space = id();
  const c = {
    space,
    device,
    privateKey: pair.privateKey,
    keys: { [device]: pair.publicKey },
    secret: randomBytes(32).toString("base64"),
    people: {},
  };
  const frames = Array.from({ length: count }, (_, i) =>
    seal(c, "change", { type: "profile", i }),
  );
  return { dir, c, frames, roster: { space, keys: c.keys } };
}
async function seed(lab, frames = lab.frames) {
  const storage = await openStorage({ dir: join(lab.dir, "server") });
  try {
    for (const f of frames) await storage.append(f.id, JSON.stringify(f));
  } finally {
    await storage.close();
  }
}
async function serve(t, lab) {
  const server = await startSyncServer({
    roster: lab.roster,
    dir: join(lab.dir, "server"),
  });
  // Some tests stop the server early. Close it only once.
  let closed;
  const close = () => (closed ??= server.close());
  defer(t, close);
  return { port: server.port, close };
}
// One app launch: a channel over the same local store.
function launch(t, lab, server, have) {
  const store = new NodeStore(join(lab.dir, "phone"));
  const seen = [];
  const channel = new Channel(
    { ...lab.c, relay: `ws://127.0.0.1:${server.port}/v1` },
    store,
    { change: (_, frame) => seen.push(frame.id), presence() {}, state() {} },
    have,
  );
  defer(t, () => channel.dispose());
  return { channel, seen, store };
}
async function settle(channel) {
  for (let i = 0; i < 400 && !channel.current && !channel.error; i++)
    await delay(25);
  assert.equal(channel.error, "");
  assert(channel.current, "caught up");
}

test("a second launch downloads one frame, not the whole feed", async (t) => {
  const l = lab(t, 150);
  await seed(l);
  const server = await serve(t, l);
  const first = launch(t, l, server, 0);
  first.channel.connect();
  await settle(first.channel);
  assert.equal(first.seen.length, 150);
  first.channel.dispose();

  const again = launch(t, l, server, 150);
  again.channel.connect();
  await settle(again.channel);
  assert.deepEqual(again.seen, [l.frames.at(-1).id]);
  again.channel.dispose();

  // New frames from another launch arrive after the resume point.
  const more = Array.from({ length: 3 }, (_, i) =>
    seal(l.c, "change", { type: "profile", i }),
  );
  await server.close();
  await seed(l, more);
  const next = await serve(t, l);
  const third = launch(t, l, next, 150);
  third.channel.connect();
  await settle(third.channel);
  assert.deepEqual(third.seen, [l.frames.at(-1).id, ...more.map((f) => f.id)]);
});

test("a checkpoint from an older version replays once, then resumes", async (t) => {
  const l = lab(t, 40);
  await seed(l);
  const server = await serve(t, l);
  const store = new NodeStore(join(l.dir, "phone"));
  const old = new FeedGuard(l.c, store);
  for (const f of l.frames) assert(old.advance(f));
  old.commit();
  // Remove the field that older versions never wrote.
  const { prev, ...legacy } = openLocal(l.c, "feed.json", store.read("feed.json"));
  assert.equal(typeof prev, "string");
  writeFileSync(
    join(l.dir, "phone", "feed.json"),
    JSON.stringify(seal(l.c, "change", legacy)),
  );
  const first = launch(t, l, server, 40);
  first.channel.connect();
  await settle(first.channel);
  assert.equal(first.seen.length, 40);
  first.channel.dispose();
  const again = launch(t, l, server, 40);
  again.channel.connect();
  await settle(again.channel);
  assert.equal(again.seen.length, 1);
});

test("missing local history falls back to a full replay", async (t) => {
  const l = lab(t, 30);
  await seed(l);
  const server = await serve(t, l);
  const first = launch(t, l, server, 0);
  first.channel.connect();
  await settle(first.channel);
  first.channel.dispose();
  const again = launch(t, l, server, 29);
  again.channel.connect();
  await settle(again.channel);
  assert.equal(again.seen.length, 30);
});

test("a resumed device still detects a changed or shortened server feed", async (t) => {
  const l = lab(t, 20);
  await seed(l);
  let server = await serve(t, l);
  const first = launch(t, l, server, 0);
  first.channel.connect();
  await settle(first.channel);
  first.channel.dispose();
  await server.close();

  // Same length, different final frame.
  rmSync(join(l.dir, "server"), { recursive: true });
  const forged = seal(l.c, "change", { type: "profile", i: "x" });
  await seed(l, [...l.frames.slice(0, -1), forged]);
  server = await serve(t, l);
  const changed = launch(t, l, server, 20);
  changed.channel.connect();
  for (let i = 0; i < 200 && !changed.channel.error; i++) await delay(25);
  assert.equal(changed.channel.error, "Server history changed · sync held");
  assert.deepEqual(changed.seen, []);
  await server.close();

  // Shorter than the checkpoint.
  rmSync(join(l.dir, "server"), { recursive: true });
  await seed(l, l.frames.slice(0, 19));
  server = await serve(t, l);
  const shorter = launch(t, l, server, 20);
  shorter.channel.connect();
  for (let i = 0; i < 200 && !shorter.channel.error; i++) await delay(25);
  assert.equal(shorter.channel.error, "Server history moved backwards");
});

test("a queued change the server already holds is confirmed by a replay", async (t) => {
  const l = lab(t, 25);
  await seed(l);
  const server = await serve(t, l);
  const first = launch(t, l, server, 0);
  first.channel.connect();
  await settle(first.channel);
  first.channel.dispose();
  // A leftover queue entry for a frame that is already behind the checkpoint.
  const stale = l.frames[10];
  const name = "outbox/000000000001-" + stale.id + ".json";
  first.store.write(name, JSON.stringify(stale));
  const again = launch(t, l, server, 25);
  await again.channel.restoreOutbox(new Set(l.frames.map((f) => f.id)));
  assert.equal(again.channel.pending, 1);
  again.channel.connect();
  await settle(again.channel);
  assert.equal(again.channel.pending, 0);
  assert(!again.store.has(name));
});

test("waking reconnects at once and replaces a silent socket", async (t) => {
  const l = lab(t, 5);
  await seed(l);
  const server = await serve(t, l);
  const phone = launch(t, l, server, 0);
  phone.channel.connect();
  await settle(phone.channel);
  // A socket the system dropped: nothing arrives, no close event.
  const dead = phone.channel.socket;
  dead.onmessage = null;
  phone.channel.wake();
  const started = Date.now();
  while (phone.channel.socket === dead && Date.now() - started < 6000) {
    phone.channel.heartbeat();
    await delay(100);
  }
  const waited = Date.now() - started;
  assert.notEqual(phone.channel.socket, dead);
  assert(waited >= 2000 && waited < 4000, "replaced after " + waited + " ms");
  await settle(phone.channel);
});

test("a server page is bounded by frame count and by size", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cobalt-page-"));
  defer(t, () => rmSync(dir, { recursive: true, force: true }));
  const storage = await openStorage({ dir });
  defer(t, () => storage.close());
  const big = "x".repeat(1024 * 1024 - 8);
  for (let i = 0; i < 3; i++) await storage.append(id(), big + i);
  for (let i = 0; i < 100; i++) await storage.append(id(), "small" + i);
  const two = 2 * 1024 * 1024;
  // Two 1 MiB frames fill a 2 MiB page. The third starts the next one.
  assert.deepEqual(
    (await storage.since(0, 64, two)).map((r) => r.seq),
    [1, 2],
  );
  assert.equal((await storage.since(2, 64, two)).length, 64);
  assert.equal((await storage.since(66)).length, 37);
  // One frame over the budget still travels alone.
  assert.equal((await storage.since(0, 64, 10)).length, 1);
});
