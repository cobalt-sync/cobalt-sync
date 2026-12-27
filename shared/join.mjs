import { recoveryPin } from "./paired-enrollment.mjs";
import { randomBytes, generateKeyPair, sha256Hex } from "./crypto.mjs";
import {
  deviceInvite,
  scanner,
  matchCode,
  unlockScan,
  enrollment,
} from "./scan.mjs";
import { id, signature, validId } from "./wire.mjs";
import {
  parseLink,
  socketUrl,
  inviteAuth,
  openInvite,
  createInvite,
  signMember,
  cleanText,
  serverAllowed,
  origin,
  parseRecoveryKey,
  recoveryAuth,
  vaultSecret,
  recoveryHash,
} from "./pairing.mjs";

// The device side of setup and joining. Portable: the plugin passes
// Obsidian's requestUrl, tests pass fetch.
//
// http(path, body) must POST JSON to the server and resolve to
// { status, json }.

/** A fresh device identity: its own signing key, never shared. */
function identity() {
  const keys = generateKeyPair();
  return { device: id(), ...keys };
}
/** Two phones of the same kind stay apart in the device list. */
const uniqueLabel = (label, me) =>
  (cleanText(label, 53) || "Device") +
  " · " +
  me.device.slice(0, 4).toUpperCase();
function config({ space, secret, me, member, server, epoch = 0, ownerRoot }) {
  return {
    space,
    device: me.device,
    privateKey: me.privateKey,
    ownerRoot,
    epoch,
    secret,
    keys: { [me.device]: me.publicKey },
    people: { [me.device]: { name: member.name, tone: member.tone } },
    server,
    relay: socketUrl(server),
  };
}
function firstOwner(me, name, label) {
  const space = id();
  const ownerRoot = randomBytes(32).toString("base64");
  const secret = vaultSecret(space, ownerRoot);
  const person = cleanText(name, 60);
  if (!person) throw Error("Enter your name");
  const member = signMember(space, secret, {
    device: me.device,
    key: me.publicKey,
    name: person,
    label,
    role: "owner",
    tone: "iris",
  });
  // Lets a recovery key add a device later, without revealing the key.
  const recovery = recoveryHash(recoveryAuth(space, ownerRoot));
  return { space, secret, ownerRoot, member, recovery };
}

export function newOwner(server, name, label) {
  const me = identity();
  const { space, secret, ownerRoot, member, recovery } = firstOwner(
    me,
    name,
    cleanText(label, 60) || "Device",
  );
  return {
    member,
    recovery,
    ownerRoot,
    device: config({ space, secret, ownerRoot, me, member, server }),
  };
}

async function call(http, path, body) {
  const { status, json } = await http(path, body);
  if (status !== 200) {
    throw Error(json?.error || "The server refused (" + status + ")");
  }
  return json;
}

/**
 * Ask whether the owner approved this device, and open the grant once they
 * did. Decrypts locally; the server never sees the link secret.
 * @param {NonNullable<ReturnType<typeof parseLink>>} link
 * @param {Function} http
 * @returns {Promise<{waiting?:string,grant?:any}>}
 */
export async function preview(link, http) {
  const { request } = scanner(link, generateKeyPair);
  const found = await call(http, "/v1/devices/scan", {
    id: link.id,
    auth: inviteAuth(link.id, link.secret),
    request,
  });
  if (found.waiting) return { waiting: matchCode(link, request) };
  const grant = openInvite(link.id, unlockScan(link, found), found.bundle);
  if (grant.space !== found.space)
    throw Error("This invite does not match its server");
  return { grant };
}

