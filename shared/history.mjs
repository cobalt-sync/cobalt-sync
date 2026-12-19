import * as Y from "yjs";
import { open, seal, unseal } from "./box.mjs";
import { validPhoto, newerProfile } from "./profile.mjs";
import { validId } from "./wire.mjs";
import {
  supported,
  digest,
  fold,
  maxBytes,
  fileSize,
  SyncLimitError,
} from "./files.mjs";

import {
  initialNote,
  applyChange,
  joinNotes,
  plain,
  noteLimit,
} from "./notes.mjs";

export function parents(row) {
  return [row.body, ...(row.others ?? [])];
}
export const bodyKey = (row) => parents(row).join(",");
export const nameKey = (row) => [row.name, ...(row.aliases ?? [])].join(",");

const piece = 768 * 1024;
const inlineLimit = 8192;
export const batchSize = 96;
const loadBatch = 24;
export function saveFrame(store, key, frame) {
  return store.write(key, JSON.stringify(frame));
}
export async function describe(bytes, send, store, text) {
  if (bytes.length > maxBytes) throw Error("File too large");
  const data = { size: bytes.length, hash: digest(bytes) };
  if (bytes.length <= inlineLimit)
    return { ...data, inline: bytes.toString("base64") };
  const parts = [];
  for (let i = 0; i < bytes.length; i += piece) {
    parts.push(
      send({
        type: "piece",
        ...(!text && { attachment: true }),
        bytes: bytes.subarray(i, i + piece).toString("base64"),
      }),
    );
    // The outbox and the archive both own a copy. Let the adapter finish
    // this piece before allocating ciphertext for the next.
    if (store.writeCold) await store.checkpoint();
  }
  return { ...data, parts };
}
function check(value) {
  if (!value) throw Error("Invalid file event");
}
const first = (values) => [...values].sort()[0];

// Only authenticated file events enter this append-only local archive. The
// sender's outbox and server preserve causal order. Concurrent siblings can
// arrive in either order, including a local edit made before the first pull.
/**
 * @typedef {{file:string,path:string,name:string,body:string,others?:string[],aliases?:string[]}} Version
 * @typedef {{id:string,path:string,at:number,device:string,kind:string,index:number,source:string,patch:boolean}} Entry
 * @typedef {Entry & {file:string,order:number,parent?:string,parents:string[],hash?:string,size?:number,imported:boolean,text:boolean}} Revision
 */
