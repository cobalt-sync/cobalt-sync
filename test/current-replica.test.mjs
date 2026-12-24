import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { clients } from "./fixtures.mjs";
import { attestAuthor, prepareBatch } from "../shared/current-client.mjs";
import { journal } from "../shared/current-journal.mjs";
import { currentReplica } from "../shared/current-replica.mjs";
import { hash } from "../shared/current-wire.mjs";
import { conflictPath, supported } from "../shared/files.mjs";
import { id } from "../shared/wire.mjs";
import {
  connectCurrent,
  encodeWrite,
  decodeWrite,
} from "../shared/current-socket.mjs";
import { currentRelay } from "./lab-relay.mjs";
import { createLab } from "./current-lab.mjs";
import { ChangingFile } from "../shared/files.mjs";
import { ObsidianDisk } from "./obsidian-disk.mjs";
import { fixture } from "./sample-files.mjs";

function lab(t, n = 20) {
  const {
    devices: [owner, phone, other],
    roster,
  } = clients(3);
  const l = createLab(":memory:", owner, [phone], n);
  t.after(() => l.db.close());
  const files = new Map(),
    records = new Map();
  const store = {
    has: (k) => records.has(k),
    read: (k) => records.get(k),
    async write(k, value) {
      records.set(k, value);
    },
    async remove(k) {
      records.delete(k);
    },
    list: (dir) =>
      [...records.keys()]
        .filter((k) => k.startsWith(dir + "/"))
        .map((k) => k.slice(dir.length + 1)),
  };
  const disk = {
    scan: async () => [...files.keys()],
    read: async (k) => files.get(k),
    async replace(k, expected, bytes, before) {
      assert.equal(files.has(k) ? hash(files.get(k)) : undefined, expected);
      before();
      files.set(k, Buffer.from(bytes));
    },
  };
  const create = (options = {}) =>
    currentReplica(l.config(), { store, disk, remote: l.remote, ...options });
  const edit = (i, rev) =>
    l.write([{ slot: l.slots[i], value: fixture(i, rev) }]);
  return {
    ...l,
    owner,
    other,
    files,
    records,
    store,
    disk,
    create,
    edit,
    roster,
  };
}
const name = (i) => fixture(i, 0).path;
const draft = (path, text) => conflictPath(path, hash(Buffer.from(text)));
test("restart authenticates unchanged disk files and fetches just the changed version", async (t) => {
  const l = lab(t);
  const first = await (await l.create()).sync();
  assert.equal(first.writes, 20);
  assert.equal(l.stats.bodies, 20);
  l.edit(18, 7);
  const next = await (await l.create()).sync();
  assert.equal(next.writes, 1);
  assert.equal(l.stats.bodies, 21);
  assert.ok(l.files.get(name(18)).equals(fixture(18, 7).bytes));
  assert.equal((await (await l.create()).sync()).writes, 0);
  assert.equal(l.stats.bodies, 21);
  assert.equal(l.db.stats().holds, 0);
  const raw = l.store.read("projection.json");
  assert.ok(!raw.includes(name(0)));
  const journal = JSON.parse(raw);
  journal.box = (journal.box[0] === "a" ? "b" : "a") + journal.box.slice(1);
  await l.store.write("projection.json", JSON.stringify(journal));
  await assert.rejects(l.create());
});
test("lost write acknowledgement survives restart and a newer local edit", async (t) => {
  const l = lab(t, 1);
  let first;
  const replica = await l.create({
    remote: {
      ...l.remote,
      publish(write) {
        first = encodeWrite(write);
        l.remote.publish(write);
        throw Error("Lost reply");
      },
    },
  });
  await replica.sync();
  l.files.set(name(0), Buffer.from("First edit"));
  await assert.rejects(replica.sync(), /Lost reply/);
  assert.equal(l.view.sequence, 2);
  assert.equal(l.view.files.get(l.slots[0]).text, "First edit");
  l.files.set(name(0), Buffer.from("Second edit"));
  const sent = [];
  const reopened = await l.create({
    remote: {
      ...l.remote,
      publish(write) {
        sent.push(encodeWrite(write));
        return l.remote.publish(write);
      },
    },
  });
  await reopened.sync();
  assert.deepEqual(sent[0], first);
  assert.equal(l.view.sequence, 3);
  assert.equal(l.view.files.get(l.slots[0]).text, "Second edit");
  assert.equal(l.db.history(l.slots[0]).length, 3);
});
test("a competing save becomes a copy, a note from before setup is uploaded, and a disappearing file waits for review", async (t) => {
  const l = lab(t, 3);
  const replica = await l.create();
  l.files.set("Local.md", Buffer.from("private draft"));
  assert.deepEqual((await replica.sync()).review, []);
  assert.equal(l.view.files.size, 4);
  l.files.set(name(0), Buffer.from("unsent"));
  l.files.delete(name(1));
  l.edit(0, 9);
  const reopened = await l.create();
  const { review } = await reopened.sync();
  assert.deepEqual(review, [name(1)]);
  assert.equal(l.view.files.size, 5);
  assert.equal(l.view.files.get(l.slots[0]).text, fixture(0, 9).text);
  assert.equal(l.files.get(name(0)).toString(), fixture(0, 9).text);
  assert.equal(l.files.get(draft(name(0), "unsent")).toString(), "unsent");
  assert.ok(!l.files.has(name(1)));
  assert.equal((await reopened.sync(new Set())).review.length, 1);
});
test("a changed editor at the final write boundary blocks replacement", async (t) => {
  const l = lab(t, 1);
  await (await l.create()).sync();
  l.edit(0, 2);
  let calls = 0;
  const replica = await l.create({
    guard() {
      if (++calls === 2) throw Error("Draft opened");
    },
  });
  await assert.rejects(replica.sync(), /Draft opened/);
  assert.equal(l.files.get(name(0)).toString(), fixture(0, 0).text);
  assert.equal((await replica.sync()).writes, 1);
  assert.equal(l.files.get(name(0)).toString(), fixture(0, 2).text);
});
test("a partial bulk install drains all writes before retrying", async (t) => {
  const l = lab(t, 16);
  const replace = l.disk.replace;
  let active = 0,
    peak = 0,
    index = 0;
  l.disk.replace = async (...args) => {
    peak = Math.max(peak, ++active);
    try {
      await Promise.resolve();
      if (++index === 2) throw Error("Disk full");
      await delay(5);
      await replace(...args);
    } finally {
      active--;
    }
  };
  const replica = await l.create();
  await assert.rejects(replica.sync(), /Disk full/);
  assert.equal(peak, 8);
  assert.equal(active, 0);
  assert.equal(l.records.size, 0);
  const next = await replica.sync();
  assert.equal(next.writes, 9);
  assert.equal(l.files.size, 16);
  assert.equal(l.stats.bodies, 16);
});
test("a persist failure prevents publication and a stalled download releases its lease", async (t) => {
  const l = lab(t, 1);
  await (await l.create()).sync();
  l.files.set(name(0), Buffer.from("waiting"));
  const replica = await l.create({
    store: {
      ...l.store,
      write() {
        throw Error("Full");
      },
    },
  });
  await assert.rejects(replica.sync(), /Full/);
  assert.equal(l.view.sequence, 1);
  l.edit(0, 10);
  await assert.rejects(
    (
      await l.create({
        remote: {
          ...l.remote,
          read() {
            throw Error("Disconnected");
          },
        },
      })
    ).sync(),
    /Disconnected/,
  );
  assert.equal(l.db.stats().holds, 0);
  assert.equal(l.files.get(name(0)).toString(), "waiting");
});
test("a signed rollback is rejected after a restart, before any page or disk operation", async (t) => {
  const l = lab(t, 1);
  const first = await (await l.create()).sync();
  assert.equal(first.sequence, 1);
  const rollback = await l.create({
    remote: {
      snapshot: (challenge) => ({
        snapshot: { sequence: 0, names: 0, rows: [] },
        proof: attestAuthor(
          l.owner,
          { sequence: 0, names: 0, files: new Map() },
          challenge,
        ),
      }),
      release: () => {},
      read: () => assert.fail("stale download"),
    },
  });
  await assert.rejects(rollback.sync(), /rollback/);
});
test("the actual socket rejects a foreign credential and supports a binary multi-file transaction", async (t) => {
  const l = lab(t, 2);
  const server = await currentRelay(l.roster, l.remote);
  const connect = (c) =>
    connectCurrent(
      { ...c, port: server.port },
      () => {},
      () => {},
    );
  let link;
  try {
    await assert.rejects(connect(clients(1).devices[0]), /closed/);
    link = await connect(l.config());
    const replica = await l.create({ remote: link });
    await replica.sync();
    l.files.set("New.md", Buffer.from("test"));
    l.files.set("New.png", Buffer.from([0, 255, 1]));
    assert.equal((await replica.sync()).published, 2);
    assert.equal(l.view.files.size, 4);
    assert.equal(l.db.stats().holds, 0);
    const bad = Buffer.from([0, 0, 0, 9, 1]);
    assert.throws(() => decodeWrite(bad));
  } finally {
    link?.close();
    await server.close();
  }
});

