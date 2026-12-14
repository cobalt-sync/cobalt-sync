import {
  randomBytes,
  hkdf,
  hmac,
  encrypt,
  decrypt,
  sha256Hex,
  same,
  validPublicKey,
} from "./crypto.mjs";
import { productId } from "./product.mjs";
import { validId } from "./wire.mjs";

// Joining a vault, shared by the plugin, the server and tests. Portable: no
// Node or Obsidian APIs.
//
// Setup link   first device of an empty server. Carries a one-time code that
//              only lets you become the owner of an empty server. No keys.
// Team link   a one-time bearer secret opens a member grant.
// Device QR   separate QR and grant secrets. See scan.mjs for key binding.
// Member proof each roster entry is MACed with a key derived from the vault
//              key, so devices only trust members added by someone holding
//              that key. The server alone cannot create a new proof.

const B = Buffer;
// The browser buffer package only exposes standard base64.
export const b64url = (buf) =>
  B.from(buf)
    .toString("base64")
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
export const fromB64url = (s) =>
  B.from(s.replaceAll("-", "+").replaceAll("_", "/"), "base64");
const json = (v) => B.from(JSON.stringify(v), "utf8");

export const roles = ["owner", "member"];
export const tones = ["iris", "jade"];
const inviteMaxHours = 24 * 7;

// ---- Setup codes: 80 bits, typed as XXXX-XXXX-XXXX-XXXX --------------------
const alphabet = "ABCDEFGHJKMNPQRSTVWXYZ23456789"; // no 0/O, 1/I/L, U
export function newSetupCode() {
  let code = "";
  while (code.length < 16)
    for (const byte of randomBytes(32))
      // Reject 240-255 so every character is equally likely.
      if (byte < 240 && code.length < 16) code += alphabet[byte % 30];
  return code.match(/.{4}/g).join("-");
}
export function normalCode(input) {
  const code = String(input ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
  return code.length === 16 && [...code].every((c) => alphabet.includes(c))
    ? code
    : "";
}
/** What the server stores for a setup code, never the code itself. */
export const codeHash = (code) =>
  sha256Hex("tandem/1/setup|", normalCode(code));

// ---- Links -----------------------------------------------------------------
export function serverAllowed(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash) return false;
  if (u.pathname !== "/" && u.pathname !== "") return false;
  if (u.protocol === "https:") return true;
  return u.protocol === "http:" && privateHost(u.hostname);
}
/**
 * Plain HTTP is accepted only for addresses that cannot be on the public
 * internet: this machine, home networks, and Tailscale. Notes are end-to-end
 * encrypted either way; this keeps metadata and sign-in off the open web.
 */
