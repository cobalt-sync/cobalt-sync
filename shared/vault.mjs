import { reconcile } from "./merge.mjs";
import { openLocal, sealLocal } from "./local.mjs";
import {
  batchSize,
  describe,
  History,
  bodyKey,
  nameKey,
  parents,
} from "./history.mjs";
import {
  fold,
  supported,
  digest,
  fileProblem,
  OversizedFile,
} from "./files.mjs";
import { id } from "./wire.mjs";
import { validPhoto } from "./profile.mjs";
import { importable, delta, importChange, encodeText } from "./notes.mjs";

function batches(ops, send) {
  let size = 0,
    group = [];
  for (const op of ops) {
    const cost = Buffer.byteLength(JSON.stringify(op));
    if (group.length && (size + cost > 1950000 || group.length === batchSize)) {
      send({ type: "files", ops: group });
      group = [];
      size = 0;
    }
    size += cost;
    group.push(op);
  }
  if (group.length) send({ type: "files", ops: group });
}

// A Map that remembers which keys changed since the last save.
class Tracked extends Map {
  changed = new Set();
  set(key, value) {
    this.changed?.add(key);
    return super.set(key, value);
  }
  delete(key) {
    this.changed.add(key);
    return super.delete(key);
  }
  clear() {
    for (const key of this.keys()) this.changed.add(key);
    super.clear();
  }
}
// Device-local saves of the projection and scan marks. A full checkpoint is
// rewritten only once the log of changes after it grows past this size or
// past the checkpoint itself, so each change costs about one short line.
const logLimit = 256 * 1024;

