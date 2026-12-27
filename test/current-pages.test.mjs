// Downloads of the signed list and the files on it, and what a reader refuses.
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { createLab } from "./current-lab.mjs";
import {
  IndexedFiles,
  inventory,
  prepareBatch,
} from "../shared/current-client.mjs";
import { packPage } from "../shared/current-pack.mjs";
import { openDownload } from "../shared/current-pages.mjs";
import {
  decodePairedWrite,
  encodePairedWrite,
} from "../shared/current-socket.mjs";
import { commitment, hash, stamp } from "../shared/current-wire.mjs";
import { id } from "../shared/wire.mjs";

const note = (slot, path, text = "content") => ({
  slot,
  value: { path, text },
});
const head = (l) => l.remote.snapshot();
const page = (l) => (items) => packPage(l.db.read, items);
const unexpected = () => assert.fail("Unexpected fetch");

test("an interrupted download continues without asking again for what arrived", async (t) => {
  const l = await createLab(t);
  const changes = Array.from({ length: 300 }, (_, i) =>
    note(id(), "N" + i + ".md"),
  );
  for (let i = 0; i < changes.length; i += 50)
    l.write(changes.slice(i, i + 50));
  const pin = head(l),
    cache = new Map();
  let pages = 0;
  await assert.rejects(
    openDownload(l.phone)(
      pin,
      (items) => {
        if (++pages === 2) throw Error("Disconnected");
        return page(l)(items);
      },
      cache,
    ),
    /Disconnected/,
  );
  assert.equal(cache.size, 256);
  const result = await openDownload(l.phone)(
    pin,
    (items) => {
      // The other 44 files and one signed list for each of the 6 uploads.
      assert.equal(items.length, 306 - 256);
      assert(items.every(([, key]) => !cache.has(key)));
      return page(l)(items);
    },
    cache,
  );
  assert.deepEqual(result, l.view);
});

test("an attachment larger than a page arrives whole, in a page of its own", async (t) => {
  const l = await createLab(t);
  const bytes = Buffer.alloc(2200000, 0x5d);
  l.write([
    { slot: id(), value: { path: "Sea.png", bytes } },
    note(id(), "Other.md"),
  ]);
  const sizes = [];
  const result = await openDownload(l.phone)(head(l), (items) => {
    const sent = page(l)(items);
    sizes.push(sent.length);
    return sent;
  });
  assert.equal(sizes.filter((n) => n > bytes.length).length, 1);
  assert(sizes.length > 1);
  assert.deepEqual(result, l.view);
});

test("invalid, truncated, reordered and damaged pages are refused", async (t) => {
  const l = await createLab(t);
  l.write([note(id(), "A.md"), note(id(), "B.md")]);
  const pin = head(l),
    whole = page(l);
  for (const bad of [
    () => Buffer.alloc(0),
    (items) => whole(items).subarray(0, 7),
    (items) => whole(items.toReversed()),
    (items) => Buffer.concat([whole(items), Buffer.from([0])]),
    (items) => {
      const sent = Buffer.from(whole(items));
      sent[sent.length - 1] ^= 1;
      return sent;
    },
  ])
    await assert.rejects(openDownload(l.phone)(pin, bad));
  assert.throws(() => whole(Array(257).fill(["body", "a".repeat(64)])));
  assert.throws(() => whole([["other", "a".repeat(64)]]));
});

test("a list that nobody signed is refused before anything is requested", async (t) => {
  const l = await createLab(t);
  l.write([note(id(), "A.md"), note(id(), "B.md")]);
  const old = head(l);
  l.write([note(id(), "C.md")]);
  const pin = head(l);
  const { rows } = pin.snapshot;
  for (const snapshot of [
    { ...pin.snapshot, rows: rows.slice(1) },
    { ...pin.snapshot, rows: rows.toReversed() },
    { ...pin.snapshot, sequence: 3 },
    old.snapshot,
  ])
    await assert.rejects(
      openDownload(l.phone)({ ...pin, snapshot }, unexpected),
      /Unconfirmed/,
    );
});

test("a file listed under an upload that did not contain it is refused", async (t) => {
  const l = await createLab(t);
  l.write([note(id(), "A.md")]);
  l.write([note(id(), "B.md")]);
  const { snapshot } = head(l);
  const [[batch], second] = snapshot.rows;
  const list = { ...snapshot, rows: snapshot.rows.map((row) => [...row]) };
  list.rows[1] = [batch, ...second.slice(1)];
  list.rows.sort(([, a], [, b]) => (a < b ? -1 : 1));
  // Signed by an owner, so only the uploads themselves show the mistake.
  const proof = stamp(l.other, "paired-head", [
    l.other.activation.token,
    l.other.activation.initial,
    hash(Buffer.from("wrong")),
    commitment(list),
  ]);
  await assert.rejects(
    openDownload(l.phone)({ proof, snapshot: list }, page(l)),
    /Wrong publication/,
  );
});

