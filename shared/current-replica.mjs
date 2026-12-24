// Projection and publication for a single fixed-roster alpha vault. No Node or
// editor dependencies. Keep the accepted remote boundary distinct from what
// has actually been installed on disk, including files held for review.
import { fileActions } from "./current-actions.mjs";
import { snapshotOutbox } from "./current-outbox.mjs";
import { journal, encode, decode } from "./current-journal.mjs";
import { id } from "./wire.mjs";
import {
  carry,
  checkpoint,
  coverage,
  covered,
  draw,
  groupSize,
  mark,
} from "./current-sweep.mjs";
import {
  conflictPath,
  fold,
  ChangingFile,
  supported,
  maxBytes,
} from "./files.mjs";
import {
  check,
  commitment,
  hash,
  inspectHead,
  maxChanges,
  publication,
  verifyHead,
} from "./current-wire.mjs";
import {
  confirmAuthor,
  IndexedFiles,
  inventory,
  openObject,
  openSaved,
  prepareBatch,
  signSuccessor,
  successor,
} from "./current-client.mjs";
import { mergeable, mergeLimit, mergeText } from "./text-merge.mjs";
import { fetchPages, openDownload } from "./current-pages.mjs";

const hashOrMissing = (bytes) => bytes && hash(bytes);
const data = (file) => file.bytes ?? Buffer.from(file.text);
function localValue(path, bytes) {
  if (/\.(md|txt|csv|json|base|canvas)$/i.test(path)) {
    const text = bytes.toString();
    if (Buffer.from(text).equals(bytes)) return { path, text };
  }
  return { path, bytes };
}

// Too large, locked or not downloaded yet. One such file must never stop the
// others from syncing.
class Unreadable extends Error {}

// Limit concurrent mobile file bridge calls. Always wait for every operation
// in the group before returning an error or starting another sync.
async function grouped(rows, work, afterGroup) {
  for (let i = 0; i < rows.length; i += groupSize) {
    const complete = await Promise.allSettled(
      rows.slice(i, i + groupSize).map(work),
    );
    const failed = complete.find((r) => r.status === "rejected");
    if (failed) throw failed.reason;
    for (const result of complete) result.value?.();
    if (afterGroup) await afterGroup();
  }
}

/**
 * Knowledge of text typed live, by path and content digest.
 * @typedef {{ relate(path: string, local: string, incoming: string): "local" | "incoming" | "wait" | undefined,
 *   renamed(from: string, to: string): void,
 *   borrowed(path: string, digest: string): boolean,
 *   hold(path: string, digest: string): boolean, publishing(path: string, digest: string): void,
 *   synced(path: string, digest: string, slot: string): void, wrote(path: string, digest: string): void }} Live
 */
