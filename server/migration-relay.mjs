// Explicit host configuration selects the route. A copy-only session cannot
// be upgraded into a writer by any request from the client.
import { checkReceipt } from "./check-rehearsal.mjs";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { WebSocketServer } from "ws";
import { Worker } from "node:worker_threads";
import {
  beginMigration,
  planMigration,
  checkRehearsal,
  resumeMigration,
} from "./migration.mjs";
import { id } from "../shared/wire.mjs";
import {
  check,
  inspect,
  maxUpload,
  count,
  commitment,
} from "../shared/current-wire.mjs";
import {
  migrationRoster,
  unanimous,
  verifySeal,
  verifySource,
} from "../shared/migration-wire.mjs";
import { encodeWrite, decodeWrite } from "../shared/current-socket.mjs";

const encode = (bytes) => Buffer.from(bytes).toString("base64");
const decode = (text) => Buffer.from(text, "base64");
export async function migrationRelay(
  dir,
  owner,
  { activate = false, paired = false } = {},
) {
  check(!paired || activate === true);
  return operator(dir, owner, activate, false, paired);
}
export async function rehearsalHandler(dir, owner) {
  // An interruption on a phone must not require a server restart. Never
  // carry signatures or an open database into the next attempt. Bound disk
  // consumption if an authenticated device keeps abandoning copies.
  const start = () => operator(dir, owner, false, true);
  let session = await start(),
    resetting,
    closed = false,
    retries = 2;
  return {
    get phase() {
      return session.phase === "aborted" && retries ? "waiting" : session.phase;
    },
    changed: () => session.changed(),
    async upgrade(req, socket, head) {
      try {
        if (session.phase === "aborted" && retries && !resetting && !closed) {
          retries--;
          resetting = session
            .close()
            .then(start)
            .then((next) => {
              session = next;
            })
            .finally(() => {
              resetting = undefined;
            });
        }
        if (resetting) await resetting;
        if (closed || socket.destroyed) return socket.destroy();
        session.upgrade(req, socket, head);
      } catch {
        socket.destroy();
      }
    },
    async close() {
      closed = true;
      await resetting?.catch(() => {});
      await session.close();
    },
  };
}

// A new, separate session. The prior rehearsal only gates access, and
// fresh approvals and votes from every active device are still required.
export async function transitionHandler(dir, owner, token, onActivated) {
  checkReceipt(dir, owner, token, { allowNewEdits: true });
  return operator(dir, owner, true, false, true, token, onActivated);
}

