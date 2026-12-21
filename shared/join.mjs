import { recoveryPin } from "./paired-enrollment.mjs";
import { productName } from "./product.mjs";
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
  inviteLink,
  signMember,
  trustedAtEpoch,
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
function config({
  space,
  secret,
  me,
  member,
  server,
  epoch = 0,
  history = undefined,
  ownerRoot = undefined,
}) {
  return {
    space,
    device: me.device,
    privateKey: me.privateKey,
    ownerRoot,
    epoch,
    history,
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
    const error = Error(json?.error || "The server refused (" + status + ")");
    // 401 on an invite: approve with an authenticator code or a passkey.
    error.approval = status === 401;
    throw error;
  }
  return json;
}

/**
 * Look at an invite before joining: who sent it and for whom.
 * Decrypts locally; the server never sees the link secret.
 * @param {any} link
 * @param {Function} http
 * @param {string} [code] authenticator code, when the vault asks for approval
 * @returns {Promise<{waiting?:string,grant?:{kind:string,role:string,name?:string,from:string}}>}
 */
export async function preview(link, http, code) {
  const parsed = typeof link === "string" ? parseLink(link) : link;
  if (!parsed) throw Error(`This isn't a ${productName} link`);
  if (parsed.kind === "restore")
    throw Error("Use Restore for a dashboard link.");
  if (parsed.kind === "setup") return { ...parsed };
  const auth = inviteAuth(parsed.id, parsed.secret);
  const scan = parsed.pair ? scanner(parsed, generateKeyPair) : null;
  const found = await call(http, "/v1/invite", {
    id: parsed.id,
    auth,
    code,
    request: scan?.request,
  });
  if (scan && found.waiting)
    return { ...parsed, waiting: matchCode(parsed, scan.request) };
  const key = scan ? unlockScan(parsed, found) : parsed.secret;
  const grant = openInvite(parsed.id, key, found.bundle);
  if (!!parsed.pair !== (grant.kind === "device"))
    throw Error("Wrong invitation type");
  if (grant.space !== found.space)
    throw Error("This invite does not match its server");
  return { ...parsed, grant };
}

/**
 * Set up an empty server (setup link) or join a vault (invite link).
 * @param {any} link
 * @param {{ name?: string, label?: string, http: Function, code?: string, autoLabel?: boolean }} o
 * @returns device config to save on this device
 */
export async function join(
  link,
  { name, label, http, code, autoLabel = false },
) {
  if (typeof link === "string") link = parseLink(link);
  const p = await preview(link, http, code);
  if (p.waiting) throw Error("Approve the matching code on your other device.");
  if (p.kind === "setup") {
    const me = identity();
    label = cleanText(label, 60) || "Device";
    const { space, secret, ownerRoot, member, recovery } = firstOwner(
      me,
      name,
      label,
    );
    await call(http, "/v1/claim", { code: p.code, space, member, recovery });
    return config({ space, secret, ownerRoot, me, member, server: p.server });
  }
  return acceptInvitation(link, p, { name, label, http, autoLabel });
}

// Finish the grant already checked by the scan poll. Preserve its identity
// and avoid another round trip to ask for the same grant.
export async function acceptInvitation(
  link,
  p,
  { name = "", label, http, autoLabel = false },
) {
  const me = p.pair ? scanner(link, generateKeyPair).me : identity();
  label = cleanText(label, 60) || "Device";
  const { grant } = p;
  if (
    grant.role === "owner" &&
    (!p.pair || vaultSecret(grant.space, grant.ownerRoot) !== grant.secret)
  )
    throw Error("Invalid owner grant");
  if (grant.role !== "owner" && grant.ownerRoot !== undefined)
    throw Error("Invalid member grant");
  // "My device" invites carry your own name; people invited choose theirs.
  const person = cleanText(grant.name, 60) || cleanText(name, 60);
  if (!person) throw Error("Enter your name");
  if (autoLabel)
    label = label.slice(0, 53) + " · " + me.device.slice(0, 4).toUpperCase();
  const member = signMember(grant.space, grant.secret, {
    device: me.device,
    key: me.publicKey,
    name: person,
    label,
    role: grant.role,
    tone: grant.tone ?? "jade",
  });
  const joined = await call(http, "/v1/join", {
    id: p.id,
    auth: inviteAuth(p.id, p.secret),
    sig: signature(me.privateKey, enrollment(p.id, member)),
    member,
  });
  const device = config({
    space: grant.space,
    secret: grant.secret,
    ownerRoot: grant.ownerRoot,
    me,
    member,
    server: p.server,
    epoch: grant.epoch,
    history: joined.history,
  });
  if (joined.paired) {
    const pin = recoveryPin(device, joined.paired);
    if (
      !p.pair ||
      !pin.keys[grant.by] ||
      sha256Hex(pin.keys[grant.by]) !== p.pair
    )
      throw Error("This invitation does not match the vault owner.");
    return { ...device, recovered: pin };
  }
  return device;
}

