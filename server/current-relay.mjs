import { dashboardAccess } from "./snapshot-access.mjs";
import { snapshotDevices } from "./snapshot-devices.mjs";
import { WebSocketServer } from "ws";
import { id, validId } from "../shared/wire.mjs";
import {
  check,
  count,
  inspect,
  isHash,
  maxUpload,
  publication,
} from "../shared/current-wire.mjs";
import { decodePairedWrite } from "../shared/current-socket.mjs";
import { packPage } from "../shared/current-pack.mjs";
import { vaultRoster } from "../shared/activation-identity.mjs";

const maxLive = 1024 * 1024;

export async function pairedHandler(vault) {
  const db = vault.openActive();
  try {
    const roster = vaultRoster(vault.plan);
    for (const m of db.enrollments()) roster.keys[m.device] = m.key;
    function enroll(member) {
      check(
        !vault.plan.members.some(
          (x) => x.device === member.device || x.key === member.key,
        ),
        "Existing or retired device",
      );
      const { ready } = vault;
      const saved = db.enroll(member);
      roster.keys[saved.device] = saved.key;
      return {
        epoch: vault.plan.epoch,
        paired: {
          plan: vault.plan,
          ready: ready.map((p) => p.toString("base64")),
          added: db.enrollments(),
        },
      };
    }
    const access = dashboardAccess(
      db,
      () => [
        ...vault.plan.members.filter((m) => !m.removed),
        ...db.enrollments(),
      ],
      () => {
        devices.invalidate();
        handler.disconnect((device) => !access.allowed(device));
      },
    );
    const devices = snapshotDevices(
      vault.plan,
      db.enrollments,
      enroll,
      Date.now,
      access,
    );
    const handler = await currentRelay(roster, {
      devices,
      access,
      enrollments: db.enrollments,
      snapshot: (knownRoot, since) =>
        db.pairedSnapshot(knownRoot, 60000, since),
      base: (version) => db.read("body", version),
      read: (items) => packPage(db.read, items),
      release: db.release,
      publish: db.publish,
    });
    return {
      upgrade: handler.upgrade,
      receivePair: devices.receive,
      dashboard: access.dashboard,
      recover({ auth, member, origin, wait }) {
        vault.checkRecovery(auth);
        if (access.protected()) {
          if (!wait)
            return {
              pending: access.issue(
                member.device,
                "recover",
                origin,
                member.key,
              ),
            };
          if (
            !access.approved(wait, member.device, "recover", true, member.key)
          )
            return { pending: { waiting: true } };
        }
        return enroll(member);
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
function currentRelay(roster, remote) {
  const server = new WebSocketServer({
    noServer: true,
    maxPayload: maxUpload + 66000,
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
    let device, lease, allowed, controls;
    const send = (reply) => socket.send(JSON.stringify(reply));
    const timer = setTimeout(() => socket.terminate(), 10000);
    const release = () => {
      if (lease) remote.release(lease);
      lease = allowed = undefined;
    };
    socket.on("close", () => {
      clearTimeout(timer);
      online.delete(socket);
      controls?.close();
      release();
    });
    socket.on("error", () => socket.terminate());
    socket.on("message", (bytes, binary) => {
      try {
        if (!device) {
          check(binary);
          const auth = inspect(roster, "paired-connect", bytes);
          check(
            Array.isArray(auth.data) &&
              auth.data.length === 1 &&
              auth.data[0] === nonce,
          );
          check(remote.access.allowed(auth.device));
          socket.cobaltDevice = device = auth.device;
          clearTimeout(timer);
          online.add(socket);
          send({ ready: true, history: true, live: true });
          return;
        }
        check(remote.access.allowed(device));
        if (binary) {
          check(!lease);
          const write = decodePairedWrite(bytes);
          check(publication(roster, write.packet).device === device);
          const sequence = remote.publish(write);
          send({ sequence });
          if (sequence) notify(socket);
          return;
        }
        // Keystrokes pass through sealed and are never stored.
        if (bytes.length > 10 && bytes.toString("utf8", 0, 9) === '{"live":"') {
          check(socket.cobaltLive && bytes.length <= maxLive);
          const { live } = JSON.parse(bytes.toString());
          const packet = JSON.stringify({ live, from: device });
          for (const peer of online)
            if (
              peer !== socket &&
              peer.cobaltLive &&
              peer.readyState === 1 &&
              peer.bufferedAmount < 4 * maxLive
            )
              peer.send(packet);
          return;
        }
        check(bytes.length <= 32768);
        const query = JSON.parse(bytes.toString());
        if (query.live === true) {
          socket.cobaltLive = true;
        } else if (query.devices) {
          check(!lease);
          controls ??= remote.devices.open(device);
          send(controls.request(query));
        } else if (query.base) {
          check(isHash(query.base));
          const body = remote.base(query.base);
          if (body) socket.send(body);
          else send({ missing: true });
        } else if (validId(query.challenge)) {
          check(!lease);
          check(query.knownRoot === undefined || isHash(query.knownRoot));
          check(query.since === undefined || count(query.since));
          const { snapshot, proof, unchanged } = remote.snapshot(
            query.knownRoot,
            query.since,
          );
          if (unchanged) {
            send({
              unchanged: true,
              proof: proof.toString("base64"),
              added: remote.enrollments(),
            });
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
  return {
    upgrade(req, socket, head) {
      if (req.url !== "/v1/current" || server.clients.size >= 64)
        return socket.destroy();
      server.handleUpgrade(req, socket, head, (ws) =>
        server.emit("connection", ws, req),
      );
    },
    notify,
    disconnect(shouldClose = () => true) {
      for (const s of online) if (shouldClose(s.cobaltDevice)) s.terminate();
    },
    async close() {
      for (const socket of server.clients) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}
