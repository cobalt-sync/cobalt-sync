import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clients } from "../scripts/fixtures.mjs";
import { id } from "../shared/wire.mjs";
import { hash, stamp } from "../shared/current-wire.mjs";
import {
  applyPublication,
  attestCheckpoint,
  attestAuthor,
  receiveCheckpoint,
  receiveAuthorCheckpoint,
  approveJoin,
  approveRetention,
  IndexedFiles,
  openVersion,
  prepareBatch,
  receive,
} from "../shared/current-client.mjs";
import { download, packPage, openDownload } from "../shared/current-pages.mjs";
import { openCurrent } from "../server/storage/current.mjs";

const DAY = 86400000;
const empty = () => ({ sequence: 0, names: 0, files: new IndexedFiles() });
const note = (slot, path, text = "content") => ({
  slot,
  value: { path, text },
});
const remove = (slot) => ({ slot, value: null });
function lab(t, retentionMs = 30 * DAY) {
  const dir = mkdtempSync(join(tmpdir(), "current-alpha-"));
  const path = join(dir, "alpha.sqlite");
  const {
    devices: [a, b, c],
    roster,
  } = clients(3);
  let now = 100 * DAY;
  const options = { retentionMs, now: () => now };
  let db = openCurrent(path, roster, options);
  const primary = empty(),
    peer = empty();
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  function publish(changes) {
    const write = prepareBatch(a, primary.sequence + 1, primary, changes);
    const seq = db.publish(write);
    assert.equal(seq, primary.sequence + 1);
    for (const [device, view] of [
      [a, primary],
      [b, peer],
    ])
      applyPublication(device, view, seq, write);
    return write;
  }
  function invite(ttl = 0) {
    const challenge = id();
    return {
      challenge,
      inviter: a.device,
      proof: approveJoin(a, primary, challenge),
      snapshot: db.snapshot(ttl),
    };
  }
  function votes() {
    return [
      approveRetention(a, primary, retentionMs, now),
      approveRetention(b, peer, retentionMs, now),
    ];
  }
  return {
    a,
    b,
    c,
    roster,
    path,
    primary,
    peer,
    get db() {
      return db;
    },
    publish,
    invite,
    votes,
    advance: (days) => {
      now += days * DAY;
    },
    restart: () => {
      db.close();
      db = openCurrent(path, roster, options);
    },
  };
}

test("binary snapshots need only current bodies and one proof per publishing batch", (t) => {
  const l = lab(t),
    one = id(),
    two = id(),
    photo = id();
  const bytes = Buffer.alloc(1200000, 42);
  l.publish([
    note(one, "One.md"),
    note(two, "Two.md"),
    { slot: photo, value: { path: "Photos/Vista.png", bytes } },
  ]);
  const replaced = l.primary.files.get(one).version;
  l.publish([note(one, "One.md", "new")]);
  const pin = l.invite(),
    cache = new Map(),
    reads = [];
  const loaded = receive(
    l.c,
    pin,
    (kind, k) => {
      reads.push([kind, k]);
      return l.db.read(kind, k);
    },
    cache,
  );
  assert.deepEqual(loaded, l.primary);
  assert.ok(loaded.files.get(photo).bytes.equals(bytes));
  assert.equal(reads.filter(([kind]) => kind === "batch").length, 2);
  assert.equal(reads.length, 5);
  assert.ok(reads.every(([, key]) => key !== replaced));
  const fresh = receive(
    l.c,
    pin,
    () => assert.fail("should use verified bytes"),
    cache,
  );
  assert.deepEqual(fresh, loaded);
  cache.set(loaded.files.get(photo).version, Buffer.from("broken"));
  let count = 0;
  assert.deepEqual(
    receive(
      l.c,
      pin,
      (kind, k) => {
        count++;
        return l.db.read(kind, k);
      },
      cache,
    ),
    loaded,
  );
  assert.equal(count, 1);
});