/** @param {string} server @param {Function} http
 * @param {{server?:string, ticket?:string, until?:number, space?:string, epoch?:number}} [source]
 * @param {string | true} [passkey] Probe support with true or supply a derived lookup.
 * @returns {Promise<{space:string,epoch:number,directRecovery?:boolean,wraps?:{credential:string,box:string}[], approvers?:string[]}>} */
export async function recoveryState(
  server,
  http,
  source = undefined,
  passkey = undefined,
) {
  if (source?.server && source.server !== origin(server))
    throw Error("This kit belongs to another server.");
  if (source?.ticket && Date.now() >= source.until)
    throw Error("This code expired. Create a new one on the dashboard.");
  const state = await call(
    http,
    "/v1/vault",
    source?.ticket
      ? { ticket: source.ticket }
      : passkey === true
        ? { passkey }
        : { lookup: passkey },
  );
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
  if (
    state.approvers !== undefined &&
    (!Array.isArray(state.approvers) ||
      !state.approvers.every(
        (label) => typeof label === "string" && label.length <= 60,
      ))
  )
    throw Error("Invalid device list.");
  return state;
}
/** @param {{ server: string, key: string, name?: string, label?: string, http: Function, autoLabel?:boolean, source?: any }} o */
export async function recover({
  server,
  key,
  name,
  label,
  http,
  source = null,
  autoLabel = false,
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
    label: autoLabel
      ? (cleanText(label, 53) || "Device") +
        " · " +
        me.device.slice(0, 4).toUpperCase()
      : cleanText(label, 60) || "Device",
    role: "owner",
    tone: "iris",
  });
  const restored = await call(http, "/v1/recover", {
    auth: recoveryAuth(space, ownerRoot),
    ticket: source?.ticket,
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
    history: restored.history,
  });
  if (paired || restored.paired) {
    if (!paired || !restored.paired)
      throw Error("Server changed during recovery");
    return { ...device, recovered: recoveryPin(device, restored.paired) };
  }
  return device;
}

/**
 * Invite another of your devices (kind "device") or someone else ("person").
 * Returns the link to show as a QR code, and the record for the server.
 * @param {any} c
 * @param {{kind:string, name?:string,role?:string,serverTime?:number,request?:{id:string,key:string,until:number}}} options
 */
export function invite(
  c,
  { kind, name, role = "owner", serverTime = undefined, request = undefined },
) {
  const me = c.people[c.device];
  const mine = kind === "device";
  // Your own devices get your role; people you invite are members.
  const made = createInvite(
    {
      space: c.space,
      secret: c.secret,
      ownerRoot: mine && role === "owner" ? c.ownerRoot : undefined,
      epoch: c.epoch ?? 0,
      kind,
      role: mine ? role : "member",
      name: mine ? me.name : cleanText(name, 60) || undefined,
      tone: mine ? me.tone : "jade",
      from: me.name,
      by: c.device,
    },
    mine ? 5 / 60 : 24 * 3,
  );
  const label = mine ? "Your device" : cleanText(name, 60) || "Someone new";
  // The server rejects QR codes even a millisecond beyond its five-minute
  // window. Only shorten the deadline, before binding it to the handshake.
  if (mine && Number.isFinite(serverTime))
    made.record.expires = Math.min(made.record.expires, serverTime + 300_000);
  if (request)
    made.record.expires = Math.min(made.record.expires, request.until);
  const issued = mine
    ? deviceInvite(c, made, request)
    : { link: inviteLink(c.server, made.id, made.secret), record: made.record };
  return {
    ...issued,
    record: { ...issued.record, label, epoch: c.epoch ?? 0 },
    expires: made.record.expires,
  };
}

/**
 * Apply a roster from the server. Only entries MACed with the vault key are
 * trusted; keys of removed members stay so their past changes still verify.
 * @returns {{ members: object[], removed: boolean, untrusted: number }}
 */
export function applyMembers(c, list) {
  if (!Array.isArray(list)) throw Error("Invalid roster");
  const members = [];
  let untrusted = 0;
  for (const m of list) {
    if (!trustedAtEpoch(c, m)) {
      untrusted++;
      continue;
    }
    if (c.keys[m.device] && c.keys[m.device] !== m.key) {
      untrusted++;
      continue;
    }
    members.push(m);
    c.keys[m.device] = m.key;
    c.people[m.device] = { name: m.name, tone: m.tone };
  }
  const self = members.find((m) => m.device === c.device);
  return { members, removed: !self || Boolean(self.removed), untrusted };
}
