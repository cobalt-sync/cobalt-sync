import * as Y from "yjs";
import { open, seal, unseal } from "./box.mjs";
import { openLocal, sealLocal } from "./local.mjs";
import { validPhoto, newerProfile } from "./profile.mjs";
import { validId } from "./wire.mjs";
import { sha256Hex } from "./crypto.mjs";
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
  packNote,
  unpackNote,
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
const indexBatch = 128;
// Raise when the saved summary format changes. Older batches are then
// rebuilt by decrypting their frames, without checking signatures again.
const indexVersion = 1;
// Save a note's state after replaying at least this many edits to build it.
const noteEvery = 32;
const filename = (n) => String(n).padStart(12, "0") + ".json";
// Indexed frames kept in memory. Older ones go back to disk only and are
// read again when needed, so a long session can't fill the memory limit.
const residentBytes = 16 * 1024 * 1024;
// While a sync runs, frames it read stay unless this much is in memory.
// A sync that needs more than this stops with a storage message.
const holdingBytes = 40 * 1024 * 1024;
// A digest of a stored frame's exact text. Native hashing where available.
async function fingerprint(text) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return sha256Hex(text);
  return Buffer.from(
    await subtle.digest("SHA-256", new TextEncoder().encode(text)),
  ).toString("hex");
}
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
  // Frames covered by the saved index, and summaries of those after it.
  indexed = 0;
  tail = [];
  // Note states restored from, or written to, saved local snapshots.
  anchors = new Map();
  warming = new Map();
  /** @type {Promise<void>|undefined} */
  saving;
  // Indexed frames not read yet this session: path to digest.
  digests = new Map();
  loading = new Map();
  // Revisions with a full body whose frame and pieces are in memory.
  whole = new Set();
  cache = new Map();
  /** @type {Entry[]} */
  seeded = [];
  /** @type {Map<string,{sequence:number,id:string,pixels:string|null}>} */
  profiles = new Map();
  profileVersion = 0;
  // Application order of revisions. Never reused, even if old revisions
  // are later dropped from memory.
  nextOrder = 0;
  // Indexed frames in memory, oldest first: path to digest and size.
  resident = new Map();
  residentSize = 0;
  // Startup restores the archive from a signed local index of frame
  // summaries. Indexed frames stay on disk until something reads them, and
  // only the frames after the index are read and checked now.
  static async load(c, store) {
    if (!store.fetch) return new History(c, store);
    let history;
    try {
      history = await History.read(c, store);
    } catch (error) {
      if (error instanceof SyncLimitError || !store.list("index").length)
        throw error;
      // A saved batch disagreed with history after it was applied. Start
      // over without the index. Its digests are lost, so every frame is
      // checked in full. Not expected outside storage damage.
      for (const name of store.list("index"))
        await store.remove("index/" + name);
      history = await History.read(c, store);
    }
    history.saveIndex().catch(() => {});
    return history;
  }
  static async read(c, store) {
    const history = new History(c, store, false);
    const names = store.list("history").filter((n) => n.endsWith(".json"));
    const saved = store.list("index").filter((n) => /^\d{12}\.json$/.test(n));
    // Digests of frames checked in full when a batch was saved, by position.
    // They stay valid when a batch itself can no longer be used.
    const trusted = [];
    let bad = -1;
    for (let i = 0; i < saved.length; i += loadBatch) {
      const batch = saved.slice(i, i + loadBatch);
      const raws = await Promise.allSettled(
        batch.map((name) => store.fetch("index/" + name)),
      );
      for (const [k, raw] of raws.entries()) {
        let record;
        try {
          record = openLocal(
            c,
            "index/" + batch[k],
            /** @type {any} */ (raw).value,
          );
          check(
            record.type === "history-index" &&
              Number.isSafeInteger(record.from) &&
              record.from >= 0 &&
              batch[k] === filename(record.to) &&
              Array.isArray(record.digests) &&
              record.digests.length === record.to - record.from,
          );
          for (const [n, d] of record.digests.entries())
            if (typeof d === "string" && d) trusted[record.from + n] = d;
        } catch {
          record = undefined;
        }
        if (bad >= 0) continue;
        if (history.restore(record, names.length)) continue;
        // Keep every batch before this one. Frames from here on are read
        // and checked again, and a new index is saved for them.
        bad = i + k;
      }
    }
    if (bad >= 0)
      for (const name of saved.slice(bad)) await store.remove("index/" + name);
    const known = (history.indexed = history.count);
    for (let n = 0; n < known; n++) check(names[n] === filename(n + 1));
    // Storage reads cross the mobile file bridge one call at a time. Start a
    // bounded batch together, then apply the frames in their saved order.
    for (let i = known; i < names.length; i += loadBatch) {
      const batch = names.slice(i, i + loadBatch).map((name) => {
        const path = "history/" + name,
          index = "pieces/" + name;
        const cold = store.has(index);
        return { name, path, cold, raw: store.fetch(cold ? index : path) };
      });
      // A failed read must not leave the other reads unhandled.
      await Promise.allSettled(batch.map((b) => b.raw));
      for (const [k, item] of batch.entries()) {
        const { name, path } = item;
        check(name === history.filename());
        const raw = await item.raw;
        if (item.cold) {
          const record = openLocal(c, "pieces/" + name, raw);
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
          history.tail.push({
            t: "piece",
            id: record.id,
            device: c.device,
            size: record.size,
            cold: true,
          });
        } else {
          const frame = JSON.parse(raw);
          // These exact bytes were checked in full before. Decrypt only.
          const print = trusted[i + k];
          history.add(
            frame,
            true,
            !!print && (await fingerprint(raw)) === print,
          );
          if (history.pieces.get(frame.id)?.cold) await store.checkpoint();
          else {
            store.pin(path, raw);
            history.checked.add(path);
          }
        }
      }
    }
    // The seeded demo reads its text frames synchronously.
    await history.hydrate(history.seeded.map((rev) => rev.source));
    return history;
  }
  // Apply one saved index batch, or nothing if it does not continue the
  // archive exactly.
  restore(record, total) {
    if (
      !record ||
      record.v !== indexVersion ||
      record.from !== this.count ||
      record.to > total ||
      !Array.isArray(record.frames) ||
      record.frames.length !== record.digests.length
    )
      return false;
    const ids = new Set();
    for (const entry of record.frames) {
      if (!validId(entry?.id) || this.seen.has(entry.id) || ids.has(entry.id))
        return false;
      ids.add(entry.id);
    }
    for (const [n, entry] of record.frames.entries()) {
      const path = "history/" + this.filename();
      this.apply(entry, path);
      this.seen.add(entry.id);
      this.count++;
      if (record.digests[n]) this.digests.set(path, record.digests[n]);
    }
    return true;
  }
  // Read indexed frames from disk. Each must match the digest of the text
  // that was checked in full when its batch was saved.
  async hydrate(paths) {
    const todo = [...new Set(paths)].filter((p) => this.digests.has(p));
    for (let i = 0; i < todo.length; i += loadBatch)
      await Promise.all(
        todo.slice(i, i + loadBatch).map((path) => this.hydrateOne(path)),
      );
  }
  // Keep an indexed frame in memory within the budget. Release the
  // oldest: it goes back to disk only and is read again when next needed.
  hold(path, print, size) {
    if (!this.store.unpin) return;
    const prior = this.resident.get(path);
    if (prior) this.residentSize -= prior.size;
    this.resident.delete(path);
    this.resident.set(path, { print, size });
    this.residentSize += size;
    this.trim(path);
  }
  // While a sync is running little is released; it trims when it ends.
  holding = 0;
  residentBytes = residentBytes;
  holdingBytes = holdingBytes;
  trim(keep) {
    const limit = this.holding ? this.holdingBytes : this.residentBytes;
    for (const [old, item] of this.resident) {
      if (this.residentSize <= limit || old === keep) break;
      this.resident.delete(old);
      this.residentSize -= item.size;
      if (!this.store.unpin(old)) continue;
      this.checked.delete(old);
      this.digests.set(old, item.print);
      // Bodies built from released frames must be read again.
      this.whole.clear();
    }
  }
  hydrateOne(path) {
    let job = this.loading.get(path);
    if (!job) {
      job = (async () => {
        try {
          const raw = await this.store.fetch(path);
          const expected = this.digests.get(path);
          if (expected === undefined) return;
          if ((await fingerprint(raw)) !== expected)
            throw Error("A local sync record changed on disk");
          this.store.pin(path, raw);
          this.checked.add(path);
          this.digests.delete(path);
          this.hold(path, expected, raw.length);
        } finally {
          this.loading.delete(path);
        }
      })();
      this.loading.set(path, job);
    }
    return job;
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
    return filename(this.count + 1);
  }
  add(frame, replay = false, trusted = false) {
    if (this.seen.has(frame.id)) {
      check(!replay);
      return false;
    }
    check(frame.kind === "change");
    const payload = trusted ? unseal(this.c, frame) : open(this.c, frame);
    const path = "history/" + this.filename();
    // What this frame adds to the index, without its content.
    let entry;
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
      entry = { t: "profile", sequence, pixels };
    } else if (payload.type === "text") {
      check(
        payload.note === this.c.note &&
          typeof payload.update === "string" &&
          Number.isSafeInteger(payload.at),
      );
      entry = { t: "text", at: payload.at, note: payload.note };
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
      entry = { t: "piece", size: bytes.length, cold };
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
      entry = {
        t: "files",
        ops: payload.ops.map((op) => ({
          id: op.id,
          file: op.file,
          kind: op.kind,
          parent: op.parent,
          others: op.others,
          at: op.at,
          path: op.path,
          hash: op.data?.hash,
          size: op.data?.size,
          patch: op.patch !== undefined,
          imported: op.imported === true,
          text:
            op.patch !== undefined ||
            (op.kind === "create" &&
              op.text === true &&
              op.data?.size <= noteLimit),
        })),
      };
    }
    entry.id = frame.id;
    entry.device = frame.device;
    this.apply(entry, path);
    const part = this.pieces.get(frame.id);
    if (part?.cold && this.store.writeCold) {
      if (!replay) this.store.writeCold(path, JSON.stringify(frame));
      const name = "pieces/" + this.filename();
      const index = sealLocal(this.c, name, {
        type: "piece-index",
        path,
        id: frame.id,
        size: part.size,
      });
      this.store.writeCold(name, index);
    } else if (!replay) {
      saveFrame(this.store, path, frame);
      // The store keeps this text in memory. NodeStore reads from disk.
      if (this.store.fetch) this.checked.add(path);
    }
    this.seen.add(frame.id);
    this.count++;
    if (this.store.writeCold) {
      this.tail.push(entry);
      // Index as frames arrive, so a closed app keeps this work.
      if (!replay && this.tail.length >= indexBatch)
        void this.saveIndex().catch(() => {});
    }
    return payload.type === "files";
  }
  // Update the index from one frame's summary. A frame checked in full and
  // a summary restored from the saved index both take this path.
  apply(entry, path) {
    if (entry.t === "profile") {
      const next = {
        sequence: entry.sequence,
        pixels: entry.pixels,
        id: entry.id,
      };
      if (newerProfile(next, this.profiles.get(entry.device))) {
        this.profiles.set(entry.device, next);
        this.profileVersion++;
      }
    } else if (entry.t === "text") {
      this.seeded.push({
        id: entry.id,
        source: path,
        device: entry.device,
        at: entry.at,
        index: this.seeded.length,
        path: entry.note,
        kind: "edit",
        patch: true,
      });
    } else if (entry.t === "piece") {
      this.pieces.set(entry.id, { path, size: entry.size, cold: entry.cold });
    } else {
      for (const [index, op] of entry.ops.entries()) {
        const { id, file, kind, parent } = op;
        this.revisions.set(id, {
          id,
          file,
          kind,
          parent,
          at: op.at,
          path: op.path,
          source: path,
          order: this.nextOrder++,
          index,
          device: entry.device,
          hash: op.hash,
          size: op.size,
          parents: parent ? [parent, ...(op.others ?? [])].sort() : [],
          patch: op.patch,
          imported: op.imported,
          text: op.text,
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
  }
  // Save summaries of checked frames in signed batches. The next start
  // restores them and skips the signature check and decryption of every
  // frame they cover. Each hot frame is tied to its summary by a digest.
  // One save at a time. A call during a save waits for it.
  saveIndex(least = indexBatch) {
    if (!this.store.writeCold) return Promise.resolve();
    if (!this.saving)
      this.saving = this.writeIndex(least).finally(() => {
        this.saving = undefined;
      });
    return this.saving;
  }
  get indexing() {
    return this.saving ?? Promise.resolve();
  }
  async writeIndex(least) {
    {
      while (
        this.tail.length &&
        this.tail.length >= Math.min(least, indexBatch)
      ) {
        const frames = this.tail.slice(0, indexBatch);
        const from = this.indexed,
          to = from + frames.length;
        const digests = [];
        for (const [k, entry] of frames.entries())
          digests.push(
            entry.t === "piece" && entry.cold
              ? ""
              : await fingerprint(
                  await this.store.fetch("history/" + filename(from + k + 1)),
                ),
          );
        await this.store.writeCold(
          "index/" + filename(to),
          sealLocal(this.c, "index/" + filename(to), {
            type: "history-index",
            v: indexVersion,
            from,
            to,
            frames,
            digests,
          }),
        );
        this.tail.splice(0, frames.length);
        this.indexed = to;
        // These frames are on disk and indexed now. Let them leave memory.
        for (const [k, print] of digests.entries())
          if (print) {
            const path = "history/" + filename(from + k + 1);
            this.hold(path, print, this.store.size?.(path) ?? 8192);
          }
      }
    }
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
        const frame = JSON.parse(this.readText(rev.source));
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
  // Synchronous read of a stored frame's text.
  readText(path) {
    if (this.digests.has(path)) {
      // Not read yet. Start reading it, so the caller's retry succeeds.
      this.hydrateOne(path).catch(() => {});
      throw Error("Sync record not loaded yet");
    }
    return this.store.read(path);
  }
  readFrame(path) {
    const frame = JSON.parse(this.readText(path));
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
    try {
      return this.build(row);
    } catch (error) {
      // A saved state that cannot take a later edit is not trusted again.
      // The next build replays that note from its history instead.
      if (!/not loaded/.test(String(error?.message)))
        for (const id of this.used(row)) {
          this.anchors.delete(id);
          this.store.remove("notes/" + id + ".json")?.catch?.(() => {});
          this.cache.clear();
        }
      throw error;
    }
  }
  // Saved note states that rebuilding this row starts from.
  used(row) {
    const found = [],
      stack = parents(row),
      visited = new Set();
    while (stack.length) {
      const id = stack.pop();
      if (visited.has(id)) continue;
      visited.add(id);
      if (this.anchors.has(id)) found.push(id);
      else if (this.revisions.get(id)?.patch)
        stack.push(...this.revisions.get(id).parents);
    }
    return found;
  }
  build(row) {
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
      else if (this.anchors.has(id)) needed.set(id, this.anchors.get(id));
      else if (rev.patch) stack.push(...rev.parents);
    }
    // Archive order is causal. Sorting just the missing ancestors avoids
    // walking the entire vault on every keystroke.
    const ordered = [...pending].sort(
      (a, b) => this.revisions.get(a).order - this.revisions.get(b).order,
    );
    let replayed = 0;
    for (const id of ordered) {
      if (needed.has(id)) continue;
      const rev = this.revisions.get(id);
      if (rev.patch) {
        replayed++;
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
    if (replayed >= noteEvery)
      for (const id of wanted) this.keep(id, needed.get(id));
    this.cache.set(key, combined);
    while (this.cache.size > 80)
      this.cache.delete(this.cache.keys().next().value);
    return combined;
  }
  // Save this note state on the device, so a later start replays only the
  // edits made after it. Keep the two newest states of each note.
  keep(id, note) {
    const key = "notes/" + id + ".json";
    if (!this.store.writeCold || this.store.has(key)) return;
    try {
      const text = sealLocal(this.c, key, {
        type: "note-state",
        id,
        ...packNote(note),
      });
      this.store.writeCold(key, text).catch(() => {});
    } catch {
      // Too large to save. The note is rebuilt from history instead.
      return;
    }
    this.anchors.set(id, note);
    const file = this.revisions.get(id).file;
    const saved = this.store
      .list("notes")
      .map((name) => name.slice(0, 48))
      .filter((other) => this.revisions.get(other)?.file === file)
      .sort(
        (a, b) => this.revisions.get(b).order - this.revisions.get(a).order,
      );
    for (const old of saved.slice(2)) {
      this.anchors.delete(old);
      this.store.remove("notes/" + old + ".json").catch(() => {});
    }
  }
  // Saved note states on disk, not yet in memory, that would shorten
  // rebuilding this row.
  // Deep: also look past states cached in memory, which can be evicted
  // before the caller's synchronous rebuild.
  saved(row, deep = false) {
    if (!this.store.fetch || !this.textBodies(row)) return [];
    // With every frame in memory, a rebuild never waits on disk.
    if (!this.digests.size) deep = false;
    const found = [],
      stack = parents(row),
      visited = new Set();
    while (stack.length) {
      const id = stack.pop();
      if (visited.has(id)) continue;
      visited.add(id);
      if (this.anchors.has(id) || (!deep && this.cache.has(id))) continue;
      if (this.store.has("notes/" + id + ".json")) found.push(id);
      else if (this.revisions.get(id)?.patch)
        stack.push(...this.revisions.get(id).parents);
    }
    return found;
  }
  // Load those states. Each must reproduce the signed hash of its revision.
  // A state that fails is removed, and the note is rebuilt from history.
  async warm(row, deep = false) {
    for (const id of this.saved(row, deep)) {
      const key = "notes/" + id + ".json";
      let job = this.warming.get(id);
      if (!job) {
        job = (async () => {
          try {
            const record = openLocal(this.c, key, await this.store.fetch(key));
            check(record.type === "note-state" && record.id === id);
            const note = unpackNote(record);
            const rev = this.revisions.get(id);
            check(
              note.bytes.length === rev.size && digest(note.bytes) === rev.hash,
            );
            this.anchors.set(id, note);
          } catch {
            await this.store.remove(key).catch(() => {});
          } finally {
            this.warming.delete(id);
          }
        })();
        this.warming.set(id, job);
      }
      await job;
    }
    // Then read the frames a rebuild of this row needs, from the nearest
    // state in memory.
    try {
      let { paths, bodies } = this.unread(row, deep);
      // A long chain with no saved state can need more frames than the
      // memory budget holds. Replay it from disk instead and save the result.
      if (paths.size > noteEvery && this.textBodies(row)) {
        try {
          await this.replay(row);
        } catch {
          // The rebuild below reports the failure and clears a bad state.
        }
        ({ paths, bodies } = this.unread(row, deep));
      }
      await this.hydrate(paths);
      const pieces = [];
      for (const id of bodies) {
        const rev = this.revisions.get(id);
        const op = this.readFrame(rev.source).ops[rev.index];
        for (const key of op?.data?.parts ?? []) {
          const part = this.pieces.get(key);
          if (part && !part.cold) pieces.push(part.path);
        }
      }
      await this.hydrate(pieces);
      for (const id of bodies) this.whole.add(id);
    } catch {
      // A rebuild reports the failure where it happens.
    }
  }
  // Rebuild this row's heads reading one frame at a time from disk, without
  // holding the chain in memory. Each head is cached and saved as a note
  // state, so the synchronous rebuild starts from it.
  async replay(row) {
    const wanted = parents(row),
      needed = new Map(),
      used = new Map(),
      pending = new Set(),
      stack = [...wanted];
    while (stack.length) {
      const id = stack.pop();
      used.set(id, (used.get(id) ?? 0) + 1);
      if (pending.has(id)) continue;
      pending.add(id);
      const rev = this.revisions.get(id);
      if (!rev) throw Error("Missing note ancestor");
      if (this.cache.has(id)) needed.set(id, this.cache.get(id));
      else if (this.anchors.has(id)) needed.set(id, this.anchors.get(id));
      else if (rev.patch) stack.push(...rev.parents);
    }
    const ordered = [...pending].sort(
      (a, b) => this.revisions.get(a).order - this.revisions.get(b).order,
    );
    let last = { path: "", frame: undefined };
    for (const id of ordered) {
      if (needed.has(id)) continue;
      const rev = this.revisions.get(id);
      if (rev.patch) {
        if (last.path !== rev.source)
          last = { path: rev.source, frame: await this.loadFrame(rev.source) };
        const op = last.frame.ops[rev.index];
        check(op.id === id);
        needed.set(
          id,
          applyChange(joinNotes(rev.parents.map((p) => needed.get(p))), op),
        );
        for (const parent of rev.parents) {
          const remaining = used.get(parent) - 1;
          if (!remaining && !wanted.includes(parent)) needed.delete(parent);
          used.set(parent, remaining);
        }
      } else {
        await this.warm({ path: rev.path, body: id });
        const bytes = this.bytes(id);
        check(plain(rev.path, bytes));
        needed.set(id, initialNote(bytes));
      }
    }
    for (const id of wanted) {
      this.cache.set(id, needed.get(id));
      this.keep(id, needed.get(id));
    }
    while (this.cache.size > 80)
      this.cache.delete(this.cache.keys().next().value);
  }
  // A frame's payload, read from disk if it is not in memory. Not kept.
  async loadFrame(path) {
    const expected = this.digests.get(path);
    if (expected === undefined) return this.readFrame(path);
    const raw = await this.store.fetch(path);
    if ((await fingerprint(raw)) !== expected)
      throw Error("A local sync record changed on disk");
    return open(this.c, JSON.parse(raw));
  }
  // Frames that rebuilding this row reads and that are still on disk only.
  unread(row, deep = false) {
    const paths = new Set(),
      bodies = [];
    if (!this.digests.size) return { paths, bodies };
    const stack = this.textBodies(row) ? parents(row) : [row.body],
      visited = new Set();
    while (stack.length) {
      const id = stack.pop();
      if (visited.has(id)) continue;
      visited.add(id);
      if (this.anchors.has(id) || (!deep && this.cache.has(id))) continue;
      const rev = this.revisions.get(id);
      if (!rev) continue;
      if (this.digests.has(rev.source)) paths.add(rev.source);
      if (rev.patch) stack.push(...rev.parents);
      else if (rev.size > inlineLimit && !this.whole.has(id)) bodies.push(id);
    }
    return { paths, bodies };
  }
  // Whether this row can be rebuilt now without reading from disk.
  ready(row) {
    if (this.saved(row).length) return false;
    const { paths, bodies } = this.unread(row);
    return !paths.size && !bodies.length;
  }
  content(row, cache = {}) {
    return row.others?.length && this.textBodies(row)
      ? this.note(row).bytes
      : this.bytes(row.body, cache);
  }
  async loadContent(row) {
    await this.warm(row);
    return row.others?.length && this.textBodies(row)
      ? this.note(row).bytes
      : this.loadBytes(row.body);
  }
  /** @returns {Promise<Buffer>} */
  async loadBytes(revision) {
    const rev = this.revisions.get(revision);
    if (!this.store.fetch || rev.patch || rev.size <= inlineLimit) {
      await this.warm({ path: rev.path, body: revision });
      return this.bytes(revision);
    }
    await this.hydrate([rev.source]);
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
            const frame = JSON.parse(this.readText(this.pieces.get(key).path));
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
