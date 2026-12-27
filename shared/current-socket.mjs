// One in-flight request per connection. A dropped reply closes the session,
// so it can never be interpreted as the next response after reconnect.
import { check, stamp, maxUpload, maxChanges } from "./current-wire.mjs";
import { validId } from "./wire.mjs";
import { acceptAdded } from "./paired-enrollment.mjs";
import { socketUrl } from "./pairing.mjs";

// The server closes with this code when the owner removed the device.
export const removedCode = 4003;
export class RemovedDevice extends Error {}
// Bytes per second. A transfer slower than this is taken for a dead link.
export const slowest = 64 * 1024;
const patience = (bytes) => 30000 + (bytes / slowest) * 1000;

function encodeWrite({ packet, bodies }) {
  const parts = [];
  for (const item of [packet, ...bodies]) {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(item.length);
    parts.push(size, item);
  }
  return Buffer.concat(parts);
}
function decodeWrite(bytes) {
  const parts = [];
  check(bytes.length <= maxUpload + 32768 + (maxChanges + 1) * 4);
  for (let offset = 0; offset < bytes.length;) {
    check(offset + 4 <= bytes.length && parts.length <= maxChanges);
    const length = bytes.readUInt32BE(offset);
    offset += 4;
    check(length && offset + length <= bytes.length);
    parts.push(bytes.subarray(offset, offset + length));
    offset += length;
  }
  check(parts.length > 0);
  return { packet: parts[0], bodies: parts.slice(1) };
}

export function encodePairedWrite(write) {
  check(
    write.head instanceof Uint8Array &&
      write.head.length > 0 &&
      write.head.length <= 32768,
  );
  const length = Buffer.alloc(4);
  length.writeUInt32BE(write.head.length);
  return Buffer.concat([length, write.head, encodeWrite(write)]);
}
export function decodePairedWrite(bytes) {
  check(bytes.length >= 4);
  const size = bytes.readUInt32BE(0);
  check(size > 0 && size <= 32768 && bytes.length > size + 4);
  return {
    head: bytes.subarray(4, 4 + size),
    ...decodeWrite(bytes.subarray(4 + size)),
  };
}

export function pairedEndpoint(c) {
  check(c.server && c.relay === socketUrl(c.server), "Wrong server address");
  const url = new URL(c.relay);
  check(
    url.protocol === "wss:" ||
      (url.protocol === "ws:" && url.hostname === "127.0.0.1"),
    "Use an https:// address. Only a server on this computer works without it.",
  );
  return c.relay;
}

/**
 * @param {AbortSignal} [signal] Gives up on a connection still being opened.
 * @param {(from: string, box: string) => void} [live]
 */
export async function connectPaired(c, changed, disconnected, signal, live) {
  check(validId(c.activation?.token));
  const { close, request, type } = await requestChannel(
    new WebSocket(pairedEndpoint(c) + "/current"),
    c,
    changed,
    disconnected,
    signal,
    live,
  );
  return {
    close,
    type,
    // With a sequence, a newer server sends only what changed since then.
    /** @param {string} challenge @param {string} [knownRoot] @param {number} [since] */
    async snapshot(challenge, knownRoot, since) {
      const { snapshot, unchanged, proof, added } = await request({
        challenge,
        knownRoot,
        since,
      });
      if (added) acceptAdded(c, added);
      return { snapshot, unchanged, proof: Buffer.from(proof, "base64") };
    },
    // An older server does not announce the size, so allow for a large file.
    read: (items) => request({ items, sized: true }, 5 * 60000),
    release: (lease) => request({ release: lease }),
    publish: async (write) =>
      (await request(encodePairedWrite(write))).sequence,
  };
}

/**
 * @param {AbortSignal} [signal]
 * @param {(from: string, box: string) => void} [live]
 */
export async function requestChannel(
  socket,
  c,
  changed,
  disconnected,
  signal,
  live,
) {
  socket.binaryType = "arraybuffer";
  let pending,
    typing = false,
    ended = false,
    ready = false;
  /** @param {{code?: number}} [event] */
  function close(event) {
    if (ended) return;
    ended = true;
    socket.close();
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(
        event?.code === removedCode
          ? new RemovedDevice("This device was removed")
          : Error("Snapshot connection closed"),
      );
      pending = undefined;
    }
    if (ready) disconnected();
  }
  socket.onclose = socket.onerror = close;
  const cancel = () => ready || close();
  signal?.addEventListener("abort", cancel, { once: true });
  /** @param {{data:string | ArrayBuffer}} message */
  socket.onmessage = ({ data }) => {
    try {
      const reply =
        typeof data === "string" ? JSON.parse(data) : Buffer.from(data);
      if (ready && reply?.changed === true) {
        changed();
        return;
      }
      if (ready && live && typeof reply?.live === "string") {
        try {
          live(reply.from, reply.live);
        } catch {
          // A keystroke that cannot be read never interrupts file sync.
        }
        return;
      }
      check(pending);
      clearTimeout(pending.timer);
      // A large answer follows. Its size says how long it may take.
      if (Number.isSafeInteger(reply?.size) && reply.size >= 0) {
        pending.timer = setTimeout(close, patience(reply.size));
        return;
      }
      pending.resolve(reply);
      pending = undefined;
    } catch {
      close();
    }
  };
  function request(data, wait = patience(data?.length ?? 0)) {
    check(!ended && !pending, "Snapshot connection unavailable");
    return new Promise((resolve, reject) => {
      pending = { resolve, reject, timer: setTimeout(close, wait) };
      if (data !== undefined) {
        try {
          socket.send(Buffer.isBuffer(data) ? data : JSON.stringify(data));
        } catch {
          close();
        }
      }
    });
  }
  try {
    const { nonce } = await request();
    check(validId(nonce));
    const result = await request(stamp(c, "paired-connect", [nonce]));
    check(result.ready === true);
    check(!ended);
    ready = true;
    // Older servers close the connection on messages they do not know.
    typing = !!live && result.live === true;
    if (typing) socket.send(JSON.stringify({ live: true }));
  } catch (error) {
    close();
    throw error;
  }
  /** @param {string} box */
  function type(box) {
    if (ended || !typing || socket.bufferedAmount > 4 * 1024 * 1024)
      return false;
    socket.send(JSON.stringify({ live: box }));
    return true;
  }
  return { close, request, type };
}
