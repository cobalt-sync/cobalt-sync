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
import { decodeWrite, decodePairedWrite } from "../shared/current-socket.mjs";
import { packPage } from "../shared/current-pack.mjs";
import { migrationRoster } from "../shared/migration-wire.mjs";

export async function pairedHandler(migration) {
  const db = migration.openActive();
  try {
    // Refuse to serve an offline lab import or an incomplete cutover.
    const { root } = migration.transfer.certificate();
    const probe = db.pairedSnapshot(root, 60000);
    if (probe.snapshot) db.release(probe.snapshot.lease);
    const roster = migrationRoster(migration.plan);
    for (const m of db.enrollments()) roster.keys[m.device] = m.key;
    const handler = await currentRelay(
      roster,
      {
        enrollments: db.enrollments,
        decision: (token) => {
          check(token === migration.plan.token, "Wrong activation");
          return migration.transfer
            .certificate()
            .ready.map((p) => p.toString("base64"));
        },
        snapshot: (_challenge, knownRoot) =>
          db.pairedSnapshot(knownRoot, 60000),
        read: (items) => packPage(db.read, items),
        release: db.release,
        publish: db.publish,
      },
      0,
      "127.0.0.1",
      true,
    );
    return {
      upgrade: handler.upgrade,
      enroll(auth, member) {
        migration.checkRecovery(auth);
        check(
          !migration.plan.members.some(
            (x) => x.device === member.device || x.key === member.key,
          ),
          "Existing or retired device",
        );
        const { ready } = migration.transfer.certificate();
        const saved = db.enroll(member);
        roster.keys[saved.device] = saved.key;
        return {
          epoch: migration.plan.epoch,
          paired: {
            plan: migration.plan,
            ready: ready.map((p) => p.toString("base64")),
            added: db.enrollments(),
          },
        };
      },
      async close() {
        try {
          await handler.close();
        } finally {
          db.close();
        }
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
export async function currentRelay(
  roster,
  remote,
  port = 0,
  host = "127.0.0.1",
  paired = false,
) {
  check(isIPv4(host) && privateHost(host), "Expected a private test address");
  const server = new WebSocketServer({
    ...(paired ? { noServer: true } : { host, port, path: "/current" }),
    maxPayload: maxUpload + (paired ? 66000 : 65536),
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
          const auth = inspect(
            roster,
            paired ? "paired-connect" : "connect",
            bytes,
          );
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
          const write = paired ? decodePairedWrite(bytes) : decodeWrite(bytes);
          check(publication(roster, write.packet).device === device);
          const sequence = remote.publish(write);
          send({ sequence });
          if (sequence) notify(socket);
          return;
        }
        check(bytes.length <= 32768);
        const query = JSON.parse(bytes.toString());
        if (paired && validId(query.decision)) {
          check(!lease);
          send({ ready: remote.decision(query.decision) });
        } else if (validId(query.challenge)) {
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
  if (!paired) await once(server, "listening");
  return {
    port: paired ? undefined : server.address().port,
    upgrade(req, socket, head) {
      if (!paired || req.url !== "/v1/current" || server.clients.size >= 64)
        return socket.destroy();
      server.handleUpgrade(req, socket, head, (ws) =>
        server.emit("connection", ws, req),
      );
    },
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