// Finish the grant already checked by the scan poll. Preserve its identity
// and avoid another round trip to ask for the same grant.
export async function acceptInvitation(link, grant, { label, http }) {
  const person = cleanText(grant.name, 60);
  if (
    grant.kind !== "device" ||
    grant.role !== "owner" ||
    !person ||
    vaultSecret(grant.space, grant.ownerRoot) !== grant.secret
  )
    throw Error("Invalid owner invitation");
  const { me } = scanner(link, generateKeyPair);
  const member = signMember(grant.space, grant.secret, {
    device: me.device,
    key: me.publicKey,
    name: person,
    label: uniqueLabel(label, me),
    role: "owner",
    tone: grant.tone ?? "jade",
  });
  const joined = await call(http, "/v1/devices/join", {
    id: link.id,
    auth: inviteAuth(link.id, link.secret),
    sig: signature(me.privateKey, enrollment(link.id, member)),
    member,
  });
  const device = config({
    space: grant.space,
    secret: grant.secret,
    ownerRoot: grant.ownerRoot,
    me,
    member,
    server: link.server,
    epoch: grant.epoch,
  });
  if (!joined.paired) throw Error("Missing signed snapshot");
  const pin = recoveryPin(device, joined.paired);
  if (!pin.keys[grant.by] || sha256Hex(pin.keys[grant.by]) !== link.pair)
    throw Error("This invitation does not match the vault owner.");
  return { ...device, recovered: pin };
}

async function recoveryState(server, http, source) {
  if (source?.server && source.server !== origin(server))
    throw Error("This kit belongs to another server.");
  const state = await call(http, "/v1/vault", {});
  if (
    !validId(state.space) ||
    !Number.isSafeInteger(state.epoch ?? 0) ||
    (state.epoch ?? 0) < 0
  )
    throw Error("Invalid vault details.");
  if (
    source?.space &&
    (state.space !== source.space || (state.epoch ?? 0) !== source.epoch)
  )
    throw Error("Use the latest recovery kit for this vault.");
  return state;
}
/** @param {{ server: string, key: string, name?: string, label?: string, http: Function, source?: any }} o */
export async function recover({
  server,
  key,
  name,
  label,
  http,
  source = null,
}) {
  if (!serverAllowed(server))
    throw Error("Enter the server address, like https://notes.example.com");
  const ownerRoot = parseRecoveryKey(key);
  if (!ownerRoot)
    throw Error("That recovery key has a typo. Check each group of four.");
  const { space, paired } = await recoveryState(server, http, source);
  const secret = vaultSecret(space, ownerRoot);
  const me = identity();
  const person = cleanText(name, 60);
  if (!person) throw Error("Enter your name");
  const member = signMember(space, secret, {
    device: me.device,
    key: me.publicKey,
    name: person,
    label: uniqueLabel(label, me),
    role: "owner",
    tone: "iris",
  });
  const restored = await call(http, "/v1/recover", {
    auth: recoveryAuth(space, ownerRoot),
    member,
  });
  const device = config({
    space,
    secret,
    me,
    member,
    ownerRoot,
    server: origin(server),
    epoch: restored.epoch,
  });
  if (!paired || !restored.paired)
    throw Error("Server changed during recovery");
  return { ...device, recovered: recoveryPin(device, restored.paired) };
}

/**
 * Invite another of your devices. Returns the link to show as a QR code, and
 * the record for the server.
 * @param {any} c
 * @param {number} [serverTime]
 */
export function invite(c, serverTime) {
  const me = c.people[c.device];
  const made = createInvite({
    space: c.space,
    secret: c.secret,
    ownerRoot: c.ownerRoot,
    epoch: c.epoch ?? 0,
    kind: "device",
    role: "owner",
    name: me.name,
    tone: me.tone,
    from: me.name,
    by: c.device,
  });
  // The server rejects QR codes even a millisecond beyond its five-minute
  // window. Only shorten the deadline, before binding it to the handshake.
  if (Number.isFinite(serverTime))
    made.record.expires = Math.min(made.record.expires, serverTime + 300_000);
  const issued = deviceInvite(c, made);
  return {
    ...issued,
    record: { ...issued.record, label: "Your device", epoch: c.epoch ?? 0 },
    expires: made.record.expires,
  };
}
