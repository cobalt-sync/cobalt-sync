import { randomBytes, sign, verify, signatureBytes } from "./crypto.mjs";

export const id = () => randomBytes(24).toString("hex");
export const validId = (value) =>
  typeof value === "string" && /^[0-9a-f]{48}$/.test(value);
export const maxFrame = 4 * 1024 * 1024;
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