test("priority restart reads one note and a compulsory audit finds offline changes", async (t) => {
  const l = lab(t);
  const first = await l.create({ subtle: null });
  assert.equal((await first.start()).checking, false);
  const original = l.store.read("projection.json");
  const compared = [],
    stableReads = [];
  let scans = 0;
  const remote = {
    ...l.remote,
    snapshot(challenge, root) {
      const reply = l.remote.snapshot(challenge, root);
      if (root) {
        assert.equal(reply.unchanged, true);
        assert.equal(reply.snapshot, undefined);
      }
      return reply;
    },
  };
  const replica = await l.create({
    remote,
    disk: {
      ...l.disk,
      scan() {
        scans++;
        return l.disk.scan();
      },
      async matches(path, digest) {
        compared.push(path);
        const bytes = l.files.get(path);
        return !!bytes && hash(bytes) === digest;
      },
      async read(path) {
        stableReads.push(path);
        return l.disk.read(path);
      },
    },
  });
  const photo = fixture(18, 1);
  assert.equal(photo.bytes.length, l.files.get(photo.path).length);
  l.files.set(photo.path, photo.bytes);
  l.files.set("Offline.md", Buffer.from("new"));
  l.files.delete(name(3));
  const result = await replica.start(new Set([name(0)]));
  assert.equal(result.checking, true);
  assert.equal(result.published, 0);
  assert.equal(scans, 0);
  assert.deepEqual(compared, [name(0)]);
  assert.deepEqual(stableReads, []);
  assert.equal(l.store.read("projection.json"), original);
  const done = await replica.check();
  assert.equal(done.checking, false);
  assert.equal(scans, 1);
  assert.equal(compared.length, 21);
  assert.deepEqual(
    new Set(stableReads),
    new Set([name(3), photo.path, "Offline.md"]),
  );
  assert.deepEqual(done.review, [name(3)]);
  assert.equal(done.published, 2);
  assert.ok(l.view.files.get(l.slots[18]).bytes.equals(photo.bytes));
  const again = await l.create({ subtle: null });
  const held = await again.start();
  assert.equal(held.checking, false);
  assert.deepEqual(held.review, [name(3)]);
});

test("a fresh confirmation is required before inspecting any local files", async (t) => {
  const l = lab(t, 3);
  await (await l.create()).sync();
  let previous;
  const stopped = await l.create({
    remote: {
      ...l.remote,
      snapshot(challenge, root) {
        if (!previous) previous = l.remote.snapshot(challenge, root);
        return previous;
      },
    },
  });
  assert.equal((await stopped.start()).checking, true);
  l.disk.scan = l.disk.read = () => assert.fail("unexpected disk operation");
  await assert.rejects(stopped.sync(), /Unexpected inventory/);
  l.edit(1, 7);
  const falseMatch = await l.create({
    remote: {
      snapshot: (challenge) => ({
        unchanged: true,
        proof: attestAuthor(l.owner, l.view, challenge),
      }),
    },
  });
  await assert.rejects(falseMatch.start(), /Unexpected inventory/);
});

test("remote changes take priority and hidden local conflicts are copied after a restart", async (t) => {
  const l = lab(t);
  await (await l.create()).sync();
  l.edit(18, 12);
  l.edit(2, 1);
  l.files.set(name(2), Buffer.from("offline draft"));
  const reads = [];
  const r = await l.create({
    disk: {
      ...l.disk,
      read: async (path) => {
        reads.push(path);
        return l.disk.read(path);
      },
    },
  });
  const first = await r.start(new Set([name(0)]));
  const copy = draft(name(2), "offline draft");
  assert.deepEqual(new Set(reads), new Set([name(0), name(2), copy, name(18)]));
  assert.equal(first.writes, 3);
  // The conflict copy uploaded here is not downloaded again.
  assert.equal(l.stats.bodies, 22);
  assert.deepEqual(first.review, []);
  assert.ok(l.files.get(name(18)).equals(fixture(18, 12).bytes));
  assert.equal(l.files.get(name(2)).toString(), fixture(2, 1).text);
  assert.equal(l.files.get(copy).toString(), "offline draft");
  assert.deepEqual((await r.sync()).review, []);
});

test("a concurrent remote publication cannot be hidden by confirming a partial journal", async (t) => {
  const l = lab(t, 2);
  await (await l.create()).sync();
  l.files.set(name(0), Buffer.from("local"));
  const r = await l.create({
    remote: {
      ...l.remote,
      publish(write) {
        const seq = l.remote.publish(write);
        l.edit(1, 77);
        return seq;
      },
    },
  });
  const result = await r.start(new Set([name(0)]));
  assert.equal(result.published, 1);
  // The relay's change notice starts the next pass. It must not be skipped.
  const after = await l.create();
  assert.equal((await after.start()).writes, 1);
  assert.equal(l.files.get(name(1)).toString(), fixture(1, 77).text);
  const original = l.store.read("projection.json");
  await after.sync();
  assert.equal(l.store.read("projection.json"), original);
});

test("a confirmed save needs no rescan and a later dirty edit is delivered", async (t) => {
  const l = lab(t, 3);
  const replica = await l.create();
  await replica.sync();
  l.disk.scan = () => assert.fail("unnecessary rescan");
  const reads = [];
  l.disk.read = async (path) => {
    reads.push(path);
    return l.files.get(path);
  };
  for (const value of ["first", "second"]) {
    l.files.set(name(0), Buffer.from(value));
    const saved = await replica.sync(new Set([name(0)]));
    assert.equal(saved.more, false);
    assert.equal(saved.published, 1);
    assert.equal(l.view.files.get(l.slots[0]).text, value);
  }
  // Once to send it, and once more to see whether typing went on.
  assert.deepEqual(reads, Array(4).fill(name(0)));
});

test("a live save and incoming edit interrupt the audit without skipping any path", async (t) => {
  const l = lab(t, 32);
  await (await l.create()).sync();
  const seen = new Set();
  let trigger, deliveredAt, writtenAt;
  const r = await l.create({
    remote: {
      ...l.remote,
      publish(write) {
        deliveredAt = seen.size;
        return l.remote.publish(write);
      },
    },
    disk: {
      ...l.disk,
      async matches(path, digest) {
        seen.add(path);
        const same = hash(l.files.get(path)) === digest;
        if (seen.size === 8) {
          l.files.set(name(1), Buffer.from("typed during audit"));
          trigger = new Set([name(1)]);
        }
        if (seen.size === 16) {
          l.edit(2, 7);
          trigger = new Set();
        }
        return same;
      },
      async replace(...args) {
        writtenAt = seen.size;
        return l.disk.replace(...args);
      },
    },
  });
  await r.start();
  const checking = r.check(() => {
    const result = trigger;
    trigger = undefined;
    return result;
  });
  await assert.rejects(r.sync(), /already running/);
  const result = await checking;
  assert.equal(result.published, 1);
  assert.equal(result.writes, 1);
  assert.equal(deliveredAt, 8);
  // Later if the edited note was next in line, as it needs no check then.
  assert.ok(writtenAt >= 16 && writtenAt < 24, String(writtenAt));
  // The two notes synced meanwhile may not need their own check any more.
  for (let i = 0; i < 32; i++)
    if (i !== 1 && i !== 2) assert.ok(seen.has(name(i)), name(i));
  assert.equal(l.view.files.get(l.slots[1]).text, "typed during audit");
  assert.equal(l.files.get(name(2)).toString(), fixture(2, 7).text);
  assert.equal((await (await l.create()).sync()).published, 0);
});
test("an audit rechecks a mismatch against the newest remote head and local bytes", async (t) => {
  const l = lab(t, 10);
  await (await l.create()).sync();
  const r = await l.create();
  await r.start();
  l.files.set(name(1), Buffer.from("draft"));
  l.files.set(name(0), Buffer.from("first"));
  l.disk.scan = async () => {
    l.files.set(name(0), Buffer.from("final"));
    l.edit(1, 9);
    return [...l.files.keys()];
  };
  const result = await r.check();
  assert.equal(result.published, 2);
  assert.deepEqual(result.review, []);
  assert.equal(l.files.get(draft(name(1), "draft")).toString(), "draft");
  assert.equal(l.files.get(name(1)).toString(), fixture(1, 9).text);
  assert.equal(l.view.files.get(l.slots[1]).text, fixture(1, 9).text);
  assert.equal(l.view.files.get(l.slots[0]).text, "final");
});
test("a failed audit drains all reads and a retry checks even unreported paths", async (t) => {
  const l = lab(t, 16);
  await (await l.create()).sync();
  const r = await l.create();
  await r.start();
  let active = 0,
    reads = 0;
  l.disk.matches = async () => {
    active++;
    try {
      if (++reads === 3) throw new ChangingFile("file unavailable");
      await delay(3);
      return true;
    } finally {
      active--;
    }
  };
  await assert.rejects(r.check(), /file unavailable/);
  assert.equal(active, 0);
  assert.equal(reads, 8);
  delete l.disk.matches;
  l.files.set(name(9), Buffer.from("after interrupted check"));
  assert.equal((await r.sync(new Set())).published, 1);
});
test("an interrupted upload survives a split journal restart without rewriting the baseline", async (t) => {
  const l = lab(t, 270);
  const client = await l.create({
    remote: {
      ...l.remote,
      publish(write) {
        l.remote.publish(write);
        throw Error("no receipt");
      },
    },
  });
  await client.sync();
  const base = l.records.get("projection-0.json");
  assert.ok(base);
  l.files.set(name(1), Buffer.from("queued note"));
  await assert.rejects(client.sync(new Set([name(1)])), /no receipt/);
  assert.equal(l.records.get("projection-0.json"), base);
  assert.ok(l.records.get("projection.json").length < base.length / 4);
  const restarted = await l.create();
  await restarted.start();
  assert.equal(l.db.history(l.slots[1]).length, 2);
  assert.equal(l.view.files.get(l.slots[1]).text, "queued note");
  assert.equal(l.records.get("projection-0.json"), base);
});