async function operator(
  dir,
  owner,
  activate,
  shadow,
  paired = false,
  receipt,
  onActivated,
) {
  const attached = shadow || !!receipt;
  check(!shadow || !activate);
  let plan = planMigration(dir, owner);
  if (shadow) plan.rehearsal = true;
  const roster = migrationRoster(plan);
  const peers = new Map(),
    approvals = new Map(),
    ready = new Map();
  const required = Object.keys(roster.keys).length;
  let state = "waiting",
    migration;
  const server = new WebSocketServer({
    ...(attached
      ? { noServer: true }
      : { host: "127.0.0.1", port: 0, path: "/migration" }),
    maxPayload: maxUpload + 65536,
    perMessageDeflate: false,
  });
  let worker, timer;
  function abort() {
    if (["active", "rehearsed", "aborted"].includes(state)) return;
    state = "aborted";
    clearTimeout(timer);
    if (worker) void worker.terminate();
    // A failed cleanup on the disposable copy must never break a beta
    // append, a roster update or an already-issued beta acknowledgement.
    if (shadow) {
      try {
        migration?.abort();
      } catch {
        // Only the copy can stay frozen. No client can activate it.
      }
    } else migration?.abort();
  }
  function startTimer() {
    timer = setTimeout(abort, 10 * 60 * 1000);
    timer.unref();
  }
  if (!attached) startTimer();
  function startCopy() {
    state = "copying";
    worker = new Worker(new URL("./rehearsal-worker.mjs", import.meta.url), {
      workerData: { dir, plan, proofs: [...approvals.values()] },
    });
    worker.on("message", (copy) => {
      if (state !== "copying") return;
      try {
        checkRehearsal(dir, plan);
        migration = resumeMigration(copy);
        state = "staging";
      } catch {
        abort();
      }
    });
    worker.on("error", abort);
    worker.on("exit", () => {
      worker = undefined;
      if (state === "copying") abort();
    });
  }
  function finish() {
    check(
      peers.size === required &&
        [...peers.values()].every((s) => s.readyState === 1),
      "A device disconnected",
    );
    if (shadow) checkRehearsal(dir, plan);
    const votes = [...ready.values()];
    if (activate === true) {
      migration.activate(votes, { paired });
      state = "active";
      onActivated?.();
    } else {
      const { snapshot, profiles, seal } = migration.transfer.download();
      const source = verifySource(plan, [...approvals.values()]);
      const target = verifySeal(
        plan,
        source,
        commitment(snapshot),
        profiles,
        seal,
      );
      unanimous(roster, "migration-rehearsal", votes, target);
      migration.abort();
      if (shadow)
        writeFileSync(
          join(migration.folder, "rehearsed.json"),
          JSON.stringify({
            plan,
            approvals: [...approvals.values()].map(encode),
            ready: votes.map(encode),
          }),
          { mode: 0o600, flag: "wx", flush: true },
        );
      state = "rehearsed";
    }
    clearTimeout(timer);
  }
  server.on("connection", (socket) => {
    const nonce = id();
    let device;
    const limit = setTimeout(() => socket.terminate(), 10000);
    socket.on("close", () => {
      clearTimeout(limit);
      if (peers.get(device) === socket) {
        peers.delete(device);
        if (approvals.has(device)) abort();
      }
    });
    socket.on("error", () => socket.terminate());
    function handle(bytes, binary) {
      if (!device) {
        check(binary);
        const auth = inspect(roster, "migration-connect", bytes);
        check(
          state === "waiting" &&
            JSON.stringify(auth.data) === JSON.stringify([nonce]) &&
            !peers.has(auth.device),
        );
        if (receipt && !timer) {
          checkReceipt(dir, owner, receipt, { allowNewEdits: true });
          plan.head = planMigration(dir, owner).head;
          checkRehearsal(dir, { ...plan, rehearsal: true });
          startTimer();
        }
        if (shadow && !timer) {
          // The relay may have been enabled long before the first device
          // connected. Refresh the feed position, keeping the pinned roster.
          plan.head = planMigration(dir, owner).head;
          checkRehearsal(dir, plan);
          startTimer();
        }
        device = auth.device;
        clearTimeout(limit);
        peers.set(device, socket);
        return { ready: true };
      }
      if (binary) {
        check(state === "staging" && device === owner);
        const sequence = migration.transfer.stage(decodeWrite(bytes));
        check(sequence);
        return { sequence };
      }
      const msg = JSON.parse(bytes.toString());
      switch (msg.op) {
        case "plan":
          check(state === "waiting");
          return paired ? { ...plan, paired: true, receipt } : plan;
        case "approve": {
          const proof = decode(msg.proof);
          check(
            state === "waiting" &&
              !approvals.has(device) &&
              inspect(roster, "migration-source", proof).device === device,
          );
          approvals.set(device, proof);
          if (approvals.size === required) {
            if (shadow) startCopy();
            else {
              migration = beginMigration(dir, plan, [...approvals.values()]);
              state = "staging";
            }
          }
          return { ok: true };
        }
        case "status":
          return {
            phase: state,
            approved: approvals.size,
            verified: ready.size,
            required,
          };
        case "rehearsal-receipt":
          check(state === "rehearsed" && shadow);
          return [...ready.values()].map(encode);
        case "proofs":
          check(state === "staging" || state === "sealed");
          return [...approvals.values()].map(encode);
        case "seal":
          check(state === "staging" && device === owner);
          migration.transfer.seal(decode(msg.profiles), decode(msg.seal));
          state = "sealed";
          return { ok: true };
        case "download": {
          check(state === "sealed");
          const { snapshot, profiles, seal } = migration.transfer.download();
          return { snapshot, profiles: encode(profiles), seal: encode(seal) };
        }
        case "batch":
          check(state === "sealed" && count(msg.seq) && msg.seq > 0);
          return encodeWrite(migration.transfer.batch(msg.seq));
        case "ready": {
          const proof = decode(msg.proof);
          check(
            state === "sealed" &&
              !ready.has(device) &&
              inspect(
                roster,
                activate === true ? "migration-ready" : "migration-rehearsal",
                proof,
              ).device === device,
          );
          ready.set(device, proof);
          if (ready.size === required) finish();
          return { ok: true };
        }
        case "certificate": {
          check(state === "active");
          const { root, profiles, seal, ready } =
            migration.transfer.certificate();
          return {
            root,
            profiles: encode(profiles),
            seal: encode(seal),
            ready: ready.map(encode),
          };
        }
        default:
          throw Error("Unknown request");
      }
    }
    socket.on("message", (bytes, binary) => {
      try {
        const reply = handle(bytes, binary);
        socket.send(Buffer.isBuffer(reply) ? reply : JSON.stringify(reply));
      } catch {
        socket.close(1008);
      }
    });
    socket.send(JSON.stringify({ nonce }));
  });
  if (!attached) await once(server, "listening");
  return {
    port: attached ? undefined : server.address().port,
    upgrade: attached
      ? (req, socket, head) => {
          if (state !== "waiting" || server.clients.size >= 64)
            return socket.destroy();
          server.handleUpgrade(req, socket, head, (ws) =>
            server.emit("connection", ws, req),
          );
        }
      : undefined,
    changed: () => {
      if ((receipt || shadow) && timer) abort();
    },
    get phase() {
      return state;
    },
    async close() {
      clearTimeout(timer);
      abort();
      if (worker) await worker.terminate();
      for (const socket of server.clients) socket.terminate();
      await new Promise((resolve) => server.close(resolve));
      migration?.close();
    },
  };
}
