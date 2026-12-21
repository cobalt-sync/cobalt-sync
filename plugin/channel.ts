import { SyncLimitError } from "../shared/files.mjs";
import type { Presence } from "./editor";
import type { Member } from "./devices";
import type { Store } from "./io";
import { advanceEpoch, createRotation } from "../shared/rotation.mjs";
import { FeedGuard } from "../shared/feed.mjs";
import { open, seal } from "../shared/box.mjs";
import { signature, proof, validId } from "../shared/wire.mjs";

export type Person = { name: string; tone: "jade" | "iris" };
export type Config = {
  space: string;
  device: string;
  people: Record<string, Person>;
  privateKey: string;
  keys: Record<string, string>;
  port?: number;
  // Full WebSocket URL. Phones reach the server over the network; the desktop
  // lab defaults to loopback on `port`.
  relay?: string;
  // HTTPS address for joining and the dashboard. Absent in lab vaults.
  server?: string;
  secret: string;
  ownerRoot?: string;
  epoch?: number;
  history?: string;
  root: string;
  note: string;
  seed: string;
};
type Frame = {
  epoch?: number;
  device: string;
  id: string;
  kind: string;
  sig: string;
  box: string;
  space: string;
};
type Change =
  | { type: "files" | "piece" | "profile" }
  | { type: "text"; note: string; update: string };
type Hooks = {
  change: (payload: Change, frame: Frame) => void;
  presence: (payload: Presence, device: string) => void;
  state: () => void;
  saveEpoch?: (config: Config) => void;
  members?: (list: unknown[], request?: string) => void;
  // First time each connection step completes, for the startup report.
  mark?: (step: string) => void;
  // Whether local history already holds this frame.
  known?: (id: string) => boolean;
};
export type DeviceRequest = {
  id: string;
  label: string;
  key: string;
  until: number;
};
export type Reply = {
  unprotected?: boolean;
  protected?: boolean;
  verified?: boolean;
  reveal?: boolean;
  directRecovery?: boolean;
  retryable?: boolean;
  signIn?: string[];
  recovery?: string[];
  request?: DeviceRequest;
  scan?: { device: string; key: string; mac: string };
  ok: boolean;
  error?: string;
  token?: string;
};

type Incoming =
  | {
      type: "challenge";
      nonce: string;
      keyNames?: boolean;
      recoveryPasskeyNames?: boolean;
      ownerCheck?: boolean;
    }
  | {
      type: "members";
      rehearsal?: boolean;
      transition?: string;
      members: Member[];
      request?: string;
      rotations?: unknown[];
      pending?: unknown;
    }
  | (Reply & { type: "reply"; ref: number })
  | { type: "presence"; frame: Frame }
  | { type: "event"; seq: number; frame: Frame }
  | { type: "receipt"; seq: number; id: string }
  | { type: "head" | "end"; seq: number };

function readChange(c: Config, frame: Frame): Change {
  const p: unknown = open(c, frame);
  if (p && typeof p === "object" && "type" in p) {
    if (p.type === "files" || p.type === "piece" || p.type === "profile")
      return p as Change;
    if (
      __COBALT_FIXTURES__ &&
      p.type === "text" &&
      "note" in p &&
      p.note === c.note &&
      "update" in p &&
      typeof p.update === "string"
    )
      return p as Change;
  }
  throw Error("Invalid change");
}

function readPresence(c: Config, frame: Frame): Presence {
  const p: unknown = open(c, frame);
  if (
    !p ||
    typeof p !== "object" ||
    !("at" in p) ||
    !Number.isFinite(p.at) ||
    !("here" in p) ||
    typeof p.here !== "boolean" ||
    ("file" in p && typeof p.file !== "string")
  )
    throw Error("Invalid presence");
  return p as Presence;
}