test("a one-file update reuses already verified publications across sessions", async (t) => {
  const l = lab(t, 129);
  const publish = (index, counter) =>
    l.remote.publish(
      prepareBatch(l.other, counter, l.view, [
        { slot: l.slots[index], value: fixture(index, counter) },
      ]),
    );
  for (let i = 0; i < 128; i++) publish(i, i + 1);
  const initial = await l.create();
  await initial.sync();
  assert.equal(l.stats.objects - l.stats.bodies, 128);
  const before = l.stats.objects;
  l.edit(128, 5);
  const again = await l.create();
  assert.equal((await again.start()).writes, 1);
  assert.equal(l.stats.objects - before, 1);
  await again.check();
  publish(3, 129);
  const read = l.remote.read;
  l.remote.read = (items) => {
    assert.equal(items.filter(([kind]) => kind === "batch").length, 1);
    const page = read(items);
    page[4] ^= 1;
    return page;
  };
  await assert.rejects(again.sync(new Set()), /Damaged/);
  assert.equal(l.files.get(name(3)).toString(), fixture(3, 4).text);
  l.remote.read = read;
  const mark = l.stats.objects;
  assert.equal((await again.sync()).writes, 1);
  assert.equal(l.stats.objects - mark, 2);
  assert.equal(l.files.get(name(3)).toString(), fixture(3, 129).text);
});

test("a paged restart authenticates before any page read and falls back safely on new or edited paths", async (t) => {
  const l = lab(t, 600);
  await (await l.create()).sync();
  const pages = [];
  const store = {
    ...l.store,
    async fetch(key) {
      pages.push(key);
      return l.store.read(key);
    },
  };
  const active = new Set([name(0)]);
  const stale = await l.create({
    store,
    remote: {
      snapshot: (_, root) => l.remote.snapshot(id(), root),
    },
  });
  await assert.rejects(stale.start(active), /Unexpected inventory/);
  assert.equal(pages.length, 0);
  const r = await l.create({ store });
  const result = await r.start(active);
  assert.equal(result.files, 600);
  assert.equal(result.checking, true);
  assert.equal(pages.length, 1);
  assert.equal(l.stats.bodies, 600);
  l.files.set(name(0), Buffer.from("typed offline"));
  l.files.set("New note.md", Buffer.from("new"));
  const edited = await (
    await l.create({ store })
  ).start(new Set([name(0), "New note.md"]));
  assert.equal(edited.published, 2);
  assert.equal(l.view.files.get(l.slots[0]).text, "typed offline");
  assert.equal(l.view.files.size, 601);
  assert.equal((await (await l.create()).sync()).published, 0);
  l.edit(42, 3);
  assert.equal((await (await l.create({ store })).start(active)).writes, 1);
  assert.equal(l.files.get(name(42)).toString(), fixture(42, 3).text);
});

test("a live edit confirmed in the same read group is not sent twice", async (t) => {
  const l = lab(t, 680);
  await (await l.create()).sync();
  let edited,
    dirty,
    compared = 0,
    publishedAt;
  const r = await l.create({
    disk: {
      ...l.disk,
      async matches(path, digest) {
        compared++;
        if (!edited && path.endsWith(".md")) {
          edited = path;
          l.files.set(path, Buffer.from("live edit"));
          dirty = new Set([path]);
        }
        return hash(l.files.get(path)) === digest;
      },
    },
    remote: {
      ...l.remote,
      publish(write) {
        publishedAt = compared;
        return l.remote.publish(write);
      },
    },
  });
  await r.start();
  const stage = await r.check(() => {
    const result = dirty;
    dirty = undefined;
    return result;
  });
  assert.equal(stage.published, 1);
  assert.equal(stage.checking, false);
  assert.ok(publishedAt < 300);
  assert.equal(compared, 680);
  assert.equal(
    l.view.files.get(l.view.files.slotFor(edited)).text,
    "live edit",
  );
});

test("a 30 MiB edited attachment travels alone, retries exactly after restart and releases its encrypted pieces", async (t) => {
  const l = lab(t, 1);
  let sent;
  const r = await l.create({
    remote: {
      ...l.remote,
      publish(write) {
        sent = hash(encodeWrite(write));
        l.remote.publish(write);
        throw Error("Reply lost");
      },
    },
  });
  await r.sync();
  const body = Buffer.alloc(30 * 1024 * 1024, 77);
  l.files.set("Media/large.pdf", body);
  await assert.rejects(r.sync(), /Reply lost/);
  const keys = [...l.records.keys()].filter((k) => k.startsWith("uploads/"));
  assert(keys.length > 1);
  assert(l.records.get("projection.json").length < 16384);
  for (const k of keys) assert(l.records.get(k).length <= 2 * 1024 * 1024);
  const chunk = l.records.get(keys[0]);
  l.records.set(keys[0], (chunk[0] === "a" ? "b" : "a") + chunk.slice(1));
  const lost = await l.create();
  await assert.rejects(lost.sync(), /Damaged pending/);
  l.records.set(keys[0], chunk);
  const again = await l.create({
    remote: {
      ...l.remote,
      publish(write) {
        assert.equal(hash(encodeWrite(write)), sent);
        return l.remote.publish(write);
      },
    },
  });
  const result = await again.sync();
  assert.deepEqual(result.review, []);
  assert.equal(l.view.sequence, 2);
  assert(keys.every((k) => !l.records.has(k)));
  assert.equal(
    hash(
      [...l.view.files.values()].find((f) => f.path === "Media/large.pdf")
        .bytes,
    ),
    hash(body),
  );
  const changed = Buffer.from(body);
  changed[500]++;
  l.files.set("Media/large.pdf", changed);
  l.files.set("Next.md", Buffer.from("next"));
  const reader = await l.create();
  const big = await reader.sync();
  assert.equal(big.more, true);
  assert.equal(big.published, 1);
  assert.equal((await reader.sync()).published, 1);
  assert.equal(l.view.sequence, 4);
  assert.equal(
    hash(
      [...l.view.files.values()].find((f) => f.path === "Media/large.pdf")
        .bytes,
    ),
    hash(changed),
  );
});

test("confirmed moves and deletions keep their slot across offline restarts and never infer deletion from absence", async (t) => {
  const l = lab(t, 3);
  const create = () => l.create({ actions: true });
  const client = await create();
  await client.sync();
  const moved = "Folder/moved.md";
  const old = await client.capture(name(0));
  l.files.set(moved, l.files.get(name(0)));
  l.files.delete(name(0));
  await client.record(old, moved);
  assert(!l.store.read("actions.json").includes(moved));
  const next = await create();
  assert.equal((await next.sync()).published, 1);
  assert.equal(l.view.files.get(l.slots[0]).path, moved);
  const removed = await next.capture(moved);
  l.files.delete(moved);
  l.files.delete(name(1));
  await next.record(removed, null);
  const result = await (await create()).sync();
  assert.equal(result.published, 1);
  assert.deepEqual(result.review, [name(1)]);
  assert(!l.view.files.has(l.slots[0]));
  assert(l.view.files.has(l.slots[1]));
  assert.deepEqual((await (await create()).sync()).review, [name(1)]);
});
test("incoming moves verify the copy before trashing the original and remote deletion preserves local edits", async (t) => {
  const l = lab(t, 3);
  const trash = new Map();
  l.disk.trashVerified = async (path, expected, guard) => {
    guard();
    assert.equal(hash(l.files.get(path)), expected);
    trash.set(path, l.files.get(path));
    l.files.delete(path);
  };
  const r = await l.create({ actions: true });
  await r.sync();
  const path = "Moved.md";
  l.write([
    { slot: l.slots[0], value: { path, text: "updated and moved" } },
    { slot: l.slots[1], value: null },
    { slot: l.slots[2], value: null },
  ]);
  l.files.set(name(2), Buffer.from("offline draft"));
  assert.deepEqual((await r.sync()).review, []);
  assert.equal(l.files.get(path).toString(), "updated and moved");
  assert.equal(l.files.get(name(2)).toString(), "offline draft");
  assert(trash.has(name(0)) && trash.has(name(1)) && !trash.has(name(2)));
  // The edited file outlives the deletion and returns to the other devices.
  const slot = l.view.files.slotFor(name(2));
  assert(slot && slot !== l.slots[2]);
  assert.equal(l.view.files.get(slot).text, "offline draft");
  assert.equal((await r.sync()).published, 0);
});
test("a note edited elsewhere outlives a deletion made here", async (t) => {
  const l = lab(t, 1);
  const r = await l.create({ actions: true });
  await r.sync();
  const row = await r.capture(name(0));
  l.edit(0, 8);
  l.files.delete(name(0));
  await r.record(row, null);
  const q = await r.sync();
  assert.deepEqual(q.review, []);
  assert.equal(q.published, 0);
  assert(l.view.files.has(l.slots[0]));
  assert.equal(l.files.get(name(0)).toString(), fixture(0, 8).text);
  assert.equal((await r.sync()).published, 0);
});

