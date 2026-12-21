import assert from "node:assert/strict";
import test from "node:test";
import { clients } from "../scripts/fixtures.mjs";
import { id } from "../shared/wire.mjs";
import { createLab } from "./current-lab.mjs";
import { fixture } from "./bench/current-fixture.mjs";
import { InventoryTree } from "./model/current-tree.mjs";

function setup(t, n = 0) {
  const {
    devices: [owner, reader, other],
  } = clients(3);
  const lab = createLab(":memory:", owner, [reader], n);
  t.after(() => lab.db.close());
  const initial = lab.db.snapshot();
  const author = new InventoryTree(initial),
    copy = new InventoryTree(initial);
  const fetch = (p) => author.read(p);
  const client = lab.config();
  function pull(read = fetch) {
    const challenge = id();
    return copy.pull(client, challenge, author.proof(owner, challenge), read);
  }
  function change(changes) {
    lab.write(changes);
    const upserts = [],
      removed = [];
    for (const { slot, value } of changes) {
      if (value === null) removed.push(slot);
      else {
        const r = lab.view.files.get(slot);
        upserts.push([r.batch, slot, r.version, r.author]);
      }
    }
    author.update(lab.view, upserts, removed);
    assert.deepEqual(author.snapshot(), lab.db.snapshot());
  }
  return { owner, other, client, lab, author, copy, change, pull, fetch };
}

test("the signed tree matches live SQLite inventory through skipped edits, same-prefix changes, deletes and recreation", (t) => {
  const { lab, copy, pull, change } = setup(t);
  const slots = ["abcd", "abcd", "0101"].map((p) => p + id().slice(4));
  const write = (i, r) => ({ slot: slots[i], value: fixture(17 + i, r) });
  change([write(0, 0), write(1, 0), write(2, 0)]);
  assert.equal(pull().rows, 3);
  assert.deepEqual(copy.snapshot(), lab.db.snapshot());
  assert.equal(pull(() => assert.fail("unchanged root read a node")).bytes, 0);
  for (let i = 1; i <= 15; i++) change([write(1, i)]);
  assert.equal(pull().rows, 2);
  assert.deepEqual(copy.snapshot(), lab.db.snapshot());
  change([{ slot: slots[1], value: null }, write(0, 1)]);
  assert.equal(pull().rows, 1);
  assert.deepEqual(copy.snapshot(), lab.db.snapshot());
  change([0, 2].map((i) => ({ slot: slots[i], value: null })));
  assert.equal(pull().bytes, 0);
  assert.deepEqual(copy.snapshot(), lab.db.snapshot());
  change([write(1, 17)]);
  pull();
  assert.deepEqual(copy.snapshot(), lab.db.snapshot());
});

test("invalid or interrupted late branches leave the old tree intact for a retry", (t) => {
  const { lab, copy, pull, change, fetch } = setup(t, 120);
  const slots = ["0000", "ffff"].map((p) => p + id().slice(4));
  const before = copy.snapshot();
  change(slots.map((slot, i) => ({ slot, value: fixture(200 + i, 1) })));
  for (const fault of [
    () => {
      throw Error("disconnected");
    },
    (rows) => rows.slice(1),
    (rows) => [rows[0], ...rows],
    (rows) => {
      rows[0][2] = "0".repeat(64);
      return rows;
    },
    (rows) => {
      rows[0][1] = "0000" + id().slice(4);
      return rows;
    },
  ]) {
    assert.throws(() =>
      pull((p) => {
        const bytes = fetch(p);
        return p === "ffff"
          ? Buffer.from(JSON.stringify(fault(JSON.parse(bytes))))
          : bytes;
      }),
    );
    assert.deepEqual(copy.snapshot(), before);
  }
  pull();
  assert.deepEqual(copy.snapshot(), lab.db.snapshot());
});

test("reject another signer, replayed challenge, conflicting head and rollback before any node reads", (t) => {
  const { lab, owner, client, other, copy, author, change, pull } = setup(
    t,
    10,
  );
  const nonce = id();
  const stale = author.proof(owner, nonce);
  const reject = (proof) =>
    assert.throws(
      () =>
        copy.pull(client, nonce, proof, () =>
          assert.fail("unexpected node read"),
        ),
      /Unexpected author or challenge|Stale or conflicting/,
    );
  reject(author.proof(other, nonce));
  reject(author.proof(owner, id()));
  const conflicting = new InventoryTree({ ...lab.db.snapshot(), rows: [] });
  reject(conflicting.proof(owner, nonce));
  change([{ slot: lab.slots[0], value: fixture(0, 1) }]);
  pull();
  reject(stale);
  assert.deepEqual(copy.snapshot(), lab.db.snapshot());
});