test("a download that was abandoned is forgotten", async (t) => {
  const l = await createLab(t, 1);
  l.db.pairedSnapshot(undefined, 1, undefined, l.phone.device);
  assert.equal(l.holds(), 1);
  await delay(5);
  const { lease } = head(l).snapshot;
  assert.equal(l.holds(), 1);
  assert(l.db.release(lease));
  assert.equal(l.holds(), 0);
});

test("a returning reader fetches only what changed and rejects rollback and forks", async (t) => {
  const l = await createLab(t);
  const a = id(),
    b = id();
  l.write([
    note(a, "A.md"),
    { slot: b, value: { path: "B.png", bytes: Buffer.from([0, 1, 2, 3]) } },
  ]);
  const refresh = openDownload(l.phone);
  const first = head(l);
  const view = await refresh(first, page(l));
  // What an editor does to its copy does not reach the reader's own.
  view.files.get(b).bytes.fill(55);
  view.files.get(a).text = "local draft";
  assert.deepEqual(await refresh(head(l), unexpected), l.view);
  l.write([note(a, "A.md", "v2")]);
  const second = head(l);
  await assert.rejects(
    refresh(second, () => Buffer.alloc(0)),
    /Invalid page/,
  );
  const updated = await refresh(second, (items) => {
    const { batch, version } = l.view.files.get(a);
    assert.deepEqual(items, [
      ["batch", batch],
      ["body", version],
    ]);
    return page(l)(items);
  });
  assert.deepEqual(updated, l.view);
  await assert.rejects(refresh(first, unexpected), /rollback/);
  // Even another owner's signature cannot replace a list already seen.
  const files = new IndexedFiles(l.view.files);
  files.delete(b);
  const fork = inventory({ ...l.view, files });
  const { token } = l.other.activation;
  const proof = stamp(l.other, "paired-head", [
    token,
    commitment(first.snapshot),
    hash(Buffer.from("fork")),
    commitment(fork),
  ]);
  await assert.rejects(
    refresh({ proof, snapshot: fork }, unexpected),
    /Conflicting/,
  );
  l.write([{ slot: b, value: null }]);
  assert.deepEqual(await refresh(head(l), unexpected), l.view);
});

test("a name in use is refused, and two files can swap names", async (t) => {
  const l = await createLab(t);
  const a = id(),
    b = id();
  l.write([note(a, "A.md"), note(b, "B.md")]);
  assert.throws(
    () => prepareBatch(l.phone, 1, l.view, [note(a, "b.md")]),
    /claimed/,
  );
  l.write([note(a, "B.md"), note(b, "A.md")]);
  assert.equal(l.view.files.get(b).path, "A.md");
  assert.deepEqual(await openDownload(l.phone)(head(l), page(l)), l.view);
});

test("the server refuses a write it cannot verify and never repeats one", async (t) => {
  const l = await createLab(t);
  const a = id(),
    b = id();
  l.write([note(a, "A.md"), note(b, "B.md")]);
  const stale = l.prepare(l.phone, 1, [note(a, "A.md", "old")]);
  const write = l.prepare(l.other, 1, [
    note(a, "A.md", "new"),
    note(b, "B.md", "new"),
  ]);
  const flip = (bytes) => {
    const copy = Buffer.from(bytes);
    copy[0] ^= 1;
    return copy;
  };
  for (const bad of [
    { ...write, bodies: write.bodies.toReversed() },
    { ...write, bodies: write.bodies.slice(1) },
    { ...write, packet: flip(write.packet) },
    { ...write, head: flip(write.head) },
    { ...write, head: stale.head },
    { packet: write.packet, bodies: write.bodies },
  ])
    assert.throws(() => l.db.publish(bad));
  assert.equal(l.remote.publish(write), 2);
  assert.equal(l.db.publish(write), 2);
  assert.equal(l.db.publish(stale), false);
  assert.deepEqual(await openDownload(l.phone)(head(l), page(l)), l.view);
});

test("only a complete write is read from a message", () => {
  const write = {
    head: Buffer.from("head"),
    packet: Buffer.from("packet"),
    bodies: [Buffer.from("one"), Buffer.from("two")],
  };
  const bytes = encodePairedWrite(write);
  assert.deepEqual(decodePairedWrite(bytes), write);
  // Cut inside a part. A cut between two parts is found by the signature.
  for (const n of [0, 3, 4, 8, 11, 17, bytes.length - 1])
    assert.throws(() => decodePairedWrite(bytes.subarray(0, n)), String(n));
  const long = Buffer.from(bytes);
  long.writeUInt32BE(40000, 0);
  assert.throws(() => decodePairedWrite(long));
  assert.throws(() => encodePairedWrite({ ...write, head: undefined }));
});
