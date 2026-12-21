import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { openStorage } from "../server/storage/index.mjs";
import { startSyncServer } from "../server/sync-server.mjs";
import { FeedGuard } from "../shared/feed.mjs";
import { NodeStore } from "../shared/node-store.mjs";
import { prepareUpgrade, verifyUpgrade } from "../shared/upgrade-index.mjs";
import { compareDevices, isComparison } from "../shared/upgrade-presence.mjs";
import { id } from "../shared/wire.mjs";
import { lab } from "./replicas.mjs";

globalThis.window = globalThis;
globalThis.__COBALT_FIXTURES__ = false;
const { Channel } = await import("../plugin/channel.ts");
const roster = ["Laptop", "Tablet", "Phone"].map((label) => ({
  device: id(),
  label,
}));
const [a, b, c] = roster.map((m) => m.device);
const key = "a".repeat(64);

test("only a fresh response from each checked device counts, even with a matching short code", () => {
  let time = 0;
  const now = () => time;
  const make = (who, members = roster, checkpoint = key) => {
    const out = [];
    const comparison = compareDevices(
      who,
      members,
      checkpoint,
      (msg) => out.push(msg),
      now,
    );
    return { ...comparison, out };
  };
  const laptop = make(a),
    tablet = make(b, roster.toReversed()),
    phone = make(c, roster, key.slice(0, -1) + "b");
  laptop.tick();
  const probe = laptop.out[0];
  assert.ok(isComparison(probe));
  tablet.receive(a, probe);
  tablet.receive(a, probe);
  assert.equal(tablet.out.length, 1);
  const answer = tablet.out[0];
  for (const author of [a, id()]) laptop.receive(author, answer);
  laptop.receive(b, { ...answer, answer: id() });
  laptop.receive(b, { ...answer, file: id() });
  laptop.receive(b, { ...answer, checkpoint: null });
  assert.match(laptop.status(), /^1 of 3 .*Tablet, Phone/);
  laptop.receive(b, answer);
  phone.receive(a, probe);
  laptop.receive(c, phone.out[0]);
  assert.match(laptop.status(), /^2 of 3 .*Different .*Phone/);
  time += 15000;
  laptop.tick();
  const staleRoster = make(c, [roster[0], roster[2]]);
  staleRoster.receive(a, laptop.out[1]);
  laptop.receive(c, staleRoster.out[0]);
  assert.match(laptop.status(), /Different .*Phone/);
  time += 15000;
  laptop.receive(b, answer);
  assert.match(laptop.status(), /^1 of 3 .*Tablet/);
  time += 600000;
  assert.equal(laptop.tick(), false);
  assert.match(laptop.status(), /expired/);
  assert.equal(compareDevices(id(), roster, key, assert.fail), undefined);
  assert.equal(
    compareDevices(a, [...roster, roster[0]], key, assert.fail),
    undefined,
  );
  const single = make(
    a,
    roster.map((m) => ({ ...m, removed: m.device === a ? undefined : 5 })),
  );
  single.tick();
  assert.equal(single.out.length, 0);
  assert.match(single.status(), /only active/);
});

test("three beta channels compare real verified files on an unchanged server without appending history", async (t) => {
  const { devices, serverFrames } = lab(t);
  const [owner] = devices;
  owner.put("Draft.md", "Only on the encrypted feed");
  owner.put("Media/Foto.png", Buffer.alloc(98304, 23));
  await owner.push();
  const members = devices.map(({ conf }, i) => ({
    device: conf.device,
    label: roster[i].label,
  }));
  const dir = join(owner.home, "server");
  const storage = await openStorage({ dir });
  for (const frame of serverFrames)
    await storage.append(frame.id, JSON.stringify(frame));
  await storage.close();
  const { space, keys } = owner.conf;
  const server = await startSyncServer({ dir, roster: { space, keys } });
  const connections = [];
  try {
    for (const d of devices) {
      await d.pull();
      const guard = new FeedGuard(d.conf, d.files.store);
      for (const f of serverFrames) assert(guard.advance(f));
      guard.commit();
      const feed = { size: guard.cursor, hash: guard.hash };
      const index = new NodeStore(join(d.home, "upgrade-preview"));
      const pause = async () => {};
      await prepareUpgrade(d.files, index, feed, pause);
      const { checkpoint } = await verifyUpgrade(d.files, index, feed, pause, {
        read: (name) => d.files.io.read(name),
        list: () => d.files.io.scan(),
        progress() {},
      });
      const comparison = compareDevices(
        d.conf.device,
        members,
        checkpoint,
        (msg) => channel.presence(msg),
      );
      const channel = new Channel(
        { ...d.conf, relay: "ws://127.0.0.1:" + server.port + "/v1" },
        d.files.store,
        {
          state() {},
          known: (key) => d.files.history.seen.has(key),
          change() {},
          presence: (msg, who) => comparison.receive(who, msg),
        },
        feed.size,
      );
      connections.push({ channel, comparison, feed });
      channel.connect();
    }
    for (
      let i = 0;
      i < 250 && !connections.every((x) => x.channel.current);
      i++
    )
      await delay(20);
    for (const { channel, comparison } of connections) {
      assert.ok(channel.current, channel.error || "channel offline");
      comparison.tick();
    }
    for (
      let i = 0;
      i < 250 &&
      !connections.every((x) => x.comparison.status().startsWith("3 of 3"));
      i++
    )
      await delay(20);
    for (const { channel, comparison, feed } of connections) {
      assert.equal(comparison.status(), "3 of 3 devices matched.");
      assert.deepEqual(channel.confirmedFeed, feed);
      assert.equal(channel.pending, 0);
    }
  } finally {
    for (const { channel } of connections) channel.dispose();
    await server.close();
  }
  const reopened = await openStorage({ dir });
  try {
    assert.equal(await reopened.head(), serverFrames.length);
  } finally {
    await reopened.close();
  }
});