export class History {
  /** @type {Map<string,{names:Set<string>,bodies:Set<string>}>} */
  files = new Map();
  /** @type {Map<string,Revision>} */
  revisions = new Map();
  pieces = new Map();
  seen = new Set();
  // Paths of frames authenticated this session and held in memory since.
  checked = new Set();
  count = 0;
  cache = new Map();
  /** @type {Entry[]} */
  seeded = [];
  /** @type {Map<string,{sequence:number,id:string,pixels:string|null}>} */
  profiles = new Map();
  profileVersion = 0;
  // A signed local index replaces the attachment body during startup.
  // Original frames remain unchanged and are authenticated again on demand.
  static async load(c, store) {
    if (!store.fetch) return new History(c, store);
    const history = new History(c, store, false);
    const names = store.list("history").filter((n) => n.endsWith(".json"));
    // Storage reads cross the mobile file bridge one call at a time. Start a
    // bounded batch together, then apply the frames in their saved order.
    for (let i = 0; i < names.length; i += loadBatch) {
      const batch = names.slice(i, i + loadBatch).map((name) => {
        const path = "history/" + name,
          index = "pieces/" + name;
        const cold = store.has(index);
        return { name, path, cold, raw: store.fetch(cold ? index : path) };
      });
      // A failed read must not leave the other reads unhandled.
      await Promise.allSettled(batch.map((b) => b.raw));
      for (const { name, path, cold, raw: pending } of batch) {
        check(name === history.filename());
        const raw = await pending;
        const frame = JSON.parse(raw);
        if (cold) {
          check(frame.device === c.device && frame.kind === "change");
          const record = open(c, frame);
          check(
            record.type === "piece-index" &&
              record.path === path &&
              validId(record.id) &&
              !history.seen.has(record.id) &&
              Number.isSafeInteger(record.size) &&
              record.size > 0 &&
              record.size <= piece,
          );
          history.pieces.set(record.id, {
            path,
            size: record.size,
            cold: true,
          });
          history.seen.add(record.id);
          history.count++;
        } else {
          history.add(frame, true);
          if (history.pieces.get(frame.id)?.cold) await store.checkpoint();
          else {
            store.pin(path, raw);
            history.checked.add(path);
          }
        }
      }
    }
    return history;
  }
  constructor(c, store, replay = true) {
    this.c = c;
    this.store = store;
    if (!replay) return;
    for (const name of store.list("history")) {
      if (!name.endsWith(".json")) continue;
      check(name === this.filename());
      const frame = JSON.parse(store.read("history/" + name));
      this.add(frame, true);
    }
  }
  filename() {
    return String(this.count + 1).padStart(12, "0") + ".json";
  }
  add(frame, replay = false) {
    if (this.seen.has(frame.id)) {
      check(!replay);
      return false;
    }
    check(frame.kind === "change");
    const payload = open(this.c, frame);
    const path = "history/" + this.filename();
    if (payload.type === "profile") {
      // A profile belongs to the signing device. Ignore stale replays,
      // including an older photo delivered after removal.
      const { sequence, pixels } = payload;
      check(
        Number.isSafeInteger(sequence) &&
          sequence > 0 &&
          validPhoto(pixels) &&
          !("device" in payload),
      );
      const next = { sequence, pixels, id: frame.id };
      if (newerProfile(next, this.profiles.get(frame.device))) {
        this.profiles.set(frame.device, next);
        this.profileVersion++;
      }
    } else if (payload.type === "text") {
      check(
        payload.note === this.c.note &&
          typeof payload.update === "string" &&
          Number.isSafeInteger(payload.at),
      );
      this.seeded.push({
        id: frame.id,
        source: path,
        device: frame.device,
        at: payload.at,
        index: this.seeded.length,
        path: payload.note,
        kind: "edit",
        patch: true,
      });
    } else if (payload.type === "piece") {
      const bytes = Buffer.from(payload.bytes, "base64");
      check(
        bytes.length > 0 &&
          bytes.length <= piece &&
          bytes.toString("base64") === payload.bytes,
      );
      // Initial Markdown bodies are needed synchronously by the live editor.
      // Legacy pieces did not specify their purpose.
      const cold = payload.attachment === true || bytes.length > noteLimit;
      this.pieces.set(frame.id, { path, size: bytes.length, cold });
    } else {
      check(
        payload.type === "files" &&
          Array.isArray(payload.ops) &&
          payload.ops.length > 0 &&
          payload.ops.length <= batchSize,
      );
      // Validate the entire batch before exposing any revision.
      const ids = new Set();
      for (const op of payload.ops) {
        check(
          validId(op.id) &&
            validId(op.file) &&
            !this.revisions.has(op.id) &&
            !ids.has(op.id) &&
            supported(op.path) &&
            Number.isSafeInteger(op.at) &&
            Math.abs(op.at) < 8640000000000000,
        );
        ids.add(op.id);
        if (op.kind === "create")
          check(op.file === op.id && op.parent === undefined);
        else {
          const parent = this.revisions.get(op.parent);
          check(parent?.file === op.file);
          if (op.kind === "move")
            check(["move", "create"].includes(parent.kind));
          else
            check(
              ["edit", "remove"].includes(op.kind) &&
                ["create", "edit"].includes(parent.kind),
            );
        }
        if (op.others !== undefined) {
          check(
            ["move", "edit", "remove"].includes(op.kind) &&
              Array.isArray(op.others) &&
              op.others.length <= 256,
          );
          for (const other of op.others) {
            const peer = this.revisions.get(other);
            check(
              peer?.file === op.file &&
                ["create", op.kind === "move" ? "move" : "edit"].includes(
                  peer.kind,
                ),
            );
          }
        }
        if (op.kind === "create" || op.kind === "edit") {
          const d = op.data;
          if (d?.size > maxBytes)
            throw new SyncLimitError(
              "Sync paused. A file in this vault’s history exceeds " +
                fileSize(maxBytes) +
                ".",
            );
          check(
            Number.isSafeInteger(d.size) &&
              d.size >= 0 &&
              d.size <= maxBytes &&
              /^[0-9a-f]{64}$/.test(d.hash),
          );
          if (op.patch !== undefined) {
            check(
              op.kind === "edit" &&
                /\.md$/i.test(op.path) &&
                typeof op.patch === "string" &&
                op.patch.length > 0 &&
                op.patch.length < 2000000 &&
                typeof op.crlf === "boolean" &&
                typeof op.imported === "boolean" &&
                d.parts === undefined &&
                d.inline === undefined &&
                [op.parent, ...(op.others ?? [])].every(
                  (id) => this.revisions.get(id)?.text,
                ),
            );
          } else if (d.size <= inlineLimit) {
            const bytes = Buffer.from(d.inline, "base64");
            check(
              d.parts === undefined &&
                bytes.length === d.size &&
                digest(bytes) === d.hash,
            );
          } else {
            check(
              d.inline === undefined &&
                Array.isArray(d.parts) &&
                d.parts.length === Math.ceil(d.size / piece),
            );
            if (op.kind === "create" && op.text === true && d.size <= noteLimit)
              check(!this.pieces.get(d.parts[0])?.cold);
            for (let i = 0; i < d.parts.length; i++)
              check(
                this.pieces.get(d.parts[i])?.size ===
                  Math.min(piece, d.size - i * piece),
              );
          }
        } else check(op.data === undefined);
      }
      for (const [index, op] of payload.ops.entries()) {
        const { id, file, kind, parent, at, path: name, data } = op;
        this.revisions.set(id, {
          id,
          file,
          kind,
          parent,
          at,
          path: name,
          source: path,
          order: this.revisions.size,
          index,
          device: frame.device,
          hash: data?.hash,
          size: data?.size,
          parents: parent ? [parent, ...(op.others ?? [])].sort() : [],
          patch: op.patch !== undefined,
          imported: op.imported === true,
          text:
            op.patch !== undefined ||
            (op.kind === "create" &&
              op.text === true &&
              data?.size <= noteLimit),
        });
        if (kind === "create")
          this.files.set(file, { names: new Set([id]), bodies: new Set([id]) });
        else {
          const item = this.files.get(file);
          const heads = kind === "move" ? item.names : item.bodies;
          heads.delete(parent);
          for (const other of op.others ?? []) heads.delete(other);
          // A removal consumes only the version the deleting device saw.
          if (kind !== "remove") heads.add(id);
        }
      }
    }
    const part = this.pieces.get(frame.id);
    if (part?.cold && this.store.writeCold) {
      if (!replay) this.store.writeCold(path, JSON.stringify(frame));
      const index = seal(this.c, "change", {
        type: "piece-index",
        path,
        id: frame.id,
        size: part.size,
      });
      this.store.writeCold("pieces/" + this.filename(), JSON.stringify(index));
    } else if (!replay) {
      saveFrame(this.store, path, frame);
      // The store keeps this text in memory. NodeStore reads from disk.
      if (this.store.fetch) this.checked.add(path);
    }
    this.seen.add(frame.id);
    this.count++;
    return payload.type === "files";
  }
  // Reconstruct the seeded demo's checkpoints in local application order.
  // Only the selected versions become preview text and nothing is cached on disk.
  /** @returns {Map<number,Buffer>} */
  seedVersions(indices) {
    const result = new Map();
    if (!indices.size) return result;
    const doc = new Y.Doc();
    try {
      Y.applyUpdate(doc, Buffer.from(this.c.seed, "base64"));
      const body = doc.getText("body");
      if (indices.has(-1)) result.set(-1, Buffer.from(body.toString()));
      const stop = Math.max(...indices);
      for (let i = 0; i <= stop; i++) {
        const rev = this.seeded[i];
        const frame = JSON.parse(this.store.read(rev.source));
        check(frame.id === rev.id);
        const payload = open(this.c, frame);
        Y.applyUpdate(doc, Buffer.from(payload.update, "base64"));
        if (indices.has(i)) result.set(i, Buffer.from(body.toString()));
      }
      return result;
    } finally {
      doc.destroy();
    }
  }
  readFrame(path) {
    const frame = JSON.parse(this.store.read(path));
    // A frame held in memory since its signature was checked needs only
    // decryption. Checking the signature again is the slow part.
    return this.checked.has(path) ? unseal(this.c, frame) : open(this.c, frame);
  }
  // The content revisions were authored against the same Markdown document.
  // An independent rename can disable live editing without changing those bytes.
  textBodies(row) {
    return parents(row).every((id) => this.revisions.get(id)?.text);
  }
  collaborative(row) {
    return (
      !!row &&
      /\.md$/i.test(row.path) &&
      !/\.excalidraw\.md$/i.test(row.path) &&
      this.textBodies(row)
    );
  }
  // Rebuild only the requested branches from the signed archive. Use an
  // explicit stack for long histories and keep a bounded cache of checkpoints.
  /** @returns {{state:Uint8Array, bytes:Buffer, crlf:boolean}} */
  note(row) {
    if (!this.textBodies(row)) throw Error("Expected text revisions");
    const wanted = parents(row).sort();
    const key = wanted.join(",");
    if (this.cache.has(key)) return this.cache.get(key);
    // Count dependencies before replay, then release parent snapshots as
    // soon as their last child is built, even on a long cold-start chain.
    const needed = new Map(),
      stack = [...wanted],
      used = new Map(),
      pending = new Set();
    while (stack.length) {
      const id = stack.pop();
      used.set(id, (used.get(id) ?? 0) + 1);
      if (pending.has(id)) continue;
      pending.add(id);
      const rev = this.revisions.get(id);
      if (!rev) throw Error("Missing note ancestor");
      if (this.cache.has(id)) needed.set(id, this.cache.get(id));
      else if (rev.patch) stack.push(...rev.parents);
    }
    // Archive order is causal. Sorting just the missing ancestors avoids
    // walking the entire vault on every keystroke.
    const ordered = [...pending].sort(
      (a, b) => this.revisions.get(a).order - this.revisions.get(b).order,
    );
    for (const id of ordered) {
      if (needed.has(id)) continue;
      const rev = this.revisions.get(id);
      if (rev.patch) {
        const op = this.readFrame(rev.source).ops[rev.index];
        check(op.id === id);
        const state = applyChange(
          joinNotes(rev.parents.map((p) => needed.get(p))),
          op,
        );
        needed.set(id, state);
        for (const parent of rev.parents) {
          const remaining = used.get(parent) - 1;
          if (!remaining) needed.delete(parent);
          used.set(parent, remaining);
        }
      } else {
        const bytes = this.bytes(id);
        check(plain(rev.path, bytes));
        needed.set(id, initialNote(bytes));
      }
      this.cache.set(id, needed.get(id));
      while (this.cache.size > 80)
        this.cache.delete(this.cache.keys().next().value);
    }
    const combined = joinNotes(wanted.map((id) => needed.get(id)));
    for (const id of wanted) this.cache.set(id, needed.get(id));
    this.cache.set(key, combined);
    while (this.cache.size > 80)
      this.cache.delete(this.cache.keys().next().value);
    return combined;
  }
  content(row, cache = {}) {
    return row.others?.length && this.textBodies(row)
      ? this.note(row).bytes
      : this.bytes(row.body, cache);
  }
  async loadContent(row) {
    return row.others?.length && this.textBodies(row)
      ? this.note(row).bytes
      : this.loadBytes(row.body);
  }
  /** @returns {Promise<Buffer>} */
  async loadBytes(revision) {
    const rev = this.revisions.get(revision);
    if (!this.store.fetch || rev.patch || rev.size <= inlineLimit)
      return this.bytes(revision);
    const op = this.readFrame(rev.source).ops[rev.index];
    check(op.id === revision && op.data?.parts);
    // Obsidian writes a whole file. Fill a single destination buffer instead
    // of retaining all the decoded chunks and then concatenating them.
    const result = Buffer.alloc(rev.size);
    let offset = 0;
    for (const key of op.data.parts) {
      const { path, size } = this.pieces.get(key);
      const frame = JSON.parse(await this.store.fetch(path));
      check(frame.id === key && frame.kind === "change");
      const data = open(this.c, frame);
      check(data.type === "piece");
      const bytes = Buffer.from(data.bytes, "base64");
      check(bytes.length === size);
      result.set(bytes, offset);
      offset += size;
    }
    check(offset === rev.size && digest(result) === rev.hash);
    return result;
  }
  /** @returns {Buffer} */
  bytes(revision, cache = {}) {
    const rev = this.revisions.get(revision);
    if (rev.patch) return this.note({ path: rev.path, body: revision }).bytes;
    if (cache.path !== rev.source) {
      cache.frame = this.readFrame(rev.source);
      cache.path = rev.source;
    }
    const op = cache.frame.ops[rev.index];
    check(op.id === revision && op.data);
    const data = op.data;
    const result = data.parts
      ? Buffer.concat(
          data.parts.map((key) => {
            const frame = JSON.parse(
              this.store.read(this.pieces.get(key).path),
            );
            check(frame.id === key);
            return Buffer.from(open(this.c, frame).bytes, "base64");
          }),
        )
      : Buffer.from(data.inline, "base64");
    check(result.length === rev.size && digest(result) === rev.hash);
    return result;
  }
  // Conflict copies are signed originals. Materialize a separate vault
  // file only when the user chooses Save a copy, even for large attachments.
  conflictCopies(file) {
    const copies = new Set();
    const add = (ids) => {
      for (const id of ids) copies.add(id);
    };
    const heads = [...this.files.get(file).bodies].sort();
    if (heads.length > 1)
      add(
        heads.every((id) => this.revisions.get(id).text)
          ? heads
          : heads.slice(1),
      );
    for (const rev of this.revisions.values()) {
      if (rev.file === file && rev.kind === "edit" && rev.parents.length > 1)
        add(rev.parents);
    }
    return copies;
  }
  // A move has no body, so an offline edit follows a concurrent rename.
  // All observed content and path revisions travel with the disk projection.
  /** @returns {Map<string,Version>} */
  targets() {
    const result = new Map(),
      claimed = new Set();
    for (const file of [...this.files.keys()].sort()) {
      const { names, bodies } = this.files.get(file);
      if (!bodies.size) continue;
      const name = first(names);
      const path = this.revisions.get(name).path;
      let target = path;
      for (let n = 1; claimed.has(fold(target)); n++) {
        target = path.replace(
          /(\.[^.]+)$/,
          " (" + file.slice(0, 8) + (n === 1 ? "" : "-" + n) + ")$1",
        );
        check(supported(target));
      }
      claimed.add(fold(target));
      const row = { file, name, body: first(bodies), path: target };
      if (bodies.size > 1) row.others = [...bodies].sort().slice(1);
      if (names.size > 1) row.aliases = [...names].sort().slice(1);
      result.set(file, row);
    }
    return result;
  }
}