function message(data: unknown): Incoming {
  if (typeof data !== "string") throw Error("Expected a text message");
  const m: unknown = JSON.parse(data);
  if (
    !m ||
    typeof m !== "object" ||
    !("type" in m) ||
    typeof m.type !== "string"
  )
    throw Error("Invalid message");
  if (m.type === "members" && (!("members" in m) || !Array.isArray(m.members)))
    throw Error("Invalid device list");
  // Each branch verifies its own proof, sequence and payload before applying it.
  return m as Incoming;
}

// A local ciphertext outbox survives loss of the process between send and receipt.
// A returning device resumes at its saved feed checkpoint when local history
// holds at least that many frames. Otherwise it replays from zero.
// Never infer deletes from a missing file.
export class Channel {
  private socket?: WebSocket;
  private reconnect?: number;
  private flushing = false;
  // Only frames already durable in local storage may leave the device.
  private durable = new Set<string>();
  private filenames = new Map<string, string>();
  private serial = 0;
  private sent = new Set<string>();
  private pulling = false;
  private cursor = 0;
  private guard: FeedGuard;
  private target = 0;
  private attempt = 0;
  private disposed = false;
  private started = false;
  private checking = 0;
  private lastCheck = 0;
  private lastResponse = 0;
  private ref = 0;
  private replies = new Map<number, (r: Reply) => void>();
  supportsKeyNames = false;
  supportsRecoveryPasskeyNames = false;
  supportsOwnerCheck = false;
  rotating = false;
  // Milliseconds for the server to answer the most recent check.
  roundTrip?: number;
  online = false;
  paused = false;
  error = "";
  get remaining() {
    return Math.max(0, this.target - this.cursor);
  }
  get pending() {
    return this.filenames.size;
  }
  rehearsal = false;
  transition?: string;
  get confirmedFeed() {
    if (
      !this.current ||
      this.paused ||
      this.disposed ||
      this.guard.cursor !== this.guard.size ||
      this.cursor !== this.guard.cursor ||
      this.guard.hash !== this.guard.expected
    )
      return;
    return { size: this.guard.size, hash: this.guard.hash };
  }
  get caughtUp() {
    return (
      this.online &&
      !this.rotating &&
      !this.pulling &&
      this.cursor === this.target &&
      !this.error
    );
  }
  get current() {
    return (
      this.online &&
      !this.rotating &&
      !this.pulling &&
      this.cursor === this.target &&
      !this.pending &&
      !this.error
    );
  }
  private c: Config;
  private store: Store;
  private hooks: Hooks;
  // `have` is the number of frames already in local history.
  constructor(c: Config, store: Store, hooks: Hooks, have = 0) {
    this.c = c;
    this.store = store;
    this.hooks = hooks;
    this.guard = new FeedGuard(c, store, true);
    if (have < this.guard.size) this.guard.restart();
    this.cursor = this.guard.cursor;
  }
  // The app returned to the foreground. A socket the system dropped while
  // the app was suspended may still look open, so ask now and allow the
  // server a short time to answer before reconnecting.
  wake() {
    if (!this.started || this.disposed || this.paused || this.error) return;
    if (!this.socket) {
      this.attempt = 0;
      return this.connect();
    }
    // A socket that is still connecting keeps its full time to answer.
    if (!this.online) return;
    const now = Date.now();
    this.lastResponse = Math.min(this.lastResponse, now - 14000 + 2500);
    this.lastCheck = now;
    this.checking = now;
    this.send({ type: "check" });
  }
  private async queued(path: string, id: string) {
    const raw = this.store.fetch
      ? await this.store.fetch(path)
      : this.store.read(path);
    const frame = JSON.parse(raw) as Frame;
    if (
      frame.device !== this.c.device ||
      frame.id !== id ||
      frame.kind !== "change"
    )
      throw Error("Unexpected local entry");
    return frame;
  }
  async restoreOutbox(known: ReadonlySet<string>) {
    for (const file of this.store.list("outbox")) {
      const match = /^(\d{12})-([0-9a-f]{48})\.json$/.exec(file);
      if (!match) continue;
      this.serial = Math.max(this.serial, Number(match[1]));
      const id = match[2],
        path = "outbox/" + file;
      // Only a crash between the queue write and history write needs replay.
      // Otherwise authenticate the queued bytes just before sending them.
      if (!known.has(id)) {
        const frame = await this.queued(path, id);
        this.hooks.change(readChange(this.c, frame), frame);
        await this.store.checkpoint?.();
      }
      this.filenames.set(id, path);
      this.durable.add(id);
    }
  }
  enqueue(payload: unknown) {
    if (this.error) throw Error(this.error);
    const f = seal(this.c, "change", payload) as Frame;
    const dest =
      "outbox/" +
      String(++this.serial).padStart(12, "0") +
      "-" +
      f.id +
      ".json";
    const saved = this.store.writeCold
      ? this.store.writeCold(dest, JSON.stringify(f))
      : this.store.write(dest, JSON.stringify(f));
    this.filenames.set(f.id, dest);
    saved.then(
      () => {
        this.durable.add(f.id);
        this.flush();
        this.hooks.state();
      },
      () => this.stop("Unable to save the local queue"),
    );
    this.flush();
    this.hooks.state();
    return f;
  }
  /** Ask the server to manage the vault: invite, revoke, remove, dashboard. */
  request(
    message: Record<string, unknown>,
    duringLogin = false,
  ): Promise<Reply> {
    if ((!this.online && !duringLogin) || this.socket?.readyState !== 1)
      return Promise.resolve({
        ok: false,
        error: "Connect to the server first",
        retryable: true,
      });
    const ref = ++this.ref;
    return new Promise((resolve) => {
      const timer = window.setTimeout(() => {
        this.replies.delete(ref);
        resolve({
          ok: false,
          retryable: true,
          error: "The server did not answer",
        });
      }, 10000);
      this.replies.set(ref, (r) => {
        window.clearTimeout(timer);
        resolve(r);
      });
      this.send({ ...message, ref });
    });
  }
  presence(data: unknown) {
    if (
      this.online &&
      !this.rotating &&
      !this.error &&
      this.socket?.readyState === 1 &&
      this.socket.bufferedAmount < 65536
    )
      this.send({ type: "push", frame: seal(this.c, "presence", data) });
  }
  private send(data: unknown) {
    if (this.socket?.readyState === 1) this.socket.send(JSON.stringify(data));
  }
  private flush() {
    if (this.flushing || !this.caughtUp || !this.pending) return;
    this.flushing = true;
    void this.drain()
      .catch(() =>
        this.stop("Couldn’t read a queued change. Check local storage."),
      )
      .finally(() => {
        this.flushing = false;
        // A reconnect, receipt or completed write may have raced the read.
        if (this.caughtUp && this.sent.size < 4) {
          for (const key of this.filenames.keys()) {
            if (this.sent.has(key)) continue;
            if (this.durable.has(key)) this.flush();
            break;
          }
        }
      });
  }
  private async drain() {
    const ws = this.socket;
    for (const [key, path] of this.filenames) {
      if (this.sent.size >= 4 || !this.durable.has(key)) break;
      if (this.sent.has(key)) continue;
      let frame;
      try {
        frame = await this.queued(path, key);
      } catch (error) {
        if (!this.filenames.has(key)) continue;
        throw error;
      }
      if (ws !== this.socket || !this.caughtUp) return;
      if (!this.filenames.has(key)) continue;
      // Verify disk bytes before forwarding, including after key rotation.
      const payload = readChange(this.c, frame);
      const outgoing =
        (frame.epoch ?? 0) === (this.c.epoch ?? 0)
          ? frame
          : seal(this.c, "change", payload, frame.id);
      this.send({ type: "push", frame: outgoing });
      this.sent.add(key);
    }
  }
  private catchUp() {
    if (this.cursor < this.target && !this.pulling) {
      this.pulling = true;
      this.send({ type: "pull", after: this.cursor });
    }
    this.flush();
  }
  heartbeat() {
    if (!this.socket) return;
    const now = Date.now();
    if (now - this.lastResponse > 14000) {
      this.disconnect();
      this.hooks.state();
      this.connect();
    } else if (this.online && now - this.lastCheck >= 4000) {
      this.lastCheck = now;
      this.checking = now;
      this.send({ type: "check" });
    }
  }
  connect() {
    if (this.disposed || this.paused || this.error || this.socket) return;
    this.started = true;
    window.clearTimeout(this.reconnect);
    const ws = (this.socket = new WebSocket(
      __COBALT_FIXTURES__ && !this.c.relay
        ? "ws://127.0.0.1:" + this.c.port + "/v1"
        : this.c.relay!,
    ));
    this.lastResponse = Date.now();
    this.hooks.mark?.("Started server connection");
    ws.onopen = () => this.hooks.mark?.("Server connection open");
    let challenged = false;
    ws.onmessage = (e) => {
      if (ws !== this.socket || this.paused || this.disposed) return;
      try {
        const m = message(e.data);
        this.lastResponse = Date.now();
        if (!challenged) {
          if (m.type !== "challenge" || !validId(m.nonce)) throw Error();
          challenged = true;
          this.supportsKeyNames = m.keyNames === true;
          this.supportsRecoveryPasskeyNames = m.recoveryPasskeyNames === true;
          this.supportsOwnerCheck = m.ownerCheck === true;
          this.send({
            type: "login",
            space: this.c.space,
            device: this.c.device,
            sig: signature(
              this.c.privateKey,
              proof(this.c.space, m.nonce, this.c.device),
            ),
          });
          return;
        }
        if (m.type === "members") {
          if (!this.hooks.members) throw Error();
          const next = advanceEpoch(
            this.c,
            m.rotations ?? [],
            m.members,
          ) as Config;
          this.rotating = Boolean(m.pending);
          if (next !== this.c) {
            if (!this.hooks.saveEpoch) throw Error();
            this.hooks.saveEpoch(next);
            Object.assign(this.c, next);
          }
          this.rehearsal = m.rehearsal === true;
          this.transition = validId(m.transition) ? m.transition : undefined;
          this.hooks.members(m.members, m.request);
          if (
            m.pending &&
            m.members.some(
              (member) =>
                member.device === this.c.device &&
                member.role === "owner" &&
                !member.removed,
            )
          ) {
            const rotation = createRotation(this.c, m.members, m.pending);
            // A login roster arrives before head. The socket is authenticated
            // already and the rotation must not wait for uploads to resume.
            void this.request({ type: "rotate", rotation }, true).then(
              (reply) => {
                if (!reply.ok && this.rotating && ws === this.socket)
                  this.stop(reply.error ?? "Reconnect to update the vault key");
              },
            );
          }
          this.flush();
          this.hooks.state();
          return;
        }
        if (m.type === "reply") {
          const done = this.replies.get(m.ref);
          if (!done) throw Error();
          this.replies.delete(m.ref);
          done({
            ok: m.ok === true,
            protected: m.protected,
            unprotected: m.unprotected === true,
            verified: m.verified === true,
            reveal: m.reveal === true,
            scan: m.scan,
            request: m.request,
            signIn: m.signIn,
            recovery: m.recovery,
            directRecovery: m.directRecovery === true,
            error: typeof m.error === "string" ? m.error : undefined,
            token: typeof m.token === "string" ? m.token : undefined,
          });
          return;
        }
        if (m.type === "presence") {
          if ((m.frame.epoch ?? 0) !== (this.c.epoch ?? 0)) return;
          if (m.frame.kind !== "presence") throw Error();
          this.hooks.presence(readPresence(this.c, m.frame), m.frame.device);
          return;
        }
        if (!("seq" in m) || !Number.isSafeInteger(m.seq) || m.seq < 0)
          throw Error();
        if (m.type === "head") {
          if (this.checking) {
            this.roundTrip = Date.now() - this.checking;
            this.checking = 0;
          }
          if (!this.guard.allows(m.seq) || m.seq < this.target)
            return this.stop("Server history moved backwards");
          this.online = true;
          this.attempt = 0;
        } else if (m.type === "event") {
          if (
            !this.pulling ||
            m.seq !== this.cursor + 1 ||
            m.frame.kind !== "change"
          )
            throw Error();
          const payload = readChange(this.c, m.frame);
          if (!this.guard.advance(m.frame))
            return this.stop("Server history changed · sync held");
          this.hooks.change(payload, m.frame);
          ++this.cursor;
          // Keep unconfirmed changes until they return on the ordered, authenticated feed.
          if (
            m.frame.device === this.c.device &&
            this.filenames.has(m.frame.id)
          ) {
            const filename = this.filenames.get(m.frame.id)!;
            this.filenames.delete(m.frame.id);
            void this.store.remove(filename);
            this.sent.delete(m.frame.id);
            this.durable.delete(m.frame.id);
          }
          return;
        } else if (m.type === "end") {
          if (!this.pulling || m.seq < this.cursor) throw Error();
          this.guard.commit();
          this.hooks.mark?.("First server page received");
          this.target = Math.max(this.target, m.seq);
          // One server page at a time, even on slow phone storage.
          void this.store.settled().then(() => {
            if (ws !== this.socket) return;
            this.pulling = false;
            this.catchUp();
            this.hooks.state();
          });
          return;
        } else if (m.type !== "receipt" || !this.sent.has(m.id)) throw Error();
        // The server holds this queued change at or before the resume point,
        // so the feed will not return it. Replay from zero to confirm it.
        if (m.type === "receipt" && m.seq <= this.cursor) {
          // Usually it already arrived, and only its outbox copy outlived
          // the app. Then nothing needs replaying.
          if (this.hooks.known?.(m.id)) {
            const filename = this.filenames.get(m.id);
            this.filenames.delete(m.id);
            if (filename) void this.store.remove(filename);
            this.sent.delete(m.id);
            this.durable.delete(m.id);
            return;
          }
          this.guard.restart();
          this.cursor = 0;
          this.disconnect();
          this.hooks.state();
          return this.connect();
        }
        this.target = Math.max(this.target, m.seq);
        this.catchUp();
        this.hooks.state();
      } catch (error) {
        this.stop(
          error instanceof SyncLimitError
            ? error.message
            : "Could not verify or apply a change",
        );
      }
    };
    ws.onclose = (e) => {
      if (ws !== this.socket) return;
      this.socket = undefined;
      this.online = false;
      this.sent.clear();
      this.pulling = false;
      if (e.code === 1008) this.error = "The server refused this device.";
      if (e.code === 4003)
        this.error = "This device was removed from the vault";
      for (const done of this.replies.values())
        done({ ok: false, retryable: true, error: "Disconnected" });
      this.replies.clear();
      if (!this.disposed && !this.paused && !this.error)
        this.reconnect = window.setTimeout(
          () => this.connect(),
          Math.min(8000, 350 * 2 ** this.attempt++) + Math.random() * 200,
        );
      this.hooks.state();
    };
  }
  pause(value: boolean) {
    this.paused = value;
    if (value) this.disconnect();
    else this.connect();
    this.hooks.state();
  }
  private disconnect() {
    window.clearTimeout(this.reconnect);
    const ws = this.socket;
    this.socket = undefined;
    this.online = false;
    this.sent.clear();
    this.pulling = false;
    ws?.close();
  }
  stop(reason: string) {
    if (this.error) return;
    this.error = reason;
    this.disconnect();
    this.hooks.state();
  }
  dispose() {
    this.disposed = true;
    this.disconnect();
  }
}
