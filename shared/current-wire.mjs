// Experimental current-state protocol. These binary packets never enter the
// legacy event log. The signed operation list stays with its encrypted bodies.
import { sign, verify, signatureBytes, sha256Hex } from "./crypto.mjs";
import { validId } from "./wire.mjs";
import { maxBytes } from "./files.mjs";

export const maxChanges = 64;
export const maxUpload = maxBytes + 4096;
export const json = (value) => Buffer.from(JSON.stringify(value));
export const hash = (bytes) => sha256Hex(bytes);
export const isHash = (value) =>
  typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
export const count = (n) => Number.isSafeInteger(n) && n >= 0;
export function check(ok, reason = "Invalid current-state packet") {
  if (!ok) throw Error(reason);
}

const domain = (role) => "cobalt/current/1/" + role;
export function stamp(c, role, data) {
  const bytes = json([domain(role), c.space, c.epoch ?? 0, c.device, data]);
  return Buffer.concat([sign(c.privateKey, bytes), bytes]);
}
export function inspect(roster, role, packet) {
  check(
    packet instanceof Uint8Array &&
      packet.byteLength > signatureBytes &&
      packet.byteLength <= 32768,
  );
  const bytes = Buffer.from(packet.subarray(signatureBytes));
  const tuple = JSON.parse(bytes.toString("utf8"));
  check(Array.isArray(tuple) && tuple.length === 5);
  const [kind, space, epoch, device, data] = tuple;
  check(
    kind === domain(role) &&
      space === roster.space &&
      epoch === (roster.epoch ?? 0) &&
      validId(device) &&
      Object.hasOwn(roster.keys, device) &&
      verify(
        roster.keys[device],
        bytes,
        Buffer.from(packet.subarray(0, signatureBytes)),
      ),
    "Untrusted current-state packet",
  );
  return { device, data };
}

export function publication(roster, packet) {
  const { device, data } = inspect(roster, "publish", packet);
  check(Array.isArray(data) && data.length === 3);
  const [counter, names, ops] = data;
  check(
    count(counter) &&
      counter > 0 &&
      (names === null || count(names)) &&
      Array.isArray(ops) &&
      ops.length > 0 &&
      ops.length <= maxChanges,
  );
  const slots = new Set();
  for (const op of ops) {
    check(Array.isArray(op) && op.length === 3);
    const [slot, expected, next] = op;
    check(
      validId(slot) &&
        !slots.has(slot) &&
        (expected === null || isHash(expected)) &&
        (next === null || isHash(next)) &&
        expected !== next &&
        (names !== null || (expected !== null && next !== null)),
    );
    slots.add(slot);
  }
  return { device, counter, names, ops };
}

// Rows are ordered by publication and slot so only one signature packet
// needs to be resident during a sequential transfer.
export function commitment(snapshot) {
  check(
    count(snapshot.sequence) &&
      count(snapshot.names) &&
      snapshot.names <= snapshot.sequence &&
      Array.isArray(snapshot.rows),
  );
  return hash(json([snapshot.sequence, snapshot.names, snapshot.rows]));
}

// A paired device already pinned a unanimous activation root. Each subsequent
// writer signs the complete successor inventory and the publication that
// produced it. The relay can store this proof without any device secrets.
export function inspectHead(c, proof, token) {
  const { device, data } = inspect(c, "paired-head", proof);
  check(
    validId(token) &&
      Array.isArray(data) &&
      data.length === 4 &&
      data[0] === token &&
      data.slice(1).every(isHash),
    "Wrong snapshot generation",
  );
  const [, previous, request, root] = data;
  return { device, previous, request, root };
}

export function verifyHead(c, proof, root) {
  const { token, initial } = c.activation;
  check(
    validId(token) &&
      isHash(initial) &&
      isHash(root) &&
      proof instanceof Uint8Array,
  );
  if (proof.length === 0) check(root === initial, "Missing signed inventory");
  else
    check(inspectHead(c, proof, token).root === root, "Unconfirmed inventory");
}

export function unanimous(roster, role, proofs, expected) {
  const missing = new Set(Object.keys(roster.keys));
  for (const proof of proofs) {
    const { device, data } = inspect(roster, role, proof);
    check(missing.delete(device), "Duplicate device approval");
    check(
      JSON.stringify(data) === JSON.stringify(expected),
      "Devices disagree on the migration checkpoint",
    );
  }
  check(!missing.size, "Waiting for every active device");
}
