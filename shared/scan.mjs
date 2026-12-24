// Device pairing phase two. The QR secret authenticates a request, but cannot
// open the encrypted invite. The issuing device retains its independent key
// until a human checks the fingerprint and authorizes this exact recipient.
import {
  randomBytes,
  sha256Hex,
  hmac,
  hkdf,
  encrypt,
  decrypt,
  encapsulate,
  decapsulate,
  validPublicKey,
  same,
  kemBytes,
} from "./crypto.mjs";
import { id, validId, signature, validSignature } from "./wire.mjs";
import { inviteAuth, inviteLink, authHash, parseLink } from "./pairing.mjs";

const bytes = (v) => Buffer.from(JSON.stringify(v));

const stamp = (link, request) =>
  bytes([
    "cobalt/pq2/scan",
    link.server,
    link.id,
    link.pair,
    link.until,
    request.device,
    request.key,
  ]);
const mac = (link, request) =>
  hmac(link.secret, stamp(link, request)).toString("hex");
export function matchCode(link, request) {
  if (
    !validId(request?.device) ||
    !validPublicKey(request.key) ||
    typeof request.mac !== "string" ||
    !same(request.mac, mac(link, request))
  )
    throw Error("This device request doesn’t match your QR code.");
  const tag = hmac(link.secret, bytes(["cobalt/pq2/compare", request.mac]));
  return String(tag.readUInt32BE(0) % 100000000)
    .padStart(8, "0")
    .replace(/^(....)/, "$1 ");
}
/** @param {any} c @param {ReturnType<typeof import("./pairing.mjs").createInvite>} made */
export function deviceInvite(c, made) {
  const secret = randomBytes(32),
    url = new URL(inviteLink(c.server, made.id, secret));
  const pair = sha256Hex(c.keys[c.device]);
  url.searchParams.set("pair", pair);
  url.searchParams.set("until", String(made.record.expires));
  return {
    link: url.href,
    record: {
      ...made.record,
      pair,
      authHash: authHash(inviteAuth(made.id, secret)),
    },
    unlock: made.secret,
  };
}
const scans = new WeakMap();
function startScan(link, me) {
  const request = { device: me.device, key: me.publicKey };
  scans.set(link, { me, request: { ...request, mac: mac(link, request) } });
}
export function scanner(link, generate) {
  if (!link.pair || link.until <= Date.now())
    throw Error("This code expired. Scan a new one.");
  if (!scans.has(link)) startScan(link, { device: id(), ...generate() });
  return scans.get(link);
}
const wrapKey = (shared, link, r) =>
  hkdf(shared, link.secret, bytes(["cobalt/pq2/grant", r.mac]), 32);
const responseBytes = (id, r, packet) =>
  bytes(["cobalt/pq2/approve", id, r.device, r.key, r.mac, packet.box]);
export function approveScan(c, made, r) {
  const link = parseLink(made.link);
  if (
    !link?.pair ||
    link.until <= Date.now() ||
    link.pair !== sha256Hex(c.keys[c.device]) ||
    made.record.epoch !== (c.epoch ?? 0)
  )
    throw Error("Create a new QR code.");
  matchCode(link, r);
  const { shared, cipherText } = encapsulate(r.key),
    iv = randomBytes(12);
  const box = Buffer.concat([
    cipherText,
    iv,
    encrypt(wrapKey(shared, link, r), iv, stamp(link, r), made.unlock),
  ]).toString("base64");
  return {
    box,
    sig: signature(c.privateKey, responseBytes(link.id, r, { box })),
  };
}
export function validResponse(id, r, packet, ownerKey) {
  return (
    typeof packet?.box === "string" &&
    packet.box.length === 4 * Math.ceil((kemBytes + 60) / 3) &&
    validSignature(ownerKey, responseBytes(id, r, packet), packet.sig)
  );
}
export function unlockScan(link, found) {
  const { me, request } = scans.get(link);
  if (
    link.until <= Date.now() ||
    typeof found.ownerKey !== "string" ||
    link.pair !== sha256Hex(found.ownerKey) ||
    !validResponse(link.id, request, found.packet, found.ownerKey)
  )
    throw Error("The approval does not match this device.");
  const box = Buffer.from(found.packet.box, "base64");
  if (
    box.length !== kemBytes + 60 ||
    box.toString("base64") !== found.packet.box
  )
    throw Error("Invalid approval");
  const shared = decapsulate(me.privateKey, box.subarray(0, kemBytes));
  return decrypt(
    wrapKey(shared, link, request),
    box.subarray(kemBytes, kemBytes + 12),
    stamp(link, request),
    box.subarray(kemBytes + 12),
  );
}
export const enrollment = (id, m) =>
  bytes(["cobalt/pq2/enroll", id, m.device, m.key, m.proof]);
