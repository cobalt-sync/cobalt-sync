// Signed membership transitions. The server can check the signer, exact
// recipient set and transition without possessing either epoch key.
import { validSignature, signature } from "./wire.mjs";
import {
  memberShape,
  trustedAtEpoch,
  memberTrusted,
  signMember,
  recoveryAuth,
  vaultSecret,
  recoveryHash,
} from "./pairing.mjs";
import {
  randomBytes,
  encrypt,
  decrypt,
  hkdf,
  encapsulate,
  decapsulate,
  kemBytes,
} from "./crypto.mjs";

const bytes = (x) => Buffer.from(JSON.stringify(x));
const sorted = (list) =>
  [...list].sort((a, b) => a.device.localeCompare(b.device));
const entry = ({ device, key, name, label, role, tone, removed, proof }) => ({
  device,
  key,
  name,
  label,
  role,
  tone,
  removed: removed || null,
  proof,
});
const roster = (list) => sorted(list).map(entry);
const signed = ({
  space,
  epoch,
  by,
  target,
  before,
  after,
  boxes,
  history,
  recovery,
}) =>
  bytes([
    "cobalt/pq2/rotate",
    space,
    epoch,
    by,
    target,
    roster(before),
    roster(after),
    Object.entries(boxes).sort(([a], [b]) => a.localeCompare(b)),
    history,
    recovery,
  ]);
function check(ok) {
  if (!ok) throw Error("Invalid vault key update");
}

export function verifyRotation(r, space, epoch, before, target) {
  check(r.space === space && r.epoch === epoch + 1 && r.target === target);
  const prior = roster(before);
  const signer = prior.find((m) => m.device === r.by);
  check(signer?.role === "owner" && !signer.removed && r.by !== target);
  // A signed recovery-key replacement keeps every active device.
  if (target !== null)
    check(prior.some((m) => m.device === target && !m.removed));
  check(JSON.stringify(prior) === JSON.stringify(roster(r.before)));
  const next = roster(r.after);
  check(next.length === prior.length && next.every(memberShape));
  for (const [i, m] of next.entries()) {
    const prev = prior[i];
    if (m.device === target)
      check(Number.isSafeInteger(m.removed) && m.removed > 0);
    else check(m.removed === prev.removed);
    check(
      JSON.stringify({ ...m, removed: prev.removed, proof: prev.proof }) ===
        JSON.stringify(prev),
    );
  }
  const ids = next.filter((m) => !m.removed).map((m) => m.device);
  check(ids.join() === Object.keys(r.boxes).sort().join());
  check(
    ids.every(
      (id) => typeof r.boxes[id] === "string" && validEnvelope(r.boxes[id]),
    ),
  );
  check(typeof r.history === "string" && /^[a-f0-9]{64}$/.test(r.recovery));
  check(validSignature(signer.key, signed(r), r.sig));
}

const envelopeBytes = kemBytes + 12 + 32 + 16;
function validEnvelope(s) {
  if (s.length !== 4 * Math.ceil(envelopeBytes / 3)) return false;
  const raw = Buffer.from(s, "base64");
  return raw.length === envelopeBytes && raw.toString("base64") === s;
}
const context = (space, epoch, device) =>
  bytes(["cobalt/pq2/epoch", space, epoch, device]);