test("inventory, original signatures and binary contents must all verify", (t) => {
  const l = lab(t),
    one = id(),
    two = id();
  const write = l.publish([note(one, "Top.md"), note(two, "Bottom.md")]);
  const pin = l.invite();
  for (const invalid of [
    { challenge: id() },
    { inviter: l.b.device },
    { snapshot: { ...pin.snapshot, rows: pin.snapshot.rows.slice(1) } },
  ])
    assert.throws(() => receive(l.c, { ...pin, ...invalid }, l.db.read));
  for (const type of ["batch", "body"])
    assert.throws(
      () =>
        receive(l.c, pin, (kind, k) => {
          const out = l.db.read(kind, k);
          if (kind === type) out[0] ^= 1;
          return out;
        }),
      /damaged/,
    );
  assert.throws(
    () => l.db.publish({ ...write, bodies: write.bodies.slice().reverse() }),
    /Invalid body/,
  );
  const packet = Buffer.from(write.packet);
  packet[0] ^= 1;
  assert.throws(() => l.db.publish({ ...write, packet }), /Untrusted/);
  const receiving = empty();
  assert.throws(() =>
    applyPublication(l.b, receiving, 1, {
      packet: write.packet,
      bodies: [write.bodies[0]],
    }),
  );
  assert.deepEqual(receiving, empty());
  assert.throws(
    () => openVersion(l.c, two, l.db.history(one)[0], l.db.read),
    /Wrong publication/,
  );
});

test("a stale multi-file save is atomic and a retry cannot create an extra version", (t) => {
  const l = lab(t),
    a = id(),
    b = id();
  l.publish([note(a, "A.md"), note(b, "B.md")]);
  const stale = prepareBatch(l.b, 1, l.peer, [
    note(a, "A.md", "old"),
    remove(b),
  ]);
  const current = l.publish([note(a, "A.md", "new")]);
  assert.equal(l.db.publish(stale), false);
  l.restart();
  assert.equal(l.db.publish(current), 2);
  assert.equal(l.db.history(a).length, 2);
  assert.deepEqual(receive(l.c, l.invite(), l.db.read), l.primary);
  l.publish([note(a, "B.md"), note(b, "A.md")]);
  assert.equal(l.primary.files.get(b).path, "A.md");
  assert.throws(
    () => prepareBatch(l.b, 1, l.peer, [note(a, "A.md")]),
    /claimed/,
  );
});

test("superseded and deleted versions keep the full recovery window from replacement", (t) => {
  const l = lab(t),
    one = id(),
    two = id();
  l.publish([note(one, "One.md", "old"), note(two, "Two.md")]);
  l.advance(365);
  const staleVotes = l.votes();
  l.publish([note(one, "One.md", "new"), remove(two)]);
  const versions = l.db.history(one);
  assert.equal(versions.length, 2);
  assert.equal(openVersion(l.c, one, versions[1], l.db.read).text, "old");
  assert.equal(
    openVersion(l.c, two, l.db.history(two)[0], l.db.read).path,
    "Two.md",
  );
  assert.throws(() => l.db.confirm(staleVotes), /mismatch/);
  const [v] = l.votes();
  assert.throws(() => l.db.confirm([v, v]), /independent/);
  l.advance(29);
  const proof = l.votes();
  l.db.confirm(proof);
  assert.equal(l.db.collect(), 0);
  l.advance(1);
  assert.throws(() => l.db.confirm(proof), /already confirmed/);
  assert.equal(l.db.collect(), 0);
  l.db.confirm(l.votes());
  assert.equal(l.db.collect(1), 1);
  assert.equal(l.db.collect(1), 1);
  assert.equal(l.db.collect(), 0);
  assert.equal(l.db.history(two).length, 0);
  assert.equal(l.db.history(one).length, 1);
  assert.deepEqual(receive(l.c, l.invite(), l.db.read), l.primary);
});

