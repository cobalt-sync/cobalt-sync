// Portable primitives. The plugin also runs inside Obsidian mobile, which has
// no Node runtime, so nothing here may import node:crypto.
import { sha256 } from "@noble/hashes/sha2.js";
import { hkdf as hkdfRaw } from "@noble/hashes/hkdf.js";
import { hmac as hmacRaw } from "@noble/hashes/hmac.js";
import { gcm } from "@noble/ciphers/aes.js";
import { ml_dsa87 as dsa } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem1024 as kem } from "@noble/post-quantum/ml-kem.js";
const B = Buffer;

export function randomBytes(n) {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return B.from(out.buffer, out.byteOffset, out.byteLength);
}
const bytes = (v) => (typeof v === "string" ? B.from(v, "utf8") : v);
export const sha256Hex = (...parts) => {
  const h = sha256.create();
  for (const p of parts) h.update(bytes(p));
  return B.from(h.digest()).toString("hex");
};
export const hkdf = (ikm, salt, info, length) =>
  B.from(hkdfRaw(sha256, ikm, salt, info, length));

// One fixed suite for new vaults. No algorithm negotiation or v1 fallback.
// Each device has two independently generated seeds. Store only those in
// SecretStorage and bind both public keys into the authenticated roster.
const pub = "cobalt-pq2-public:";
const priv = "cobalt-pq2-secret:";
const context = B.from("cobalt/pq2/ml-dsa-87");
const publicBytes = dsa.lengths.publicKey + kem.lengths.publicKey;
const secretBytes = dsa.lengths.seed + kem.lengths.seed;
export const kemBytes = kem.lengths.cipherText;
export const signatureBytes = dsa.lengths.signature;
const encode = (prefix, parts) => prefix + B.concat(parts).toString("base64");
function decode(value, prefix, size) {
  if (
    typeof value !== "string" ||
    value.length !== prefix.length + 4 * Math.ceil(size / 3) ||
    !value.startsWith(prefix)
  )
    throw Error("Invalid Cobalt PQ2 key");
  const s = value.slice(prefix.length);
  const raw = B.from(s, "base64");
  if (raw.length !== size || raw.toString("base64") !== s)
    throw Error("Invalid Cobalt PQ2 encoding");
  return Uint8Array.from(raw);
}
const publicParts = (value) => decode(value, pub, publicBytes);
const seeds = (value) => decode(value, priv, secretBytes);

function derivePublic(raw) {
  const signing = dsa.keygen(raw.subarray(0, dsa.lengths.seed));
  const wrapping = kem.keygen(raw.subarray(dsa.lengths.seed));
  try {
    return encode(pub, [signing.publicKey, wrapping.publicKey]);
  } finally {
    signing.secretKey.fill(0);
    wrapping.secretKey.fill(0);
  }
}
export function generateKeyPair() {
  const raw = Uint8Array.from(randomBytes(secretBytes));
  try {
    return { privateKey: encode(priv, [raw]), publicKey: derivePublic(raw) };
  } finally {
    raw.fill(0);
  }
}
export function validKeyPair(privateKey, publicKey) {
  try {
    const raw = seeds(privateKey);
    try {
      return derivePublic(raw) === publicKey;
    } finally {
      raw.fill(0);
    }
  } catch {
    return false;
  }
}
export function validPublicKey(value) {
  try {
    // Includes ML-KEM's public coefficient modulus check.
    kem.prepare(publicParts(value).subarray(dsa.lengths.publicKey)).clean();
    return true;
  } catch {
    return false;
  }
}
export function sign(privateKey, message) {
  const raw = seeds(privateKey);
  const { secretKey } = dsa.keygen(raw.subarray(0, dsa.lengths.seed));
  try {
    return B.from(dsa.sign(message, secretKey, { context }));
  } finally {
    secretKey.fill(0);
    raw.fill(0);
  }
}
export function verify(publicKey, message, sig) {
  try {
    return (
      sig.length === signatureBytes &&
      dsa.verify(
        sig,
        message,
        publicParts(publicKey).subarray(0, dsa.lengths.publicKey),
        { context },
      )
    );
  } catch {
    return false;
  }
}
export function encapsulate(publicKey) {
  const { cipherText, sharedSecret } = kem.encapsulate(
    publicParts(publicKey).subarray(dsa.lengths.publicKey),
  );
  return { cipherText: B.from(cipherText), shared: sharedSecret };
}
export function decapsulate(privateKey, cipherText) {
  const raw = seeds(privateKey);
  const { secretKey } = kem.keygen(raw.subarray(dsa.lengths.seed));
  try {
    return kem.decapsulate(cipherText, secretKey);
  } finally {
    secretKey.fill(0);
    raw.fill(0);
  }
}
export function encrypt(key, iv, aad, plaintext) {
  return B.from(gcm(key, iv, aad).encrypt(plaintext));
}
export function decrypt(key, iv, aad, sealed) {
  return B.from(gcm(key, iv, aad).decrypt(sealed));
}
export const hmac = (key, message) =>
  B.from(hmacRaw(sha256, key, bytes(message)));
/** Constant-time comparison of two equal-purpose strings or buffers. */
export function same(a, b) {
  const x = bytes(a),
    y = bytes(b);
  if (x.length !== y.length) return false;
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}
