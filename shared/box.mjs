import { randomBytes, hkdf, encrypt, decrypt } from "./crypto.mjs";
import { id, header, signature, signedBytes, authentic } from "./wire.mjs";

import { epochKey } from "./rotation.mjs";
// The lab provisions each endpoint out of band. This module never runs on the server.
function key(config, event) {
  const root = Buffer.from(epochKey(config, event.epoch ?? 0), "base64");
  if (root.length !== 32) throw Error("Invalid key");
  return hkdf(root, Buffer.from(event.id, "hex"), header(event), 32);
}
export function seal(config, kind, message, frameId = id()) {
  const frame = {
    space: config.space,
    device: config.device,
    id: frameId,
    kind,
    ...(config.epoch ? { epoch: config.epoch } : {}),
  };
  const iv = randomBytes(12);
  const sealed = encrypt(
    key(config, frame),
    iv,
    header(frame),
    Buffer.from(JSON.stringify(message), "utf8"),
  );
  frame.box = Buffer.concat([iv, sealed]).toString("base64");
  frame.sig = signature(config.privateKey, signedBytes(frame));
  if (!authentic(config, frame)) throw Error("Invalid or oversized event");
  return frame;
}
export function open(config, frame) {
  if (!authentic(config, frame)) throw Error("Untrusted event");
  return unseal(config, frame);
}
// Decrypt a frame whose signature the caller has already checked, such as
// one authenticated earlier in this session and held in memory since.
export function unseal(config, frame) {
  const bytes = Buffer.from(frame.box, "base64");
  if (bytes.length < 28) throw Error("Untrusted event");
  const plain = decrypt(
    key(config, frame),
    bytes.subarray(0, 12),
    header(frame),
    bytes.subarray(12),
  );
  return JSON.parse(plain.toString("utf8"));
}
