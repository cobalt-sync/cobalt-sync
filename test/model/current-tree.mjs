// In-memory metadata experiment. Never accepted by the plugin or relay.
// Use the same pinned author and a fresh challenge, with a lab-only role.
// A successful comparison proves inventory equality only. It cannot
// authorize reuse of a file, installation or publication.
import {
  check,
  count,
  hash,
  inspect,
  isHash,
  json,
  stamp,
} from "../../shared/current-wire.mjs";
import { validId } from "../../shared/wire.mjs";

const depth = 4;
const alphabet = "0123456789abcdef";
const role = "inventory-tree-lab";
const digest = (prefix, data) => hash(json([role, prefix, data]));
const bySlot = (a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
const validRow = (r) =>
  Array.isArray(r) &&
  r.length === 4 &&
  isHash(r[0]) &&
  validId(r[1]) &&
  isHash(r[2]) &&
  validId(r[3]);

function node(prefix, data) {
  check(Array.isArray(data));
  if (prefix.length === depth) {
    check(
      data.length &&
        data.every(
          (row, i) =>
            validRow(row) &&
            row[1].startsWith(prefix) &&
            (!i || bySlot(data[i - 1], row) < 0),
        ),
    );
  } else {
    check(
      data.length === 16 &&
        data.some(Boolean) &&
        data.every((d) => d === null || isHash(d)),
    );
  }
  return { data, digest: digest(prefix, data) };
}

export class InventoryTree {
  #nodes = new Map();
  #sequence;
  #names;
  constructor(snapshot) {
    this.update(snapshot, snapshot.rows);
  }
  #get(prefix) {
    return this.#nodes.get(prefix)?.digest ?? null;
  }
  #install(changes, sequence, names) {
    for (const [prefix, n] of changes) {
      if (n) this.#nodes.set(prefix, n);
      else this.#nodes.delete(prefix);
    }
    this.#sequence = sequence;
    this.#names = names;
  }
  // The author supplies only the affected slots from an accepted publication.
  update({ sequence, names }, upserts, removed = []) {
    check(
      count(sequence) &&
        count(names) &&
        names <= sequence &&
        (this.#sequence === undefined ||
          (sequence > this.#sequence && names >= this.#names)),
    );
    const leaves = new Map();
    const bucket = (slot) => {
      check(validId(slot));
      const prefix = slot.slice(0, depth);
      if (!leaves.has(prefix)) {
        const old = this.#nodes.get(prefix)?.data ?? [];
        leaves.set(prefix, new Map(old.map((r) => [r[1], r])));
      }
      return leaves.get(prefix);
    };
    for (const slot of removed) check(bucket(slot).delete(slot));
    const updated = new Set();
    for (const row of upserts) {
      check(validRow(row) && !updated.has(row[1]));
      updated.add(row[1]);
      bucket(row[1]).set(row[1], row.slice());
    }
    const staged = new Map();
    for (const [prefix, rows] of leaves) {
      staged.set(
        prefix,
        rows.size ? node(prefix, [...rows.values()].sort(bySlot)) : null,
      );
    }
    let level = [...leaves.keys()];
    for (let i = depth - 1; i >= 0; i--) {
      level = [...new Set(level.map((p) => p.slice(0, i)))];
      for (const p of level) {
        const children = Array.from(alphabet, (letter) => {
          const child = p + letter;
          return staged.has(child)
            ? (staged.get(child)?.digest ?? null)
            : this.#get(child);
        });
        staged.set(p, children.some(Boolean) ? node(p, children) : null);
      }
    }
    this.#install(staged, sequence, names);
    return staged.size;
  }
  proof(owner, challenge) {
    check(validId(challenge));
    return stamp(owner, role, [
      challenge,
      this.#sequence,
      this.#names,
      this.#get(""),
    ]);
  }
  read(prefix) {
    const n = this.#nodes.get(prefix);
    check(n, "Unknown inventory prefix");
    return json(n.data);
  }
  // Compare the untrusted node responses against the independently signed
  // root. Reject an inconsistent or interrupted response before installation.
  pull(client, challenge, proof, read) {
    const { device, data } = inspect(client, role, proof);
    check(
      validId(challenge) &&
        device === client.inviter &&
        device !== client.device &&
        Array.isArray(data) &&
        data.length === 4 &&
        data[0] === challenge,
      "Unexpected author or challenge",
    );
    const [, sequence, names, root] = data;
    check(
      count(sequence) &&
        count(names) &&
        names <= sequence &&
        (root === null || isHash(root)) &&
        sequence >= this.#sequence &&
        names >= this.#names &&
        (sequence !== this.#sequence ||
          (names === this.#names && root === this.#get(""))),
      "Stale or conflicting inventory",
    );
    const staged = new Map();
    const stats = { nodes: 0, bytes: 0, rows: 0, levels: 0 };
    const visit = (prefix, expected) => {
      if (this.#get(prefix) === expected) return;
      let n = null;
      if (expected !== null) {
        const response = read(prefix);
        n = node(prefix, JSON.parse(response));
        check(n.digest === expected, "Inventory node mismatch");
        stats.nodes++;
        stats.bytes += response.length;
        stats.levels = Math.max(stats.levels, prefix.length + 1);
        if (prefix.length === depth) stats.rows += n.data.length;
      }
      staged.set(prefix, n);
      // A null child commits to an empty subtree. Remove all its cached
      // descendants as well, without asking the relay to prove absence.
      if (prefix.length < depth) {
        for (let i = 0; i < 16; i++)
          visit(prefix + alphabet[i], n?.data[i] ?? null);
      }
    };
    visit("", root);
    this.#install(staged, sequence, names);
    return stats;
  }
  // Test oracle only. The incremental path never enumerates the full cache.
  snapshot() {
    const rows = [];
    for (const [prefix, n] of this.#nodes)
      if (prefix.length === depth) for (const r of n.data) rows.push(r.slice());
    rows.sort((a, b) => (a[0] === b[0] ? bySlot(a, b) : a[0] < b[0] ? -1 : 1));
    return { sequence: this.#sequence, names: this.#names, rows };
  }
}
