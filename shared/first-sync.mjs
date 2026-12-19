import { digest, fold, supported, fileProblem } from "./files.mjs";
import { parents } from "./history.mjs";

/** @typedef {import("./history.mjs").Version} Version */
/** @typedef {{path:string, hash:string, kind:"different"|"removed"|"moved"|"reused", copy?:string, target?:Version}} Question */

export class ReviewError extends Error {}

function changed() {
  throw new ReviewError("Files changed. Check again before syncing.");
}

// A path alone is not a common ancestor. Follow only this file’s live
// branches, and check the actual archived bytes before replacing a copy.
async function older(history, target, hash) {
  // A concurrent attachment version is still live, even if another branch
  // currently occupies the path.
  if (target.others?.length && !history.textBodies(target)) return false;
  const stack = parents(target),
    seen = new Set();
  while (stack.length) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    const rev = history.revisions.get(id);
    if (rev.hash === hash && digest(await history.loadBytes(id)) === hash)
      return true;
    stack.push(...rev.parents);
  }
  return false;
}

function copyName(path, reserved, local, hash, names, live) {
  for (let i = 1; ; i++) {
    const dest = path.replace(
      /(\.[^.]+)$/,
      " (this device" + (i === 1 ? "" : " " + i) + ")$1",
    );
    if (!supported(dest))
      throw new ReviewError(
        "Shorten the name of “" + path + "” and check again.",
      );
    // A previous attempt may have saved the extra copy before stopping.
    if (local.get(dest) === hash && !names.has(fold(dest)) && !live.has(dest))
      return dest;
    if (!reserved.has(fold(dest))) {
      reserved.add(fold(dest));
      return dest;
    }
  }
}

async function inventory(files) {
  const local = new Map();
  for (const path of (await files.io.scan()).sort()) {
    if (!supported(path) || path === files.c.note) continue;
    let bytes;
    try {
      bytes = await files.io.read(path);
    } catch (error) {
      throw new ReviewError("“" + path + "” · " + fileProblem(error));
    }
    if (!bytes) changed();
    local.set(path, digest(bytes));
  }
  return local;
}

// Keep only identifiers and hashes in memory while the user decides.
export async function compareFiles(files) {
  const h = files.history,
    revision = h.revisions.size;
  const targets = h.targets();
  const live = new Map(),
    names = new Map(),
    reserved = new Set();
  for (const row of targets.values()) {
    live.set(row.path, row);
    reserved.add(fold(row.path));
  }
  for (const rev of h.revisions.values()) {
    if (rev.kind !== "create" && rev.kind !== "move") continue;
    const key = fold(rev.path);
    if (!names.has(key)) names.set(key, new Set());
    names.get(key).add(rev.file);
    reserved.add(key);
  }
  const local = await inventory(files);
  const spellings = new Map();
  for (const path of [...live.keys(), ...local.keys()]) {
    const key = fold(path);
    if (spellings.has(key) && spellings.get(key) !== path)
      throw new ReviewError(
        "Rename “" +
          path +
          "” to distinguish it from “" +
          spellings.get(key) +
          "”.",
      );
    spellings.set(key, path);
    reserved.add(key);
  }
  for (const path of spellings.values()) {
    const parts = path.split("/");
    parts.pop();
    while (parts.length) {
      const file = spellings.get(fold(parts.join("/")));
      if (file)
        throw new ReviewError(
          "“" +
            file +
            "” is both a file and a folder. Rename one and check again.",
        );
      parts.pop();
    }
  }
  /** @type {Question[]} */
  const questions = [];
  const matches = [],
    updates = [],
    uploads = [];
  const downloads = new Set(
    [...live.keys()].filter((path) => !local.has(path)),
  );
  for (const [path, hash] of local) {
    const row = live.get(path),
      prior = names.get(fold(path));
    if (row?.others?.length) await files.history.warm(row);
    if (row && files.hash(row) === hash) {
      matches.push(row);
      continue;
    }
    if (!row && !prior) {
      uploads.push(path);
      continue;
    }
    const target =
      row ?? (prior.size === 1 ? targets.get([...prior][0]) : undefined);
    if (
      target &&
      prior?.size === 1 &&
      prior.has(target.file) &&
      (row || downloads.has(target.path)) &&
      (await older(h, target, hash))
    ) {
      updates.push({ path, hash, target });
      downloads.delete(target.path);
    } else if (row) {
      questions.push({
        path,
        hash,
        kind: "different",
        target: row,
        copy: copyName(path, reserved, local, hash, names, live),
      });
    } else {
      questions.push({
        path,
        hash,
        kind: target ? "moved" : prior.size === 1 ? "removed" : "reused",
        target,
      });
    }
  }
  if (h.revisions.size !== revision) changed();
  return {
    revision,
    local,
    matches,
    updates,
    uploads,
    downloads,
    questions,
    needsReview:
      questions.length > 0 ||
      (uploads.length > 0 && (revision > 0 || files.c.reviewUploads === true)),
  };
}

async function verified(io, path, hash) {
  const bytes = await io.read(path);
  if (!bytes || digest(bytes) !== hash) changed();
  return bytes;
}

/**
 * Commit only the preview the user saw. All uploads stay behind the
 * projection checkpoint. On interruption the next run compares again.
 * @param {import("./vault.mjs").VaultSync} files
 * @param {Awaited<ReturnType<typeof compareFiles>>} plan
 * @param {Map<string,"keep"|"synced">} choices
 * @param {()=>boolean} ready
 * @param {(path:string, hash:string)=>boolean} busy
 */
export async function applyFirstSync(files, plan, choices, ready, busy) {
  const { io, history } = files;
  function check(path = "") {
    if (!ready() || history.revisions.size !== plan.revision) changed();
    if (path && busy(path, plan.local.get(path)))
      throw new ReviewError(
        "“" +
          path +
          "” has unsaved changes. Let Obsidian save it, then check again.",
      );
  }
  check();
  for (const q of plan.questions) {
    if (!["keep", "synced"].includes(choices.get(q.path))) changed();
    if (q.kind === "different" || choices.get(q.path) === "synced")
      check(q.path);
  }
  for (const update of plan.updates) check(update.path);
  const current = await inventory(files);
  if (current.size !== plan.local.size) changed();
  for (const [path, hash] of current)
    if (plan.local.get(path) !== hash) changed();
  check();
  const rows = new Map(plan.matches.map((row) => [row.path, row]));
  async function install(path, hash, target) {
    const bytes = await history.loadContent(target);
    check(path);
    await io.replace(
      target.path,
      path === target.path ? hash : undefined,
      bytes,
      () => check(path),
    );
    await verified(io, target.path, digest(bytes));
    if (path !== target.path) {
      check(path);
      await io.replace(path, hash, undefined, () => check(path));
    }
    rows.set(target.path, target);
  }
  for (const { path, hash, target } of plan.updates)
    await install(path, hash, target);
  for (const q of plan.questions) {
    const { path, hash } = q;
    const keep = choices.get(path) === "keep";
    if (q.kind === "different") {
      if (keep) {
        const bytes = await verified(io, path, hash);
        check(path);
        if (!plan.local.has(q.copy)) await io.replace(q.copy, undefined, bytes);
        await verified(io, q.copy, hash);
      }
      await install(path, hash, q.target);
    } else if (!keep) {
      check(path);
      await io.replace(path, hash, undefined, () => check(path));
    }
  }
  check();
  await files.save(rows);
  files.disk = rows;
  files.pending = true;
  files.awaitingFirstSync = false;
}