test("edits on two devices keep the synced note and publish the local one as a copy", async (t) => {
  const l = lab(t, 2);
  const saved = [];
  const r = await l.create({
    actions: true,
    onConflict: (...args) => saved.push(args),
  });
  await r.sync();
  l.edit(0, 9);
  l.files.set(name(0), Buffer.from("offline draft"));
  const result = await r.sync();
  const copy = draft(name(0), "offline draft");
  assert.deepEqual(result.review, []);
  assert.equal(result.published, 1);
  assert.deepEqual(saved, [[name(0), copy]]);
  assert.equal(l.files.get(name(0)).toString(), fixture(0, 9).text);
  assert.equal(l.files.get(copy).toString(), "offline draft");
  assert.equal(l.view.files.size, 3);
  assert.equal(
    [...l.view.files.values()].find((f) => f.path === copy).text,
    "offline draft",
  );
  const again = await (await l.create({ actions: true })).sync();
  assert.deepEqual([again.published, again.writes], [0, 0]);
  assert.equal(l.files.size, 3);
});
test("a crash after saving the copy reuses it, and an unsaved editor blocks both writes", async (t) => {
  const l = lab(t, 1);
  await (await l.create()).sync();
  l.edit(0, 9);
  l.files.set(name(0), Buffer.from("offline draft"));
  const typing = await l.create({
    guard: () => {
      throw Error("Open note has unsaved changes");
    },
  });
  await assert.rejects(typing.sync(), /unsaved/);
  assert.equal(l.files.size, 1);
  const crash = await l.create({
    disk: {
      ...l.disk,
      replace: async (path, ...args) => {
        if (path === name(0)) throw Error("Power loss");
        return l.disk.replace(path, ...args);
      },
    },
  });
  await assert.rejects(crash.sync(), /Power loss/);
  assert.equal(l.files.get(name(0)).toString(), "offline draft");
  const result = await (await l.create()).sync();
  assert.deepEqual(result.review, []);
  assert.equal(l.files.size, 2);
  assert.equal(l.view.files.size, 2);
});
test("a note already held for review by an earlier beta resolves itself", async (t) => {
  const l = lab(t, 1);
  const r = await l.create();
  await r.sync();
  l.edit(0, 9);
  l.files.set(name(0), Buffer.from("stuck"));
  // Beta 19 saved the new root with the old row and listed the path.
  const storage = journal(l.config(), l.store);
  const state = await storage.load();
  await storage.save({ ...state, held: [name(0)], confirmedBy: undefined });
  const result = await (await l.create()).sync();
  assert.deepEqual(result.review, []);
  assert.equal(l.files.get(name(0)).toString(), fixture(0, 9).text);
  assert.equal(l.files.get(draft(name(0), "stuck")).toString(), "stuck");
});
test("two devices creating the same name keep both notes", async (t) => {
  const l = lab(t, 1);
  const r = await l.create();
  await r.sync();
  l.write([{ slot: id(), value: { path: "Daily.md", text: "from phone" } }]);
  l.files.set("Daily.md", Buffer.from("from laptop"));
  assert.deepEqual((await r.sync()).review, []);
  assert.equal(l.files.get("Daily.md").toString(), "from phone");
  const copy = draft("Daily.md", "from laptop");
  assert.equal(l.files.get(copy).toString(), "from laptop");
  assert.equal(l.view.files.size, 3);
});
test("an edited note survives a remote move, and a recreated note never copies unedited text", async (t) => {
  const l = lab(t, 2);
  l.disk.trashVerified = async (path, expected, guard) => {
    guard();
    assert.equal(hash(l.files.get(path)), expected);
    l.files.delete(path);
  };
  const r = await l.create({ actions: true });
  await r.sync();
  l.write([{ slot: l.slots[0], value: { path: "Moved.md", text: "moved" } }]);
  l.files.set(name(0), Buffer.from("edited"));
  assert.deepEqual((await r.sync()).review, []);
  assert.equal(l.files.get("Moved.md").toString(), "moved");
  assert(!l.files.has(name(0)));
  const copy = draft(name(0), "edited");
  assert.equal(l.files.get(copy).toString(), "edited");
  // Same path, new handle. One with new text, one with identical text.
  l.write([{ slot: l.slots[1], value: null }]);
  const slot = id();
  l.write([{ slot, value: { path: name(1), text: "recreated" } }]);
  assert.deepEqual((await r.sync()).review, []);
  assert.equal(l.files.get(name(1)).toString(), "recreated");
  l.write([{ slot, value: null }]);
  l.write([{ slot: id(), value: { path: name(1), text: "recreated" } }]);
  assert.deepEqual((await r.sync()).review, []);
  assert.equal(l.files.get(name(1)).toString(), "recreated");
  assert.deepEqual(
    new Set(l.files.keys()),
    new Set(["Moved.md", copy, name(1)]),
  );
});
test("conflict names stay valid for long, nested and non-Latin paths", () => {
  const digest = "0123456789abcdef".repeat(4);
  assert.equal(
    conflictPath("A/b.c.md", digest),
    "A/b.c (conflict 01234567).md",
  );
  for (const path of ["é".repeat(88) + ".md", "🙂".repeat(44) + ".png"]) {
    assert(supported(path));
    assert(supported(conflictPath(path, digest, 64)));
  }
});

test("a rename onto a deleted name reaches an offline device, edited or not", async (t) => {
  for (const edited of [[], [0], [1], [0, 1]])
    for (const reopen of [false, true]) {
      const l = lab(t, 2);
      l.disk.trashVerified = async (path, expected, guard) => {
        guard();
        assert.equal(hash(l.files.get(path)), expected);
        l.files.delete(path);
      };
      let r = await l.create({ actions: true });
      await r.sync();
      const text = fixture(1, 0).text;
      l.write([{ slot: l.slots[0], value: null }]);
      l.write([{ slot: l.slots[1], value: { path: name(0), text } }]);
      for (const i of edited) l.files.set(name(i), Buffer.from("draft " + i));
      let result;
      for (let i = 0; i < 4; i++) {
        if (reopen) r = await l.create({ actions: true });
        result = await r.sync();
        if (!result.more && !result.review.length) break;
      }
      assert.deepEqual(result.review, []);
      // An edit follows its note to the new name. An edit to the deleted
      // note is kept beside it.
      assert.equal(
        l.files.get(name(0)).toString(),
        edited.includes(1) ? "draft 1" : text,
      );
      assert(!l.files.has(name(1)));
      const kept = edited.includes(0);
      if (kept)
        assert.equal(
          l.files.get(draft(name(0), "draft 0")).toString(),
          "draft 0",
        );
      assert.equal(l.files.size, 1 + kept);
      assert.equal(l.view.files.size, 1 + kept);
      l.write([{ slot: l.slots[1], value: { path: name(0), text: "later" } }]);
      await r.sync();
      assert.equal(l.files.get(name(0)).toString(), "later");
    }
});
test("an interrupted first sync still publishes the copies it saved", async (t) => {
  const l = lab(t, 2);
  for (const i of [0, 1]) l.files.set(name(i), Buffer.from("mine " + i));
  l.files.set("Notes (conflict 12345678).md", Buffer.from("not a saved copy"));
  const first = await l.create({
    disk: {
      ...l.disk,
      replace: async (path, ...args) => {
        if (path === name(1)) throw Error("Closed");
        return l.disk.replace(path, ...args);
      },
    },
  });
  await assert.rejects(first.sync(), /Closed/);
  const result = await (await l.create()).sync();
  assert.deepEqual(result.review, []);
  const published = [...l.view.files.values()].map((f) => f.path);
  for (const i of [0, 1])
    assert(published.includes(draft(name(i), "mine " + i)));
});

const shared = "# Day\n\none\n\ntwo\n\nthree\n";
async function together(t, options = {}) {
  const l = lab(t, 0);
  trashing(l);
  const slot = id();
  l.write([{ slot, value: { path: "Day.md", text: shared } }]);
  const create = (extra) =>
    l.create({ actions: true, onConflict: () => {}, ...options, ...extra });
  const r = await create();
  await r.sync();
  const put = (path, text) => l.files.set(path, Buffer.from(text));
  const theirs = (text, path = "Day.md") =>
    l.write([{ slot, value: { path, text } }]);
  const same = (expected) => {
    for (const files of [
      [...l.files].map(([k, v]) => [k, v.toString()]),
      [...l.view.files.values()].map((f) => [f.path, f.text]),
    ])
      assert.deepEqual(Object.fromEntries(files), expected);
  };
  return { ...l, r, slot, put, theirs, same, reopen: create };
}
const mine = shared.replace("one", "one mine");
const other = shared.replace("three", "three theirs");
const merged = mine.replace("three", "three theirs");

test("edits to different parts of one note merge without a copy", async (t) => {
  const reads = [];
  const l = await together(t);
  const r = await l.reopen({
    remote: {
      ...l.remote,
      base: (version) => (reads.push(version), l.remote.base(version)),
    },
  });
  // Ordinary edits in either direction never ask for an older version.
  l.put("Day.md", shared + "a\n");
  await r.sync();
  l.theirs(shared);
  await r.sync();
  assert.equal(reads.length, 0);
  await r.editing("Day.md");
  l.put("Day.md", mine);
  l.theirs(other);
  const result = await r.sync();
  assert.deepEqual([result.published, result.review], [1, []]);
  assert.equal(reads.length, 0);
  l.same({ "Day.md": merged });
  assert.equal((await r.sync()).writes, 0);
});

const copies = (l) => l.store.list("notes").map((name) => "notes/" + name);
const alone = (l) => ({ remote: { ...l.remote, base: undefined } });
test("only a note with unsynced edits has a copy of its synced text", async (t) => {
  const l = await together(t);
  l.put("New.md", "new");
  l.put("Photo.png", "not text");
  for (let i = 0; i < 3; i++) {
    await l.r.sync();
    assert.equal(copies(l).length, 0);
    await l.r.editing("Day.md");
    await l.r.editing("Photo.png");
    await l.r.editing("Unknown.md");
    assert.equal(copies(l).length, 1);
    l.put("Day.md", shared + i);
    await l.r.editing("Day.md");
    assert.equal(copies(l).length, 1);
    await l.r.sync();
    assert.equal(copies(l).length, 0);
    l.theirs(shared + "theirs" + i);
  }
});

