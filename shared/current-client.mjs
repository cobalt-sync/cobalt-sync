import { decrypt, encrypt, hkdf, randomBytes } from "./crypto.mjs";
import { supported, maxBytes } from "./files.mjs";
import { IndexedFiles } from "./current-files.mjs";
import { validId } from "./wire.mjs";
import {
  check,
  commitment,
  count,
  hash,
  isHash,
  json,
  maxChanges,
  maxUpload,
  publication,
  stamp,
  verifyHead,
} from "./current-wire.mjs";

export { IndexedFiles };

// The object ID covers the exact sealed bytes. Each independently readable
// object has a fresh salt and IV. Its path and content type stay encrypted.
function context(c, author, slot, salt) {
  const aad = json([
    "cobalt/current/1/file",
    c.space,
    c.epoch ?? 0,
    author,
    slot,
  ]);
  const secret = Buffer.from(c.secret, "base64");
  check(secret.length === 32);
  return { key: hkdf(secret, salt, aad, 32), aad };
}
function pack(c, slot, value) {
  const binary = Buffer.isBuffer(value.bytes);
  check(supported(value.path) && binary !== (typeof value.text === "string"));
  const data = binary ? value.bytes : Buffer.from(value.text);
  check(data.length <= maxBytes && (binary || data.toString() === value.text));
  const name = Buffer.from(value.path);
  const header = Buffer.alloc(3);
  header[0] = Number(binary);
  header.writeUInt16BE(name.length, 1);
  const salt = randomBytes(24),
    iv = randomBytes(12);
  const { key, aad } = context(c, c.device, slot, salt);
  return Buffer.concat([
    salt,
    iv,
    encrypt(key, iv, aad, Buffer.concat([header, name, data])),
  ]);
}
function unpack(c, author, slot, object) {
  check(object.length >= 55 && object.length <= maxUpload);
  const { key, aad } = context(c, author, slot, object.subarray(0, 24));
  const plain = decrypt(key, object.subarray(24, 36), aad, object.subarray(36));
  const end = 3 + plain.readUInt16BE(1);
  const path = plain.toString("utf8", 3, end);
  check(
    end <= plain.length &&
      plain[0] <= 1 &&
      supported(path) &&
      Buffer.from(path).equals(plain.subarray(3, end)) &&
      plain.length - end <= maxBytes,
  );
  const bytes = plain.subarray(end);
  if (plain[0]) return { path, bytes };
  const text = bytes.toString();
  check(Buffer.from(text).equals(bytes));
  return { path, text };
}

// Build without touching the confirmed projection. Validate final paths
// together so a pair of moves can swap names atomically.
export function prepareBatch(c, counter, view, changes) {
  check(count(counter) && counter > 0);
  check(
    Array.isArray(changes) &&
      changes.length > 0 &&
      changes.length <= maxChanges,
  );
  const seen = new Set(),
    introduced = new IndexedFiles();
  let rename = false,
    total = 0;
  for (const { slot, value } of changes) {
    check(validId(slot) && !seen.has(slot));
    seen.add(slot);
    const prior = view.files.get(slot);
    if (value === null) check(prior, "Unknown deletion");
    if (value !== null) {
      check(supported(value.path));
      introduced.set(slot, value);
    }
    if (prior?.path !== value?.path) rename = true;
  }
  if (rename) {
    // Exclude the other members of this batch from old namespace checks.
    for (const [slot, row] of introduced)
      view.files.check(slot, row.path, seen);
  }
  const bodies = [];
  const ops = changes.map(({ slot, value }) => {
    const expected = view.files.get(slot)?.version ?? null;
    if (value === null) return [slot, expected, null];
    const body = pack(c, slot, value);
    total += body.length;
    check(total <= maxUpload, "Split the upload");
    bodies.push(body);
    return [slot, expected, hash(body)];
  });
  return {
    packet: stamp(c, "publish", [counter, rename ? view.names : null, ops]),
    bodies,
  };
}

export function inventory(view) {
  const rows = Array.from(view.files, ([slot, record]) => [
    record.batch,
    slot,
    record.version,
    record.author,
  ]);
  rows.sort(([a, x], [b, y]) =>
    a === b ? (x < y ? -1 : x > y ? 1 : 0) : a < b ? -1 : 1,
  );
  return { sequence: view.sequence, names: view.names, rows };
}

