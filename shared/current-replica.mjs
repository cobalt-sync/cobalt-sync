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
  isConflictCopy,
  supported,
  maxBytes,
} from "./files.mjs";
import {
  check,
  commitment,
  hash,
  maxChanges,
  verifyHead,
} from "./current-wire.mjs";
import {
  confirmAuthor,
  IndexedFiles,
  prepareBatch,
  signSuccessor,
} from "./current-client.mjs";
import { openDownload } from "./current-pages.mjs";

const hashOrMissing = (bytes) => bytes && hash(bytes);
const data = (file) => file.bytes ?? Buffer.from(file.text);
function localValue(path, bytes) {
  if (/\.(md|txt|csv|json|base|canvas)$/i.test(path)) {
    const text = bytes.toString();
    if (Buffer.from(text).equals(bytes)) return { path, text };
  }
  return { path, bytes };
}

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

/** @typedef {{sequence:number,files:number,writes:number,published:number,review:string[],more:boolean,checking:boolean,remaining?:number}} SyncResult */
export async function currentReplica(
  c,
  {
    disk,
    store,
    remote,
    guard = (_name, _expected) => {},
    onConflict = (_path, _copy) => {},
    mode = "author",
    actions = mode === "paired",
    sweepBudget = {},
    yieldWork = async () => {},
    subtle = globalThis.crypto?.subtle,
  },
) {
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
  const resume = async () => {
    await materialize();
    return { files: new Map(state.rows), confirmedBy: state.confirmedBy };
  };
  const receive = openDownload(c, mode, resume);
  let cache = new Map();
  let rotation;
  async function commit(next) {
    const prior = state.pending;
    await storage.save(next);
    state = next;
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
  async function fetchView() {
    const challenge = id();
    const knownRoot =
      pin && state.confirmedBy === pin && !state.pending && !state.held.length
        ? state.root
        : undefined;
    const { snapshot, proof, unchanged } = await remote.snapshot(
      challenge,
      knownRoot,
    );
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
    try {
      const root = commitment(snapshot);
      check(
        snapshot.sequence >= state.sequence && snapshot.names >= state.names,
        "Snapshot rollback",
      );
      check(
        !state.root ||
          snapshot.sequence !== state.sequence ||
          root === state.root,
        "Conflicting snapshot",
      );
      const view = await receive(
        { inviter: c.inviter, challenge, proof, snapshot },
        (items) => remote.read(items),
        cache,
      );
      cache = new Map();
      return { view, root };
    } finally {
      await remote.release(snapshot.lease);
    }
  }

  // One durable frozen batch per installation. An interrupted reply can be
  // retried byte for byte. Only a signed view can advance the disk baseline.
  async function send() {
    const { packet, entries } = state.pending;
    const accepted = await remote.publish({
      packet: decode(packet),
      ...(mode === "paired" ? { head: decode(state.pending.head) } : {}),
      bodies: await outbox.load(state.pending),
    });
    if (accepted === false) {
      await save({ ...state, pending: undefined });
      return false;
    }
    check(
      Number.isSafeInteger(accepted) && accepted > state.sequence,
      "Invalid receipt",
    );
    const { view, root } = await fetchView();
    check(view.sequence >= accepted, "Missing accepted write");
    const prior = new Map(state.rows);
    for (const [slot, file] of entries) {
      if (file === null) {
        check(!view.files.has(slot), "Deleted file is still present");
        prior.delete(slot);
        continue;
      }
      check(
        view.files.get(slot)?.version === file.version,
        "Published file changed before verification",
      );
      const { batch, author, bytes } = view.files.get(slot);
      prior.set(slot, {
        ...file,
        batch,
        author,
        binary: !!bytes,
        mtime: disk.quickStat?.(file.path)?.mtime,
      });
    }
    // Another writer may have advanced the snapshot before the receipt
    // was verified. Never offer a partial installation as a complete one.
    const complete =
      prior.size === view.files.size &&
      [...prior].every(([slot, row]) => {
        const file = view.files.get(slot);
        return (
          file?.version === row.version &&
          file.batch === row.batch &&
          file.author === row.author
        );
      });
    await save({
      ...state,
      confirmedBy: complete ? pin : undefined,
      sequence: view.sequence,
      names: view.names,
      root,
      counter: state.counter + 1,
      rows: [...prior],
      pending: undefined,
    });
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
    if (intents?.size) dirty = undefined;
    const fetched = await fetchView();
    const { root, unchanged } = fetched;
    // A fresh signature authenticates the saved root. Check only the
    // requested rows on a clean restart. Any discrepancy needs the complete
    // namespace and a stable read before we can publish or replace anything.
    if (!state.rows && unchanged && dirty && dirty.size <= maxChanges) {
      const wanted = [...dirty].filter(supported);
      const rows = await storage.lookup(wanted);
      let clean = true;
      for (const path of wanted) {
        const row = rows.get(fold(path))?.[1];
        if (!row || row.path !== path) {
          clean = false;
          break;
        }
        if (
          disk.matches
            ? !(await disk.matches(path, row.digest))
            : hashOrMissing(await disk.read(path)) !== row.digest
        ) {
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
    const seen = new Set(),
      review = new Set(),
      changes = [],
      audit = [];
    let writes = 0,
      more = false,
      bytes = 0;
    function queue(slot, path, content) {
      if (handled.size && changes.length) {
        more = true;
        return;
      }
      if (content.length > maxBytes) {
        review.add(path);
        return;
      }
      if (
        changes.length === maxChanges ||
        (changes.length && bytes + content.length > 8 * 1024 * 1024)
      ) {
        more = true;
        return;
      }
      changes.push({ slot, value: localValue(path, content) });
      bytes += content.length;
    }
    // Bind an action to the exact installed file version. If another device
    // changed it first, preserve both sets of bytes and ask for review.
    const handled = new Set(),
      done = new Map();
    for (const [slot, item] of intents ?? []) {
      const old = prior.get(slot),
        incoming = view.files.get(slot);
      if (!old || old.path !== item.path || old.version !== item.version) {
        done.set(slot, item);
        continue;
      }
      if (item.to) seen.add(fold(item.to));
      if (!incoming) continue;
      if (incoming.version !== old.version) {
        if (item.to && incoming.path !== item.to) review.add(item.to);
        continue;
      }
      const onlyCase = item.to && fold(item.path) === fold(item.to);
      if (!onlyCase && (await disk.read(item.path))) {
        done.set(slot, item);
        continue;
      }
      handled.add(slot);
      seen.add(fold(item.path));
      if (changes.length) {
        more = true;
        continue;
      }
      if (item.to === null) {
        changes.push({ slot, value: null });
      } else {
        const content = await disk.read(item.to);
        if (
          !content ||
          (view.files.slotFor(item.to) && view.files.slotFor(item.to) !== slot)
        ) {
          review.add(item.path);
          review.add(item.to);
          continue;
        }
        queue(slot, item.to, content);
      }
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
    // A held row keeps its old name even after another file takes it. Allow
    // the repeat here, since a strict index would stop the whole vault.
    const owners = unchanged
      ? undefined
      : new Map([...prior].map(([slot, row]) => [fold(row.path), slot]));
    async function project([slot, file]) {
      if (handled.has(slot)) return;
      const old = prior.get(slot),
        path = file.path;
      seen.add(fold(path));
      if (old && old.path !== path) {
        seen.add(fold(old.path));
        const conflict = () => {
          review.add(old.path);
          review.add(path);
        };
        if (!events || !disk.trashVerified || file.digest) return conflict();
        const from = await disk.read(old.path),
          incoming = data(file),
          digest = hash(incoming);
        // The old name may already hold the note that takes it over.
        const heir =
          fold(old.path) !== fold(path) &&
          view.files.get(view.files.slotFor(old.path));
        const taken =
          from && heir && hash(from) === (heir.digest ?? hash(data(heir)));
        const edited = from && !taken && hash(from) !== old.digest;
        if (fold(old.path) === fold(path)) {
          if (!disk.recase || !from || edited || digest !== old.digest)
            return conflict();
          guard(old.path, old.digest);
          await disk.recase(old.path, path);
          writes++;
        } else {
          const at = await disk.read(path);
          if (at && hash(at) !== digest) return conflict();
          if (
            edited &&
            (view.files.slotFor(old.path) || !(await preserve(old.path, from)))
          )
            return conflict();
          if (!at) {
            if (!from) return conflict();
            guard(path, undefined);
            await disk.replace(path, undefined, incoming, () =>
              guard(path, undefined),
            );
            writes++;
          }
          if (from && !taken) {
            check(
              hashOrMissing(await disk.read(path)) === digest,
              "Move target changed",
            );
            const expected = hash(from);
            await disk.trashVerified(old.path, expected, () =>
              guard(old.path, expected),
            );
            writes++;
          }
        }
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
        return;
      }
      if (
        old?.version === file.version &&
        old.batch === file.batch &&
        old.author === file.author
      ) {
        if (full || paths.has(path) || held.has(path)) audit.push([slot, old]);
        return;
      }
      // A journal record never supplies content for an incoming write.
      check(!file.digest, "Missing file body");
      const actual = await disk.read(path);
      const local = actual && hash(actual),
        incoming = data(file),
        digest = hash(incoming);
      if (local !== digest) {
        // A deleted note may have been recreated under a new handle.
        const owner = old ? undefined : owners?.get(fold(path));
        const base = old ?? (owner && prior.get(owner));
        if ((!old && !actual) || (base && local === base.digest)) {
          // Its previous owner is still moving away. Finish that first.
          if (owner && view.files.has(owner)) {
            review.add(path);
            return;
          }
          // In addition to the disk precondition, recheck open editors at
          // the adapter's write boundary. No delete or rename is inferred.
          guard(path, local);
          await disk.replace(path, local, incoming, () => guard(path, local));
          writes++;
        } else if (actual && old?.version === file.version) {
          queue(slot, path, actual);
          return;
        } else if (
          actual &&
          !(owner && view.files.has(owner)) &&
          (await preserve(path, actual))
        ) {
          await disk.replace(path, local, incoming, () => guard(path, local));
          writes++;
        } else {
          review.add(path);
          return;
        }
      }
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
    }
    // Only independent creates into a fresh empty vault may run together.
    // Keep edits, draft checks and outbound ordering sequential.
    if (unchanged && !full) {
      // The signed root covers every installed row. Look up only the
      // requested paths in the already verified local namespace.
      for (const path of paths) {
        if (!supported(path)) continue;
        const slot = view.files.slotFor(path);
        if (!slot) continue;
        const row = view.files.get(slot);
        seen.add(fold(path));
        if (row.path === path) audit.push([slot, row]);
      }
    } else if (!state.root && !paths.size)
      await grouped([...view.files], project);
    else for (const pair of view.files) await project(pair);
    // Compare unchanged versions concurrently. Re-read any mismatch with
    // the normal stable-read checks before using its bytes. Keep outbound
    // ordering deterministic and memory bounded to one group.
    await grouped(audit, async ([slot, old]) => {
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
    });
    if (!unchanged)
      for (const [slot, old] of prior) {
        seen.add(fold(old.path));
        if (!view.files.has(slot)) {
          if (!events || !disk.trashVerified || intents?.get(slot)?.to) {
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
              : await disk.read(old.path);
          if (actual) {
            const local = hash(actual);
            if (next) {
              if (local !== old.digest && !(await preserve(old.path, actual))) {
                review.add(old.path);
                continue;
              }
              more = true;
            } else if (local !== old.digest || copies.has(old.path)) {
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
      const content = await disk.read(path);
      if (!content) continue;
      // A disk that ignores case may offer one file under two spellings.
      seen.add(fold(path));
      // Files already on disk at first contact have no trusted ancestor.
      if (
        !copies.has(path) &&
        (!state.root || held.has(path)) &&
        !isConflictCopy(path, hash(content))
      )
        review.add(path);
      else queue(id(), path, content);
    }
    for (const path of held)
      if (!full && !paths.has(path) && !seen.has(fold(path))) review.add(path);
    const next = {
      counter: state.counter,
      sequence: view.sequence,
      names: view.names,
      root,
      rows: installed ? [...installed] : state.rows,
      held: [...review],
      confirmedBy: !review.size ? pin : undefined,
    };
    if (changes.length) {
      const write = prepareBatch(c, state.counter + 1, view, changes);
      let bodyIndex = 0;
      next.pending = {
        packet: encode(write.packet),
        ...(mode === "paired"
          ? { head: encode(signSuccessor(c, view, root, write.packet)) }
          : {}),
        bodies: await outbox.stage(write.bodies),
        entries: changes.map(({ slot, value }) => [
          slot,
          value === null
            ? null
            : {
                path: value.path,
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
      more: more || (changes.length > 0 && (!published || !state.confirmedBy)),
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
      const matches = disk.matches
        ? await disk.matches(row.path, row.digest)
        : hashOrMissing(await disk.read(row.path)) === row.digest;
      if (matches) mark(bits, i);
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
  return {
    /** @param {Set<string>} [dirty] */
    async capture(path) {
      if (!events || !supported(path) || state.held.includes(path)) return;
      const previous = events.moved(path);
      if (previous) return previous;
      const row = state.rows
        ? state.rows.find(([, r]) => r.path === path)
        : (await storage.lookup([path])).get(fold(path));
      if (!row || row[1].path !== path) return;
      return { slot: row[0], path, version: row[1].version };
    },
    record: (row, to) => events?.record(row, to),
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
