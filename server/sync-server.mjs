import { sha256Hex } from "../shared/crypto.mjs";
import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { openStorage } from "./storage/index.mjs";
import { openVault } from "./core/vault.mjs";
import { Session, removedCode } from "./core/session.mjs";
import { api } from "./core/api.mjs";
import { validId, maxFrame } from "../shared/wire.mjs";

// Node host: HTTP and WebSockets around the portable core in ./core/.
// Pass `storage`, or `dir` to open (and own) one. Pass `roster` for the
// fixed lab roster; without it, devices join with setup and invite links.
export async function startSyncServer({
  roster,
  storage,
  dir,
  port = 0,
  host = "127.0.0.1",
  publicUrl,
  trustProxy = false,
  tailscaleSetup,
  rehearsal,
  transition,
  onActivated,
  log = console,
}) {
  if (
    roster &&
    (!validId(roster.space) || !Object.keys(roster.keys).every(validId))
  )
    throw Error("Invalid roster");
  if (tailscaleSetup && (!trustProxy || !publicUrl?.startsWith("https://")))
    throw Error("Tailscale setup needs an HTTPS proxy");
  const deployed = !!onActivated && publicUrl?.startsWith("https://");
  if (
    transition &&
    ((!deployed && host !== "127.0.0.1") ||
      storage ||
      !dir ||
      roster ||
      rehearsal ||
      (!deployed && (publicUrl || trustProxy)))
  )
    throw Error("A transition requires a dedicated local or HTTPS server");
  const owned = !storage;
  storage ??= await openStorage({ dir });
  const vault = await openVault({
    records: storage.records,
    roster,
    guided: !!tailscaleSetup,
  });
  let shadow;
  if (transition) {
    try {
      const { transitionHandler } = await import("./migration-relay.mjs");
      shadow = await transitionHandler(
        dir,
        transition.owner,
        transition.token,
        onActivated,
      );
    } catch (e) {
      await storage.close();
      throw e;
    }
  }
  if (rehearsal) {
    try {
      const { rehearsalHandler } = await import("./migration-relay.mjs");
      shadow = await rehearsalHandler(rehearsal.dir, rehearsal.owner);
    } catch {
      log.error(
        "Could not start the isolated rehearsal. Check the owner, storage and recovery setup. Beta sync remains enabled.",
      );
    }
  }
  let damaged = storage.health.missing > 0;
  const sessions = new Set();
  const hub = {
    rehearsal: () => !!rehearsal && shadow?.phase === "waiting",
    transition: () =>
      shadow?.phase === "waiting" ? transition?.token : undefined,
    broadcast(message, except) {
      if (message.type === "head") shadow?.changed();
      const text = JSON.stringify(message);
      for (const s of sessions)
        if (s.device && vault.key(s.device) && s !== except) s.raw(text);
    },
    damaged() {
      damaged = true;
    },
  };
  // Roster changes reach every device; removed devices are disconnected.
  vault.onChange(() => {
    shadow?.changed();
    hub.broadcast(vault.membership());
    for (const s of sessions)
      if (s.device && !vault.key(s.device)) s.close(removedCode);
  });
  const handle = api({
    vault,
    storage,
    publicUrl,
    guided: !!tailscaleSetup,
    healthy: () => !damaged,
    log,
  });

  const http = createServer(async (req, res) => {
    if (transition && shadow.phase === "active")
      return res.writeHead(503).end();
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 65_536) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const url = new URL(
        req.url,
        "http://" + (req.headers.host || "localhost"),
      );
      const request = new Request(url, {
        method: req.method,
        headers: Object.entries(req.headers).flatMap(([k, v]) =>
          Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]],
        ),
        body: ["GET", "HEAD"].includes(req.method)
          ? undefined
          : Buffer.concat(chunks),
      });
      // Only trust the forwarded address when told a proxy is in front, and
      // only its last entry: the one our proxy added, not what a client sent.
      const forwarded =
        trustProxy &&
        String(req.headers["x-forwarded-for"] ?? "")
          .split(",")
          .pop()
          .trim();
      // Serve replaces identity headers. Only trust the configured transport
      // peer, never an address supplied in X-Forwarded-For.
      const peer = req.socket.remoteAddress?.replace(/^::ffff:/, "");
      const login = req.headers["tailscale-user-login"]?.trim().toLowerCase();
      const setupOwner = Boolean(
        tailscaleSetup &&
        peer === tailscaleSetup.proxyIP &&
        req.headers.host === new URL(publicUrl).host &&
        req.headers["x-forwarded-proto"] === "https" &&
        login &&
        !login.includes(",") &&
        sha256Hex(login) === tailscaleSetup.ownerHash,
      );
      const response = await handle(
        request,
        forwarded || req.socket.remoteAddress || "",
        setupOwner,
      );
      const headers = {};
      response.headers.forEach((v, k) => (headers[k] = v));
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      if (!res.headersSent) res.writeHead(400);
      res.end();
    }
  });
  const ws = new WebSocketServer({
    ...(shadow ? { noServer: true } : { server: http }),
    path: "/v1",
    maxPayload: maxFrame,
    perMessageDeflate: false,
  });
  // Obsidian desktop, iOS (Capacitor) and Android. Both routes also require
  // a device signature. The default server only listens on /v1.
  const apps = [
    "app://obsidian.md",
    "capacitor://localhost",
    "http://localhost",
  ];
  if (shadow)
    http.on("upgrade", (req, socket, head) => {
      const origin = req.headers.origin;
      if (origin && !apps.includes(origin)) return socket.destroy();
      if (transition && shadow.phase === "active") return socket.destroy();
      if (req.url === (transition ? "/v1/activate" : "/v1/rehearsal"))
        return shadow.upgrade(req, socket, head);
      if (!ws.shouldHandle(req)) return socket.destroy();
      ws.handleUpgrade(req, socket, head, (client) =>
        ws.emit("connection", client, req),
      );
    });
  ws.on("connection", (socket, req) => {
    const origin = req.headers.origin;
    if ((origin && !apps.includes(origin)) || ws.clients.size > 64)
      return socket.close(1008);
    const session = new Session({
      vault,
      storage,
      hub,
      log,
      send: (text) => {
        if (socket.bufferedAmount > 32 * 1024 * 1024) return socket.terminate();
        if (socket.readyState === 1) socket.send(text);
      },
      close: (code) => socket.close(code),
    });
    sessions.add(session);
    const deadline = setTimeout(() => socket.terminate(), 5000);
    socket.on("error", () => socket.terminate());
    socket.on("close", () => {
      clearTimeout(deadline);
      sessions.delete(session);
    });
    // Storage is async, but each socket's messages must be handled in order:
    // a pull after a push must see that push.
    let queue = Promise.resolve();
    socket.on("message", (raw, binary) => {
      if (binary) return socket.close(1008);
      queue = queue.then(async () => {
        if (socket.readyState !== 1) return;
        if (transition && shadow.phase === "active") return socket.close(1008);
        await session.handle(raw.toString());
        if (session.device) clearTimeout(deadline);
      });
    });
    session.start();
  });
  await new Promise((resolve, reject) =>
    http.once("error", reject).listen(port, host, resolve),
  );
  return {
    port: http.address().port,
    ...(transition ? { backupSource: storage } : {}),
    vault,
    close: async () => {
      for (const s of ws.clients) s.terminate();
      ws.close();
      await shadow?.close();
      await new Promise((resolve) => http.close(resolve));
      if (owned) await storage.close();
    },
  };
}