test("an interrupted join and backup survive collection and a restart", (t) => {
  const l = lab(t),
    one = id(),
    two = id();
  l.publish([note(one, "One.md"), note(two, "Two.md")]);
  const invite = l.invite(60 * DAY);
  const before = receive(l.c, invite, l.db.read);
  l.publish([note(one, "One.md", "v2")]);
  l.publish([note(one, "One.md", "v3")]);
  l.advance(31);
  const backup = l.db.holdHistory(DAY);
  l.db.confirm(l.votes());
  l.restart();
  assert.equal(l.db.collect(), 0);
  assert.ok(l.db.release(backup));
  assert.equal(l.db.collect(), 1);
  assert.deepEqual(receive(l.c, invite, l.db.read), before);
  assert.ok(l.db.release(invite.snapshot.lease));
  assert.equal(l.db.collect(), 1);
  assert.equal(l.db.stats().batches, 2);
  assert.deepEqual(receive(l.c, l.invite(), l.db.read), l.primary);
  assert.throws(() => receive(l.c, invite, l.db.read), /Missing/);
});

test("cleanup rolls back interrupted work and cannot run on an unconfigured connection", (t) => {
  const l = lab(t),
    slot = id();
  l.publish([note(slot, "Today.md")]);
  l.invite(DAY);
  l.publish([remove(slot)]);
  l.advance(32);
  assert.equal(l.db.collect(), 0);
  l.db.confirm(l.votes());
  const disabled = openCurrent(l.path, l.roster);
  try {
    assert.equal(disabled.collect(), 0);
  } finally {
    disabled.close();
  }
  const fault = new DatabaseSync(l.path);
  try {
    fault.exec(
      "CREATE TRIGGER fault BEFORE DELETE ON publications BEGIN SELECT RAISE(ABORT,'interrupted'); END",
    );
    assert.throws(() => l.db.collect(), /interrupted/);
    assert.equal(l.db.stats().objects, 1);
    fault.exec("DROP TRIGGER fault");
  } finally {
    fault.close();
  }
  assert.equal(l.db.collect(), 1);
  assert.equal(l.db.stats().batches, 0);
  assert.equal(l.db.stats().holds, 0);
});

function checkpoint(l) {
  const challenge = id();
  return {
    peers: [l.a.device, l.b.device],
    challenge,
    proofs: [
      attestCheckpoint(l.a, l.primary, challenge),
      attestCheckpoint(l.b, l.peer, challenge),
    ],
    snapshot: l.db.snapshot(),
  };
}

test("two peers attest the same complete view for this joining device's challenge", async (t) => {
  const l = lab(t);
  const one = id(),
    two = id();
  l.publish([note(one, "One.md"), note(two, "Two.md")]);
  const pin = checkpoint(l);
  const first = pin.proofs[0];
  const loaded = receiveCheckpoint(l.c, pin, (kind, key) => {
    assert.equal(kind, "body");
    return l.db.read(kind, key);
  });
  assert.deepEqual(loaded, l.primary);
  for (const invalid of [
    { peers: [l.a.device, l.a.device], proofs: [first, first] },
    { proofs: [first, first] },
    { proofs: [first, attestAuthor(l.b, l.peer, pin.challenge)] },
    { proofs: l.votes() },
    { challenge: id() },
    { snapshot: { ...pin.snapshot, rows: pin.snapshot.rows.slice(1) } },
  ]) {
    let requests = 0;
    await assert.rejects(
      download(
        l.c,
        "checkpoint",
        { ...pin, ...invalid },
        () => {
          requests++;
        },
        new Map(),
      ),
    );
    assert.equal(requests, 0);
  }
  l.publish([note(one, "One.md", "later")]);
  assert.throws(
    () =>
      receiveCheckpoint(
        l.c,
        {
          ...pin,
          proofs: [first, attestCheckpoint(l.b, l.peer, pin.challenge)],
        },
        l.db.read,
      ),
    /Unexpected/,
  );
  assert.throws(
    () => receiveCheckpoint(l.c, pin, () => Buffer.from("bad")),
    /damaged/,
  );
});

