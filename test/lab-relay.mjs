// Loopback by default. Only the standalone phone test binds a private LAN IP.
// The caller supplies a synthetic enrollment peer that approves its own
// independently verified view.
import { isIPv4 } from "node:net";
import { privateHost } from "../shared/pairing.mjs";
import { once } from "node:events";
import { WebSocketServer } from "ws";
import { id, validId } from "../shared/wire.mjs";
import {
  check,
  inspect,
  isHash,
  maxUpload,
  publication,
} from "../shared/current-wire.mjs";
import { decodeWrite } from "../shared/current-socket.mjs";
import { packPage } from "../shared/current-pack.mjs";
export async function currentRelay(
  roster,
  remote,
  port = 0,
  host = "127.0.0.1",
) {
  check(isIPv4(host) && privateHost(host), "Expected a private test address");
  const server = new WebSocketServer({
    host,
    port,
    path: "/current",
    maxPayload: maxUpload + 65536,
    perMessageDeflate: false,
  });
  const online = new Set();
  function notify(except) {
    for (const peer of online)
      if (peer !== except && peer.readyState === 1)
        peer.send(JSON.stringify({ changed: true }));
  }
  server.on("connection", (socket) => {
    const nonce = id();
    let device, lease, allowed;
    const send = (reply) => socket.send(JSON.stringify(reply));
    const timer = setTimeout(() => socket.terminate(), 10000);
    const release = () => {
      if (lease) remote.release(lease);
      lease = allowed = undefined;
    };
    socket.on("close", () => {
      clearTimeout(timer);
      online.delete(socket);
      release();
    });
    socket.on("error", () => socket.terminate());
    socket.on("message", (bytes, binary) => {
      try {
        if (!device) {
          check(binary);
          const auth = inspect(roster, "connect", bytes);
          check(
            Array.isArray(auth.data) &&
              auth.data.length === 1 &&
              auth.data[0] === nonce,
          );
          device = auth.device;
          clearTimeout(timer);
          online.add(socket);
          send({ ready: true });
          return;
        }
        if (binary) {
          check(!lease);
          const write = decodeWrite(bytes);
          check(publication(roster, write.packet).device === device);
          const sequence = remote.publish(write);
          send({ sequence });
          if (sequence) notify(socket);
          return;
        }
        check(bytes.length <= 32768);
        const query = JSON.parse(bytes.toString());
        if (validId(query.challenge)) {
          check(!lease);
          check(query.knownRoot === undefined || isHash(query.knownRoot));
          const { snapshot, proof, unchanged } = remote.snapshot(
            query.challenge,
            query.knownRoot,
          );
          if (unchanged) {
            send({ unchanged: true, proof: proof.toString("base64") });
            return;
          }
          lease = snapshot.lease;
          allowed = new Set();
          for (const [batch, , body] of snapshot.rows) {
            allowed.add("batch/" + batch);
            allowed.add("body/" + body);
          }
          send({
            snapshot,
            proof: proof.toString("base64"),
            added: remote.enrollments?.(),
          });
        } else if (Array.isArray(query.items)) {
          check(
            lease &&
              query.items.every(([kind, key]) => allowed.has(kind + "/" + key)),
          );
          socket.send(remote.read(query.items));
        } else {
          check(lease && query.release === lease);
          release();
          send({ released: true });
        }
      } catch {
        socket.close(1008);
      }
    });
    send({ nonce });
  });
  await once(server, "listening");
  return {
    port: server.address().port,
    notify,
    disconnect() {
      for (const s of online) s.terminate();
    },
    async close() {
      for (const socket of server.clients) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
