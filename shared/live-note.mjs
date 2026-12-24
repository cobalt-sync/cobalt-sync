// Keystrokes for notes open on two devices at once. Nothing here is stored on
// the server and nothing here publishes a file. The snapshot engine still saves
// every note. It asks relate() and hold() so that text which arrived live is
// never mistaken for a second edit of the same words.
import * as Y from "yjs";
import { decrypt, encrypt, hkdf, randomBytes } from "./crypto.mjs";
import { check, json } from "./current-wire.mjs";
import { digest } from "./files.mjs";

export const liveLimit = 200_000;
export const livePacket = 700_000;
const present = 50_000;
const authorGrace = 15_000;
const textHash = (text) => digest(Buffer.from(text));
const covers = (a, b) => Object.keys(b).every((k) => (a[k] ?? 0) >= b[k]);

// Every device already holds the vault key. The relay sees the sender only.
export function liveBox(c) {
  const key = hkdf(
    Buffer.from(c.secret, "base64"),
    Buffer.from(c.space),
    Buffer.from("cobalt/live/1"),
    32,
  );
  const aad = (device) =>
    json(["cobalt/live/1", c.space, c.epoch ?? 0, device]);
  return {
    seal(message) {
      const iv = randomBytes(12);
      const sealed = encrypt(key, iv, aad(c.device), json(message));
      return Buffer.concat([iv, sealed]).toString("base64");
    },
    open(from, box) {
      const bytes = Buffer.from(box, "base64");
      check(typeof from === "string" && bytes.length >= 28);
      const plain = decrypt(
        key,
        bytes.subarray(0, 12),
        aad(from),
        bytes.subarray(12),
      );
      return JSON.parse(Buffer.from(plain).toString());
    },
  };
}

// Two devices that start from the same text build the same document, so
// neither has to send it and both may begin typing at the same moment.
class Room {
  seen = {};
  texts = new Map();
  marks = new Map();
  known = undefined;
  published = undefined;
  heard = 0;
  waiting = [];
  constructor(id, update) {
    this.id = id;
    this.doc = new Y.Doc();
    Y.applyUpdate(this.doc, update);
    this.body = this.doc.getText("body");
    this.me = String(this.doc.clientID);
  }
  static from(text) {
    const seed = new Y.Doc();
    seed.clientID = 1;
    seed.getText("body").insert(0, text);
    const room = new Room(textHash(text), Y.encodeStateAsUpdate(seed));
    room.note();
    return room;
  }
  note() {
    this.text = this.body.toString();
    this.digest = textHash(this.text);
    this.remember(this.digest, { ...this.seen });
  }
  remember(name, seen, map = this.texts) {
    map.delete(name);
    map.set(name, seen);
    if (map.size > 2000) map.delete(map.keys().next().value);
  }
  vector(name) {
    return this.marks.get(name) ?? this.texts.get(name);
  }
  // No edit made on this device is missing from the server's version.
  remoteOnly(name) {
    const seen = this.texts.get(name);
    return (
      !!seen &&
      !!this.known &&
      (seen[this.me] ?? 0) === (this.known[this.me] ?? 0)
    );
  }
}

/**
 * @typedef {{ text(): string, composing(): boolean,
 *   apply(from: number, to: number, insert: string): void }} LiveEditor
 */
export class LiveNotes {
  rooms = new Map();
  peers = new Map();
  synchronized = new Map();
  held = new Set();
  asked = new Map();
  writes = new Map();
  open = new Set();
  slots = new Map();
  /**
   * @param {{ device: string, send(message: object): boolean,
   *   editor(path: string): LiveEditor | undefined,
   *   recheck(path: string): void,
   *   remember(saved: Record<string, string[]>): void,
   *   remembered?: Record<string, string[]>, now?: () => number }} host
   */
  constructor(host) {
    this.host = host;
    this.now = host.now ?? Date.now;
    this.remembered = new Map(
      Object.entries(host.remembered ?? {}).map(([k, v]) => [k, new Set(v)]),
    );
  }

