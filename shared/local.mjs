import { decrypt, encrypt, hkdf, randomBytes } from "./crypto.mjs";
import { open } from "./box.mjs";

// Device-local state (projection, marks, feed checkpoint, history index,
// saved note states) never travels. It is sealed with a key only this
// device can derive, bound to its file name, and not signed: a post-quantum
// signature on every save cost far more than the save itself. Same scheme
// as local drafts (live-edits.mjs).
const keys = new WeakMap();
function localKey(c) {
  let key = keys.get(c);
  if (!key) {
    key = hkdf(
      Buffer.from(c.privateKey),
      Buffer.from(c.space),
      Buffer.from("cobalt/pq2/local-state/" + c.device),
      32,
    );
    keys.set(c, key);
  }
  return key;
}

/** @returns {string} file text */
export function sealLocal(c, name, data) {
  const iv = randomBytes(12);
  const sealed = encrypt(
    localKey(c),
    iv,
    Buffer.from(name),
    Buffer.from(JSON.stringify(data), "utf8"),
  );
  return JSON.stringify({
    local: 1,
    box: Buffer.concat([iv, sealed]).toString("base64"),
  });
}

// Also reads the signed format written by beta.9 and earlier. The next save
// rewrites it in the local format.
export function openLocal(c, name, text) {
  const value = JSON.parse(text);
  if (value?.local === 1 && typeof value.box === "string") {
    const bytes = Buffer.from(value.box, "base64");
    if (bytes.length < 28) throw Error("Invalid local state");
    const plain = decrypt(
      localKey(c),
      bytes.subarray(0, 12),
      Buffer.from(name),
      bytes.subarray(12),
    );
    return JSON.parse(plain.toString("utf8"));
  }
  if (value?.device !== c.device || value?.kind !== "change")
    throw Error("Invalid local state");
  return open(c, value);
}