test("a solo inviter can sign its own files together and must supply other authors' original signatures", (t) => {
  const l = lab(t);
  const one = id(),
    two = id();
  l.publish([note(one, "One.md")]);
  l.publish([note(two, "Two.md")]);
  function authorPin() {
    const challenge = id();
    return {
      challenge,
      inviter: l.a.device,
      proof: attestAuthor(l.a, l.primary, challenge),
      snapshot: l.db.snapshot(),
    };
  }
  const reads = [];
  const read = (kind, key) => {
    if (kind === "batch") reads.push(key);
    return l.db.read(kind, key);
  };
  assert.deepEqual(receiveAuthorCheckpoint(l.c, authorPin(), read), l.primary);
  assert.equal(reads.length, 0);
  const edit = prepareBatch(l.b, 1, l.peer, [
    note(two, "Two.md", "other author"),
  ]);
  const seq = l.db.publish(edit);
  applyPublication(l.a, l.primary, seq, edit);
  const pin = authorPin();
  assert.deepEqual(receiveAuthorCheckpoint(l.c, pin, read), l.primary);
  assert.deepEqual(reads, [hash(edit.packet)]);
  assert.throws(
    () =>
      receiveAuthorCheckpoint(l.c, pin, (kind, key) =>
        kind === "batch" ? undefined : read(kind, key),
      ),
    /Missing/,
  );
  assert.throws(() => receive(l.c, pin, read), /Untrusted/);
  assert.throws(
    () => receiveAuthorCheckpoint(l.c, l.invite(), read),
    /Untrusted/,
  );
});

test("an interrupted page transfer resumes without requesting any staged bodies", async (t) => {
  const l = lab(t);
  const changes = Array.from({ length: 300 }, (_, i) =>
    note(id(), "N" + i + ".md"),
  );
  for (let i = 0; i < changes.length; i += 50)
    l.publish(changes.slice(i, i + 50));
  const pin = checkpoint(l);
  const cache = new Map();
  let pages = 0;
  await assert.rejects(
    download(
      l.c,
      "checkpoint",
      pin,
      (items) => {
        if (++pages === 2) throw Error("Disconnected");
        return packPage(l.db.read, items);
      },
      cache,
    ),
    /Disconnected/,
  );
  assert.equal(cache.size, 256);
  l.restart();
  const result = await download(
    l.c,
    "checkpoint",
    pin,
    (items) => {
      assert.equal(items.length, 44);
      assert.ok(items.every(([, key]) => !cache.has(key)));
      return packPage(l.db.read, items);
    },
    cache,
  );
  assert.deepEqual(result, l.primary);
  l.publish([note(changes[0].slot, "N0.md", "changed")]);
  const updated = await download(
    l.c,
    "checkpoint",
    checkpoint(l),
    (items) => {
      assert.equal(items.length, 1);
      return packPage(l.db.read, items);
    },
    cache,
  );
  assert.deepEqual(updated, l.primary);
});

test("invalid, truncated and reordered pages fail closed", async (t) => {
  const l = lab(t);
  l.publish([note(id(), "A.md"), note(id(), "B.md")]);
  const pin = l.invite();
  for (const bad of [
    () => Buffer.alloc(0),
    (items) => packPage(l.db.read, items).subarray(0, 7),
    (items) => packPage(l.db.read, items.slice().reverse()),
    (items) => Buffer.concat([packPage(l.db.read, items), Buffer.from([0])]),
  ])
    await assert.rejects(download(l.c, "originals", pin, bad, new Map()));
  assert.throws(() =>
    packPage(l.db.read, Array(257).fill(["body", "a".repeat(64)])),
  );
  assert.throws(() => packPage(l.db.read, [["other", "a".repeat(64)]]));
});

test("an undeclared move and a stale deletion cannot partially change a client", (t) => {
  const l = lab(t);
  const a = id(),
    b = id();
  l.publish([note(a, "A.md"), note(b, "B.md")]);
  const move = prepareBatch(l.a, 2, l.primary, [
    note(a, "Moved.md"),
    note(b, "B.md", "changed"),
  ]);
  const ops = [a, b].map((s, i) => [
    s,
    l.primary.files.get(s).version,
    hash(move.bodies[i]),
  ]);
  const packet = stamp(l.a, "publish", [2, null, ops]);
  assert.throws(
    () => applyPublication(l.b, l.peer, 2, { ...move, packet }),
    /Undeclared/,
  );
  assert.deepEqual(l.peer, l.primary);
  const stale = prepareBatch(l.a, 2, l.primary, [remove(a), remove(b)]);
  l.publish([note(b, "B.md", "mine")]);
  assert.throws(() => applyPublication(l.b, l.peer, 3, stale), /Stale file/);
  assert.deepEqual(l.peer, l.primary);
});