test("copies left by beta 26 or an interrupted pass are cleared", async (t) => {
  const l = await together(t);
  await l.r.editing("Day.md");
  l.store.write("notes/" + "a".repeat(48) + ".json", "{}");
  assert.equal(copies(l).length, 2);
  await (await l.reopen()).sync();
  assert.equal(copies(l).length, 0);
});

test("an edit made offline still merges after a restart", async (t) => {
  const l = await together(t);
  await l.r.editing("Day.md");
  l.put("Day.md", mine);
  const offline = await l.reopen({
    remote: {
      ...l.remote,
      async snapshot() {
        throw Error("Offline");
      },
    },
  });
  await assert.rejects(offline.sync(), /Offline/);
  await offline.editing("Day.md");
  l.put("Day.md", mine + "more\n");
  l.theirs(other);
  await (await l.reopen(alone(l))).sync();
  l.same({ "Day.md": merged + "more\n" });
  assert.equal(copies(l).length, 0);
});

test("typing that goes on during an upload still merges", async (t) => {
  for (const saved of [true, false]) {
    const l = await together(t);
    let text,
      typing = true;
    const later = mine + "later\n";
    const r = await l.reopen({
      guard: (path, digest) => {
        if (
          typing &&
          text &&
          path === "Day.md" &&
          digest !== hash(Buffer.from(text))
        )
          throw Error("Open note has unsaved changes");
      },
      remote: {
        ...l.remote,
        base: undefined,
        async publish(write) {
          const sequence = await l.remote.publish(write);
          if (!text) {
            text = later;
            if (saved) l.put("Day.md", later);
          }
          return sequence;
        },
      },
    });
    l.put("Day.md", mine);
    await r.sync();
    assert.equal(copies(l).length, 1);
    l.put("Day.md", later);
    l.theirs(merged);
    typing = false;
    await r.sync();
    l.same({ "Day.md": merged + "later\n" });
    assert.equal(copies(l).length, 0);
  }
});

test("typing in a note while the rest of a sync still runs merges later", async (t) => {
  const l = await together(t);
  const z = id();
  l.write([{ slot: z, value: { path: "Other.md", text: "z" } }]);
  await l.r.sync();
  let during;
  const r = await l.reopen({
    ...alone(l),
    guard: (path) => during?.(path),
  });
  l.theirs(other);
  l.write([{ slot: z, value: { path: "Other.md", text: "changed" } }]);
  // Whichever note is installed first gets typed in during the second one.
  let first, typing;
  during = (path) => {
    first ??= path;
    if (path === first) return;
    during = undefined;
    typing = r
      .editing(first)
      .then(() => l.put(first, l.files.get(first) + "x"));
  };
  const texts = { "Day.md": other, "Other.md": "changed" };
  const { publish } = l.remote;
  l.remote.publish = () => assert.fail("Not yet");
  await r.sync().catch(() => {});
  await typing;
  l.remote.publish = publish;
  assert.equal(copies(l).length, 1);
  assert.equal(l.files.get(first).toString(), texts[first] + "x");
});

test("typing in a note renamed offline still merges", async (t) => {
  for (const restart of [false, true]) {
    const l = await together(t);
    let r = await l.reopen(alone(l));
    const row = await r.capture("Day.md");
    l.files.set("New.md", l.files.get("Day.md"));
    l.files.delete("Day.md");
    await r.record(row, "New.md");
    if (restart) r = await l.reopen(alone(l));
    await r.editing("New.md");
    assert.equal(copies(l).length, 1);
    l.put("New.md", mine);
    l.theirs(other);
    while ((await r.sync()).more);
    l.same({ "New.md": merged });
    assert.equal(copies(l).length, 0);
  }
});

test("a version that arrives under unsaved typing is where the merge starts", async (t) => {
  const l = await together(t);
  let editor;
  const r = await l.reopen({
    ...alone(l),
    guard: (path, digest) => {
      if (editor && path === "Day.md" && digest !== hash(Buffer.from(editor)))
        throw Error("Open note has unsaved changes");
    },
  });
  // Both devices saved the same text live. Typing here has gone on since.
  l.put("Day.md", other);
  l.theirs(other);
  editor = other.replace("one", "one mine");
  await r.sync();
  assert.equal(copies(l).length, 1);
  l.put("Day.md", editor);
  editor = undefined;
  l.theirs(other.replace("two", "two theirs"));
  await r.sync();
  l.same({ "Day.md": merged.replace("two", "two theirs") });
  assert.equal(copies(l).length, 0);
});

test("a note read while it is being saved does not fail the sync", async (t) => {
  const l = await together(t);
  let sent;
  const r = await l.reopen({
    disk: {
      ...l.disk,
      async read(path) {
        if (sent) throw Error("Changing");
        return l.disk.read(path);
      },
    },
    remote: {
      ...l.remote,
      async publish(write) {
        sent = true;
        return l.remote.publish(write);
      },
    },
  });
  l.put("Day.md", mine);
  const result = await r.sync();
  assert.deepEqual([result.published, result.more], [1, false]);
  assert.equal(copies(l).length, 1);
  sent = false;
  await r.sync();
  l.put("Day.md", mine + "more\n");
  await r.sync();
});

test("a merge that could not be sent yet is the start of the next one", async (t) => {
  const l = await together(t);
  await l.r.editing("Day.md");
  l.put("Day.md", mine);
  l.theirs(other);
  let refuse = true;
  const r = await l.reopen({
    remote: {
      ...l.remote,
      base: undefined,
      async publish(write) {
        if (!refuse) return l.remote.publish(write);
        refuse = false;
        l.theirs(other.replace("two", "two again"));
        return false;
      },
    },
  });
  while ((await r.sync()).more);
  l.same({ "Day.md": merged.replace("two", "two again") });
  assert.equal(copies(l).length, 0);
});

test("a clash with a change made by another app keeps both versions", async (t) => {
  const l = await together(t);
  const r = await l.reopen(alone(l));
  l.put("Day.md", mine);
  l.theirs(other);
  await r.sync();
  l.same({ "Day.md": other, [draft("Day.md", mine)]: mine });
});

test("a damaged or swapped copy is never used for a merge", async (t) => {
  for (const damage of ["damaged", "swapped"]) {
    const l = await together(t);
    l.put("Else.md", "else");
    await l.r.sync();
    await l.r.editing("Day.md");
    await l.r.editing("Else.md");
    const [a, b] = copies(l);
    const [first, second] = [a, b].map((name) => l.store.read(name));
    l.store.write(a, damage === "swapped" ? second : "{}");
    l.store.write(b, damage === "swapped" ? first : "{}");
    const r = await l.reopen(alone(l));
    l.put("Day.md", mine);
    l.theirs(other);
    await r.sync();
    l.same({
      "Day.md": other,
      "Else.md": "else",
      [draft("Day.md", mine)]: mine,
    });
  }
});

test("a phone whose compression is missing or fails still merges", async (t) => {
  const { CompressionStream } = globalThis;
  t.after(() => Object.assign(globalThis, { CompressionStream }));
  const failing = class {
    constructor() {
      throw Error("Unsupported");
    }
  };
  for (const kind of [undefined, failing]) {
    globalThis.CompressionStream = kind;
    const l = await together(t);
    const r = await l.reopen(alone(l));
    await r.editing("Day.md");
    l.put("Day.md", mine);
    l.theirs(other);
    await r.sync();
    l.same({ "Day.md": merged });
  }
});

test("without the older version a conflict still becomes a copy", async (t) => {
  for (const base of [
    undefined,
    async () => undefined,
    async () => Buffer.alloc(100),
  ]) {
    const l = await together(t);
    const r = await l.reopen({ remote: { ...l.remote, base } });
    l.put("Day.md", mine);
    l.theirs(other);
    await r.sync();
    l.same({ "Day.md": other, [draft("Day.md", mine)]: mine });
  }
});

test("an interrupted merge is neither repeated nor copied", async (t) => {
  for (const later of [false, true]) {
    const l = await together(t);
    let written = false;
    const store = {
      ...l.store,
      write(k, v) {
        if (written) throw Error("Closed");
        return l.store.write(k, v);
      },
    };
    const disk = {
      ...l.disk,
      async replace(...args) {
        await l.disk.replace(...args);
        written = true;
      },
    };
    const r = await l.reopen({ store, disk });
    l.put("Day.md", shared + "\nmine\n");
    l.theirs(shared + "\ntheirs\n");
    await assert.rejects(r.sync(), /Closed/);
    const once = shared + "\ntheirs\n\nmine\n";
    assert.equal(l.files.get("Day.md").toString(), once);
    // The other device may continue before this one restarts.
    if (later) l.theirs((shared + "\ntheirs\n").replace("theirs", "changed"));
    await (await l.reopen()).sync();
    l.same({ "Day.md": later ? once.replace("theirs", "changed") : once });
  }
});