/** @typedef {{sequence:number,files:number,writes:number,published:number,review:string[],more:boolean,left?:number,checking:boolean,remaining?:number}} SyncResult */
export async function currentReplica(
  c,
  {
    disk: files,
    store,
    remote,
    guard = (_name, _expected) => {},
    onConflict = (_path, _copy) => {},
    onUnreadable = (_path, _error) => {},
    onProgress = (_left) => {},
    live = /** @type {Live | undefined} */ (undefined),
    mode = "author",
    actions = mode === "paired",
    sweepBudget = {},
    yieldWork = async () => {},
    subtle = globalThis.crypto?.subtle,
  },
) {
  // A file still being written is read again soon. Any other failure only
  // concerns that file.
  const failed = (path, error) => {
    if (error instanceof ChangingFile) throw error;
    onUnreadable(path, error);
    throw new Unreadable(error.message);
  };
  const disk = Object.create(files, {
    read: {
      value: (path) => files.read(path).catch((error) => failed(path, error)),
    },
    matches: {
      get: () =>
        files.matches &&
        ((path, digest) =>
          files.matches(path, digest).catch((error) => failed(path, error))),
    },
  });
  const storage = journal(c, store, subtle);
  const pin =
    mode === "paired"
      ? c.activation.token
      : mode === "author"
        ? c.inviter
        : undefined;
  const outbox = snapshotOutbox(store);
  const events = actions ? fileActions(c, store) : undefined;
  let state = await storage.load({ lazy: true }),
    busy = false,
    cold = true,
    auditDue = false;
  await outbox.recover(state.pending);
  // These authenticated records describe the last installation, never the
  // current disk contents. The receiver matches slot, version, batch and
  // author against the signed inventory before reusing a record. Only
  // project() may decide whether local bytes can be replaced or published.
  let vouched;
  const resume = async () => {
    await materialize();
    const confirmedBy = vouched === state ? pin : state.confirmedBy;
    return { files: new Map(state.rows), confirmedBy };
  };
  let receive = openDownload(c, mode, resume);
  let cache = new Map();
  // Files found on this device that did not fit in the last upload.
  let waiting = new Set();
  // Slots written by the download that this pass started with.
  let arrived = new Set();
  let rotation;
  // An untouched note is its own last synced version. Only one with changes
  // that have not synced yet needs that text kept beside it.
  async function remember(path, version, bytes) {
    if (mergeable(path) && bytes.length <= mergeLimit)
      await storage.keepCopy(version, bytes);
  }
  async function rowFor(path) {
    const row = state.rows
      ? state.rows.find(([, r]) => r.path === path)
      : (await storage.lookup([path])).get(fold(path));
    return row?.[1].path === path ? row : undefined;
  }
  // Called for every change in an open note. The editor saves a moment later,
  // so the file still holds the synced text at the first one.
  let typed = new Set(),
    typedSince,
    early = [];
  async function editing(path) {
    if (typedSince !== state) {
      typedSince = state;
      typed = new Set();
    }
    if (!mergeable(path) || typed.has(path)) return;
    typed.add(path);
    const bytes = await disk.read(path);
    if (!bytes || bytes.length > mergeLimit) return;
    if (!(await matched(path, bytes))) early.push([path, bytes]);
  }
  async function matched(path, bytes) {
    const sent = state.pending?.entries.find(([, f]) => f?.path === path);
    const row = await rowFor(events?.from(path) ?? path);
    const digest = hashOrMissing(bytes);
    const known = [sent, row].flatMap((entry) => entry?.[1] ?? []);
    const file = known.find((file) => file.digest === digest);
    if (file) await remember(path, file.version, bytes);
    return !!file;
  }
  // Typing can start in a note that this pass has installed but not recorded
  // yet, or just before a rename is. Look again when that is done.
  async function recheck() {
    const waiting = early;
    early = [];
    const missed = [];
    for (const [path, bytes] of waiting)
      if (!(await matched(path, bytes))) missed.push([path, bytes]);
    return missed;
  }
  // The text both edits started from. Without a sound copy of that very
  // version, the two edits are kept side by side.
  async function lastSynced(slot, row) {
    const copy = await storage.readCopy(row.version).catch(() => undefined);
    if (copy && hash(copy) === row.digest) return copy;
    // A server from before beta 26 may still have it.
    return (
      remote.base && openSaved(c, slot, row, await remote.base(row.version))
    );
  }
  function unsaved(path, digest) {
    try {
      guard(path, digest);
      return false;
    } catch {
      return true;
    }
  }
  // Whether a file, and any editor showing it, still is this version.
  async function untouched({ path, digest }) {
    const bytes = await disk.read(path).catch(() => undefined);
    return hashOrMissing(bytes) === digest && !unsaved(path, digest);
  }
  // Drop a copy once its note has synced. A few at a time, since beta 26
  // left one for every note.
  async function prune() {
    const copies = state.rows ? storage.copies() : [];
    if (!copies.length) return;
    const needed = new Set(
      [
        ...Object.values(state.merged ?? {}).map(({ row }) => row),
        ...(state.pending?.entries ?? []).flatMap(([, file]) => file ?? []),
      ].map(({ version }) => storage.copyName(version)),
    );
    const rows = new Map(
      state.rows.map(([, row]) => [storage.copyName(row.version), row]),
    );
    let left = 50;
    for (const name of copies) {
      if (needed.has(name)) continue;
      const row = rows.get(name);
      if (row && !(await untouched(row))) continue;
      typedSince = undefined;
      await store.remove(name);
      if (!--left) return;
    }
  }
  async function commit(next) {
    const prior = state.pending;
    await storage.save(next);
    state = next;
    // The journal now vouches for every file. Start the next download from
    // it instead of keeping the contents of the whole vault in memory.
    if (pin && next.confirmedBy === pin && !next.pending)
      receive = openDownload(c, mode, resume);
    if (prior && !next.pending) await outbox.retire(prior.bodies);
  }
  async function save(next) {
    const sweep = carry(state.sweep, state.rows, next.rows);
    if (sweep) next.sweep = sweep;
    if (state.rows !== next.rows) rotation = undefined;
    await commit(next);
  }
  let indexedRows, index;
  async function materialize(background = false) {
    if (!state.rows)
      state.rows = await storage.materialize(
        background ? yieldWork : undefined,
      );
  }
  function installedView() {
    if (indexedRows !== state.rows) {
      index = new IndexedFiles(state.rows);
      indexedRows = state.rows;
    }
    return { sequence: state.sequence, names: state.names, files: index };
  }
  // Rebuild the complete inventory from the last confirmed one. Its root is
  // checked against the signed head like any other, so a wrong or incomplete
  // list of changes can only cause a full download.
  async function expand({ gone, since, lease, ...snapshot }) {
    check(since === state.sequence && Array.isArray(gone), "Wrong changes");
    await materialize();
    const files = new Map(state.rows);
    for (const slot of gone) files.delete(slot);
    for (const [batch, slot, version, author] of snapshot.rows)
      files.set(slot, { batch, version, author });
    const { sequence, names } = snapshot;
    return { lease, ...inventory({ sequence, names, files }) };
  }
  // Rows that a pass had to leave behind the view it saw, because they wait
  // for review or for room in an upload.
  const outdated = (rows, view) =>
    rows
      .filter(([slot, row]) => view.files.get(slot)?.version !== row.version)
      .map(([slot]) => slot);
  // The server was restored from a backup, so its files may be older than the
  // ones here. Compare both with what the backup held. A file changed only on
  // this device since then becomes a local edit of the backup's version. One
  // changed only on the server keeps its row and updates as usual. Without a
  // row the file on disk counts as new, so its text is never replaced.
  async function rebase({ view, root, counter, restored = [] }) {
    await materialize();
    const held = new Map(restored);
    // A journal from before beta 28 does not say which rows are behind.
    const behind = new Set(
      state.behind ??
        (state.confirmedBy === pin ? [] : state.rows.map(([slot]) => slot)),
    );
    const intents = await events.list();
    const rows = [];
    for (const [slot, row] of state.rows) {
      const theirs = view.files.get(slot);
      const before = held.get(slot);
      if (row.version === (theirs?.version ?? before) || row.version === before)
        rows.push([slot, row]);
      else if (theirs) {
        const { path, version, batch, author } = theirs;
        const digest = theirs.digest ?? hash(data(theirs));
        // A row left behind may be older than the backup itself.
        if (version === before && !behind.has(slot)) {
          const at = intents.has(slot) ? intents.get(slot).to : row.path;
          if (at !== path) await events.record({ slot, path, version }, at);
          const size = theirs.size ?? data(theirs).length;
          const binary = theirs.binary ?? !!theirs.bytes;
          rows.push([
            slot,
            { path, version, batch, author, binary, size, digest },
          ]);
        } else if (digest === row.digest) rows.push([slot, row]);
      }
    }
    await save({
      ...state,
      counter: counter ?? state.counter,
      sequence: view.sequence,
      names: view.names,
      root,
      rows,
      behind: outdated(rows, view),
      merged: undefined,
      confirmedBy: undefined,
    });
  }
  // Most of a first download is files that nothing here competes with. Write
  // each page to disk and record it before asking for the next one. That
  // keeps memory small, and closing the app never starts it over. Any file
  // that needs a decision is left for the normal pass.
  async function install({ rows }, verify) {
    await materialize();
    const known = new Set(state.rows.map(([slot]) => slot));
    const fresh = new Map();
    for (const [batch, slot, version, author] of rows)
      if (!known.has(slot) && Object.hasOwn(c.keys, author))
        fresh.set(version, { batch, slot, version, author });
    // A few new files are held in memory together, like any other change.
    if (fresh.size <= 8) return;
    verify();
    const names = new Set(state.rows.map(([, row]) => fold(row.path)));
    for (const { path, to } of (await events.list()).values())
      for (const name of [path, to]) if (name) names.add(fold(name));
    const sound = state.confirmedBy === pin || !state.rows.length;
    const batches = new Set([...fresh.values()].map(({ batch }) => batch));
    const groups = new Map();
    let left = fresh.size;
    // What arrived before a connection was lost, and is still needed.
    const kept = cache;
    const store = new Map();
    async function place(version) {
      const { slot, ...row } = fresh.get(version);
      const group = groups.get(row.batch);
      check(
        group.device === row.author &&
          group.ops.some(([s, , next]) => s === slot && next === version),
        "Wrong publication",
      );
      const file = openObject(c, row.author, slot, store.get(version));
      const { path } = file;
      const bytes = data(file);
      const digest = hash(bytes);
      if (names.has(fold(path))) return;
      const actual = await disk.read(path);
      if (actual && hash(actual) !== digest) return;
      if (!actual) {
        guard(path, undefined);
        live?.wrote(path, digest);
        await disk.replace(path, undefined, bytes, () =>
          guard(path, undefined),
        );
      }
      return () => {
        cache.delete(version);
        names.add(fold(path));
        const { mtime } = disk.quickStat?.(path) ?? {};
        const binary = !!file.bytes;
        const size = bytes.length;
        const added = { path, ...row, binary, size, digest, mtime };
        placed.push([slot, added]);
        arrived.add(slot);
        live?.synced(path, digest, slot);
      };
    }
    let placed = [];
    async function keep() {
      if (!placed.length) return;
      const added = placed;
      placed = [];
      await save({
        ...state,
        rows: [...state.rows, ...added],
        confirmedBy: undefined,
      });
    }
    async function arrive(keys) {
      for (const key of keys) {
        cache.set(key, store.get(key));
        if (batches.has(key)) groups.set(key, publication(c, store.get(key)));
      }
      const versions = keys.filter((key) => !batches.has(key));
      try {
        await grouped(
          versions,
          (version) =>
            place(version).catch((error) => {
              if (!(error instanceof Unreadable)) throw error;
            }),
          () => (placed.length >= 32 ? keep() : undefined),
        );
      } finally {
        await keep();
      }
      for (const key of keys) store.delete(key);
      onProgress((left -= versions.length));
    }
    const wanted = [
      ...Array.from(batches, (batch) => ["batch", batch]),
      ...Array.from(fresh.keys(), (version) => ["body", version]),
    ];
    const here = new Set();
    for (const [, key] of wanted)
      if (kept.has(key) && kept.has(fresh.get(key)?.batch ?? key)) {
        here.add(key);
        store.set(key, kept.get(key));
      }
    // The check at the end also needs the uploads of files already written.
    const current = new Set(rows.flatMap(([batch, , body]) => [batch, body]));
    cache = new Map([...kept].filter(([key]) => current.has(key)));
    await arrive([...here]);
    await fetchPages(
      wanted.filter(([, key]) => !here.has(key)),
      (items) => remote.read(items),
      store,
      arrive,
    );
    if (!arrived.size) return;
    if (sound) vouched = state;
    receive = openDownload(c, mode, resume);
  }
  async function fetchView(complete = false) {
    const challenge = id();
    arrived = new Set();
    const knownRoot =
      pin && state.confirmedBy === pin && !state.pending && !state.held.length
        ? state.root
        : undefined;
    const reply = await remote.snapshot(
      challenge,
      knownRoot,
      knownRoot && !complete ? state.sequence : undefined,
    );
    const { proof, unchanged } = reply;
    let { snapshot } = reply;
    if (unchanged === true) {
      check(knownRoot && !snapshot, "Unexpected confirmation");
      if (mode === "paired") verifyHead(c, proof, knownRoot);
      else confirmAuthor(c, challenge, proof, knownRoot);
      return {
        view: state.rows ? installedView() : undefined,
        unchanged: true,
        root: knownRoot,
      };
    }
    const partial = snapshot.since !== undefined;
    // Older servers do not send how many uploads they have from this device.
    const { counter, restored } = snapshot;
    const lost = counter < state.counter;
    let valid = !partial;
    let failed = true;
    try {
      if (partial) {
        check(knownRoot && !complete && !lost, "Unexpected changes");
        snapshot = await expand(snapshot);
      }
      const root = commitment(snapshot);
      if (partial) verifyHead(c, proof, root);
      valid = true;
      // A signed inventory that does not continue the one installed here can
      // only come from a server that went back to a backup.
      const older =
        snapshot.sequence < state.sequence || snapshot.names < state.names;
      const other =
        !!state.root &&
        snapshot.sequence === state.sequence &&
        root !== state.root;
      const back = older || other || lost || complete;
      if (back) {
        check(events, older ? "Snapshot rollback" : "Conflicting snapshot");
        verifyHead(c, proof, root);
        receive = openDownload(c, mode, resume);
      }
      if (events && !back) {
        // The plugin was reinstalled, or its folder came from a backup. The
        // server knows how many uploads this device has already made.
        if (counter > state.counter && !state.pending)
          state = { ...state, counter };
        await install(snapshot, () => verifyHead(c, proof, root));
      }
      const view = await receive(
        { inviter: c.inviter, challenge, proof, snapshot },
        (items) => remote.read(items),
        cache,
      );
      cache = new Map();
      failed = false;
      return { view, root, back, counter, restored };
    } catch (error) {
      if (valid) throw error;
    } finally {
      try {
        await remote.release(snapshot.lease);
      } catch (error) {
        // Without a connection, report what went wrong first.
        if (!failed) throw error;
      }
    }
    return fetchView(true);
  }

  // One durable frozen batch per installation. An interrupted reply can be
  // retried byte for byte. Only a signed view can advance the disk baseline.
  async function send() {
    const { packet, entries } = state.pending;
    const bodies = await outbox.load(state.pending);
    const accepted = await remote.publish({
      packet: decode(packet),
      ...(mode === "paired" ? { head: decode(state.pending.head) } : {}),
      bodies,
    });
    if (accepted === false) {
      await save({ ...state, pending: undefined });
      return false;
    }
    // This device signed the exact inventory its write produces, so the
    // receipt completes it. Later changes arrive with the next snapshot.
    check(accepted === state.sequence + 1, "Invalid receipt");
    // If typing went on during the upload, the text just sent is what the
    // next change starts from.
    let sent = 0;
    for (const [slot, file] of entries) {
      if (!file) continue;
      const body = bodies[sent++];
      if (!mergeable(file.path) || (await untouched(file))) continue;
      const text = openSaved(c, slot, { ...file, author: c.device }, body);
      if (text) await remember(file.path, file.version, text);
    }
    const bytes = decode(packet);
    const batch = hash(bytes);
    const rows = new Map(state.rows);
    for (const [slot, file] of entries) {
      if (file === null) rows.delete(slot);
      else
        rows.set(slot, {
          binary: false,
          ...file,
          batch,
          author: c.device,
          mtime: disk.quickStat?.(file.path)?.mtime,
        });
    }
    await save({
      ...state,
      sequence: accepted,
      names: state.names + Number(publication(c, bytes).names !== null),
      root:
        state.pending.root ??
        inspectHead(c, decode(state.pending.head), c.activation.token).root,
      counter: state.counter + 1,
      rows: [...rows],
      pending: undefined,
    });
    for (const [slot, file] of entries)
      if (file) live?.synced(file.path, file.digest, slot);
    return true;
  }

  // Calling code owns the single writer lock for the whole pass, including
  // any priority work between read groups.
  /**
   * @param {Set<string> | undefined} dirty Omit to rescan every path.
   * @returns {Promise<SyncResult>}
   */
  async function reconcile(dirty, checking = false) {
    if (state.pending) await send();
    const intents = await events?.list();
    if (dirty) {
      dirty = new Set([...dirty, ...waiting]);
      for (const { path, to } of intents?.values() ?? [])
        for (const name of [path, to]) if (name) dirty.add(name);
    }
    const fetched = await fetchView();
    if (fetched.back) {
      await rebase(fetched);
      return reconcile(undefined, checking);
    }
    const { root, unchanged } = fetched;
    // A fresh signature authenticates the saved root. Check only the
    // requested rows on a clean restart. Any discrepancy needs the complete
    // namespace and a stable read before we can publish or replace anything.
    if (
      !state.rows &&
      unchanged &&
      dirty &&
      dirty.size <= maxChanges &&
      !intents?.size
    ) {
      const wanted = [...dirty].filter(supported);
      const rows = await storage.lookup(wanted);
      let clean = true;
      for (const path of wanted) {
        const row = rows.get(fold(path))?.[1];
        if (!row || row.path !== path) {
          clean = false;
          break;
        }
        const same = disk.matches
          ? disk.matches(path, row.digest)
          : disk
              .read(path)
              .then((bytes) => hashOrMissing(bytes) === row.digest);
        if (!(await same.catch(() => false))) {
          clean = false;
          break;
        }
      }
      if (clean)
        return {
          checking,
          sequence: state.sequence,
          files: storage.count,
          writes: 0,
          published: 0,
          review: [],
          more: false,
        };
    }
    await materialize();
    const view = fetched.view ?? installedView();
    const full = !dirty;
    const paths = new Set(full ? await disk.scan() : dirty);
    const prior = unchanged ? view.files : new Map(state.rows),
      installed = unchanged ? undefined : new Map(prior);
    const held = new Set(state.held);
    // Leave a change that needs an unreadable file for when it can be read.
    const attempt = async (path, work) => {
      try {
        return await work();
      } catch (error) {
        if (!(error instanceof Unreadable)) throw error;
        review.add(path);
      }
    };
    // A file that cannot be read is reported and tried again later.
    const readable =
      (work) =>
      async (...args) => {
        try {
          return await work(...args);
        } catch (error) {
          if (!(error instanceof Unreadable)) throw error;
        }
      };
    const seen = new Set(),
      review = new Set(),
      changes = [],
      audit = [];
    const later = new Set();
    let writes = 0,
      more = false,
      moving = false,
      bytes = 0,
      exact = true;
    // Recheck open editors at the adapter's write boundary as well.
    async function write(path, from, to) {
      const expected = hashOrMissing(from);
      if (expected === hash(to)) return;
      guard(path, expected);
      live?.wrote(path, hash(to));
      await disk.replace(path, expected, to, () => guard(path, expected));
      writes++;
    }
    // One batch, or a single larger file.
    const room = (size) =>
      changes.length < maxChanges &&
      (!changes.length || bytes + size <= 8 * 1024 * 1024);
    function queue(slot, path, content) {
      if (handled.size && changes.length) {
        later.add(path);
        return;
      }
      if (content.length > maxBytes) {
        review.add(path);
        return;
      }
      if (!room(content.length)) {
        later.add(path);
        return;
      }
      const name = live && hash(content);
      if (live?.hold(path, name)) return;
      live?.publishing(path, name);
      changes.push({ slot, value: localValue(path, content) });
      bytes += content.length;
    }
    // Save the local draft beside the note before installing the synced
    // version. The original is only replaced once its copy is on disk.
    const copies = new Set();
    async function preserve(path, bytes) {
      const local = hash(bytes);
      guard(path, local);
      for (const length of [8, 16, 64]) {
        const copy = conflictPath(path, local, length);
        if (!copy) return false;
        const existing = await disk.read(copy);
        if (existing && hash(existing) !== local) continue;
        if (!existing) {
          await disk.replace(copy, undefined, bytes, () =>
            guard(copy, undefined),
          );
          writes++;
        }
        paths.add(copy);
        copies.add(copy);
        onConflict(path, copy);
        return true;
      }
      return false;
    }
    // Another device used this new name first. Its note keeps the name and
    // the one renamed here continues as a copy.
    async function displaced(path, bytes) {
      const owner = view.files.slotFor(path);
      if (
        !owner ||
        intents.has(owner) ||
        fold(prior.get(owner)?.path ?? "") === fold(path) ||
        !(await preserve(path, bytes))
      )
        return false;
      vacated.set(owner, hash(bytes));
      return true;
    }
    // Fetch the version both edits started from only when they collide. An
    // older server, a missing version or unclear edits leave this undefined.
    async function combine(slot, old, path, local, incoming) {
      const edited = hash(local);
      // The merged file was written, but its journal entry was not. It
      // already contains the version recorded here.
      const left = state.merged?.[slot];
      if (old && left?.edited === edited) old = left.row;
      if (!old || hash(incoming) === old.digest) return old && local;
      if (edited === old.digest) return incoming;
      // Text typed live on another device is already part of this note.
      const digest = hash(incoming);
      const typed =
        live?.relate(path, edited, digest) ??
        live?.relate(old.path, edited, digest);
      if (typed === "local") return local;
      if (typed === "incoming") return incoming;
      check(!typed, "Open note has unsaved changes");
      if (
        !mergeable(path) ||
        Math.max(old.size ?? 0, local.length, incoming.length) > mergeLimit
      )
        return;
      const saved = await lastSynced(slot, old);
      const merged = saved && mergeText(path, saved, local, incoming);
      if (merged) {
        const { version, author } = view.files.get(slot);
        await remember(path, version, incoming);
        const row = { version, author, digest: hash(incoming) };
        const record = { edited: hash(merged), row };
        await commit({ ...state, merged: { ...state.merged, [slot]: record } });
      }
      return merged;
    }
    // Bind an action to the exact installed file version. If another device
    // changed it first, keep its text under the name chosen here. A note
    // edited elsewhere outlives a deletion made here.
    const handled = new Set(),
      moved = new Map(),
      restored = new Set(),
      claimed = new Set(),
      vacated = new Map(),
      done = new Map();
    // A file at an old name is not a return if another one was moved there.
    const targets = new Set();
    for (const { to } of intents?.values() ?? []) if (to) targets.add(fold(to));
    const remains = async (path) =>
      !targets.has(fold(path)) && !!(await disk.read(path));
    async function act([slot, recorded]) {
      const old = prior.get(slot),
        incoming = view.files.get(slot);
      let item = recorded;
      if (
        old &&
        (old.path !== item.path || old.version !== item.version) &&
        !(await remains(old.path)) &&
        (item.to === null || (await disk.read(item.to)))
      )
        // Moved or deleted again while the previous action was uploading.
        item = { slot, path: old.path, version: old.version, to: item.to };
      if (!old || old.path !== item.path || old.version !== item.version) {
        done.set(slot, recorded);
        return;
      }
      const local =
        item.to &&
        incoming?.version !== old.version &&
        fold(item.to) !== fold(old.path) &&
        !(await remains(old.path)) &&
        (await disk.read(item.to));
      if (!incoming && local) {
        // A note renamed here outlives a deletion made elsewhere.
        paths.add(item.to);
        copies.add(item.to);
        done.set(slot, recorded);
        return;
      }
      if (item.to) seen.add(fold(item.to));
      if (!incoming) return;
      if (incoming.version !== old.version) {
        if (local && incoming.path !== old.path) {
          // Renamed in both places. The name already published stays.
          moved.set(slot, item.to);
          return;
        }
        if (local && (await displaced(item.to, local))) {
          restored.add(slot);
          return;
        }
        if (!local || view.files.slotFor(item.to)) {
          if (item.to && incoming.path !== item.to) review.add(item.to);
          return;
        }
        // The installed row still describes the older version. Ask for the
        // whole inventory again if this write does not complete it.
        exact = false;
        const theirs = data(incoming);
        const most = local.length + theirs.length;
        if (!room(most) || claimed.has(fold(item.to))) {
          handled.add(slot);
          seen.add(fold(old.path));
          more = true;
          return;
        }
        let content = await combine(slot, old, item.to, local, theirs);
        if (!content && (await preserve(item.to, local))) content = theirs;
        if (!content) {
          review.add(item.to);
          return;
        }
        await write(item.to, local, content);
        handled.add(slot);
        seen.add(fold(old.path));
        claimed.add(fold(item.to));
        live?.publishing(item.to, hash(content));
        changes.push({ slot, value: localValue(item.to, content) });
        bytes += content.length;
        return;
      }
      const onlyCase = item.to && fold(item.path) === fold(item.to);
      if (!onlyCase && (await remains(item.path))) {
        done.set(slot, recorded);
        return;
      }
      handled.add(slot);
      seen.add(fold(item.path));
      // A folder is many actions at once. Send as many as one batch allows.
      if (changes.length >= maxChanges) {
        moving = true;
        return;
      }
      const content = item.to && (await disk.read(item.to));
      const size = content?.length ?? 0;
      if (!room(size)) {
        moving = true;
        return;
      }
      if (item.to === null || (content && (await displaced(item.to, content))))
        changes.push({ slot, value: null });
      else {
        const owner = view.files.slotFor(item.to);
        const leaving = changes.some((change) => change.slot === owner);
        // The new name was uploaded before this rename was recorded. That
        // file holds the text now, so only the old name is left to remove.
        if (
          content &&
          owner &&
          owner !== slot &&
          !leaving &&
          !intents.has(owner) &&
          fold(prior.get(owner)?.path ?? "") === fold(item.to)
        ) {
          changes.push({ slot, value: null });
          return;
        }
        if (
          !content ||
          size > maxBytes ||
          (owner && owner !== slot && !leaving) ||
          claimed.has(fold(item.to))
        ) {
          review.add(item.path);
          review.add(item.to);
          return;
        }
        claimed.add(fold(item.to));
        live?.publishing(item.to, hash(content));
        changes.push({ slot, value: localValue(item.to, content) });
        bytes += size;
      }
    }
    for (const intent of intents ?? [])
      await attempt(intent[1].to ?? intent[1].path, () => act(intent));
    // A held row keeps its old name even after another file takes it. Allow
    // the repeat here, since a strict index would stop the whole vault.
    const owners = unchanged
      ? undefined
      : new Map([...prior].map(([slot, row]) => [fold(row.path), slot]));
    const place = (pair) => attempt(pair[1].path, () => project(pair));
    async function project([slot, file]) {
      if (handled.has(slot)) return;
      const old = prior.get(slot),
        path = file.path;
      seen.add(fold(path));
      const source = moved.get(slot) ?? old?.path;
      if (old) seen.add(fold(old.path));
      if (old && source !== path) {
        seen.add(fold(source));
        const conflict = () => {
          review.add(source);
          review.add(path);
        };
        if (!events || !disk.trashVerified || file.digest) return conflict();
        const incoming = data(file),
          digest = hash(incoming);
        const from = await disk.read(source);
        let content = incoming;
        // The old name may already hold the note that takes it over.
        const heir =
          fold(source) !== fold(path) &&
          view.files.get(view.files.slotFor(source));
        const taken =
          from && heir && hash(from) === (heir.digest ?? hash(data(heir)));
        const edited = from && !taken && hash(from) !== old.digest;
        // An open note must be saved before anything appears at its new name.
        if (from && !taken) guard(source, hash(from));
        if (fold(source) === fold(path)) {
          if (!disk.recase || !from || edited || digest !== old.digest)
            return conflict();
          guard(source, old.digest);
          await disk.recase(source, path);
          writes++;
        } else {
          const present = await disk.read(path);
          if (vacated.has(slot))
            check(
              !present || hash(present) === vacated.get(slot),
              "File changed during sync",
            );
          const at = vacated.has(slot) ? undefined : present;
          if (edited) {
            if (view.files.slotFor(source)) return conflict();
            const merged = await combine(slot, old, path, from, incoming);
            if (merged) content = merged;
            else if (at && hash(at) !== digest) return conflict();
            else if (!(await preserve(source, from))) return conflict();
          }
          if (at && hash(at) !== hash(content)) {
            // An interrupted merge already moved the note here. The other
            // device may have continued since, so combine with that too.
            if (from && hash(at) === digest) {
              // The synced version arrived here before the pass was stopped.
              await write(path, at, content);
            } else {
              if (from || state.merged?.[slot]?.edited !== hash(at))
                return conflict();
              const merged = await combine(slot, old, path, at, incoming);
              if (!merged && !(await preserve(path, at))) return conflict();
              content = merged ?? incoming;
              await write(path, at, content);
            }
          }
          if (!at) {
            // Nothing is missing if this device deleted the older version.
            if (!from && intents?.get(slot)?.to !== null) return conflict();
            await write(path, present, content);
          }
          if (from && !taken) {
            check(
              hashOrMissing(await disk.read(path)) === hash(content),
              "Move target changed",
            );
            const expected = hash(from);
            await disk.trashVerified(source, expected, () =>
              guard(source, expected),
            );
            writes++;
          }
        }
        if (hash(content) !== digest || unsaved(path, digest))
          await remember(path, file.version, incoming);
        installed.set(slot, {
          path,
          version: file.version,
          batch: file.batch,
          author: file.author,
          binary: !!file.bytes,
          size: incoming.length,
          digest,
          mtime: disk.quickStat?.(path)?.mtime,
        });
        live?.renamed(source, path);
        if (hash(content) !== digest) queue(slot, path, content);
        return;
      }
      if (
        old?.version === file.version &&
        old.batch === file.batch &&
        old.author === file.author
      ) {
        if (arrived.has(slot)) return;
        if (full || paths.has(path) || held.has(path)) audit.push([slot, old]);
        return;
      }
      // A journal record never supplies content for an incoming write.
      check(!file.digest, "Missing file body");
      const actual = await disk.read(path);
      const local = actual && hash(actual),
        incoming = data(file),
        digest = hash(incoming);
      let merged;
      if (local !== digest) {
        // A deleted note may have been recreated under a new handle.
        const owner = old ? undefined : owners?.get(fold(path));
        const base = old ?? (owner && prior.get(owner));
        // A note deleted here comes back if it was edited elsewhere.
        const deleted =
          old &&
          !actual &&
          (restored.has(slot) || intents?.get(slot)?.to === null);
        if ((!old && !actual) || deleted || (base && local === base.digest)) {
          // Its previous owner is still moving away. Finish that first.
          if (owner && view.files.has(owner)) {
            review.add(path);
            return;
          }
          await write(path, actual, incoming);
        } else if (actual && old?.version === file.version) {
          queue(slot, path, actual);
          return;
        } else if (actual && !(owner && view.files.has(owner))) {
          // Another note may have taken the name of one moved or deleted here.
          if (!intents?.has(slot) || moved.has(slot))
            merged = await combine(slot, old, path, actual, incoming);
          if (!merged && !(await preserve(path, actual))) {
            review.add(path);
            return;
          }
          await write(path, actual, merged ?? incoming);
        } else {
          review.add(path);
          return;
        }
      }
      if ((merged && hash(merged) !== digest) || unsaved(path, digest))
        await remember(path, file.version, incoming);
      installed.set(slot, {
        path,
        version: file.version,
        batch: file.batch,
        author: file.author,
        binary: !!file.bytes,
        size: incoming.length,
        mtime: disk.quickStat?.(path)?.mtime,
        digest,
      });
      live?.synced(path, digest, slot);
      if (merged && hash(merged) !== digest) queue(slot, path, merged);
    }
    try {
      // Only independent creates into a fresh empty vault may run together.
      // Keep edits, draft checks and outbound ordering sequential.
      if (unchanged && !full) {
        // The signed root covers every installed row. Look up only the
        // requested paths in the already verified local namespace.
        for (const path of paths) {
          if (!supported(path)) continue;
          const slot = view.files.slotFor(path);
          if (!slot || handled.has(slot)) continue;
          const row = view.files.get(slot);
          seen.add(fold(path));
          if (row.path === path) audit.push([slot, row]);
        }
      } else if (!state.root && !paths.size)
        await grouped([...view.files], place);
      else for (const pair of view.files) await place(pair);
      // Compare unchanged versions concurrently. Re-read any mismatch with
      // the normal stable-read checks before using its bytes. Keep outbound
      // ordering deterministic and memory bounded to one group.
      await grouped(
        audit,
        readable(async ([slot, old]) => {
          if (
            (full || checking) &&
            disk.matches &&
            (await disk.matches(old.path, old.digest))
          )
            return;
          const actual = await disk.read(old.path);
          if (!actual) return () => review.add(old.path);
          if (hash(actual) !== old.digest)
            return () => queue(slot, old.path, actual);
        }),
      );
      if (!unchanged)
        for (const [slot, old] of prior) {
          seen.add(fold(old.path));
          if (!view.files.has(slot)) {
            const renamed = intents?.get(slot)?.to && !done.has(slot);
            if (!events || !disk.trashVerified || renamed) {
              review.add(old.path);
              continue;
            }
            // The name may already belong to another file. Leave that one alone
            // once installed. Otherwise clear the way for it on the next pass.
            const next = view.files.slotFor(old.path);
            const placed = next && installed.get(next);
            const actual =
              placed && fold(placed.path) === fold(old.path)
                ? undefined
                : await disk.read(old.path).catch((error) => {
                    if (!(error instanceof Unreadable)) throw error;
                    return null;
                  });
            if (actual === null) {
              review.add(old.path);
              continue;
            }
            if (actual) {
              const local = hash(actual);
              if (next) {
                if (
                  local !== old.digest &&
                  !(await preserve(old.path, actual))
                ) {
                  review.add(old.path);
                  continue;
                }
                more = true;
              } else if (
                (local !== old.digest && !live?.borrowed(old.path, local)) ||
                copies.has(old.path)
              ) {
                // An edit outlives a deletion made elsewhere. Publish it as
                // a new file under the same name.
                installed.delete(slot);
                seen.delete(fold(old.path));
                paths.add(old.path);
                copies.add(old.path);
                if (intents.has(slot)) done.set(slot, intents.get(slot));
                continue;
              }
              await disk.trashVerified(old.path, local, () =>
                guard(old.path, local),
              );
              writes++;
            }
            installed.delete(slot);
            if (intents.has(slot)) done.set(slot, intents.get(slot));
          }
        }
      for (const path of paths) {
        if (!supported(path) || seen.has(fold(path))) continue;
        if (later.size) {
          later.add(path);
          continue;
        }
        const content = await readable(() => disk.read(path))();
        if (!content) continue;
        // A disk that ignores case may offer one file under two spellings.
        seen.add(fold(path));
        queue(id(), path, content);
      }
    } catch (error) {
      // Remember the files already installed. Their new contents are not
      // local edits if this pass has to start over.
      if (installed && writes && (state.root || paths.size))
        await save({
          ...state,
          rows: [...installed],
          confirmedBy: undefined,
        });
      throw error;
    }
    for (const path of held)
      if (!full && !paths.has(path) && !seen.has(fold(path))) review.add(path);
    const next = {
      counter: state.counter,
      sequence: view.sequence,
      names: view.names,
      root,
      rows: installed ? [...installed] : state.rows,
      behind: installed ? outdated([...installed], view) : [],
      held: [...review],
      confirmedBy: !review.size && exact ? pin : undefined,
    };
    if (changes.length) {
      const write = prepareBatch(c, state.counter + 1, view, changes);
      const { packet } = write;
      const result = successor(c, view, packet);
      let bodyIndex = 0;
      next.pending = {
        packet: encode(packet),
        root: result,
        ...(mode === "paired"
          ? { head: encode(signSuccessor(c, view, root, packet, result)) }
          : {}),
        bodies: await outbox.stage(write.bodies),
        entries: changes.map(({ slot, value }) => [
          slot,
          value === null
            ? null
            : {
                path: value.path,
                binary: !!value.bytes,
                size: data(value).length,
                digest: hash(data(value)),
                version: hash(write.bodies[bodyIndex++]),
              },
        ]),
      };
    }
    if (
      changes.length ||
      root !== state.root ||
      writes ||
      review.size ||
      state.held.length ||
      next.confirmedBy !== state.confirmedBy
    )
      await save(next);
    waiting = later;
    const published = changes.length ? await send() : false;
    if (published)
      for (const { slot } of changes)
        if (intents?.has(slot)) done.set(slot, intents.get(slot));
    if (done.size) await events.clear(done);
    return {
      checking,
      sequence: state.sequence,
      files: view.files.size,
      writes,
      published: published ? changes.length : 0,
      review: [...review],
      // A fully verified publication does not invalidate the rest of
      // the vault. Edits made during upload stay in the plugin's dirty set.
      more:
        more ||
        moving ||
        later.size > 0 ||
        (changes.length > 0 && (!published || !state.confirmedBy)),
      // The rest is known. The next pass needs no complete scan for it.
      left:
        more || (changes.length > 0 && !published)
          ? undefined
          : later.size + Number(moving),
    };
  }

  // Build the name index and the work bag once per installed projection.
  // The editor's list can prioritize new or missing names, but disk.scan
  // still checks the actual directory tree before a sweep can finish.
  async function plan(rolling) {
    await materialize(true);
    if (rolling && rotation) return rotation;
    const rows = state.rows;
    const known = indexedRows === rows ? index : new IndexedFiles();
    const recentSince =
      rolling && sweepBudget.recentMs
        ? Date.now() - sweepBudget.recentMs
        : undefined;
    const priority = [],
      recent = [],
      ordinary = [];
    const bits = coverage(rolling ? state.sweep : undefined, rows.length);
    const names = rolling ? disk.indexedPaths?.() : undefined;
    for (let i = 0; i < rows.length; i++) {
      if ((i + 1) % 512 === 0) await yieldWork();
      const [slot, row] = rows[i];
      if (indexedRows !== rows) known.set(slot, row);
      const hint = disk.quickStat?.(row.path);
      if (
        (names && !names.delete(row.path)) ||
        (hint &&
          ((row.size !== undefined && row.size !== hint.size) ||
            (row.mtime !== undefined && row.mtime !== hint.mtime)))
      )
        priority.push(i);
      else if (!covered(bits, i)) {
        if (
          recentSince !== undefined &&
          (hint?.mtime ?? row.mtime) >= recentSince
        )
          recent.push(i);
        else ordinary.push(i);
      }
    }
    index = known;
    indexedRows = rows;
    const work = { rows, known, priority, recent, ordinary, bits, names };
    if (rolling) rotation = work;
    return work;
  }

  // Compare immutable starting rows. A live save or remote change may
  // interrupt after each drained group. Only reconcile can act on a mismatch.
  /** @returns {Promise<SyncResult>} */
  async function checkLocal(takePriority, rolling) {
    let published = 0,
      writes = 0,
      more = false;
    async function apply(paths) {
      const result = await reconcile(paths);
      published += result.published;
      writes += result.writes;
      more ||= result.more;
      return result;
    }
    async function service() {
      const paths = takePriority();
      if (paths) await apply(paths);
    }
    async function betweenGroups() {
      await service();
      await yieldWork();
    }
    await service();
    const work = await plan(rolling);
    const { rows, known, priority, ordinary, bits, names } = work;
    const changed = new Set();
    const mismatches = [];
    async function compare(i) {
      const row = rows[i][1];
      if (rolling && state.rows[i]?.[1] !== row) return;
      const matches = await (
        disk.matches
          ? disk.matches(row.path, row.digest)
          : disk.read(row.path).then((b) => hashOrMissing(b) === row.digest)
      ).catch((error) => {
        if (!(error instanceof Unreadable)) throw error;
      });
      if (matches !== false) mark(bits, i);
      else mismatches.push(i);
    }
    async function compareGroup(offsets) {
      await grouped(offsets, compare, betweenGroups);
      // A service call may already have installed a new version. The
      // replacement gets its own check and must not trigger escalation.
      for (const i of mismatches) {
        if (!rolling || state.rows[i]?.[1] === rows[i][1])
          changed.add(rows[i][1].path);
      }
      mismatches.length = 0;
    }
    await service();
    await compareGroup(priority);
    priority.length = 0;
    if (names) {
      for (const path of names) if (supported(path)) changed.add(path);
      names.clear();
    }
    if (changed.size) {
      await apply(changed);
      changed.clear();
    }
    if (rolling) {
      for (const group of draw(work, sweepBudget)) await compareGroup(group);
    } else await compareGroup(ordinary);
    if (rolling && changed.size) {
      // A surprise outside the hinted files warrants checking even the
      // positions visited before a restart. Publish the edit without waiting.
      await commit({ ...state, sweep: { v: 1, urgent: true } });
      await apply(changed);
      rotation = undefined;
      const full = await checkLocal(takePriority, false);
      return {
        ...full,
        published: published + full.published,
        writes: writes + full.writes,
        more: more || full.more,
      };
    }
    const remaining = ordinary.length + work.recent.length;
    if (
      rolling &&
      (remaining || state.rows !== rows) &&
      !more &&
      !state.held.length
    ) {
      // Only a successfully drained, reconciled slice advances the durable
      // cursor. An interrupted slice is safe to repeat. In-flight edits may
      // have replaced some of the rows we just observed.
      const sweep = carry(checkpoint(bits, rows.length), rows, state.rows);
      await commit({ ...state, sweep });
      return {
        checking: true,
        sequence: state.sequence,
        files: state.rows.length,
        review: [],
        writes,
        published,
        more,
        remaining: state.rows === rows ? remaining : undefined,
      };
    }
    if (rolling && (more || state.held.length)) {
      rotation = undefined;
      return {
        checking: false,
        sequence: state.sequence,
        files: state.rows.length,
        review: state.held,
        writes,
        published,
        more,
      };
    }
    let collected = 0;
    for (const path of await disk.scan(betweenGroups)) {
      if (!known.slotFor(path)) changed.add(path);
      if (++collected % 512 === 0) await betweenGroups();
    }
    await service();
    const final = await apply(changed);
    rotation = undefined;
    return { ...final, published, writes, more };
  }

  /** @param {Set<string>} [dirty] @param {boolean} [starting] @param {() => Set<string> | undefined} [takePriority] */
  async function run(dirty, starting = false, takePriority, rolling = false) {
    check(!busy, "Sync already running");
    busy = true;
    try {
      early.push(...(await recheck()));
      const checking = !!(
        starting &&
        cold &&
        state.root &&
        !state.pending &&
        !state.held.length
      );
      const full = !dirty || (cold && !checking);
      const result =
        takePriority && !cold && !state.pending && !state.held.length
          ? await checkLocal(takePriority, rolling && !state.sweep?.urgent)
          : await reconcile(full ? undefined : dirty, checking);
      // A targeted live sync cannot complete (or cancel) an outstanding sweep.
      if (!full && auditDue && !result.review.length && !result.more)
        result.checking = true;
      if (!result.checking && !result.more && !result.review.length && full) {
        rotation = undefined;
        if (state.sweep) await commit({ ...state, sweep: undefined });
      }
      await recheck();
      await prune();
      cold = false;
      auditDue = result.checking;
      return result;
    } catch (error) {
      rotation = undefined;
      auditDue = false;
      cold = true;
      throw error;
    } finally {
      busy = false;
    }
  }
  /** The versions these files have now, for an action about to be recorded.
   * @param {string[]} paths */
  async function captureAll(paths) {
    if (!events) return [];
    const wanted = paths.filter(
      (path) => supported(path) && !state.held.includes(path),
    );
    // A note may still be uploading under a newer version.
    const known = new Map();
    const add = ([slot, file]) =>
      file &&
      known.set(file.path, { slot, path: file.path, version: file.version });
    if (state.rows) state.rows.forEach(add);
    else (await storage.lookup(wanted)).forEach(add);
    state.pending?.entries.forEach(add);
    return wanted.flatMap(
      (path) => events.moved(path) ?? known.get(path) ?? [],
    );
  }
  // Files this device had that are gone, without anything saying why.
  /** @returns {Promise<{slot: string, path: string, version: string}[]>} */
  async function missing() {
    if (!events || !state.held.length) return [];
    const intents = await events.list();
    const held = new Set(state.held);
    const rows = state.rows ?? (await storage.materialize());
    const gone = [];
    for (const [slot, row] of rows) {
      const { path, version } = row;
      if (!held.has(path) || intents.has(slot)) continue;
      const there = await disk.read(path).catch(() => true);
      if (!there) gone.push({ slot, path, version });
    }
    return gone;
  }
  /** Put these missing files back, or delete them on every device. Others
   * may have gone missing since the owner was asked.
   * @param {string[]} chosen @param {boolean} back */
  async function settleMissing(chosen, back) {
    check(!busy, "Sync already running");
    const gone = (await missing()).filter(({ path }) => chosen.includes(path));
    if (!back) return events.record(gone, null);
    const slots = new Set(gone.map(({ slot }) => slot));
    const paths = new Set(gone.map(({ path }) => path));
    // Without a row the file is new to this device and is downloaded again.
    await materialize();
    await save({
      ...state,
      rows: state.rows.filter(([slot]) => !slots.has(slot)),
      held: state.held.filter((path) => !paths.has(path)),
      confirmedBy: undefined,
    });
    receive = openDownload(c, mode, resume);
  }
  return {
    captureAll,
    /** @param {string} path */
    capture: async (path) => (await captureAll([path]))[0],
    missing,
    settleMissing,
    /** @param {{slot: string, path: string, version: string}[]
     *   | {slot: string, path: string, version: string} | undefined} rows
     * @param {string | null} to */
    record: async (rows, to) => events?.record(rows, to),
    /** @param {string} path @returns {Promise<{digest: string, slot: string} | undefined>} */
    installed: async (path) => {
      const row = await rowFor(path);
      return row && { slot: row[0], digest: row[1].digest };
    },
    editing,
    sync: (dirty) => run(dirty),
    start: (priority = new Set()) => run(priority, true),
    /** @param {() => Set<string> | undefined} [takePriority] */
    audit: (takePriority = () => undefined) =>
      run(undefined, false, takePriority),
    /** @param {() => Set<string> | undefined} [takePriority] */
    sweep: (takePriority = () => undefined) =>
      run(undefined, false, takePriority, true),
  };
}