function wrap(key, info, plain) {
  const iv = randomBytes(12);
  return Buffer.concat([iv, encrypt(hkdf(key, iv, info, 32), iv, info, plain)]);
}
function unwrap(key, info, box) {
  const iv = box.subarray(0, 12);
  return decrypt(hkdf(key, iv, info, 32), iv, info, box.subarray(12));
}
// Only the encrypted archive is persisted. Cache the opened keys in memory.
const archive = new WeakMap();
function previous(c) {
  if (!c.epoch) return [];
  const cached = archive.get(c);
  if (cached?.history === c.history && cached.secret === c.secret)
    return cached.keys;
  const keys = JSON.parse(
    unwrap(
      Buffer.from(c.secret, "base64"),
      context(c.space, c.epoch, "history"),
      Buffer.from(c.history, "base64"),
    ).toString(),
  );
  check(
    Array.isArray(keys) &&
      keys.length === c.epoch &&
      keys.every((k) => Buffer.from(k, "base64").length === 32),
  );
  archive.set(c, { history: c.history, secret: c.secret, keys });
  return keys;
}
export function epochKey(c, epoch) {
  if (epoch === (c.epoch ?? 0)) return c.secret;
  const key = previous(c)[epoch];
  check(key);
  return key;
}
export function createRotation(c, list, target) {
  const before = roster(list);
  check(
    before.every(
      (m) =>
        trustedAtEpoch(c, m) &&
        (!c.keys[m.device] || c.keys[m.device] === m.key),
    ),
  );
  const epoch = (c.epoch ?? 0) + 1,
    space = c.space;
  const root = randomBytes(32),
    ownerRoot = root.toString("base64"),
    secret = vaultSecret(space, ownerRoot),
    fresh = Buffer.from(secret, "base64");
  const after = before.map((m) =>
    signMember(
      space,
      secret,
      m.device === target ? { ...m, removed: Date.now() } : m,
    ),
  );
  const boxes = {};
  for (const m of after) {
    if (m.removed) continue;
    const { shared, cipherText } = encapsulate(m.key);
    boxes[m.device] = Buffer.concat([
      cipherText,
      wrap(
        shared,
        context(space, epoch, m.device),
        m.role === "owner" ? root : fresh,
      ),
    ]).toString("base64");
  }
  const history = wrap(
    fresh,
    context(space, epoch, "history"),
    bytes([...previous(c), c.secret]),
  ).toString("base64");
  const r = {
    space,
    epoch,
    by: c.device,
    target,
    before,
    after,
    boxes,
    history,
    recovery: recoveryHash(recoveryAuth(space, ownerRoot)),
  };
  return { ...r, sig: signature(c.privateKey, signed(r)) };
}

// Replay missed transitions in order using the previous epoch as the trust
// anchor. Validate the whole chain before changing local durable state.
export function advanceEpoch(c, rotations, list) {
  let state = c;
  check(Array.isArray(rotations) && rotations.length >= (c.epoch ?? 0));
  for (const r of rotations.slice(c.epoch ?? 0)) {
    verifyRotation(r, c.space, state.epoch ?? 0, r.before, r.target);
    check(
      r.before.every(
        (m) =>
          trustedAtEpoch(state, m) &&
          (!c.keys[m.device] || c.keys[m.device] === m.key),
      ),
    );
    const box = Buffer.from(r.boxes[c.device], "base64");
    const shared = decapsulate(c.privateKey, box.subarray(0, kemBytes));
    const material = unwrap(
      shared,
      context(c.space, r.epoch, c.device),
      box.subarray(kemBytes),
    ).toString("base64");
    const isOwner = r.after.some(
      (m) => m.device === c.device && m.role === "owner" && !m.removed,
    );
    const ownerRoot = isOwner ? material : undefined;
    const secret = isOwner ? vaultSecret(c.space, material) : material;
    check(r.after.every((m) => memberTrusted(c.space, secret, m)));
    if (isOwner)
      check(recoveryHash(recoveryAuth(c.space, material)) === r.recovery);
    const next = {
      ...state,
      secret,
      ownerRoot,
      epoch: r.epoch,
      history: r.history,
    };
    check(
      JSON.stringify(previous(next)) ===
        JSON.stringify([...previous(state), state.secret]),
    );
    state = next;
  }
  if (state.epoch) {
    previous(state);
    const last = rotations.at(-1);
    check(last.history === state.history && last.epoch === state.epoch);
    const current = new Map(list.map((m) => [m.device, m]));
    check(
      current.size === list.length &&
        list.every((m) => memberTrusted(c.space, state.secret, m)),
    );
    check(last.after.every((m) => current.get(m.device)?.proof === m.proof));
  }
  return state;
}