test("a pass stopped by an open note does not mistake synced text for an edit", async (t) => {
  const l = await together(t);
  const z = id();
  l.write([{ slot: z, value: { path: "Open.md", text: "z" } }]);
  await l.r.sync();
  for (const first of [true, false]) {
    let open = true;
    const r = await l.reopen({
      guard: (path) => {
        if (open && path === (first ? "Open.md" : "Day.md"))
          throw Error("Open note has unsaved changes");
      },
    });
    const list = "eggs" + first;
    l.write([{ slot: z, value: { path: "Open.md", text: list } }]);
    l.theirs(list + "\n");
    await assert.rejects(r.sync(), /unsaved/);
    l.write([{ slot: z, value: { path: "Open.md", text: list + "\nmilk" } }]);
    l.theirs(list + "\nmilk\n");
    await assert.rejects(r.sync(), /unsaved/);
    l.write([{ slot: z, value: { path: "Open.md", text: list + "\nsoy" } }]);
    l.theirs(list + "\nsoy milk\n");
    open = false;
    while ((await r.sync()).more);
    const now = Object.fromEntries(
      [...l.files].map(([k, v]) => [k, v.toString()]),
    );
    assert.deepEqual(now, {
      "Day.md": list + "\nsoy milk\n",
      "Open.md": list + "\nsoy",
    });
  }
});

test("an edit that follows an interrupted merge into a renamed note is kept", async (t) => {
  for (const [next, expected] of [
    [other.replace("two", "two later"), merged.replace("two", "two later")],
    [other.replace("one", "one later"), undefined],
  ]) {
    const l = await together(t);
    let stop = false;
    const r = await l.reopen({
      disk: {
        ...l.disk,
        async trashVerified(...args) {
          await l.disk.trashVerified(...args);
          stop = true;
        },
      },
      store: {
        ...l.store,
        write(k, v) {
          if (stop) throw Error("Closed");
          return l.store.write(k, v);
        },
      },
    });
    l.put("Day.md", mine);
    l.theirs(other, "Today.md");
    await assert.rejects(r.sync(), /Closed/);
    assert.equal(l.files.get("Today.md").toString(), merged);
    l.theirs(next, "Today.md");
    const reopened = await l.reopen();
    while ((await reopened.sync()).more);
    l.same(
      expected
        ? { "Today.md": expected }
        : { "Today.md": next, [draft("Today.md", merged)]: merged },
    );
  }
});

test("a note renamed elsewhere waits for unsaved typing, then merges", async (t) => {
  for (const partly of [false, true])
    for (const theirs of [shared, other]) {
      const l = await together(t);
      let blocked = "Day.md";
      const guard = (path) => {
        if (path === blocked) throw Error("Open note has unsaved changes");
      };
      const r = await l.reopen({ guard });
      l.theirs(theirs, "Today.md");
      // An older release may have written the new name before it stopped.
      if (partly) l.put("Today.md", theirs);
      await assert.rejects(r.sync(), /unsaved/);
      assert.equal(l.files.has("Today.md"), partly);
      blocked = undefined;
      l.put("Day.md", mine);
      while ((await r.sync()).more);
      assert.deepEqual((await r.sync()).review, []);
      l.same({ "Today.md": theirs === shared ? mine : merged });
    }
});

test("an interrupted move never loses an edit, whatever takes the old name", async (t) => {
  // Notes are handled in the order of their random handles, so try several.
  for (let i = 0; i < 24; i++) {
    const l = await together(t);
    const slot = id();
    l.write([{ slot, value: { path: "C.md", text: "c" } }]);
    await l.r.sync();
    let stopped = false;
    const r = await l.reopen({
      store: {
        ...l.store,
        write(name, text) {
          if (stopped) throw Error("Closed");
          return l.store.write(name, text);
        },
      },
      disk: {
        ...l.disk,
        async trashVerified(...args) {
          await l.disk.trashVerified(...args);
          stopped = true;
        },
      },
    });
    l.put("Day.md", mine);
    l.theirs(i % 2 ? shared : other, "Today.md");
    await assert.rejects(r.sync(), /Closed/);
    // Another synced note, a new local note or an empty one.
    if (i % 3 === 0) l.write([{ slot, value: { path: "Day.md", text: "c" } }]);
    else l.put("Day.md", i % 3 === 1 ? "a new note" : "");
    const again = await l.reopen();
    for (let n = 0; n < 6; n++) await again.sync();
    const texts = [...l.files.values()].map(String);
    assert(texts.some((text) => text.includes("one mine")));
    if (i % 3 === 1) assert(texts.some((text) => text.includes("a new note")));
  }
});

test("a failed action save does not stop sync until a restart", async (t) => {
  const l = await together(t);
  let fail = true;
  const r = await l.reopen({
    store: {
      ...l.store,
      write(name, text) {
        if (name === "actions.json" && fail) throw Error("Disk full");
        return l.store.write(name, text);
      },
    },
  });
  const row = await r.capture("Day.md");
  l.files.delete("Day.md");
  await assert.rejects(r.record(row, null), /Disk full/);
  await assert.rejects(r.sync(), /Disk full/);
  fail = false;
  await r.sync();
  l.same({});
});

test("a pass stopped while removing a note remembers what it installed", async (t) => {
  const l = await together(t);
  const gone = id();
  l.write([{ slot: gone, value: { path: "Gone.md", text: "x" } }]);
  await l.r.sync();
  let open = true;
  const r = await l.reopen({
    guard: (path) => {
      if (open && path === "Gone.md") throw Error("Unsaved changes");
    },
  });
  l.write([{ slot: gone, value: null }]);
  l.theirs(shared + "extra\n");
  await assert.rejects(r.sync(), /Unsaved/);
  l.theirs(shared);
  open = false;
  while ((await r.sync()).more);
  l.same({ "Day.md": shared });
});

test("an interrupted merge is only ever applied to its own note", async (t) => {
  const l = await together(t);
  const twin = id();
  l.write([{ slot: twin, value: { path: "Twin.md", text: "start" } }]);
  await l.r.sync();
  let stop = false;
  const r = await l.reopen({
    disk: {
      ...l.disk,
      async replace(...args) {
        await l.disk.replace(...args);
        stop = true;
      },
    },
    store: {
      ...l.store,
      write(k, v) {
        if (stop) throw Error("Closed");
        return l.store.write(k, v);
      },
    },
  });
  l.put("Day.md", mine);
  l.theirs(other);
  await assert.rejects(r.sync(), /Closed/);
  assert.equal(l.files.get("Day.md").toString(), merged);
  l.put("Twin.md", merged);
  l.write([{ slot: twin, value: { path: "Twin.md", text: "changed" } }]);
  const next = await l.reopen();
  while ((await next.sync()).more);
  l.same({
    "Day.md": merged,
    "Twin.md": "changed",
    [draft("Twin.md", merged)]: merged,
  });
});

test("an edit saved while a renamed note gives way is kept", async (t) => {
  const l = await together(t);
  const slot = id();
  l.write([{ slot, value: { path: "C.md", text: "c" } }]);
  await l.r.sync();
  const r = await l.reopen({
    disk: {
      ...l.disk,
      async replace(path, ...args) {
        await l.disk.replace(path, ...args);
        if (path === draft("X.md", shared)) l.put("X.md", "typed just now");
      },
    },
  });
  const row = await r.capture("Day.md");
  l.files.delete("Day.md");
  l.put("X.md", shared);
  await r.record(row, "X.md");
  l.write([{ slot, value: { path: "X.md", text: "c" } }]);
  await assert.rejects(r.sync(), /changed during sync/);
  for (let i = 0; i < 4; i++) await r.sync();
  assert.equal(l.files.get("X.md").toString(), "c");
  const texts = [...l.view.files.values()].map((f) => f.text);
  assert(texts.includes("typed just now") && texts.includes(shared));
});

test("a rename here and an edit there reach the same note", async (t) => {
  for (const [local, expected] of [
    [shared, other],
    [mine, merged],
  ]) {
    const l = await together(t);
    const row = await l.r.capture("Day.md");
    l.files.delete("Day.md");
    l.put("Today.md", local);
    await l.r.record(row, "Today.md");
    l.theirs(other);
    const result = await l.r.sync();
    assert.deepEqual([result.published, result.review], [1, []]);
    l.same({ "Today.md": expected });
    assert.equal((await l.r.sync()).published, 0);
  }
});

test("a second rename or a deletion during an upload is not forgotten", async (t) => {
  for (const next of ["C.md", null]) {
    const l = await together(t);
    let act;
    const r = await l.reopen({
      remote: {
        ...l.remote,
        async publish(write) {
          const seq = l.remote.publish(write);
          await act?.();
          act = undefined;
          return seq;
        },
      },
    });
    const move = async (from, to) => {
      const row = await r.capture(from);
      if (to) l.files.set(to, l.files.get(from));
      l.files.delete(from);
      await r.record(row, to);
    };
    await move("Day.md", "B.md");
    act = () => move("B.md", next);
    await r.sync();
    assert.deepEqual((await r.sync()).review, []);
    l.same(next ? { [next]: shared } : {});
    assert.equal(l.view.files.has(l.slot), !!next);
  }
});

test("a new note deleted while it uploads is deleted everywhere", async (t) => {
  const l = await together(t);
  let r;
  const remote = {
    ...l.remote,
    async publish(write) {
      const seq = l.remote.publish(write);
      if (l.files.has("New.md")) {
        const row = await r.capture("New.md");
        l.files.delete("New.md");
        await r.record(row, null);
      }
      return seq;
    },
  };
  r = await l.reopen({ remote });
  l.put("New.md", "x");
  await r.sync();
  assert.deepEqual((await r.sync()).review, []);
  l.same({ "Day.md": shared });
});

