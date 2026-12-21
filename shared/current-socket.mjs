// One in-flight request per connection. A dropped reply closes the session,
// so it can never be interpreted as the next response after reconnect.
import { check, stamp, maxUpload, maxChanges } from "./current-wire.mjs";
import { validId } from "./wire.mjs";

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

export async function authenticateCurrent(socket, c, changed, disconnected) {
  const { close, request } = await requestChannel(
    socket,
    c,
    "connect",
    changed,
    disconnected,
  );
  return {
    close,
    /** @param {string} challenge @param {string} [knownRoot] */
    async snapshot(challenge, knownRoot) {
      const { snapshot, unchanged, proof } = await request({
        challenge,
        knownRoot,
      });
      return { snapshot, unchanged, proof: Buffer.from(proof, "base64") };
    },
    read: (items) => request({ items }),
    release: (lease) => request({ release: lease }),
    async publish(write) {
      return (await request(encodeWrite(write))).sequence;
    },
  };
}
