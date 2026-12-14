import { sha256Hex } from "./crypto.mjs";

// Pure path and content rules shared by every platform. Disk access lives in
// the Obsidian adapter on all devices or node-disk.mjs in tests.

export const maxBytes = 8 * 1024 * 1024;
export const maxArchiveBytes = 64 * 1024 * 1024;
export class SyncLimitError extends Error {}
export const digest = (bytes) => sha256Hex(bytes);
export const fold = (name) => name.normalize("NFC").toUpperCase();
const extension =
  /\.(md|canvas|base|txt|csv|json|png|jpe?g|gif|webp|avif|pdf|mp3|m4a|ogg|wav|webm|mp4|mov)$/i;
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
export function supported(name) {
  if (
    typeof name !== "string" ||
    name.length > 400 ||
    !extension.test(name) ||
    /(?:^|\/)cobalt-sync-recovery(?:[- (].*)?\.txt$/i.test(name)
  )
    return false;
  const parts = name.split("/");
  return parts.length <= 24 && parts.every(segment);
}
