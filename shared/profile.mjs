// Transport only fixed-size RGBA pixels, never remote URLs or decoder input.
export const photoSize = 96;
export function validPhoto(pixels) {
  const length = 4 * Math.ceil((photoSize * photoSize * 4) / 3);
  return (
    pixels === null ||
    (typeof pixels === "string" &&
      pixels.length === length &&
      /^[a-zA-Z0-9+/]+$/.test(pixels))
  );
}

export function newerProfile(next, previous) {
  if (!previous) return true;
  if (next.sequence !== previous.sequence)
    return next.sequence > previous.sequence;
  // Prefer removal on ties, then make equal-counter retries deterministic.
  if ((next.pixels === null) !== (previous.pixels === null))
    return next.pixels === null;
  return next.id < previous.id;
}
