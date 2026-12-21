import { crc32, deflateSync } from "node:zlib";

function uint32(n) {
  const out = Buffer.alloc(4);
  out.writeUInt32BE(n);
  return out;
}
function chunk(name, data) {
  const bytes = Buffer.concat([Buffer.from(name), data]);
  return Buffer.concat([uint32(data.length), bytes, uint32(crc32(bytes))]);
}
// Actual RGB PNG containers. Uncompressed DEFLATE keeps each replacement
// exactly the same length while changing every scanline.
function png(side, index, rev) {
  const stride = side * 3 + 1;
  const pixels = Buffer.alloc(stride * side);
  let state = (Math.imul(index + 1, 0x9e3779b1) ^ rev) >>> 0;
  for (let i = 0; i < pixels.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    pixels[i] = state >>> 24;
  }
  for (let i = 0; i < side; i++) pixels[i * stride] = 0;
  const header = Buffer.concat([
    uint32(side),
    uint32(side),
    Buffer.from([8, 2, 0, 0, 0]),
  ]);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels, { level: 0 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

// Each group has 17 notes, one Canvas and two images. Hold both path and
// body size constant within the age experiment.
export function kind(i) {
  if (i % 20 === 17) return "canvas";
  if (i % 20 < 17) return "note";
  const n = Math.floor(i / 20) * 2 + (i % 20) - 18;
  return n % 50 === 0 ? "large" : n % 10 === 0 ? "medium" : "small";
}
export function fixture(i, rev) {
  const type = kind(i);
  const title = "Item " + String(i).padStart(6, "0");
  const prefix = "Projects/" + (i % 97) + "/" + title;
  const stamp = String(rev).padStart(8, "0");
  if (type === "note")
    return {
      path: prefix + ".md",
      text:
        "# " +
        title +
        "\nRevision " +
        stamp +
        "\n" +
        "- [ ] Review findings from the site visit.\n".repeat(8 + (i % 7) * 6),
    };
  if (type === "canvas")
    return {
      path: prefix + ".canvas",
      text: JSON.stringify({
        nodes: [
          {
            id: "note",
            type: "text",
            text: title + " " + stamp,
            x: 1,
            y: 2,
            width: 300,
            height: 150,
          },
        ],
        edges: [],
      }),
    };
  const side = { small: 72, medium: 224, large: 640 }[type];
  return { path: prefix + ".png", bytes: png(side, i, rev) };
}
export function size(value) {
  return value.bytes?.length ?? Buffer.byteLength(value.text);
}

// Same schedule for both storage engines, independent of batching or timing.
export function dailyEdits(files, writers, partition, year) {
  const blocks = files / 20 / writers;
  let state = 12345 + partition + year * 17;
  const pick = (n) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return Math.floor((state / 4294967296) * n);
  };
  return () =>
    Array.from({ length: 20 }, (_, j) => {
      const group = j < 8 ? 0 : pick(blocks);
      const offset =
        j < 8 ? 0 : j === 19 ? 18 + pick(2) : j === 18 ? 17 : pick(17);
      return (group * writers + partition) * 20 + offset;
    });
}
