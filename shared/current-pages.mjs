// Binary download pages for an authenticated connection to a single vault.
// Request only missing encrypted objects and keep the verified prefix across
// interruptions. The client chooses the trust policy before making a request.
import { check, hash, maxUpload } from "./current-wire.mjs";
import { createReceiver } from "./current-client.mjs";

import { maxItems, target } from "./current-pack.mjs";
export { packPage } from "./current-pack.mjs";

function stage(page, request, cache) {
  check(
    page instanceof Uint8Array &&
      page.length >= 5 &&
      page.length <= maxUpload + 4,
    "Invalid page",
  );
  const data = Buffer.from(page.buffer, page.byteOffset, page.byteLength);
  let offset = 0,
    index = 0;
  while (offset < data.length) {
    check(
      index < request.length && offset + 4 <= data.length,
      "Unexpected page item",
    );
    const size = data.readUInt32BE(offset);
    offset += 4;
    check(
      size > 0 &&
        offset + size <= data.length &&
        (data.length <= target || size + 4 === data.length),
      "Invalid object length",
    );
    const [, key] = request[index++];
    const bytes = data.subarray(offset, offset + size);
    check(hash(bytes) === key, "Damaged page item");
    cache.set(key, Buffer.from(bytes));
    offset += size;
  }
  return index;
}

// Calls `stored` with the digests of each page, before asking for the next.
export async function fetchPages(pending, request, cache, stored) {
  let cursor = 0;
  const queue = [];
  while (cursor < pending.length || queue.length) {
    while (cursor < pending.length && queue.length < maxItems) {
      const item = pending[cursor++];
      const cached = cache.get(item[1]);
      if (!(cached instanceof Uint8Array) || hash(cached) !== item[1])
        queue.push(item);
    }
    if (!queue.length) break;
    const page = await request(queue.slice());
    const items = queue.splice(0, stage(page, queue, cache));
    await stored?.(items.map(([, key]) => key));
  }
}

// A staging store needs get and set by digest. Reuse it across retries of an
// interrupted download. Start a new store per snapshot to bound cache growth.
export function openDownload(c, mode, resume) {
  const refresh = createReceiver(c, mode, resume);
  return (invitation, request, cache = new Map()) =>
    refresh(
      invitation,
      (pending, store) => fetchPages(pending, request, store),
      cache,
    );
}

export function download(c, mode, invitation, request, cache) {
  return openDownload(c, mode)(invitation, request, cache);
}