test("a note can take the name of one deleted or renamed just before", async (t) => {
  for (const to of [null, "Old.md"]) {
    const l = await together(t);
    const slot = id();
    l.write([{ slot, value: { path: "Draft.md", text: "draft" } }]);
    await l.r.sync();
    const day = await l.r.capture("Day.md");
    const draftRow = await l.r.capture("Draft.md");
    if (to) l.put(to, shared);
    l.put("Day.md", "draft");
    l.files.delete("Draft.md");
    await l.r.record(day, to);
    await l.r.record(draftRow, "Day.md");
    let result;
    for (let i = 0; i < 4; i++) result = await l.r.sync();
    assert.deepEqual([result.more, result.review], [false, []]);
    assert.equal(l.view.files.get(slot).path, "Day.md");
    assert.equal(l.view.files.get(l.slot)?.path, to ?? undefined);
    assert.equal(l.files.size, to ? 2 : 1);
  }
});

test("a renamed folder is sent together", async (t) => {
  const l = await together(t);
  for (let i = 0; i < 100; i++) l.put(`a/${i}.md`, "note " + i);
  while ((await l.r.sync()).more);
  const before = l.view.sequence;
  for (let i = 0; i < 100; i++) {
    const row = await l.r.capture(`a/${i}.md`);
    l.files.delete(`a/${i}.md`);
    l.put(`b/${i}.md`, "note " + i);
    await l.r.record(row, `b/${i}.md`);
  }
  let result;
  do result = await l.r.sync();
  while (result.more);
  assert.deepEqual(result.review, []);
  assert.equal(l.view.sequence - before, 2);
  assert.equal(l.view.files.size, 101);
  assert(![...l.view.files.values()].some((f) => f.path.startsWith("a/")));
  // Also when another device edited every one of those notes.
  const slots = [...l.view.files].filter(([, f]) => f.path.startsWith("b/"));
  const rows = [];
  for (const [, f] of slots) rows.push([f, await l.r.capture(f.path)]);
  for (let i = 0; i < slots.length; i += 50)
    l.write(
      slots.slice(i, i + 50).map(([slot, f]) => ({
        slot,
        value: { path: f.path, text: f.text + "!" },
      })),
    );
  for (const [f, row] of rows) {
    const to = f.path.replace("b/", "c/");
    l.files.delete(f.path);
    l.put(to, f.text);
    await l.r.record(row, to);
  }
  const edited = l.view.sequence;
  do result = await l.r.sync();
  while (result.more);
  assert.equal(l.view.sequence - edited, 2);
  for (const [f] of rows)
    assert.equal(
      l.files.get(f.path.replace("b/", "c/")).toString(),
      f.text + "!",
    );
});

test("a renamed note gives way to a new one with the same name", async (t) => {
  for (const edited of [false, true]) {
    const l = await together(t);
    const row = await l.r.capture("Day.md");
    l.files.delete("Day.md");
    l.put("New.md", mine);
    await l.r.record(row, "New.md");
    l.write([{ slot: id(), value: { path: "New.md", text: "unrelated" } }]);
    if (edited) l.theirs(other);
    for (let i = 0; i < 3; i++) await l.r.sync();
    const now = Object.fromEntries(
      [...l.files].map(([k, v]) => [k, v.toString()]),
    );
    assert.deepEqual(now, {
      "New.md": "unrelated",
      [draft("New.md", mine)]: mine,
      ...(edited ? { "Day.md": other } : {}),
    });
    assert.equal(l.view.files.size, l.files.size);
    assert.deepEqual((await l.r.sync()).review, []);
  }
});

test("a different note under a deleted name is never merged into it", async (t) => {
  const l = await together(t);
  const row = await l.r.capture("Day.md");
  await l.r.record(row, null);
  l.put("Day.md", "Another note\n" + shared.slice(6));
  l.theirs(other);
  for (let i = 0; i < 3; i++) await l.r.sync();
  assert.equal(l.files.get("Day.md").toString(), other);
  assert.equal(l.files.size, 2);
});

test("an edit here follows a rename made there", async (t) => {
  for (const [theirs, expected] of [
    [shared, mine],
    [other, merged],
  ]) {
    const l = await together(t);
    l.put("Day.md", mine);
    l.theirs(theirs, "Today.md");
    assert.deepEqual((await l.r.sync()).review, []);
    l.same({ "Today.md": expected });
  }
});

test("a lost reply cannot stop sync after another device continues the note", async (t) => {
  for (const next of [mine + "more\n", null]) {
    const l = await together(t);
    let lost = false;
    const r = await l.reopen({
      remote: {
        ...l.remote,
        publish(write) {
          const seq = l.remote.publish(write);
          if (lost) return seq;
          lost = true;
          throw Error("Lost reply");
        },
      },
    });
    l.put("Day.md", mine);
    await assert.rejects(r.sync(), /Lost reply/);
    if (next) l.theirs(next);
    else l.write([{ slot: l.slot, value: null }]);
    assert.deepEqual((await r.sync()).review, []);
    l.same(next ? { "Day.md": next } : {});
  }
});

function trashing(l) {
  l.disk.trashVerified = async (path, expected, guard) => {
    guard();
    assert.equal(hash(l.files.get(path)), expected);
    l.files.delete(path);
  };
}
test("a held rename whose old name was reused never stops the rest of the vault", async (t) => {
  const l = lab(t, 2);
  trashing(l);
  const r = await l.create({ actions: true });
  await r.sync();
  const row = await r.capture(name(0));
  l.files.set("Mine.md", l.files.get(name(0)));
  l.files.delete(name(0));
  await r.record(row, "Mine.md");
  l.write([{ slot: l.slots[0], value: null }]);
  const text = fixture(1, 0).text;
  l.write([{ slot: l.slots[1], value: { path: name(0), text } }]);
  await r.sync();
  await r.sync();
  l.write([{ slot: id(), value: { path: "Later.md", text: "later" } }]);
  await (await l.create({ actions: true })).sync();
  assert.equal(l.files.get("Later.md").toString(), "later");
  assert.equal(l.files.get("Mine.md").toString(), fixture(0, 0).text);
  assert.equal(l.files.get(name(0)).toString(), text);
});
test("a new remote note arrives under a name that was renamed away locally", async (t) => {
  const l = lab(t, 1);
  trashing(l);
  const r = await l.create({ actions: true });
  await r.sync();
  const row = await r.capture(name(0));
  l.files.set("Mine.md", l.files.get(name(0)));
  l.files.delete(name(0));
  await r.record(row, "Mine.md");
  l.write([{ slot: l.slots[0], value: null }]);
  l.write([{ slot: id(), value: { path: name(0), text: "new" } }]);
  await r.sync();
  await r.sync();
  assert.equal(l.files.get(name(0)).toString(), "new");
  assert.equal(l.files.get("Mine.md").toString(), fixture(0, 0).text);
});
test("an interrupted remote rename chain resumes", async (t) => {
  for (let stop = 1; stop <= 6; stop++) {
    const l = lab(t, 3);
    trashing(l);
    await (await l.create({ actions: true })).sync();
    const move = (i, path) =>
      l.write([
        { slot: l.slots[i], value: { path, text: fixture(i, 0).text } },
      ]);
    move(2, "D.md");
    move(0, name(2));
    let n = 0;
    const step =
      (fn) =>
      async (...args) => {
        if (++n === stop) throw Error("Closed");
        return fn(...args);
      };
    const cut = await l.create({
      actions: true,
      disk: {
        ...l.disk,
        replace: step(l.disk.replace),
        trashVerified: step(l.disk.trashVerified),
      },
    });
    for (let i = 0; i < 2; i++) await cut.sync().catch(() => {});
    let result;
    for (let i = 0; i < 4; i++)
      result = await (await l.create({ actions: true })).sync();
    assert.deepEqual(result.review, []);
    assert.equal(l.files.get("D.md").toString(), fixture(2, 0).text);
    assert.equal(l.files.get(name(2)).toString(), fixture(0, 0).text);
    assert.equal(l.files.size, 3);
  }
});
test("a reused copy survives its own deletion on another device", async (t) => {
  const l = lab(t, 1);
  trashing(l);
  const r = await l.create({ actions: true });
  await r.sync();
  const copy = draft(name(0), "same");
  l.edit(0, 1);
  l.files.set(name(0), Buffer.from("same"));
  await r.sync();
  l.write([{ slot: l.view.files.slotFor(copy), value: null }]);
  l.edit(0, 2);
  l.files.set(name(0), Buffer.from("same"));
  const result = await r.sync();
  assert.deepEqual(result.review, []);
  assert.equal(l.files.get(copy).toString(), "same");
  assert(l.view.files.slotFor(copy));
});

