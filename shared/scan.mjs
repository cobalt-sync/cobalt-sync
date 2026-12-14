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
// Dashboard-initiated pairing. Commit to the new identity before the owner
// issues a challenge. Keep the random device id private until the new device
// has accepted exactly one offer. Neither side can then retry identities or
// challenges against the other side's displayed number.
export const requestId = ({ device, key }) =>
  sha256Hex(bytes(["cobalt/pq2/request", device, key]));
/** @param {typeof import("./crypto.mjs").generateKeyPair} generate */
export function newRequest(generate) {
  const me = { device: id(), ...generate() };
  const key = me.publicKey;
  return { me, request: { key, id: requestId({ device: me.device, key }) } };
}
const offerKey = (shared, id) =>
  hkdf(shared, Buffer.from(id, "hex"), bytes(["cobalt/pq2/offer"]), 32);
export function acceptOffer(state, server, offer) {
  if (
    state.used ||
    !validId(offer?.invite) ||
    typeof offer.cipher !== "string" ||
    !/^[a-f0-9]{64}$/.test(offer.pair) ||
    !Number.isSafeInteger(offer.until) ||
    offer.until <= Date.now()
  )
    throw Error("This request expired. Start again.");
  state.used = true;
  const cipher = Buffer.from(offer.cipher, "base64");
  if (cipher.length !== kemBytes || cipher.toString("base64") !== offer.cipher)
    throw Error("Invalid pairing offer");
  const secret = offerKey(
    decapsulate(state.me.privateKey, cipher),
    state.request.id,
  );
  const url = new URL(inviteLink(server, offer.invite, secret));
  url.searchParams.set("pair", offer.pair);
  url.searchParams.set("until", String(offer.until));
  const link = parseLink(url.href);
  if (!link?.pair) throw Error("Invalid pairing link");
  startScan(link, state.me);
  return link;
}
/** @param {any} c @param {ReturnType<typeof import("./pairing.mjs").createInvite>} made @param {{key:string,id:string}} [request] */
export function deviceInvite(c, made, request) {
  const kem = request && encapsulate(request.key);
  const secret = kem ? offerKey(kem.shared, request.id) : randomBytes(32),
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
    ...(kem
      ? { offer: { id: request.id, cipher: kem.cipherText.toString("base64") } }
      : {}),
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
    (made.offer && made.offer.id !== requestId(r)) ||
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
