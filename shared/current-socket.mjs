// One in-flight request per connection. A dropped reply closes the session,
// so it can never be interpreted as the next response after reconnect.
import { check, stamp, maxUpload, maxChanges } from "./current-wire.mjs";
import { validId } from "./wire.mjs";
import { acceptAdded } from "./paired-enrollment.mjs";
import { socketUrl } from "./pairing.mjs";

export function encodeWrite({ packet, bodies }) {
  const parts = [];
  for (const item of [packet, ...bodies]) {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(item.length);
    parts.push(size, item);
  }
  return Buffer.concat(parts);
}
export function decodeWrite(bytes) {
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
  check(c.server && c.relay === socketUrl(c.server), "Use the paired server");
  const url = new URL(c.relay);
  check(
    url.protocol === "wss:" ||
      (url.protocol === "ws:" && url.hostname === "127.0.0.1"),
    "Paired snapshots require HTTPS",
  );
  return c.relay;
}

export function connectPaired(c, changed, disconnected) {
  check(validId(c.activation?.token));
  const socket = new WebSocket(pairedEndpoint(c) + "/current");
  return authenticateCurrent(socket, c, changed, disconnected, true);
}

export async function recoverDecision(c, token) {
  check(validId(token));
  const socket = new WebSocket(pairedEndpoint(c) + "/current");
  const { request, close } = await requestChannel(
    socket,
    c,
    "paired-connect",
    () => {},
    () => {},
  );
  try {
    const { ready } = await request({ decision: token });
    check(
      Array.isArray(ready) &&
        ready.length > 0 &&
        ready.length <= Object.keys(c.keys).length,
    );
    return ready.map((text) => Buffer.from(text, "base64"));
  } finally {
    close();
  }
}

export async function connectCurrent(c, changed, disconnected) {
  // This lab adapter deliberately has no path to a configured live server.
  check(Number.isInteger(c.port) && c.port >= 1 && c.port <= 65535);
  const socket = new WebSocket("ws://127.0.0.1:" + c.port + "/current");
  return authenticateCurrent(socket, c, changed, disconnected);
}

// The isolated device harness can also supply its own local Wi-Fi socket.
export async function requestChannel(socket, c, role, changed, disconnected) {
  socket.binaryType = "arraybuffer";
  let pending,
    ended = false,
    ready = false;
  function close() {
    if (ended) return;
    ended = true;
    socket.close();
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(Error("Snapshot connection closed"));
      pending = undefined;
    }
    if (ready) disconnected();
  }
  socket.onclose = socket.onerror = close;
  /** @param {{data:string | ArrayBuffer}} message */
  socket.onmessage = ({ data }) => {
    try {
      const reply =
        typeof data === "string" ? JSON.parse(data) : Buffer.from(data);
      if (ready && reply?.changed === true) {
        changed();
        return;
      }
      check(pending);
      clearTimeout(pending.timer);
      pending.resolve(reply);
      pending = undefined;
    } catch {
      close();
    }
  };
  function request(data) {
    check(!ended && !pending, "Snapshot connection unavailable");
    return new Promise((resolve, reject) => {
      pending = { resolve, reject, timer: setTimeout(close, 30000) };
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
    const result = await request(stamp(c, role, [nonce]));
    check(result.ready === true);
    ready = true;
  } catch (error) {
    close();
    throw error;
  }
  return { close, request };
}

export async function authenticateCurrent(
  socket,
  c,
  changed,
  disconnected,
  paired = false,
) {
  const { close, request } = await requestChannel(
    socket,
    c,
    paired ? "paired-connect" : "connect",
    changed,
    disconnected,
  );
  return {
    close,
    /** @param {string} challenge @param {string} [knownRoot] */
    async snapshot(challenge, knownRoot) {
      const { snapshot, unchanged, proof, added } = await request({
        challenge,
        knownRoot,
      });
      if (paired && added) acceptAdded(c, added);
      return { snapshot, unchanged, proof: Buffer.from(proof, "base64") };
    },
    read: (items) => request({ items }),
    release: (lease) => request({ release: lease }),
    async publish(write) {
      return (
        await request(paired ? encodePairedWrite(write) : encodeWrite(write))
      ).sequence;
    },
  };
}