test("names differing only by case never stop sync on a disk that keeps the old spelling", async (t) => {
  for (const [text, edited] of [
    ["same", false],
    ["same", true],
    ["changed", false],
    ["changed", true],
  ]) {
    const l = lab(t, 1);
    // The first spelling stays on disk. Obsidian's index is case sensitive.
    const saved = new Map();
    const find = (path) => saved.get(path.toUpperCase());
    const entry = (path) => [...saved.values()].find((f) => f.path === path);
    const app = {
      vault: {
        adapter: {
          stat: async (path) => {
            const f = find(path);
            return f ? { type: "file", size: f.bytes.length, mtime: 1 } : null;
          },
          readBinary: async (path) => find(path).bytes,
        },
        getFileByPath: (path) => entry(path) ?? null,
        getFiles: () => [...saved.values()],
        trash: async (f) => saved.delete(f.path.toUpperCase()),
      },
    };
    const real = new ObsidianDisk(app, ".obsidian");
    const put = (path, value) =>
      saved.set(path.toUpperCase(), {
        path: find(path)?.path ?? path,
        bytes: Buffer.from(value),
      });
    const disk = {
      scan: async () => [...saved.values()].map((f) => f.path),
      read: async (path) => {
        const f = find(path);
        return f && Buffer.from(f.bytes);
      },
      async replace(path, expected, bytes, before) {
        const f = find(path);
        assert.equal(f && hash(f.bytes), expected);
        before();
        put(path, bytes);
      },
      trashVerified: (...args) => real.trashVerified(...args),
    };
    const r = await l.create({ actions: true, disk });
    const first = id(),
      second = id();
    l.write([{ slot: first, value: { path: "Todo.md", text: "same" } }]);
    await r.sync();
    l.write([{ slot: first, value: null }]);
    l.write([{ slot: second, value: { path: "TODO.md", text } }]);
    await r.sync();
    await r.sync();
    assert.equal(find("TODO.md").bytes.toString(), text);
    if (edited) put("TODO.md", "mine");
    l.write([{ slot: second, value: null }]);
    await r.sync();
    l.write([{ slot: id(), value: { path: "Later.md", text: "later" } }]);
    const last = await r.sync();
    assert.deepEqual(last.review, []);
    assert(find("Later.md"));
    assert.equal(
      find("TODO.md")?.bytes.toString(),
      edited ? "mine" : undefined,
    );
    assert(![...saved.values()].some((f) => f.path.includes("conflict")));
  }
});
test("a rename recorded after its new name was uploaded finishes by itself", async (t) => {
  for (const later of ["", "typed since"]) {
    const l = lab(t, 2);
    trashing(l);
    const r = await l.create({ actions: true });
    await r.sync();
    const row = await r.capture(name(0));
    const text = l.files.get(name(0));
    l.files.set("test.md", text);
    l.files.delete(name(0));
    // The new name goes out first, as if it were another note.
    await r.sync(new Set(["test.md"]));
    const slot = l.view.files.slotFor("test.md");
    assert(slot && slot !== l.slots[0]);
    await r.record(row, "test.md");
    if (later) l.files.set("test.md", Buffer.from(later));
    // A device that was already stuck also recovers after an update.
    const next = await l.create({ actions: true });
    for (let i = 0; i < 3; i++) await next.sync();
    const result = await next.sync();
    assert.deepEqual([result.review, result.published], [[], 0]);
    assert(!l.view.files.has(l.slots[0]));
    const expected = later || text.toString();
    assert.equal(l.files.get("test.md").toString(), expected);
    assert.equal(l.view.files.get(slot).text, expected);
    assert.deepEqual([l.files.size, l.view.files.size], [2, 2]);
  }
});

// A disk with file dates and Obsidian's list of files, counting every read.
function dated(l) {
  const dates = new Map();
  const reads = [];
  let now = 1;
  const index = () => new Set(l.files.keys());
  Object.assign(l.disk, {
    quickStat: (path) =>
      l.files.has(path)
        ? { size: l.files.get(path).length, mtime: dates.get(path) ?? 1 }
        : undefined,
    indexedPaths: index,
    async matches(path, digest) {
      reads.push(path);
      return !!l.files.get(path) && hash(l.files.get(path)) === digest;
    },
  });
  return {
    reads,
    dates,
    put(path, text) {
      l.files.set(path, Buffer.from(text));
      dates.set(path, ++now);
    },
    async relaunch(options) {
      reads.length = 0;
      const r = await l.create(options);
      const first = await r.start();
      const last = first.checking ? await r.check() : first;
      return { ...last, published: first.published + last.published };
    },
  };
}
test("a launch reads only new or changed files, however many there are", async (t) => {
  const l = lab(t, 600);
  const { reads, put, relaunch } = dated(l);
  await (await l.create()).sync();
  await relaunch();
  assert.equal(new Set(reads).size, 600);
  assert.equal((await relaunch()).checking, false);
  assert.deepEqual(reads, []);
  put(name(3), "changed offline");
  l.files.set("New offline.md", Buffer.from("created"));
  l.files.delete(name(4));
  const { published, review } = await relaunch();
  assert.equal(published, 2);
  assert.deepEqual(review, [name(4)]);
  assert.ok(reads.length <= 4, String(reads));
  assert.equal(l.view.files.get(l.slots[3]).text, "changed offline");
  assert.ok(l.view.files.slotFor("New offline.md"));
});
test("a file waiting for review does not make every launch read the vault", async (t) => {
  const l = lab(t, 40);
  const { reads, relaunch } = dated(l);
  await (await l.create()).sync();
  await relaunch();
  l.files.delete(name(4));
  await relaunch();
  assert.deepEqual((await relaunch()).review, [name(4)]);
  assert.ok(reads.length <= 1, String(reads));
});
test("a same-length edit is sent, whether made offline or during an upload that ends with the app", async (t) => {
  const l = lab(t, 3);
  const { put, relaunch } = dated(l);
  await (await l.create()).sync();
  const text = () => l.view.files.get(l.slots[0]).text;
  put(name(0), "- [ ] task");
  const r = await l.create({
    remote: {
      ...l.remote,
      publish(write) {
        const done = l.remote.publish(write);
        put(name(0), "- [x] task");
        return done;
      },
    },
  });
  await r.sync();
  assert.equal(text(), "- [ ] task");
  await relaunch();
  assert.equal(text(), "- [x] task");
  await relaunch();
  put(name(0), "- [-] task");
  await relaunch();
  assert.equal(text(), "- [-] task");
});
test("a date is not trusted within two seconds of the change", async (t) => {
  const l = lab(t, 2);
  const { reads, dates, put, relaunch } = dated(l);
  await (await l.create()).sync();
  put(name(0), "one");
  const date = Date.now();
  dates.set(name(0), date);
  await relaunch();
  await relaunch();
  // The drive gives the next change the same date.
  l.files.set(name(0), Buffer.from("two"));
  await relaunch();
  assert.deepEqual(reads, [name(0)]);
  assert.equal(l.view.files.get(l.slots[0]).text, "two");
});
test("dates saved by earlier versions are not trusted, and are replaced once", async (t) => {
  const l = lab(t, 20);
  const { reads, relaunch } = dated(l);
  await (await l.create()).sync();
  await relaunch();
  const old = journal(l.config(), l.store);
  const state = await old.load();
  await old.save({
    ...state,
    sweep: { v: 1, count: 20, bits: "////" },
    rows: state.rows.map(([slot, { date, ...row }]) => [
      slot,
      { ...row, mtime: date },
    ]),
  });
  // Changed after beta 29 read it, but before it saved the date.
  const bytes = Buffer.from(l.files.get(name(0)));
  bytes[0] ^= 1;
  l.files.set(name(0), bytes);
  assert.equal((await relaunch()).published, 1);
  assert.equal(new Set(reads).size, 20);
  await relaunch();
  await relaunch();
  assert.deepEqual(reads, []);
  const after = await journal(l.config(), l.store).load();
  assert.equal(after.sweep, undefined);
  assert.ok(after.rows.every(([, row]) => !("mtime" in row)));
});
test("a long check that is interrupted continues where it stopped", async (t) => {
  const l = lab(t, 700);
  const { reads, relaunch } = dated(l);
  await (await l.create()).sync();
  const { matches } = l.disk;
  l.disk.matches = (...args) => {
    if (reads.length >= 600) throw Error("app closed");
    return matches(...args);
  };
  await assert.rejects(relaunch(), /app closed/);
  l.disk.matches = matches;
  await relaunch();
  assert.ok(reads.length < 200, String(reads.length));
  await relaunch();
  assert.deepEqual(reads, []);
});
test("a file removed during the check does not make it skip others", async (t) => {
  const l = lab(t, 60);
  const { reads, relaunch } = dated(l);
  await (await l.create()).sync();
  const changed = Buffer.from(l.files.get(name(57)));
  changed[0] ^= 1;
  l.files.set(name(57), changed);
  const { matches } = l.disk;
  l.disk.matches = async (...args) => {
    if (reads.length === 8) l.write([{ slot: l.slots[2], value: null }]);
    return matches(...args);
  };
  l.disk.trashVerified = async (path) => void l.files.delete(path);
  const r = await l.create();
  await r.start();
  let told = false;
  const result = await r.check(() => {
    if (reads.length < 16 || told) return;
    told = true;
    return new Set();
  });
  assert.equal(result.published, 1);
  assert.ok(new Set(reads).size >= 59);
  await relaunch();
});
test("a file that cannot be read is reported and is not taken for a change", async (t) => {
  const l = lab(t, 12);
  const { relaunch } = dated(l);
  await (await l.create()).sync();
  const { matches } = l.disk;
  l.disk.matches = async (path, digest) => {
    if (path === name(5)) throw Error("locked");
    return matches(path, digest);
  };
  const unread = [];
  const onUnreadable = (path) => unread.push(path);
  const result = await relaunch({ onUnreadable });
  assert.deepEqual(result.review, []);
  assert.equal(result.published, 0);
  assert.deepEqual(unread, [name(5)]);
});
test("large files are read one at a time during a check", async (t) => {
  const l = lab(t, 4);
  const { relaunch } = dated(l);
  const large = 3 * 1024 * 1024;
  for (let i = 0; i < 6; i++)
    l.files.set("Scan " + i + ".pdf", Buffer.alloc(large, i + 1));
  const r = await l.create();
  for (let i = 0; i < 9 && (await r.sync()).more; i++);
  assert.equal(l.view.files.size, 10);
  const { matches } = l.disk;
  let open = 0,
    peak = 0;
  l.disk.matches = async (path, digest) => {
    const { length } = l.files.get(path);
    peak = Math.max(peak, (open += length));
    await delay(2);
    open -= length;
    return matches(path, digest);
  };
  assert.equal((await relaunch()).checking, false);
  assert.ok(peak >= large && peak <= 4 * 1024 * 1024, String(peak));
});