// Fingerprint only metadata. Never duplicate or decrypt attachment bodies
// just to predict the next root. A stale parent forces a normal refresh.
export function successor(c, view, packet) {
  const { device, ops, names } = publication(c, packet);
  check(device === c.device);
  const batch = hash(packet);
  const files = new Map(view.files);
  for (const [slot, expected, version] of ops) {
    check((files.get(slot)?.version ?? null) === expected, "Stale file");
    if (version === null) files.delete(slot);
    else files.set(slot, { batch, version, author: device });
  }
  return commitment(
    inventory({
      sequence: view.sequence + 1,
      names: view.names + Number(names !== null),
      files,
    }),
  );
}
export function signSuccessor(
  c,
  view,
  previous,
  packet,
  root = successor(c, view, packet),
) {
  check(isHash(previous) && validId(c.activation.token));
  return stamp(c, "paired-head", [
    c.activation.token,
    previous,
    hash(packet),
    root,
  ]);
}

// The authenticated journal already holds this version's author and plain
// digest. Matching both proves the bytes without its original publication.
export function openSaved(c, slot, row, bytes) {
  if (!(bytes instanceof Uint8Array) || hash(bytes) !== row.version) return;
  const file = unpack(c, row.author, slot, Buffer.from(bytes));
  const content = file.bytes ?? Buffer.from(file.text);
  return hash(content) === row.digest ? content : undefined;
}

// One downloaded object whose digest the caller has already checked.
export function openObject(c, author, slot, bytes) {
  return unpack(c, author, slot, Buffer.from(bytes));
}

function unchanged(previous, [batch, slot, version, author]) {
  const row = previous?.files.get(slot);
  return row &&
    row.version === version &&
    row.batch === batch &&
    row.author === author
    ? row
    : null;
}

// Own the prior verified projection privately. Mutable copies returned to an
// editor and untrusted bytes in the staging store cannot alter that projection.
export function createReceiver(c, resume) {
  let previous,
    root,
    busy = false;
  return async function refresh(
    { proof, snapshot: offered },
    fetchMissing,
    cache,
  ) {
    check(!busy, "Download already running");
    busy = true;
    try {
      // Keep the precise signed rows private across the asynchronous fetch.
      const { sequence, names, rows } = offered;
      const snapshot = {
        sequence,
        names,
        rows: rows.map((row) => row.slice()),
      };
      const nextRoot = commitment(snapshot);
      verifyHead(c, proof, nextRoot);
      if (previous) {
        check(
          sequence >= previous.sequence && names >= previous.names,
          "Snapshot rollback",
        );
        check(
          sequence !== previous.sequence || nextRoot === root,
          "Conflicting snapshot",
        );
      }
      // Only an authenticated local projection may supply the initial
      // baseline. Verify the current signed inventory before reading disk.
      const base =
        previous ?? (await resume?.(snapshot.rows.map((row) => row.slice())));
      // Only a verified session or an authenticated journal of the same vault
      // may vouch for a prior original signature. A new slot in an otherwise
      // familiar batch still requires the packet.
      const pin = c.activation.token;
      const reuse = base?.confirmedBy === pin;
      const pending = [],
        required = new Set();
      for (const row of snapshot.rows) {
        const [group, , body] = row;
        const prior = unchanged(base, row);
        if (!(reuse && prior) && !required.has(group)) {
          pending.push(["batch", group]);
          required.add(group);
        }
        if (!prior) pending.push(["body", body]);
      }
      await fetchMissing(pending, cache);
      const next = restore(c, snapshot, cache, required, base);
      const files = new IndexedFiles();
      for (const [slot, row] of next.files)
        files.set(
          slot,
          row.bytes ? { ...row, bytes: Buffer.from(row.bytes) } : { ...row },
        );
      previous = { ...next, confirmedBy: pin };
      root = nextRoot;
      return { sequence, names, files };
    } finally {
      busy = false;
    }
  };
}

function restore(c, snapshot, cache, required, previous) {
  const files = new IndexedFiles();
  let active, group, signer;
  function load(key) {
    const bytes = cache.get(key);
    check(
      bytes instanceof Uint8Array && hash(bytes) === key,
      "Missing or damaged object",
    );
    return bytes;
  }
  for (const row of snapshot.rows) {
    check(Array.isArray(row) && row.length === 4);
    const [batch, slot, version, author] = row;
    check(
      isHash(batch) &&
        validId(slot) &&
        isHash(version) &&
        !files.has(slot) &&
        validId(author) &&
        Object.hasOwn(c.keys, author),
    );
    if (batch !== active) {
      check(!active || batch > active);
      active = batch;
      signer = author;
      group = required.has(batch) ? publication(c, load(batch)) : null;
    }
    check(signer === author);
    if (group)
      check(
        group.device === author &&
          group.ops.some(([file, , next]) => file === slot && next === version),
        "Wrong publication",
      );
    const verified = unchanged(previous, row);
    if (verified) {
      files.set(slot, verified);
      continue;
    }
    const opened = unpack(c, author, slot, Buffer.from(load(version)));
    files.set(slot, { ...opened, version, batch, author });
  }
  return { files, names: snapshot.names, sequence: snapshot.sequence };
}
