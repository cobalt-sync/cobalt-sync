import { sha256Hex } from "./crypto.mjs";

// Pure path and content rules shared by every platform. Disk access lives in
// the Obsidian adapter on all devices or node-disk.mjs in tests.

// Obsidian reads the source as one ArrayBuffer even when transport is chunked.
export const maxBytes = 64 * 1024 * 1024;
export function fileSize(size) {
  if (size < 1024) return size + " B";
  if (size < 1048576) return Math.ceil(size / 1024) + " KiB";
  return (
    (size / 1048576).toLocaleString("en-US", { maximumFractionDigits: 2 }) +
    " MiB"
  );
}
export class OversizedFile extends Error {
  constructor(size) {
    super(
      "This file is " +
        size.toLocaleString("en-US") +
        " bytes. The limit is " +
        fileSize(maxBytes) +
        ".",
    );
  }
}
export class ChangingFile extends Error {}
// Only resident data counts here. Encrypted attachment chunks stay on disk.
export const maxArchiveBytes = 64 * 1024 * 1024;
export class SyncLimitError extends Error {}
export const digest = (bytes) => sha256Hex(bytes);
export const fold = (name) => name.normalize("NFC").toUpperCase();
const extension =
  /\.(md|canvas|base|txt|csv|json|png|jpe?g|gif|webp|avif|pdf|mp3|m4a|ogg|wav|webm|mp4|mov)$/i;
const recoveryKit = /(?:^|\/)cobalt-sync-recovery(?:[- (].*)?\.txt$/i;
const deviceName =
  /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³]) *(?:\.|$)/i;
export function segment(s) {
  return (
    s.length &&
    Buffer.byteLength(s) <= 180 &&
    !s.startsWith(".") &&
    !/^\s|[. ]$|[<>:"\\|?*\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/u.test(
      s,
    ) &&
    !deviceName.test(s) &&
    s === s.normalize("NFC")
  );
}
// The same draft always gets the same name. A retry or another device
// holding identical bytes reuses one copy instead of adding more.
export function conflictPath(path, hash, length = 8) {
  const slash = path.lastIndexOf("/") + 1,
    dot = path.lastIndexOf(".");
  const stem = [...path.slice(slash, dot)];
  const suffix = " (conflict " + hash.slice(0, length) + ")" + path.slice(dot);
  for (; stem.length; stem.pop()) {
    const name = path.slice(0, slash) + stem.join("") + suffix;
    if (supported(name)) return name;
  }
}
/** Why a file in the vault stays on this device, or undefined if it syncs.
 * @param {string} path @param {number} size */
export function unsyncedReason(path, size) {
  if (size > maxBytes) return "larger than " + fileSize(maxBytes);
  if (supported(path)) return;
  if (!extension.test(path)) return "file type isn’t supported";
  if (recoveryKit.test(path)) return "recovery kits never sync";
  return "name doesn’t work on every device";
}
export function supported(name) {
  if (
    typeof name !== "string" ||
    name.length > 400 ||
    !extension.test(name) ||
    recoveryKit.test(name)
  )
    return false;
  const parts = name.split("/");
  return parts.length <= 24 && parts.every(segment);
}
