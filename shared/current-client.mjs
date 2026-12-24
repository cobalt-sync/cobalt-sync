import { decrypt, encrypt, hkdf, randomBytes } from "./crypto.mjs";
import { supported, maxBytes } from "./files.mjs";
import { IndexedFiles } from "./current-files.mjs";
import { validId } from "./wire.mjs";
import {
  check,
  commitment,
  count,
  hash,
  inspect,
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

export function approveJoin(c, verified, challenge) {
  check(validId(challenge));
  return stamp(c, "join", [challenge, commitment(inventory(verified))]);
}
// A separate role makes the trust decision explicit. A standard join or
// retention vote cannot be reused to skip original publication checks.
export function attestAuthor(c, verified, challenge) {
  check(validId(challenge));
  return stamp(c, "author", [challenge, commitment(inventory(verified))]);
}
// A returning device can ask the same trusted author to confirm a root it
// has already verified. Only the full response needs a page lease.
// The owner updates its private view only through applyPublication, which
// increments sequence on every change. Reuse the computed root, never the
// challenge or a previous signature.
export function authorSource(
  c,
  verified,
  snapshot = () => inventory(verified),
) {
  let sequence, root;
  return (challenge, knownRoot) => {
    check(validId(challenge));
    if (sequence !== verified.sequence) {
      root = commitment(inventory(verified));
      sequence = verified.sequence;
    }
    const proof = stamp(c, "author", [challenge, root]);
    if (knownRoot === root) return { proof, unchanged: true };
    return { proof, snapshot: snapshot() };
  };
}

export function confirmAuthor(c, challenge, proof, root) {
  check(isHash(root) && c.inviter !== c.device);
  verifyPin(c, "author", c.inviter, challenge, proof, root);
}

export function attestCheckpoint(c, verified, challenge) {
  check(validId(challenge));
  return stamp(c, "checkpoint", [challenge, commitment(inventory(verified))]);
}
export function approveRetention(c, verified, windowMs, asOf) {
  check(count(asOf) && count(windowMs) && windowMs > 0);
  return stamp(c, "retention", [
    windowMs,
    asOf,
    commitment(inventory(verified)),
  ]);
}

// A history item may only be offered for copying under a fresh handle.
// Check its original publication and ciphertext before returning any bytes.
export function openVersion(c, slot, { batch, version }, read) {
  check(validId(slot) && isHash(batch) && isHash(version));
  const packet = read("batch", batch);
  check(packet && hash(packet) === batch, "Missing publication");
  const group = publication(c, packet);
  check(
    group.ops.some(([file, , next]) => file === slot && next === version),
    "Wrong publication",
  );
  const bytes = read("body", version);
  check(bytes && hash(bytes) === version, "Missing or damaged object");
  return unpack(c, group.device, slot, Buffer.from(bytes));
}

// Client trust comes from an already authenticated pairing exchange.
// Install only after the complete inventory passes. A verified cache can
// satisfy unchanged objects, but is never trusted without checking its hash.
export function receive(c, invitation, read, cache) {
  return restore(
    c,
    invitation.snapshot,
    read,
    cache,
    verifySource(c, "originals", invitation),
  );
}

// For the first additional device, the inviter can sign its own files again
// as a single set. Require the original signatures of every other author.
export function receiveAuthorCheckpoint(c, invitation, read, cache) {
  return restore(
    c,
    invitation.snapshot,
    read,
    cache,
    verifySource(c, "author", invitation),
  );
}

// Two independently trusted, already synced peers can vouch for their
// verified projections. Both identities and the challenge come from pairing.
// This route delegates original author verification to those peers.
export function receiveCheckpoint(c, invitation, read, cache) {
  return restore(
    c,
    invitation.snapshot,
    read,
    cache,
    verifySource(c, "checkpoint", invitation),
  );
}

// The receiver chooses the policy out of band. The returned predicate
// identifies which authors still need their original signed packets.
function verifySource(
  c,
  mode,
  { inviter, proof, peers, proofs, challenge, snapshot },
  root = commitment(snapshot),
) {
  if (mode === "paired") {
    verifyHead(c, proof, root);
    return () => true;
  }
  if (mode === "originals" || mode === "author") {
    check(inviter !== c.device, "Cannot approve own join");
    verifyPin(
      c,
      mode === "originals" ? "join" : "author",
      inviter,
      challenge,
      proof,
      root,
    );
    return (author) => mode === "originals" || author !== inviter;
  }
  check(mode === "checkpoint", "Unknown transfer policy");
  check(
    Array.isArray(peers) &&
      peers.length === 2 &&
      peers[0] !== peers[1] &&
      c.keys[peers[0]] !== c.keys[peers[1]] &&
      !peers.includes(c.device) &&
      Array.isArray(proofs) &&
      proofs.length === 2,
    "Need two trusted peers",
  );
  for (let i = 0; i < 2; i++)
    verifyPin(c, "checkpoint", peers[i], challenge, proofs[i], root);
  return () => false;
}

function verifyPin(c, role, peer, challenge, proof, root) {
  const { device, data } = inspect(c, role, proof);
  check(
    validId(challenge) &&
      device === peer &&
      Array.isArray(data) &&
      data.length === 2 &&
      data[0] === challenge &&
      data[1] === root,
    "Unexpected inventory",
  );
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
// A session is scoped to one fixed roster, epoch and verification policy.
export function createReceiver(c, mode, resume) {
  let previous,
    root,
    busy = false;
  return async function refresh(invitation, fetchMissing, cache) {
    check(!busy, "Download already running");
    busy = true;
    try {
      // Keep the precise signed rows private across the asynchronous fetch.
      const { inviter } = invitation;
      const { sequence, names, rows } = invitation.snapshot;
      const snapshot = {
        sequence,
        names,
        rows: rows.map((row) => row.slice()),
      };
      const nextRoot = commitment(snapshot);
      const needsProof = verifySource(
        c,
        mode,
        { ...invitation, inviter },
        nextRoot,
      );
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
      // Only a verified session or an authenticated journal checked with
      // the same author policy may vouch for a prior original signature.
      // A new slot in an otherwise familiar batch still requires the packet.
      const pin =
        mode === "paired"
          ? c.activation.token
          : mode === "author"
            ? inviter
            : undefined;
      const reuse = !!pin && base?.confirmedBy === pin;
      const pending = [],
        required = new Set();
      for (const row of snapshot.rows) {
        const [group, , body, author] = row;
        const prior = unchanged(base, row);
        if (needsProof(author) && !(reuse && prior) && !required.has(group)) {
          pending.push(["batch", group]);
          required.add(group);
        }
        if (!prior) pending.push(["body", body]);
      }
      await fetchMissing(pending, cache);
      const next = restore(
        c,
        snapshot,
        () => {
          throw Error("Missing staged object");
        },
        cache,
        (author, batch) => needsProof(author) && required.has(batch),
        base,
      );
      const files = new IndexedFiles();
      for (const [slot, row] of next.files)
        files.set(
          slot,
          row.bytes ? { ...row, bytes: Buffer.from(row.bytes) } : { ...row },
        );
      previous = {
        ...next,
        confirmedBy: pin,
      };
      root = nextRoot;
      return { sequence, names, files };
    } finally {
      busy = false;
    }
  };
}

function restore(c, snapshot, read, cache, needsProof, previous) {
  const files = new IndexedFiles();
  let active, group, signer;
  function load(kind, key) {
    const cached = cache?.get(key);
    if (cached instanceof Uint8Array && hash(cached) === key) return cached;
    const bytes = read(kind, key);
    check(
      bytes instanceof Uint8Array && hash(bytes) === key,
      "Missing or damaged object",
    );
    cache?.set(key, bytes);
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
      group = needsProof(author, batch)
        ? publication(c, load("batch", batch))
        : null;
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
    const opened = unpack(c, author, slot, Buffer.from(load("body", version)));
    files.set(slot, { ...opened, version, batch, author });
  }
  return { files, names: snapshot.names, sequence: snapshot.sequence };
}

// An ordered receiver independently checks each accepted publication. Hold
// all changes until the complete set, including final path claims, is valid.
export function applyPublication(c, view, sequence, { packet, bodies }) {
  check(
    count(sequence) && sequence === view.sequence + 1,
    "Missing publication",
  );
  const { device, ops, names } = publication(c, packet);
  check(names === null || names === view.names, "Stale namespace");
  const batch = hash(packet),
    changes = new IndexedFiles(),
    moving = new Set();
  let index = 0,
    total = 0;
  for (const [slot, expected, next] of ops) {
    const prior = view.files.get(slot);
    check((prior?.version ?? null) === expected, "Stale file");
    moving.add(slot);
    if (next === null) continue;
    const bytes = bodies[index++];
    check(
      bytes instanceof Uint8Array &&
        (total += bytes.length) <= maxUpload &&
        hash(bytes) === next,
      "Bad body",
    );
    const row = unpack(c, device, slot, Buffer.from(bytes));
    check(names !== null || prior?.path === row.path, "Undeclared move");
    changes.set(slot, { ...row, version: next, batch, author: device });
  }
  check(index === bodies.length);
  if (names !== null) {
    for (const [slot, row] of changes) view.files.check(slot, row.path, moving);
    for (const slot of moving) view.files.delete(slot);
    view.names++;
  }
  for (const [slot, row] of changes) view.files.set(slot, row);
  view.sequence = sequence;
}
