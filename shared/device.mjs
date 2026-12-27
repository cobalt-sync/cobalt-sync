import { validKeyPair, validPublicKey } from "./crypto.mjs";
import { validId } from "./wire.mjs";
import { privateHost, serverAllowed } from "./pairing.mjs";

// A provisioned device config is a secret-bearing file that may have been
// copied by hand. Check every field before any key is used, and require an
// encrypted connection for anything outside this machine or a private network.
const base64 = /^[A-Za-z0-9+/]+={0,2}$/;

export function socketAllowed(url) {
  let u;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.username || u.password || u.search || u.hash) return false;
  if (u.protocol === "wss:") return true;
  return u.protocol === "ws:" && privateHost(u.hostname);
}

/** @returns {string} empty when valid, otherwise the first problem found */
export function checkDevice(c) {
  return checkDeviceFields(c) || checkDeviceKeys(c);
}

export function checkDeviceKeys({ device, keys, privateKey }) {
  for (const [id, key] of Object.entries(keys))
    if (!validId(id) || !validPublicKey(key)) return "Invalid roster entry";
  if (!keys[device]) return "This device is not in its own roster";
  return validKeyPair(privateKey, keys[device]) ? "" : "Invalid device key";
}

// The startup path runs checkDeviceKeys in a worker. Field
// validation alone must never authorize use of a device.
export function checkDeviceFields(c) {
  if (!c || typeof c !== "object") return "Device file is not an object";
  if (!validId(c.space)) return "Invalid space";
  if (!validId(c.device)) return "Invalid device";
  if (
    typeof c.secret !== "string" ||
    !base64.test(c.secret) ||
    atob(c.secret).length !== 32
  )
    return "Invalid vault key";
  if (typeof c.privateKey !== "string") return "Invalid device key";
  if (c.privateKey.startsWith("-----BEGIN"))
    return "Earlier vault. Use the matching earlier build to export it.";
  if (!c.keys || typeof c.keys !== "object") return "Missing roster";
  if (!c.people?.[c.device]?.name) return "Missing display name";
  if (!socketAllowed(c.relay))
    return "Use wss:// for servers outside your private network.";
  if (c.server !== undefined && !serverAllowed(c.server))
    return "Invalid server address";
  return "";
}