  // Presence
  shared(path) {
    const now = this.now();
    return [...(this.peers.get(path)?.values() ?? [])].some(
      (at) => now - at < present,
    );
  }
  /** @param {string} path @param {{digest: string, slot: string}} [row] */
  opened(path, row) {
    this.open.add(path);
    this.identify(path, row);
    if (row && this.slots.get(path) === row.slot) this.base(path, row.digest);
    this.fits(path);
    this.join(path);
  }
  // A name can be reused by another note. Only the file's own identity ties
  // two devices together, and a file without one is not shared yet.
  identify(path, row) {
    const slot = row?.slot;
    const taken = this.taken(path, slot);
    if (slot && !taken && this.slots.get(path) === slot) return;
    this.rooms.delete(path);
    this.peers.delete(path);
    this.asked.delete(path);
    if (slot && !taken) this.slots.set(path, slot);
    else this.slots.delete(path);
  }
  // Renamed here, but the server does not know it yet.
  taken(path, slot) {
    return [...this.slots].some(([p, s]) => s === slot && p !== path);
  }
  // A room left from earlier must not bring back text removed since.
  fits(path) {
    const room = this.rooms.get(path);
    if (room && room.text !== this.host.editor(path)?.text())
      this.rooms.delete(path);
    return this.rooms.get(path);
  }
  post(path, message) {
    const s = this.slots.get(path);
    return !!s && this.host.send({ ...message, p: path, s });
  }
  closed(path) {
    if (!this.open.delete(path)) return;
    this.post(path, { t: "bye" });
    this.inbox = this.inbox?.filter((m) => m.p !== path);
  }
  // After a lost connection each side may have typed on without the other.
  connected() {
    this.peers.clear();
    this.asked.clear();
    for (const path of this.open) {
      this.join(path);
      this.state(path);
    }
  }
  join(path) {
    const text = this.host.editor(path)?.text();
    if (text === undefined || text.length > liveLimit) return;
    const now = this.now();
    if (now - (this.asked.get(path) ?? -Infinity) < 300) return;
    this.asked.set(path, now);
    this.post(path, {
      ...this.progress(path, "join"),
      d: textHash(text),
    });
  }
  // Which edits are already here, so a lost message is noticed and repaired.
  progress(path, t) {
    const room = this.rooms.get(path);
    return { t, g: room?.id, seen: room?.seen };
  }
  state(path, digest) {
    const room = this.fits(path);
    if (!room) return;
    const update = Buffer.from(Y.encodeStateAsUpdate(room.doc));
    if (update.length > livePacket / 2) return;
    this.post(path, {
      t: "state",
      g: room.id,
      u: update.toString("base64"),
      seen: room.seen,
      pub: room.published,
      ...(digest ? { d: digest, from: room.texts.get(digest) } : {}),
    });
  }
  tick() {
    for (const path of this.open) {
      const now = this.now();
      if (this.shared(path) && now - (this.beat ?? 0) >= 20_000)
        this.post(path, this.progress(path, "here"));
      this.drain(path);
    }
    if (this.now() - (this.beat ?? 0) >= 20_000) this.beat = this.now();
    for (const path of this.held)
      if (this.now() - (this.rooms.get(path)?.heard ?? 0) >= authorGrace) {
        this.held.delete(path);
        this.host.recheck(path);
      }
    // Closed notes are kept for a while: their last save may still be syncing.
    for (const [path, room] of this.rooms)
      if (!this.open.has(path) && this.rooms.size > 20) {
        this.rooms.delete(path);
        room.doc.destroy();
      }
  }