export function privateHost(host) {
  if (["localhost", "127.0.0.1", "[::1]"].includes(host)) return true;
  if (host.endsWith(".local") || host.endsWith(".home.arpa")) return true;
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}
// Only manual entries get a default scheme. Never reinterpret a malformed
// invite, a credential-bearing URL or an arbitrary path as a server.
export function serverAddress(input) {
  const text = input.trim();
  if (
    !/^(?:https?:\/\/)?(?:\[[0-9a-f:]+\]|[^\s\\/?#@:]+)(?::\d+)?(?:\/dashboard)?\/?$/i.test(
      text,
    )
  )
    return "";
  const url = /^https?:\/\//i.test(text) ? text : "https://" + text;
  const root = url.replace(/\/dashboard\/?$/, "");
  if (!serverAllowed(root)) return "";
  const host = new URL(root).hostname;
  if (!host.includes(".") && !privateHost(host) && !/^https?:\/\//i.test(text))
    return "";
  return origin(root);
}

export const origin = (server) => new URL(server).origin;
export const socketUrl = (server) =>
  origin(server).replace(/^http/, "ws") + "/v1";

export function setupLink(server, code) {
  const q = new URLSearchParams({
    server: origin(server),
    setup: normalCode(code),
  });
  return `obsidian://${productId}?` + q;
}
export function inviteLink(server, id, secret) {
  const q = new URLSearchParams({
    server: origin(server),
    invite: id + "." + b64url(secret),
  });
  return `obsidian://${productId}?` + q;
}
/**
 * Accepts a full obsidian:// link or the parameters Obsidian's protocol
 * handler passes. Returns null for anything malformed.
 * @returns {null | ({server:string} & (
 *   {kind:"setup",code:string} |
 *   {kind:"invite",id:string,secret:Buffer,pair?:string,until?:number} |
 *   {kind:"restore",ticket:string,space:string,epoch:number,until:number}
 * ))}
 */
export function parseLink(input) {
  let params = input;
  if (typeof input === "string") {
    let u;
    try {
      u = new URL(input.trim());
    } catch {
      return null;
    }
    const action = (u.host + u.pathname).replace(/^\/+/, "");
    if (u.protocol !== "obsidian:" || action !== productId) return null;
    params = Object.fromEntries(u.searchParams);
  }
  const server = params?.server;
  if (typeof server !== "string" || !serverAllowed(server)) return null;
  if (params.restore !== undefined) {
    if (
      params.setup !== undefined ||
      params.invite !== undefined ||
      params.pair !== undefined ||
      !validId(params.restore) ||
      !validId(params.space) ||
      !/^\d{1,10}$/.test(params.epoch) ||
      !/^\d{13}$/.test(params.until)
    )
      return null;
    return {
      kind: "restore",
      server: origin(server),
      ticket: params.restore,
      space: params.space,
      epoch: Number(params.epoch),
      until: Number(params.until),
    };
  }
  if (params.setup && !params.invite) {
    const code = normalCode(params.setup);
    return code ? { kind: "setup", server: origin(server), code } : null;
  }
  if (params.invite && !params.setup) {
    const parts = String(params.invite).split(".");
    if (parts.length !== 2) return null;
    const [id, secret] = parts;
    const raw =
      secret && /^[A-Za-z0-9_-]{43}$/.test(secret) && fromB64url(secret);
    if (params.pair !== undefined || params.until !== undefined) {
      if (
        !validId(id) ||
        raw?.length !== 32 ||
        !/^[0-9a-f]{64}$/.test(params.pair) ||
        !/^\d{13}$/.test(params.until)
      )
        return null;
      return {
        kind: "invite",
        server: origin(server),
        id,
        secret: raw,
        pair: params.pair,
        until: Number(params.until),
      };
    }
    return validId(id) && raw?.length === 32
      ? { kind: "invite", server: origin(server), id, secret: raw }
      : null;
  }
  return null;
}

// ---- Invites ---------------------------------------------------------------
const inviteKey = (id, secret) =>
  hkdf(secret, B.from(id, "hex"), json(["cobalt/pq2/invite-key"]), 32);
/** Proof of holding the link. The server keeps only sha256 of this. */
export const inviteAuth = (id, secret) =>
  hkdf(
    secret,
    B.from(id, "hex"),
    json(["cobalt/pq2/invite-auth"]),
    32,
  ).toString("hex");
export const authHash = (auth) => sha256Hex("cobalt/pq2/invite-auth|", auth);

/**
 * @param {{space:string, secret:string, role:string, name?:string, tone?:string, by:string}} grant
 */
export function createInvite(grant, hours = 24) {
  if (!validId(grant.space) || !roles.includes(grant.role))
    throw Error("Invalid invite");
  const id = randomBytes(24).toString("hex");
  const secret = randomBytes(32);
  const iv = randomBytes(12);
  const aad = json(["cobalt/pq2/invite", id]);
  const box = B.concat([
    iv,
    encrypt(inviteKey(id, secret), iv, aad, json({ ...grant, v: 2 })),
  ]);
  const auth = inviteAuth(id, secret);
  const expires = Date.now() + Math.min(hours, inviteMaxHours) * 3_600_000;
  return {
    id,
    secret,
    auth,
    record: {
      id,
      authHash: authHash(auth),
      bundle: box.toString("base64"),
      role: grant.role,
      expires,
    },
  };
}
export function openInvite(id, secret, bundle) {
  const box = B.from(bundle, "base64");
  if (box.length < 28) throw Error("Invalid invite");
  const aad = json(["cobalt/pq2/invite", id]);
  const grant = JSON.parse(
    decrypt(
      inviteKey(id, secret),
      box.subarray(0, 12),
      aad,
      box.subarray(12),
    ).toString("utf8"),
  );
  if (
    grant.v !== 2 ||
    !validId(grant.space) ||
    !roles.includes(grant.role) ||
    typeof grant.secret !== "string" ||
    B.from(grant.secret, "base64").length !== 32
  )
    throw Error("Invalid invite");
  return grant;
}

// ---- Members ---------------------------------------------------------------
const memberKey = (space, secret) =>
  hkdf(
    B.from(secret, "base64"),
    B.from(space, "hex"),
    json(["cobalt/pq2/members"]),
    32,
  );
const memberBytes = (space, m) =>
  json([
    "cobalt/pq2/member",
    space,
    m.device,
    m.key,
    m.name,
    m.label,
    m.role,
    m.tone,
    ...(m.removed ? ["removed", m.removed] : []),
  ]);

export const cleanText = (value, max) =>
  typeof value === "string"
    ? value
        .replace(/[\u0000-\u001f\u007f]/g, "")
        .trim()
        .slice(0, max)
    : "";

/** Shape check only: what the server can verify without the vault key. */
export function memberShape(m) {
  return (
    m &&
    typeof m === "object" &&
    validId(m.device) &&
    typeof m.key === "string" &&
    validPublicKey(m.key) &&
    cleanText(m.name, 60) === m.name &&
    m.name.length > 0 &&
    cleanText(m.label, 60) === m.label &&
    roles.includes(m.role) &&
    tones.includes(m.tone) &&
    typeof m.proof === "string" &&
    /^[A-Za-z0-9+/]{43}=$/.test(m.proof)
  );
}
export function signMember(space, secret, m) {
  const out = {
    ...m,
    proof: hmac(memberKey(space, secret), memberBytes(space, m)).toString(
      "base64",
    ),
  };
  if (!memberShape(out)) throw Error("Invalid member");
  return out;
}
// Roster-only removals made by pre-epoch servers kept the original
// proof. Accept those only as historical verifiers during epoch zero.
export function trustedAtEpoch(c, m) {
  return (
    memberTrusted(c.space, c.secret, m) ||
    (!c.epoch &&
      !!m?.removed &&
      memberTrusted(c.space, c.secret, { ...m, removed: undefined }))
  );
}
export function memberTrusted(space, secret, m) {
  if (!memberShape(m)) return false;
  return same(
    hmac(memberKey(space, secret), memberBytes(space, m)).toString("base64"),
    m.proof,
  );
}
/** Fields a member record exposes to devices. */
export const publicMember = (m) => ({
  device: m.device,
  key: m.key,
  name: m.name,
  label: m.label,
  role: m.role,
  tone: m.tone,
  proof: m.proof,
  added: m.added,
  seen: m.seen || undefined,
  removed: m.removed || undefined,
});

// ---- Recovery key ----------------------------------------------------------
// Only owners receive the independent recovery root. Members receive the
// one-way derived content key, never the root needed to restore ownership.
export function vaultSecret(space, root) {
  if (
    !validId(space) ||
    typeof root !== "string" ||
    B.from(root, "base64").length !== 32
  )
    throw Error("Invalid recovery root");
  return hkdf(
    B.from(root, "base64"),
    B.from(space, "hex"),
    json(["cobalt/pq2/content"]),
    32,
  ).toString("base64");
}
// The recovery root written for people: 55 characters in groups of four,
// with a 2-byte checksum so a typo is caught before anything is sent.
const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export function recoveryKey(secret) {
  const key = B.from(secret, "base64");
  if (key.length !== 32) throw Error("Invalid vault key");
  const data = B.concat([
    key,
    B.from(sha256Hex("tandem/1/recovery|", key).slice(0, 4), "hex"),
  ]);
  let bits = 0,
    value = 0,
    out = "";
  for (const byte of data) {
    value = ((value << 8) | byte) & 0xffff;
    bits += 8;
    while (bits >= 5) {
      out += crockford[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits) out += crockford[(value << (5 - bits)) & 31];
  return out.match(/.{1,4}/g).join("-");
}
/** @returns the vault key (base64), or "" if mistyped. */
export function parseRecoveryKey(text) {
  const clean = String(text ?? "")
    .toUpperCase()
    .replace(/[\s-]/g, "")
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (clean.length !== 55 || [...clean].some((c) => !crockford.includes(c)))
    return "";
  let bits = 0,
    value = 0;
  const out = [];
  for (const c of clean) {
    value = ((value << 5) | crockford.indexOf(c)) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  const data = B.from(out.slice(0, 34));
  const key = data.subarray(0, 32);
  if (
    sha256Hex("tandem/1/recovery|", key).slice(0, 4) !==
    data.subarray(32).toString("hex")
  )
    return "";
  // Reject unused padding bits too, so every typo is caught.
  if (recoveryKey(key.toString("base64")).replace(/-/g, "") !== clean)
    return "";
  return key.toString("base64");
}
/** Proof of holding the vault key for recovery. The server keeps only a hash. */
export const recoveryAuth = (space, secret) =>
  hkdf(
    B.from(secret, "base64"),
    B.from(space, "hex"),
    json(["cobalt/pq2/recovery-auth"]),
    32,
  ).toString("hex");
export const recoveryHash = (auth) =>
  sha256Hex("cobalt/pq2/recovery-auth|", auth);
