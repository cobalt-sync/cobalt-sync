// One control connection for test barriers. The listener accepts one named
// Tailscale peer (or loopback). Subsequent sockets forward to the disposable
// server on localhost. No remote commands, paths or personal settings.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { connect, createServer, isIPv4 } from "node:net";
import { createInterface } from "node:readline";
import { startSyncServer } from "../server/sync-server.mjs";
import { validId } from "../shared/wire.mjs";
import {
  encapsulate,
  decapsulate,
  validPublicKey,
  sha256Hex,
} from "../shared/crypto.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setup } from "../scripts/fixtures.mjs";

const local = "127.0.0.1";
const timeout = 180_000;

function addresses(peer) {
  if (!peer) return [local, local];
  const tail = (ip) =>
    isIPv4(ip) && /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);
  assert(tail(peer), "Use the other computer's Tailscale IPv4 address");
  const info = JSON.parse(
    execFileSync(
      process.env.COBALT_SYNC_TAILSCALE || "tailscale",
      ["status", "--json"],
      {
        encoding: "utf8",
        windowsHide: true,
      },
    ),
  );
  const own = info.Self.TailscaleIPs.find(tail);
  assert(own && info.BackendState === "Running", "Connect to Tailscale");
  assert(
    Object.values(info.Peer).some(
      (p) => p.Online && p.TailscaleIPs.includes(peer),
    ),
    "The named computer must be online in this tailnet",
  );
  return [own, peer];
}

async function run(actor, socket, side, endpoint, rounds, serve) {
  socket.setTimeout(timeout, () => socket.destroy());
  socket.on("error", () => socket.destroy());
  const lines = createInterface({ input: socket, crlfDelay: Infinity });
  const messages = lines[Symbol.asyncIterator]();
  const exchange = async (stage, data = {}) => {
    socket.write(JSON.stringify({ stage, data }) + "\n");
    const next = await messages.next();
    assert(!next.done, "Peer disconnected or timed out during " + stage);
    const other = JSON.parse(next.value);
    assert(other.stage === stage, "Peer out of step during " + stage);
    return other.data;
  };
  try {
    const lab = setup(1);
    const [device] = lab.prepare(1, { fixtures: true });
    const cfg = JSON.parse(readFileSync(device.config, "utf8"));
    const build = sha256Hex(readFileSync(".lab/plugin/main.js"));
    const other = await exchange("hello", {
      id: cfg.device,
      key: cfg.keys[cfg.device],
      space: cfg.space,
      build,
      rounds,
    });
    assert(
      other.build === build && other.rounds === rounds,
      "Match the fixture build and round count",
    );
    assert(
      validId(other.space) &&
        validId(other.id) &&
        other.id !== cfg.device &&
        validPublicKey(other.key),
    );
    cfg.keys[other.id] = other.key;
    cfg.people[other.id] = { name: "Peer", tone: "jade" };
    // Both devices generate their own identity. Only public keys and a
    // synthetic KEM ciphertext cross the coordination socket.
    if (side === "A") {
      const box = encapsulate(other.key);
      cfg.secret = Buffer.from(box.shared).toString("base64");
      cfg.relay = await serve({
        dir: lab.serverDir,
        roster: { space: cfg.space, keys: cfg.keys },
      });
      await exchange("ready", box.cipherText.toString("base64"));
    } else {
      cfg.space = other.space;
      cfg.relay = "ws://" + endpoint + "/v1";
      const box = await exchange("ready");
      cfg.secret = Buffer.from(
        decapsulate(cfg.privateKey, Buffer.from(box, "base64")),
      ).toString("base64");
    }
    for (const file of [
      device.config,
      join(device.root, ".obsidian/plugins/cobalt-sync/device.json"),
    ])
      writeFileSync(file, JSON.stringify(cfg), { flag: "w" });
    console.log(
      side,
      process.platform,
      process.version,
      "fixture",
      build.slice(0, 12),
    );
    await actor({ device, side, exchange, rounds });
  } finally {
    lines.close();
    socket.end();
  }
}

export async function paired(actor, args) {
  const [mode = "local", peer, port] = args;
  const rounds = Number(process.env.COBALT_SYNC_ROUNDS ?? 3);
  assert(Number.isInteger(rounds) && rounds >= 1 && rounds <= 30);
  assert(
    (mode === "local" && args.length <= 1) ||
      (mode === "host" && args.length === 2 && peer) ||
      (mode === "join" &&
        args.length === 3 &&
        peer &&
        /^\d+$/.test(port) &&
        +port >= 1024 &&
        +port <= 65535),
    "Use local, host <peer-ip>, or join <host-ip> <port>",
  );
  const [own, remote] = addresses(peer);
  const guest = async (number) => {
    const socket = connect({ host: remote, port: number, localAddress: own });
    await once(socket, "connect");
    return run(actor, socket, "B", remote + ":" + number, rounds);
  };
  if (mode === "join") return guest(+port);
  let server, control;
  const sockets = new Set();
  const listener = createServer((socket) => {
    if (socket.remoteAddress !== remote) return socket.destroy();
    socket.on("error", () => socket.destroy());
    if (!control) {
      control = socket;
      listener.emit("peer", socket);
      return;
    }
    if (!server || sockets.size >= 4) return socket.destroy();
    const upstream = connect(server.port, local);
    sockets.add(socket);
    socket.on("close", () => {
      sockets.delete(socket);
      upstream.destroy();
    });
    upstream.on("error", () => socket.destroy());
    upstream.on("close", () => socket.destroy());
    socket.pipe(upstream).pipe(socket);
  });
  try {
    listener.listen(0, own);
    await once(listener, "listening");
    const incoming = once(listener, "peer", {
      signal: AbortSignal.timeout(timeout),
    });
    const number = listener.address().port;
    if (mode === "host")
      console.log("On the peer run: npm run test:pair -- join", own, number);
    const host = incoming.then(([socket]) =>
      run(actor, socket, "A", null, rounds, async (options) => {
        server = await startSyncServer(options);
        return "ws://" + local + ":" + server.port + "/v1";
      }),
    );
    const jobs = [host];
    if (mode === "local") jobs.push(guest(number));
    const results = await Promise.allSettled(jobs);
    for (const r of results) if (r.status === "rejected") throw r.reason;
  } finally {
    listener.close();
    control?.destroy();
    for (const s of sockets) s.destroy();
    await server?.close();
  }
}
