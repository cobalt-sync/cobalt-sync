import { check, isHash, maxUpload } from "./current-wire.mjs";
export const maxItems = 256;
export const target = 2 * 1024 * 1024;

// A page is a nonempty prefix of the request in order. A single large
// attachment can exceed the target, up to the upload limit.
export function packPage(read, request) {
  check(
    Array.isArray(request) && request.length > 0 && request.length <= maxItems,
  );
  const chunks = [];
  let total = 0;
  for (const item of request) {
    check(Array.isArray(item) && item.length === 2);
    const [kind, key] = item;
    check((kind === "batch" || kind === "body") && isHash(key));
    const bytes = read(kind, key);
    check(
      bytes instanceof Uint8Array &&
        bytes.length > 0 &&
        bytes.length <= maxUpload,
      "Missing object",
    );
    if (total > 0 && total + 4 + bytes.length > target) break;
    const length = Buffer.alloc(4);
    length.writeUInt32BE(bytes.length);
    chunks.push(length, bytes);
    total += 4 + bytes.length;
    if (total >= target) break;
  }
  return Buffer.concat(chunks, total);
}
