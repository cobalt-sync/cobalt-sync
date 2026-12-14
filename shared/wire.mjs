import { randomBytes, sign, verify, signatureBytes } from "./crypto.mjs";

export const id = () => randomBytes(24).toString("hex");
export const validId = (value) =>
  typeof value === "string" && /^[0-9a-f]{48}$/.test(value);
export const maxFrame = 4 * 1024 * 1024;
export const proof = (space, nonce, device) =>
  Buffer.from(JSON.stringify(["cobalt/pq2/login", space, nonce, device]));
export const header = ({ space, device, kind, id, epoch }) =>
  Buffer.from(
    JSON.stringify([
      "cobalt/pq2/event",
      space,
      device,
      kind,
      id,
      ...(epoch ? [epoch] : []),
    ]),
  );
export const signature = (privateKey, bytes) =>
  sign(privateKey, bytes).toString("base64");
export function validSignature(publicKey, bytes, sig) {
  if (
    !publicKey ||
    typeof sig !== "string" ||
    sig.length !== 4 * Math.ceil(signatureBytes / 3)
  )
    return false;
  const raw = Buffer.from(sig, "base64");
  return raw.toString("base64") === sig && verify(publicKey, bytes, raw);
}
export function signedBytes(frame) {
  return Buffer.concat([header(frame), Buffer.from(frame.box, "ascii")]);
}
export function authentic(roster, frame) {
  return (
    frame &&
    typeof frame === "object" &&
    !Array.isArray(frame) &&
    Object.keys(frame).sort().join() ===
      (frame.epoch
        ? "box,device,epoch,id,kind,sig,space"
        : "box,device,id,kind,sig,space") &&
    (frame.epoch === undefined ||
      (Number.isSafeInteger(frame.epoch) && frame.epoch > 0)) &&
    validId(frame.id) &&
    validId(frame.device) &&
    frame.space === roster.space &&
    ["change", "presence"].includes(frame.kind) &&
    typeof frame.box === "string" &&
    frame.box.length > 36 &&
    frame.box.length < (frame.kind === "presence" ? 8192 : maxFrame - 8192) &&
    !/[^A-Za-z0-9+/=]/.test(frame.box) &&
    validSignature(roster.keys[frame.device], signedBytes(frame), frame.sig)
  );
}
