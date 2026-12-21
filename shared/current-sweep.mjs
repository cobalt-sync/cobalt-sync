// Progress is part of the encrypted projection head. A bit only schedules
// work. It cannot authorize an overwrite, an upload or reuse of a digest.
import { decode, encode } from "./current-journal.mjs";

export const sliceSize = 300;
export const groupSize = 8;
export const idleBudget = {
  recentMs: 7 * 24 * 60 * 60 * 1000,
  maxBytes: 4 * 1024 * 1024,
  maxMs: 100,
  // Leave room for the last in-flight reads, idle yield and journal write.
  reserveMs: 25,
};

export function coverage(saved, count) {
  const length = Math.ceil(count / 8);
  if (
    saved?.v === 1 &&
    saved.count === count &&
    typeof saved.bits === "string"
  ) {
    try {
      const bits = decode(saved.bits);
      if (bits.length === length && encode(bits) === saved.bits) return bits;
    } catch {
      // Ignore unusable scheduling metadata and verify everything again.
    }
  }
  return Buffer.alloc(length);
}

export const covered = (bits, i) => !!(bits[i >>> 3] & (1 << (i & 7)));
export function mark(bits, i) {
  bits[i >>> 3] |= 1 << (i & 7);
}

export function checkpoint(bits, count) {
  return { v: 1, count, bits: encode(bits) };
}

// Replica rows are immutable. Preserve coverage only if both slot and row
// survived at the same offset. New, replaced and moved rows stay unchecked.
export function carry(saved, previous, next) {
  if (!saved || saved.urgent || previous === next) return saved;
  const old = coverage(saved, previous.length);
  const bits = coverage(undefined, next.length);
  for (let i = 0; i < Math.min(previous.length, next.length); i++) {
    if (
      previous[i][0] === next[i][0] &&
      previous[i][1] === next[i][1] &&
      covered(old, i)
    )
      mark(bits, i);
  }
  return checkpoint(bits, next.length);
}

// Draw uniformly within each age band, without replacement. Derive the
// turn from coverage so even one-file slices across restarts rotate bands.
// Hints and foreground edits are serviced separately.
export function* draw(
  { rows, recent, ordinary },
  {
    maxBytes = Infinity,
    maxMs = Infinity,
    reserveMs = 0,
    now = () => performance.now(),
  } = {},
) {
  const start = now();
  const words = new Uint32Array(sliceSize);
  let cursor = words.length;
  let bytes = 0;
  let group = [];
  for (let i = 0; i < sliceSize && recent.length + ordinary.length; i++) {
    const visited = rows.length - recent.length - ordinary.length;
    const bag =
      recent.length && (!ordinary.length || visited % 4 !== 3)
        ? recent
        : ordinary;
    const limit = Math.floor(2 ** 32 / bag.length) * bag.length;
    let n;
    do {
      if (cursor === words.length) {
        globalThis.crypto.getRandomValues(words);
        cursor = 0;
      }
      n = words[cursor++];
    } while (n >= limit);
    const at = n % bag.length;
    const index = bag[at];
    const size = rows[index][1].size ?? (maxBytes === Infinity ? 0 : Infinity);
    // Always allow a single large or unknown-size file to make progress.
    // A deferred candidate never leaves its bag or receives a coverage bit.
    if (i && bytes + size > maxBytes) break;
    group.push(index);
    bytes += size;
    bag[at] = bag[bag.length - 1];
    bag.pop();
    if (group.length === groupSize || bytes >= maxBytes) {
      yield group;
      if (bytes >= maxBytes || now() - start >= maxMs - reserveMs) return;
      group = [];
    }
  }
  if (group.length) yield group;
}