// The projection checkpoint describes what was actually on this device.
// Never derive the base for a local edit from the newest remote revision.
/** @typedef {import("./history.mjs").Version} Version */
export class VaultSync {
  /** @type {Tracked} */
  #disk = new Tracked();
  /** @returns {Map<string,Version>} */
  get disk() {
    return this.#disk;
  }
  set disk(rows) {
    this.#disk = rows instanceof Tracked ? rows : new Tracked(rows);
    this.#disk.changed.clear();
  }
  // Projection checkpoint generation, and the log of changes after it.
  generation = 0;
  logBytes = 0;
  checkpointBytes = 0;
  rewrite = false;
  // Each checkpoint has its own name, so a queued write is never skipped
  // in favour of a later one. Older checkpoints and logs are removed only
  // once a newer checkpoint is on disk.
  get state() {
    return "journal/projection-" + this.generation + ".json";
  }
  get log() {
    return "journal/projection-" + this.generation + ".log";
  }
  /** @type {Set<string>} */
  missing = new Set();
  /** @type {Set<string>} */
  held = new Set();
  /** @type {Map<string,string>} */
  problems = new Map();
  // Only source reads need explicit retries. Destination writes and busy
  // editors are checked again by project() against the latest revision.
  retries = new Map();
  writeRetries = new Map();
  waitingToApply = new Set();
  hold(path, message) {
    this.waitingToApply.add(path);
    this.held.add(path);
    this.problems.set(path, message);
  }
  clearHold(path) {
    this.waitingToApply.delete(path);
    this.held.delete(path);
    this.problems.delete(path);
    this.retries.delete(path);
    this.writeRetries.delete(path);
  }
  readFailed(path, error) {
    this.hold(path, fileProblem(error));
    this.waitingToApply.delete(path);
    if (error instanceof OversizedFile) {
      this.retries.delete(path);
      return;
    }
    const delay = Math.min(60000, (this.retries.get(path)?.delay ?? 1200) * 2);
    this.retries.set(path, { delay, at: Date.now() + delay });
  }
  get retryDue() {
    for (const entry of [
      ...this.retries.values(),
      ...this.writeRetries.values(),
    ])
      if (entry.at <= Date.now()) return true;
    return false;
  }
  // Open editors own their own save schedule. Acknowledge those saves
  // against the version the editor actually displayed, even if they arrive late.
  echoes = new Map();
  /** @type {((before:Version,after:Version)=>boolean)|undefined} */
  present;
  pending = false;
  awaitingFirstSync = false;
  backlog = [];
  get scanning() {
    return this.backlog.length > 0;
  }
  // store: device-local state (sync API, see node-store.mjs).
  // disk: the vault itself, always async (read, scan, replace).
  constructor(c, store, disk, enqueue, history = new History(c, store)) {
    this.c = c;
    this.store = store;
    this.io = disk;
    this.history = history;
    const known = (row) => {
      if (
        !supported(row.path) ||
        [...parents(row), row.name, ...(row.aliases ?? [])].some(
          (id) => this.history.revisions.get(id)?.file !== row.file,
        )
      )
        throw Error("Unrecognized revision");
    };
    let saved;
    const generations = store
      .list("journal")
      .map((name) => /^projection-(\d+)\.json$/.exec(name)?.[1])
      .filter(Boolean)
      .map(Number);
    if (generations.length) this.generation = Math.max(...generations);
    // Versions before beta.10 kept one projection.json and no log.
    const legacy = !generations.length && store.has("projection.json");
    const first = legacy ? "projection.json" : this.state;
    if (store.has(first)) {
      const text = store.read(first);
      saved = openLocal(c, first, text);
      if (saved.type !== "projection" || saved.count > this.history.count)
        throw Error("Invalid local projection");
      for (const row of saved.rows) {
        known(row);
        this.disk.set(row.path, row);
      }
      this.checkpointBytes = text.length;
      if (Array.isArray(saved.marks)) this.marks = new Tracked(saved.marks);
    }
    // Whether this device had already synced: no first-sync review needed.
    this.loaded = !!saved;
    // The first save writes a checkpoint. A log means nothing without one.
    if (!saved || legacy) this.rewrite = true;
    // Versions before beta.10 kept marks in their own file and had no log.
    if (!Array.isArray(saved?.marks) && store.has("marks.json")) {
      this.rewrite = true;
      try {
        const data = openLocal(c, "marks.json", store.read("marks.json"));
        if (data.type === "marks") this.marks = new Tracked(data.rows);
      } catch {
        // Without marks the next scan reads every file, as before.
      }
    }
    if (saved && !legacy && store.has(this.log)) {
      const text = store.read(this.log);
      this.logBytes = text.length;
      // A crash can tear the last line. Nothing after it was saved, and
      // nothing may be appended after it: start a new checkpoint.
      if (text && !text.endsWith("\n")) this.rewrite = true;
      for (const line of text.split("\n")) {
        if (!line) continue;
        let entry;
        try {
          entry = openLocal(c, this.log, line);
        } catch {
          this.rewrite = true;
          break;
        }
        if (entry.type !== "projection-change" || entry.count > this.history.count)
          throw Error("Invalid local projection");
        for (const row of entry.set) {
          known(row);
          this.disk.set(row.path, row);
        }
        for (const path of entry.remove) this.disk.delete(path);
        for (const [path, mark] of entry.marks) this.marks.set(path, mark);
        for (const path of entry.unmark) this.marks.delete(path);
      }
    }
    // Older checkpoints and logs are left over from a crash mid-rewrite.
    if (!legacy)
      for (const name of store.list("journal")) {
        const key = "journal/" + name;
        if (key !== this.log && key !== this.state) void store.remove(key);
      }
    this.disk.changed.clear();
    this.marks.changed.clear();
    this.send = (payload) => {
      const frame = enqueue(payload);
      this.accept(frame);
      return frame.id;
    };
    this.pending = this.history.count > 0;
  }
  accept(frame) {
    if (this.history.add(frame)) this.pending = true;
  }
  // A live editor can be ahead of Obsidian's last save. Revisit that
  // difference on open or close without scheduling work for ordinary reads.
  checkEditorVersion(path) {
    const row = this.disk.get(path);
    if (!row || this.pending) return;
    const bodies = this.history.files.get(row.file)?.bodies;
    const saved = parents(row);
    if (
      bodies &&
      (bodies.size !== saved.length || saved.some((id) => !bodies.has(id)))
    )
      this.pending = true;
  }
  // Vault I/O is async on mobile. Serialize every operation that reads or
  // writes the vault so a scan can never interleave with a projection.
  lock = Promise.resolve();
  serial(run) {
    const next = this.lock.then(run, run);
    this.lock = next.catch(() => {});
    return next;
  }
  // Append what changed since the last save. Rewrite the whole checkpoint
  // when its log has grown large, or when given a new set of rows.
  save(rows = this.disk) {
    const disk = this.disk,
      marks = this.marks;
    if (
      rows !== disk ||
      this.rewrite ||
      !this.store.append ||
      this.logBytes > Math.max(logLimit, this.checkpointBytes)
    )
      return this.checkpoint(rows);
    if (!disk.changed.size && !marks.changed.size) return Promise.resolve();
    const entry = {
      type: "projection-change",
      count: this.history.count,
      set: [],
      remove: [],
      marks: [],
      unmark: [],
    };
    for (const path of disk.changed) {
      const row = disk.get(path);
      if (row) entry.set.push(row);
      else entry.remove.push(path);
    }
    for (const path of marks.changed) {
      const mark = marks.get(path);
      if (mark) entry.marks.push([path, mark]);
      else entry.unmark.push(path);
    }
    disk.changed.clear();
    marks.changed.clear();
    const line = sealLocal(this.c, this.log, entry) + "\n";
    this.logBytes += line.length;
    return this.store.append(this.log, line);
  }
  checkpoint(rows) {
    const generation = ++this.generation;
    // A new set of rows (first sync) makes the old scan marks meaningless.
    if (rows !== this.disk) this.marks.clear();
    const text = sealLocal(this.c, this.state, {
      type: "projection",
      count: this.history.count,
      generation,
      rows: [...rows.values()],
      marks: [...this.marks],
    });
    this.checkpointBytes = text.length;
    this.logBytes = 0;
    this.disk.changed.clear();
    this.marks.changed.clear();
    this.rewrite = false;
    const done = this.store.write(this.state, text);
    // Only once this checkpoint is on disk, remove what it replaces.
    void done
      .then(() => {
        for (const name of this.store.list("journal")) {
          const n = Number(/^projection-(\d+)\./.exec(name)?.[1]);
          if (n < generation) void this.store.remove("journal/" + name);
        }
        for (const old of ["projection.json", "marks.json"])
          if (this.store.has(old)) void this.store.remove(old);
      })
      .catch(() => {});
    return done;
  }
  hash(row) {
    if (row.others?.length && this.history.textBodies(row))
      return digest(this.history.content(row));
    return this.history.revisions.get(row.body).hash;
  }
  expect(row) {
    let versions = this.echoes.get(row.file);
    if (!versions) this.echoes.set(row.file, (versions = new Map()));
    const hash = this.hash(row);
    versions.set(hash, row);
    if (versions.size > 128) versions.delete(versions.keys().next().value);
  }
  // After a restart the in-memory autosave list is gone. Only adopt an
  // exact save from this device's live edits based on the checkpointed row.
  savedEdit(row, hash) {
    const base = parents(row).sort();
    for (const head of this.history.files.get(row.file).bodies) {
      let rev = this.history.revisions.get(head);
      let match;
      while (rev?.patch && !rev.imported && rev.device === this.c.device) {
        if (!match && rev.hash === hash) match = rev.id;
        if (
          rev.parents.length === base.length &&
          rev.parents.every((id, i) => id === base[i])
        ) {
          if (match) return match;
          break;
        }
        if (rev.parents.length !== 1 || base.includes(rev.id)) break;
        rev = this.history.revisions.get(rev.parent);
      }
    }
  }
  setPhoto(pixels) {
    if (!validPhoto(pixels)) throw Error("Invalid thumbnail");
    const current = this.history.profiles.get(this.c.device);
    if ((current?.pixels ?? null) === pixels) return;
    const sequence = (current?.sequence ?? 0) + 1;
    if (!Number.isSafeInteger(sequence)) throw Error("Invalid profile counter");
    this.send({ type: "profile", sequence, pixels });
  }
  edit(row, update, text) {
    return this.commitEdit(this.prepareEdit(row, update, text));
  }
  /** @param {Version} row */
  prepareEdit(row, update, text, revision = id()) {
    const current = this.disk.get(row.path);
    if (
      !current ||
      current.file !== row.file ||
      !this.history.collaborative(row)
    )
      throw Error("Unbound note");
    const bytes = encodeText(text, this.history.note(row).crlf);
    return {
      id: revision,
      kind: "edit",
      at: Date.now(),
      path: row.path,
      file: row.file,
      parent: row.body,
      others: row.others,
      ...delta(update, bytes),
    };
  }
  /** @returns {Version} */
  commitEdit(op) {
    const current = this.disk.get(op.path);
    if (!current || current.file !== op.file) throw Error("Unbound note");
    batches([op], this.send);
    const next = { ...current, body: op.id, others: undefined };
    this.expect(next);
    return next;
  }
  // Obsidian supplies oldPath even for directory renames. Derive moves only
  // from explicit events, never by matching hashes of similarly named files.
  rename(moves, dirty) {
    const moved = new Map();
    for (const [from, to] of moves) {
      for (const [path, row] of [...this.disk]) {
        if (path !== from && !path.startsWith(from + "/")) continue;
        const dest = to + path.slice(from.length);
        if (!supported(dest) || this.disk.has(dest)) continue;
        this.disk.delete(path);
        this.missing.delete(path);
        this.clearHold(path);
        this.disk.set(dest, { ...row, path: dest });
        moved.set(row.file, {
          id: id(),
          file: row.file,
          parent: row.name,
          others: row.aliases,
          kind: "move",
          path: dest,
          at: Date.now(),
        });
        if (fold(path) === fold(dest)) dirty.delete(path);
        dirty.add(dest);
      }
    }
    batches([...moved.values()], this.send);
    for (const op of moved.values()) {
      const row = this.disk.get(op.path);
      row.name = op.id;
      delete row.aliases;
    }
    return moved.size > 0;
  }
  /** @param {Iterable<string>} dirty @param {Version} [deletion] */
  async capture(dirty, deletion) {
    const ops = [];
    let matches,
      adopted = false;
    for (const path of dirty) {
      if (!supported(path) || path === this.c.note) continue;
      let bytes, stat;
      try {
        // Taken before the read: a later write changes the modified time.
        stat = await this.io.stat?.(path);
        bytes = await this.io.read(path);
      } catch (error) {
        this.readFailed(path, error);
        continue;
      }
      // Read the projection after the await: a live editor may have
      // advanced this row while the bytes were loading.
      const row = this.disk.get(path);
      if (this.held.has(path)) this.pending = true;
      this.clearHold(path);
      if (!bytes) {
        // Authorization belongs to the exact local version from the prompt.
        // A rename, replacement or edit during the prompt invalidates it.
        if (
          bytes === undefined &&
          row &&
          row === deletion &&
          !this.missing.has(path)
        ) {
          this.publishRemoval(row);
          adopted = true;
        } else if (row) this.missing.add(path);
        continue;
      }
      this.missing.delete(path);
      const hash = digest(bytes);
      const versions = row && this.echoes.get(row.file);
      const echo = versions?.get(hash);
      if (echo) {
        this.disk.set(path, { ...row, body: echo.body, others: echo.others });
        for (const key of versions.keys()) {
          versions.delete(key);
          if (key === hash) break;
        }
        adopted = true;
        this.pending = true;
        continue;
      }
      if (row && this.hash(row) === hash) {
        if (stat) {
          this.marks.set(path, { ...stat, body: bodyKey(row) });
          this.marked++;
        }
        continue;
      }
      const saved = row && this.savedEdit(row, hash);
      if (saved) {
        this.disk.set(path, { ...row, body: saved, others: undefined });
        adopted = true;
        this.pending = true;
        continue;
      }
      // An interrupted run may have installed the correct bytes but missed
      // the projection checkpoint. Adopt that verified version once.
      if (this.history.files.size) {
        matches ??= new Map(
          [...this.history.targets().values()].map((target) => [
            target.path,
            target,
          ]),
        );
        const known = matches.get(path);
        if (known?.others?.length) await this.history.warm(known, true);
        if (
          known &&
          (!row || row.file === known.file) &&
          hash === this.hash(known)
        ) {
          this.disk.set(path, known);
          adopted = true;
          continue;
        }
      }
      const rev = id();
      const text = importable(path, bytes);
      let change;
      if (row && text && this.history.collaborative(row)) {
        await this.history.warm(row);
        change = importChange(this.history.note(row), bytes);
      } else
        change = {
          text: !row && text,
          data: await describe(bytes, this.send, this.store, !row && text),
        };
      ops.push({
        id: rev,
        file: row?.file ?? rev,
        parent: row?.body,
        others: row?.others,
        kind: row ? "edit" : "create",
        path,
        at: Date.now(),
        ...change,
      });
    }
    batches(ops, this.send);
    for (const op of ops) {
      this.disk.set(op.path, {
        file: op.file,
        name: this.disk.get(op.path)?.name ?? op.id,
        aliases: this.disk.get(op.path)?.aliases,
        body: op.id,
        path: op.path,
      });
    }
    return adopted || ops.length > 0;
  }
  /** @param {{all?:boolean, paths?:string[], moves?:[string,string][], deletions?:Version[], busy?:Set<string>, project?:boolean, budget?:number}} [options] */
  // Frames a sync reads stay in memory until it ends, so its own reads
  // can't push each other out and make it wait on disk again.
  sync(options) {
    return this.serial(async () => {
      this.history.holding++;
      try {
        return await this.syncNow(options);
      } finally {
        this.history.holding--;
        this.history.trim();
      }
    });
  }
  async syncNow({
    all = false,
    paths = [],
    moves = [],
    deletions = [],
    busy = new Set(),
    project = true,
    budget = Infinity,
  } = {}) {
    if (this.awaitingFirstSync) return;
    // Competing versions are compared by their merged text. Read what
    // that needs first, since the comparisons below are synchronous.
    for (const row of this.disk.values())
      if (row.others?.length) await this.history.warm(row, true);
    const dirty = new Set(paths.map((p) => p.normalize("NFC")));
    moves = moves.map((pair) => pair.map((p) => p.normalize("NFC")));
    busy = new Set([...busy].map((p) => p.normalize("NFC")));
    if (!all) {
      let slots = budget;
      for (const [path, entry] of this.retries) {
        if (slots <= 0) break;
        if (entry.at <= Date.now()) {
          dirty.add(path);
          slots--;
        }
      }
    }
    let changed = this.rename(moves, dirty);
    if (all) {
      this.fullScan = true;
      const found = await this.io.scan();
      // Recover case-only changes missed while Obsidian was closed.
      // Never infer moves between two distinct existing names.
      if (this.io.recase) {
        const names = new Map(),
          present = new Set(found);
        for (const path of found) {
          const key = fold(path);
          names.set(key, names.has(key) ? null : path);
        }
        const cases = [];
        for (const path of this.disk.keys()) {
          const actual = names.get(fold(path));
          if (actual && !present.has(path) && !this.disk.has(actual))
            cases.push([path, actual]);
        }
        if (this.rename(cases, dirty)) changed = true;
      }
      this.backlog = [
        ...new Set([...this.disk.keys(), ...found, ...this.held]),
      ];
    }
    // A scan or a group of deletions always needs review.
    const deletion =
      !all &&
      !this.scanning &&
      deletions.length === 1 &&
      !this.held.has(deletions[0].path)
        ? deletions[0]
        : undefined;
    if (this.scanning) {
      // A scan reads and hashes a file only if its size or modified time
      // differs from when its content last matched this device's record.
      const checks = Number.isFinite(budget) ? 256 : Infinity;
      // Each check is a file call. Run a bounded batch at once.
      for (
        let read = 0, seen = 0;
        this.backlog.length && read < budget * 6 && seen < checks;
      ) {
        const chunk = this.backlog.splice(0, Math.min(24, checks - seen));
        seen += chunk.length;
        const same = await Promise.all(chunk.map((p) => this.unchanged(p)));
        for (const [k, path] of chunk.entries())
          if (!same[k]) {
            dirty.add(path);
            read++;
          }
      }
    }
    try {
      if (await this.capture(dirty, deletion)) changed = true;
    } catch (error) {
      // History was still loading. Paths this scan found changed are
      // checked again on the retry, not only the caller's.
      if (/not loaded/.test(String(error?.message)) && (all || this.scanning))
        for (const path of dirty)
          if (!this.backlog.includes(path)) this.backlog.unshift(path);
      throw error;
    }
    // Obsidian's in-memory index is only trusted for the first full scan
    // of a session. Later scans look at the disk itself.
    if (this.fullScan && !this.backlog.length) this.quickScan = false;
    // Save as the scan goes, so a closed app keeps most of its work.
    if (!this.backlog.length || this.marked >= 256) this.saveMarks();
    if (changed) this.save();
    if (this.scanning || !project || (!this.pending && !this.held.size)) return;
    await this.project(busy, budget);
    if (this.pending && !Number.isFinite(budget))
      await this.project(busy, budget);
  }
  // Size and modified time of each file when its content last matched its
  // row. Kept on this device only.
  marks = new Tracked();
  // Marks changed since the last save.
  marked = 0;
  quickScan = true;
  fullScan = false;
  async unchanged(path) {
    const mark = this.marks.get(path),
      row = this.disk.get(path);
    if (
      !mark ||
      !row ||
      !this.io.stat ||
      mark.body !== bodyKey(row) ||
      this.held.has(path) ||
      this.missing.has(path)
    )
      return false;
    try {
      const quick = this.quickScan && this.io.quickStat?.(path);
      if (quick && quick.size === mark.size && quick.mtime === mark.mtime)
        return true;
      const stat = await this.io.stat(path);
      return !!stat && stat.size === mark.size && stat.mtime === mark.mtime;
    } catch {
      return false;
    }
  }
  saveMarks() {
    if (!this.marked) return;
    this.marked = 0;
    for (const path of this.marks.keys())
      if (!this.disk.has(path)) this.marks.delete(path);
    this.save();
  }
  waiting(path) {
    return (
      this.writeRetries.get(path)?.at > Date.now() ||
      this.retries.get(path)?.at > Date.now()
    );
  }
  writeFailed(path) {
    this.hold(
      path,
      "Couldn’t restore this file. Check free space and file access.",
    );
    this.waitingToApply.delete(path);
    const delay = Math.min(
      60000,
      (this.writeRetries.get(path)?.delay ?? 1200) * 2,
    );
    this.writeRetries.set(path, { at: Date.now() + delay, delay });
  }
  async mergeHeads(row) {
    const bytes = await reconcile(this.history, row);
    if (!bytes) return;
    const change =
      this.history.collaborative(row) && importable(row.path, bytes)
        ? importChange(this.history.note(row), bytes)
        : { data: await describe(bytes, this.send, this.store, false) };
    // The original heads remain independently restorable from history.
    const revision = id();
    batches(
      [
        {
          id: revision,
          kind: "edit",
          at: Date.now(),
          path: row.path,
          file: row.file,
          parent: row.body,
          others: row.others,
          ...change,
        },
      ],
      this.send,
    );
    row.body = revision;
    delete row.others;
  }
  async project(busy, budget) {
    const targets = this.history.targets();
    const blocked = new Set();
    this.pending = false;
    for (const [path, before] of this.disk) {
      const dest = targets.get(before.file)?.path;
      if (!dest || dest === path || fold(dest) !== fold(path)) continue;
      if (
        !this.io.recase ||
        busy.has(path) ||
        busy.has(dest) ||
        this.disk.has(dest) ||
        this.waiting(path)
      ) {
        blocked.add(before.file);
        if (busy.has(path) || busy.has(dest))
          this.hold(path, "Close this note to finish syncing.");
        continue;
      }
      try {
        await this.io.recase(path, dest);
        this.disk.delete(path);
        this.disk.set(dest, { ...before, path: dest });
        this.clearHold(path);
        this.missing.delete(path);
        this.save();
      } catch {
        this.writeFailed(path);
        blocked.add(before.file);
      }
    }
    const desired = new Map(
      [...targets.values()].map((row) => [row.path, row]),
    );
    const skip = new Set();
    const plan = [];
    let changed = false;
    for (const path of [...busy, ...this.missing]) {
      const tracked = this.disk.get(path);
      if (tracked) skip.add(tracked.file);
    }
    for (const path of new Set([...desired.keys(), ...this.disk.keys()])) {
      const before = this.disk.get(path),
        after = desired.get(path);
      if (after?.others?.length) await this.history.warm(after, true);
      if (
        blocked.has(before?.file) ||
        blocked.has(after?.file) ||
        this.waiting(path)
      ) {
        if (before) skip.add(before.file);
        if (after) skip.add(after.file);
        continue;
      }
      if (
        after?.others?.length &&
        (!before || bodyKey(before) !== bodyKey(after))
      ) {
        try {
          await this.mergeHeads(after);
        } catch {
          this.hold(path, "Couldn’t verify the competing versions.");
          skip.add(after.file);
          continue;
        }
      }
      // Load any saved state of an open note first, so its editor can
      // take this change now.
      if (busy.has(path) && before && after) {
        await this.history.warm(before, true);
        await this.history.warm(after, true);
      }
      if (
        busy.has(path) &&
        before &&
        after &&
        before.file === after.file &&
        !this.missing.has(path) &&
        this.history.collaborative(after) &&
        this.present?.(before, after)
      ) {
        if (
          (bodyKey(before) !== bodyKey(after) ||
            nameKey(before) !== nameKey(after)) &&
          this.hash(before) === this.hash(after)
        ) {
          this.disk.set(path, after);
          changed = true;
        }
        this.clearHold(path);
        continue;
      }
      if (
        before &&
        after &&
        bodyKey(before) === bodyKey(after) &&
        nameKey(before) === nameKey(after)
      )
        continue;
      const hold = () => {
        if (before) skip.add(before.file);
        if (after) skip.add(after.file);
      };
      if (this.missing.has(path)) {
        if (!after && before && !targets.has(before.file)) {
          // Another device already removed this same missing file.
          this.missing.delete(path);
          this.disk.delete(path);
          this.save();
        } else hold();
        continue;
      }
      if (busy.has(path)) {
        this.hold(path, "Close this note to finish syncing.");
        hold();
        continue;
      }
      if (plan.length >= budget) {
        this.pending = true;
        break;
      }
      try {
        const bytes = await this.io.read(path);
        if (this.disk.get(path) !== before) {
          // Changed underneath us (live edit or rename). Plan again.
          this.pending = true;
          continue;
        }
        if (!bytes && before) {
          this.missing.add(path);
          hold();
          continue;
        }
        if (bytes && (!before || digest(bytes) !== this.hash(before))) {
          // Capture an unreported write against the prior disk version
          // before a remote update can overwrite it.
          if (!before && after && digest(bytes) === this.hash(after)) {
            this.disk.set(path, after);
            this.clearHold(path);
            this.save();
            continue;
          }
          if (await this.capture([path])) this.save();
          this.pending = true;
          return;
        }
        plan.push({ path, before, after });
      } catch (error) {
        this.readFailed(path, error);
        hold();
      }
    }
    // Install destinations before removing old names. Never remove a source
    // on a failed destination write. Every revision remains in the archive.
    plan.sort((a, b) => Number(!a.after) - Number(!b.after));
    for (const { path, before, after } of plan) {
      if (skip.has(before?.file) || skip.has(after?.file)) continue;
      if (this.disk.get(path) !== before) {
        this.pending = true;
        continue;
      }
      const expected = before && this.hash(before);
      try {
        if (!after || this.hash(after) !== expected) {
          let bytes;
          try {
            bytes = after && (await this.history.loadContent(after));
          } catch {
            this.hold(
              path,
              "Couldn’t verify this saved version. Your local file hasn’t changed.",
            );
            this.waitingToApply.delete(path);
            if (before) skip.add(before.file);
            if (after) skip.add(after.file);
            continue;
          }
          if (this.disk.get(path) !== before) {
            this.pending = true;
            if (after) skip.add(after.file);
            continue;
          }
          await this.io.replace(path, expected, bytes);
        }
        if (after) this.disk.set(path, after);
        else this.disk.delete(path);
        this.clearHold(path);
        changed = true;
      } catch {
        this.writeFailed(path);
        if (before) skip.add(before.file);
        if (after) skip.add(after.file);
      }
    }
    if (this.io.recovered?.size) {
      const found = [...this.io.recovered];
      this.io.recovered.clear();
      if (await this.capture(found)) changed = true;
    }
    if (changed) this.save();
  }
  confirmDelete(path, body) {
    return this.serial(() => this.confirmDeleteNow(path, body));
  }
  async confirmDeleteNow(path, body) {
    const row = this.disk.get(path);
    if (
      !this.missing.has(path) ||
      row?.body !== body ||
      (await this.io.read(path)) !== undefined ||
      this.disk.get(path) !== row
    )
      throw Error("The file changed. Review it again.");
    this.publishRemoval(row);
    this.save();
  }
  publishRemoval(row) {
    const { path } = row;
    batches(
      [
        {
          id: id(),
          file: row.file,
          kind: "remove",
          path,
          parent: row.body,
          others: row.others,
          at: Date.now(),
        },
      ],
      this.send,
    );
    this.disk.delete(path);
    this.missing.delete(path);
  }
  undoMissing(path, body) {
    return this.serial(() => this.undoMissingNow(path, body));
  }
  async undoMissingNow(path, body) {
    const row = this.disk.get(path);
    if (!this.missing.has(path) || row?.body !== body)
      throw Error("The file changed. Review it again.");
    await this.io.replace(path, undefined, await this.history.loadContent(row));
    this.missing.delete(path);
    this.pending = true;
  }
  /** @returns {Promise<string>} */
  async restore(rev) {
    const op = this.history.revisions.get(rev);
    const bytes = await this.history.loadBytes(rev);
    return this.saveCopy(op.path, bytes);
  }
  saveCopy(path, bytes, alwaysCopy = false) {
    return this.serial(() => this.saveCopyNow(path, bytes, alwaysCopy));
  }
  async saveCopyNow(path, bytes, alwaysCopy) {
    if (this.awaitingFirstSync)
      throw Error("Finish connecting this vault first.");
    let dest = path;
    const reserved = new Set(
      [...this.history.targets().values()].map((row) => row.path),
    );
    const occupied = async (path) =>
      this.disk.has(path) ||
      reserved.has(path) ||
      (await this.io.read(path)) !== undefined;
    for (let i = 1; (alwaysCopy && i === 1) || (await occupied(dest)); i++)
      dest = path.replace(
        /(\.[^.]+)$/,
        " (restored" + (i > 1 ? " " + i : "") + ")$1",
      );
    await this.io.replace(dest, undefined, bytes);
    await this.capture([dest]);
    this.save();
    return dest;
  }
}