  // Edits
  start(path, room) {
    const last = this.synchronized.get(path);
    room.known = last && room.vector(last);
    this.rooms.set(path, room);
    return room;
  }
  /** @param {{from: number, to: number, insert: string}[]} changes */
  local(path, before, changes, after) {
    let room = this.rooms.get(path);
    if (room && room.text !== before) {
      this.rooms.delete(path);
      room = undefined;
    }
    if (after.length > liveLimit) return void this.rooms.delete(path);
    // Typing alone costs nothing.
    if (!room) {
      if (!this.shared(path) || !this.slots.has(path)) return;
      room = this.start(path, Room.from(before));
    }
    const state = Y.encodeStateVector(room.doc);
    room.doc.transact(() => {
      for (const { from, to, insert } of changes) {
        if (to > from) room.body.delete(from, to - from);
        if (insert) room.body.insert(from, insert);
      }
    });
    const n = (room.seen[room.me] = (room.seen[room.me] ?? 0) + 1);
    room.note();
    if (room.text !== after) return void this.rooms.delete(path);
    const u = Buffer.from(Y.encodeStateAsUpdate(room.doc, state));
    if (this.shared(path) && u.length < livePacket / 2)
      this.post(path, {
        t: "edit",
        g: room.id,
        by: room.me,
        n,
        u: u.toString("base64"),
      });
  }
  // The engine installed another version in this editor. Every device that
  // receives that version does the same, so nobody may announce it as typing.
  external(path) {
    this.rooms.delete(path);
    const last = this.writes.get(path);
    if (last) last.loading = false;
  }
  wrote(path, digest) {
    const editor = this.open.has(path) && this.host.editor(path);
    if (!editor) return;
    const loading = textHash(editor.text()) !== digest;
    this.writes.set(path, { loading, at: this.now() });
  }
  // Keystrokes wait while Obsidian loads a version from disk. Otherwise it
  // would combine both by itself and save the mixture as an edit made here.
  // They also never move text under an unfinished word from an input method.
  busy(path, editor) {
    return (
      editor.composing() ||
      (!!this.writes.get(path)?.loading && this.recentlyWritten(path))
    );
  }
  renamed(from, to) {
    if (from === to) return;
    const { rooms, peers, slots, synchronized, remembered } = this;
    const saved = remembered.has(from) || remembered.has(to);
    for (const map of [rooms, peers, slots, synchronized, remembered]) {
      if (map.has(from)) map.set(to, map.get(from));
      map.delete(from);
    }
    if (saved) this.persist();
    if (this.held.delete(from)) this.host.recheck(to);
  }
  recentlyWritten(path) {
    return this.now() - (this.writes.get(path)?.at ?? -Infinity) < 2000;
  }

  receive(from, message) {
    const { t, p: path } = message;
    if (from === this.host.device || typeof path !== "string") return;
    if (t === "mark") {
      // A note renamed there may still have its old name here.
      for (const [name, slot] of this.slots) {
        const room = slot === message.s && this.rooms.get(name);
        if (room && room.id === message.g)
          room.remember(message.d, message.seen, room.marks);
      }
      return;
    }
    if (!message.s || this.slots.get(path) !== message.s) return;
    const editor = this.open.has(path) ? this.host.editor(path) : undefined;
    if (!editor) return;
    if (t === "bye") return void this.peers.get(path)?.delete(from);
    if (!this.peers.has(path)) this.peers.set(path, new Map());
    this.peers.get(path).set(from, this.now());
    if (t === "join" || t === "here") {
      const room = this.rooms.get(path);
      const same = !!room && room.id === message.g;
      if (same && !covers(room.seen, message.seen)) this.join(path);
      if (t === "here") return;
      this.post(path, this.progress(path, "here"));
      if (same ? !covers(message.seen, room.seen) : room?.texts.has(message.d))
        this.state(path, message.d);
    } else if (t === "edit" || t === "state") {
      const room = this.rooms.get(path);
      if (this.busy(path, editor)) {
        this.inbox ??= [];
        if (this.inbox.length < 1000) this.inbox.push(message);
        return;
      }
      if (this.inbox?.length) this.drain(path);
      this.take(path, editor, room, message);
    }
  }
  drain(path) {
    const editor = this.inbox?.length ? this.host.editor(path) : undefined;
    if (!editor || this.busy(path, editor)) return;
    const mine = this.inbox.filter((m) => m.p === path);
    this.inbox = this.inbox.filter((m) => m.p !== path);
    for (const message of mine)
      this.take(path, editor, this.rooms.get(path), message);
  }
  take(path, editor, room, message) {
    const { t, g, u } = message;
    const shown = editor.text();
    if (shown.length > liveLimit) return;
    if (room && room.text !== shown) {
      this.rooms.delete(path);
      room = undefined;
    }
    if (room?.id !== g) {
      const here = room?.digest ?? textHash(shown);
      if (t === "edit") {
        if (here !== g || message.n !== 1) return this.join(path);
        room = this.start(path, Room.from(shown));
      } else {
        // Only a sender that has had exactly this text can continue it.
        if (!message.d) return;
        if (message.d !== here) return this.join(path);
        if (room && room.id < g) return;
        // Going back to an earlier text is an edit too. It is published first.
        if (here !== this.synchronized.get(path) && !this.borrowed(path, here))
          return;
        room = new Room(g, Buffer.from(u, "base64"));
        room.remember(here, { ...message.from });
        this.start(path, room);
      }
    }
    if (t === "edit") {
      const last = room.seen[message.by] ?? 0;
      if (message.n <= last) return;
      if (message.n !== last + 1) return this.join(path);
      Y.applyUpdate(room.doc, Buffer.from(u, "base64"));
      room.seen[message.by] = message.n;
    } else {
      Y.applyUpdate(room.doc, Buffer.from(u, "base64"));
      for (const [k, n] of Object.entries(message.seen))
        room.seen[k] = Math.max(room.seen[k] ?? 0, n);
      const { pub } = message;
      if (pub) room.remember(pub.d, pub.seen, room.marks);
      const last = this.synchronized.get(path);
      if (!room.known && last) room.known = room.vector(last);
    }
    room.heard = this.now();
    room.note();
    if (room.remoteOnly(room.digest)) this.keep(path, room.digest);
    show(editor, shown, room.text);
  }
  // Survives a restart: this text came from another device, so the version
  // that device publishes replaces it without a conflict copy.
  keep(path, digest) {
    if (!this.remembered.has(path)) this.remembered.set(path, new Set());
    const names = this.remembered.get(path);
    names.add(digest);
    if (names.size > 200) names.delete(names.values().next().value);
    this.persist();
  }
  persist() {
    this.host.remember(
      Object.fromEntries([...this.remembered].map(([k, v]) => [k, [...v]])),
    );
  }

