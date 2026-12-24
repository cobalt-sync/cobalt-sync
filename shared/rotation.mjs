// Vaults that replaced their key keep the earlier keys, encrypted with the
// current one. They still open records written before the change.
import { decrypt, hkdf } from "./crypto.mjs";

function check(ok) {
  if (!ok) throw Error("Invalid vault key update");
}
const context = (space, epoch) =>
  Buffer.from(JSON.stringify(["cobalt/pq2/epoch", space, epoch, "history"]));
function unwrap(key, info, box) {
  const iv = box.subarray(0, 12);
  return decrypt(hkdf(key, iv, info, 32), iv, info, box.subarray(12));
}
// Only the encrypted archive is persisted. Cache the opened keys in memory.
const archive = new WeakMap();
function previous(c) {
  if (!c.epoch) return [];
  const cached = archive.get(c);
  if (cached?.history === c.history && cached.secret === c.secret)
    return cached.keys;
  const keys = JSON.parse(
    unwrap(
      Buffer.from(c.secret, "base64"),
      context(c.space, c.epoch),
      Buffer.from(c.history, "base64"),
    ).toString(),
  );
  check(
    Array.isArray(keys) &&
      keys.length === c.epoch &&
      keys.every((k) => Buffer.from(k, "base64").length === 32),
  );
  archive.set(c, { history: c.history, secret: c.secret, keys });
  return keys;
}
export function epochKey(c, epoch) {
  if (epoch === (c.epoch ?? 0)) return c.secret;
  const key = previous(c)[epoch];
  check(key);
  return key;
}