test("later edits remain recoverable after an earlier approval, even when cleanup runs late", (t) => {
  const l = lab(t);
  const a = id(),
    b = id();
  l.publish([note(a, "A.md", "1"), note(b, "B.md", "2")]);
  l.publish([remove(a)]);
  l.advance(31);
  l.db.confirm(l.votes());
  l.publish([note(b, "B.md", "3")]);
  l.advance(60);
  assert.equal(l.db.collect(), 1);
  const previous = l.db.history(b, Number.MAX_SAFE_INTEGER, 1)[0];
  const older = l.db.history(b, previous.created)[0];
  assert.equal(openVersion(l.c, b, older, l.db.read).text, "2");
  l.db.confirm(l.votes());
  assert.equal(l.db.collect(), 1);
  assert.throws(() => openVersion(l.c, b, older, l.db.read), /Missing/);
  assert.deepEqual(receive(l.c, l.invite(), l.db.read), l.primary);
});

test("a vault, epoch, or window mismatch cannot authorize collection", (t) => {
  const l = lab(t),
    slot = id();
  l.publish([note(slot, "Keep.md")]);
  l.publish([remove(slot)]);
  l.advance(31);
  for (const roster of [
    { ...l.roster, space: id() },
    { ...l.roster, epoch: 1 },
  ]) {
    assert.throws(() => openCurrent(l.path, roster), /Wrong vault/);
  }
  const proof = l.votes();
  l.db.confirm(proof);
  const longer = openCurrent(l.path, l.roster, {
    retentionMs: 90 * DAY,
    now: () => 131 * DAY,
  });
  try {
    assert.equal(longer.collect(), 0);
    assert.throws(() => longer.confirm(proof), /mismatch/);
  } finally {
    longer.close();
  }
  assert.equal(l.db.history(slot).length, 1);
  assert.equal(l.db.collect(), 1);
});

test("a registered signing key counts at most once for retention or a checkpoint", (t) => {
  const l = lab(t);
  l.publish([note(id(), "A.md")]);
  const mirror = { ...l.a, device: l.b.device };
  l.roster.keys[l.b.device] = l.a.keys[l.a.device];
  const a = approveRetention(l.a, l.primary, 30 * DAY, 100 * DAY);
  const b = approveRetention(mirror, l.peer, 30 * DAY, 100 * DAY);
  assert.throws(() => l.db.confirm([a, b]), /independent/);
  const pin = checkpoint(l);
  pin.proofs[1] = attestCheckpoint(mirror, l.peer, pin.challenge);
  assert.throws(() => receiveCheckpoint(l.c, pin, l.db.read), /two trusted/);
});

test("an attachment larger than a page transfers intact in a dedicated response", async (t) => {
  const l = lab(t),
    photo = id();
  const bytes = Buffer.alloc(2200000, 0x5d);
  l.publish([
    { slot: photo, value: { path: "Sea.png", bytes } },
    note(id(), "Other.md"),
  ]);
  const sizes = [];
  const result = await download(
    l.c,
    "originals",
    l.invite(),
    (items) => {
      const page = packPage(l.db.read, items);
      sizes.push(page.length);
      return page;
    },
    new Map(),
  );
  assert.ok(sizes.length >= 2);
  assert.deepEqual(
    sizes.filter((n) => n > 2 * 1024 * 1024),
    [bytes.length + 55 + Buffer.byteLength("Sea.png") + 4],
  );
  assert.deepEqual(result, l.primary);
});