  // The engine's questions, by content digest
  relate(path, local, incoming) {
    const room = this.rooms.get(path);
    const mine = room?.texts.get(local);
    const theirs = room?.vector(incoming);
    if (mine && theirs) {
      if (covers(mine, theirs)) return "local";
      if (covers(theirs, mine)) return "incoming";
      if (
        this.open.has(path) &&
        covers(room.seen, mine) &&
        covers(room.seen, theirs)
      )
        return "wait";
    }
    if (this.borrowed(path, local)) return "incoming";
  }
  // This text only ever came from other devices.
  borrowed(path, digest) {
    return !!(
      this.rooms.get(path)?.remoteOnly(digest) ||
      this.remembered.get(path)?.has(digest)
    );
  }
  // Leave publishing to the device where the text was typed.
  hold(path, digest) {
    const room = this.rooms.get(path);
    if (!room?.remoteOnly(digest) || this.now() - room.heard >= authorGrace)
      return false;
    this.held.add(path);
    return true;
  }
  publishing(path, digest) {
    const room = this.rooms.get(path);
    const seen = room?.texts.get(digest);
    if (!seen) return;
    room.published = { d: digest, seen };
    this.post(path, { t: "mark", g: room.id, d: digest, seen });
  }
  base(path, digest) {
    this.synchronized.set(path, digest);
    const room = this.rooms.get(path);
    const seen = room?.vector(digest);
    if (seen) room.known = seen;
    return room;
  }
  synced(path, digest, slot) {
    // Deleted elsewhere while edited here, a note returns as a new file.
    const moved = this.open.has(path) && this.slots.get(path) !== slot;
    if (slot && moved && !this.taken(path, slot))
      this.opened(path, { slot, digest });
    const room = this.base(path, digest);
    if (!room || room.digest === digest) this.held.delete(path);
    const stale = this.remembered.delete(path);
    if (room && room.digest !== digest && room.remoteOnly(room.digest))
      this.keep(path, room.digest);
    else if (stale) this.persist();
  }
}

function show(editor, before, next) {
  if (before === next) return;
  let start = 0,
    end = 0;
  const most = Math.min(before.length, next.length);
  while (start < most && before[start] === next[start]) start++;
  while (
    end < most - start &&
    before[before.length - end - 1] === next[next.length - end - 1]
  )
    end++;
  editor.apply(
    start,
    before.length - end,
    next.slice(start, next.length - end),
  );
}