test("separate SQLite connections accept unrelated edits and reject competing ones", (t) => {
  const l = lab(t),
    a = id(),
    b = id();
  l.publish([note(a, "A.md"), note(b, "B.md")]);
  const second = openCurrent(l.path, l.roster);
  try {
    const edit = prepareBatch(l.b, 1, l.peer, [note(b, "B.md", "second")]);
    const stale = prepareBatch(l.c, 1, l.peer, [note(a, "A.md", "stale")]);
    l.publish([note(a, "A.md", "first")]);
    assert.equal(second.publish(stale), false);
    const seq = second.publish(edit);
    assert.equal(seq, 3);
    applyPublication(l.a, l.primary, seq, edit);
    assert.deepEqual(receive(l.c, l.invite(), l.db.read), l.primary);
    assert.equal(second.publish(edit), 3);
  } finally {
    second.close();
  }
});

test("expired download leases age out even when history collection is disabled", (t) => {
  const l = lab(t, null);
  const one = id();
  l.publish([note(one, "Keep.md")]);
  const previous = l.db.snapshot(DAY);
  l.publish([remove(one)]);
  l.advance(40);
  const current = l.db.snapshot(DAY);
  assert.equal(l.db.stats().holds, 1);
  assert.equal(l.db.release(previous.lease), false);
  assert.equal(l.db.release(current.lease), true);
  assert.equal(l.db.collect(), 0);
  assert.equal(l.db.history(one).length, 1);
});

test("a returning reader reuses only its own verified files and rejects rollback and forks", async (t) => {
  const l = lab(t),
    a = id(),
    b = id();
  const bytes = Buffer.from([0, 1, 2, 3]);
  l.publish([note(a, "A.md"), { slot: b, value: { path: "B.png", bytes } }]);
  const refresh = openDownload(l.c, "checkpoint");
  const first = checkpoint(l);
  const view = await refresh(first, (items) => packPage(l.db.read, items));
  view.files.get(b).bytes.fill(55);
  view.files.get(a).text = "local draft";
  const retry = await refresh(checkpoint(l), () =>
    assert.fail("No new versions"),
  );
  assert.deepEqual(retry, l.primary);
  l.publish([note(a, "A.md", "v2")]);
  const second = checkpoint(l);
  await assert.rejects(
    refresh(second, () => Buffer.alloc(0)),
    /Invalid page/,
  );
  const updated = await refresh(second, (items) => {
    assert.deepEqual(items, [["body", l.primary.files.get(a).version]]);
    return packPage(l.db.read, items);
  });
  assert.deepEqual(updated, l.primary);
  await assert.rejects(
    refresh(first, () => assert.fail("Unexpected fetch")),
    /rollback/,
  );
  const fork = { ...l.primary, files: new IndexedFiles(l.primary.files) };
  fork.files.delete(b);
  const challenge = id();
  const conflict = {
    ...second,
    challenge,
    proofs: [l.a, l.b].map((device) =>
      attestCheckpoint(device, fork, challenge),
    ),
    snapshot: {
      ...second.snapshot,
      rows: second.snapshot.rows.filter(([, slot]) => slot !== b),
    },
  };
  await assert.rejects(
    refresh(conflict, () => assert.fail("Unexpected fetch")),
    /Conflicting/,
  );
  l.publish([remove(b)]);
  assert.deepEqual(
    await refresh(checkpoint(l), () => assert.fail("Only a deletion")),
    l.primary,
  );
});

test("reusing publication checks is scoped to the verified inviter", async (t) => {
  const l = lab(t);
  const slot = id();
  l.publish([note(slot, "A.md")]);
  const pin = (signer) => {
    const challenge = id();
    return {
      challenge,
      inviter: signer.device,
      proof: attestAuthor(signer, l.primary, challenge),
      snapshot: l.db.snapshot(),
    };
  };
  const refresh = openDownload(l.c, "author");
  const first = pin(l.a);
  await refresh(first, (items) => {
    first.inviter = l.b.device;
    assert.deepEqual(
      items.map(([type]) => type),
      ["body"],
    );
    return packPage(l.db.read, items);
  });
  await refresh(pin(l.b), (items) => {
    assert.deepEqual(items, [["batch", l.primary.files.get(slot).batch]]);
    return packPage(l.db.read, items);
  });
  await refresh(pin(l.b), () => assert.fail("already verified"));
});
