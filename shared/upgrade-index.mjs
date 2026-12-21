// A disposable, device-local inventory of beta files. It is never a server
// snapshot or permission to publish, replace files, or retire the old archive.
import { digest, maxBytes, supported } from "./files.mjs";
import { openLocal, sealLocal } from "./local.mjs";
import { hmac } from "./crypto.mjs";
import { validId } from "./wire.mjs";
import { IndexedFiles } from "./current-files.mjs";

const pageSize = 128;
const head = "inventory.json";
const domain = "cobalt/upgrade/1/";
const hash = (value) => digest(Buffer.from(JSON.stringify(value)));
const isHash = (s) => typeof s === "string" && /^[0-9a-f]{64}$/.test(s);
// AdapterStore loads numbered records lazily. Each page has two slots so
// an interrupted refresh cannot overwrite the last committed inventory.
const pageKey = (i, slot) =>
  "index/" + String(2 * i + slot).padStart(12, "0") + ".json";

export class UpgradeIssue extends Error {}

function check(ok) {
  if (!ok) throw new UpgradeIssue("The saved index needs to be rebuilt.");
}

function source(files, feed) {
  const { space, device, epoch = 0 } = files.c;
  const { size, hash } = feed;
  if (
    !Number.isSafeInteger(size) ||
    size < 0 ||
    (size ? !isHash(hash) : hash !== "") ||
    files.history.count !== size ||
    files.awaitingFirstSync ||
    files.pending ||
    files.scanning ||
    files.waitingToApply.size ||
    files.missing.size ||
    files.held.size ||
    files.retries.size ||
    files.writeRetries.size ||
    files.history.seeded.length
  )
    throw new UpgradeIssue(
      "Finish syncing and review files before preparing the index.",
    );
  return JSON.stringify([space, device, epoch, size, hash]);
}

function previous(c, store) {
  if (!store.has(head)) return;
  const record = openLocal(c, domain + head, store.read(head));
  check(
    record.v === 1 &&
      Number.isSafeInteger(record.count) &&
      record.count >= 0 &&
      Number.isSafeInteger(record.bytes) &&
      record.bytes >= 0 &&
      Array.isArray(record.pages) &&
      record.pages.length === Math.ceil(record.count / pageSize) &&
      record.pages.every(
        (p) => (p.slot === 0 || p.slot === 1) && isHash(p.hash),
      ),
  );
  return record;
}

// Assign legacy file IDs directly to future slots. A move preserves its ID.
// Resolve neither concurrent versions nor competing names on the user's behalf.
async function* projected(files, pause) {
  const names = new IndexedFiles();
  let rows = [],
    steps = 0;
  for (const [file, { names: labels, bodies }] of files.history.files) {
    if (++steps % pageSize === 0) await pause();
    if (!bodies.size) continue;
    if (labels.size !== 1 || bodies.size !== 1)
      throw new UpgradeIssue(
        "Review competing file versions or renames in file history.",
      );
    const [name] = labels,
      [body] = bodies;
    const label = files.history.revisions.get(name);
    const path = label?.path;
    const rev = files.history.revisions.get(body);
    const installed = files.disk.get(path);
    if (
      !supported(path) ||
      !validId(file) ||
      !validId(name) ||
      !validId(body) ||
      label?.file !== file ||
      rev?.file !== file ||
      !isHash(rev.hash) ||
      !Number.isSafeInteger(rev.size) ||
      rev.size < 0 ||
      rev.size > maxBytes ||
      installed?.file !== file ||
      installed.name !== name ||
      installed.body !== body ||
      installed.others?.length ||
      installed.aliases?.length
    )
      throw new UpgradeIssue(
        "Check file names and pending changes, then rescan the vault.",
      );
    try {
      names.set(file, { path });
    } catch {
      throw new UpgradeIssue("Review conflicting file and folder names.");
    }
    rows.push({ file, path, name, body, digest: rev.hash, size: rev.size });
    if (rows.length === pageSize) {
      yield rows;
      rows = [];
    }
  }
  if (names.size !== files.disk.size)
    throw new UpgradeIssue("Rescan the vault to check for untracked files.");
  if (rows.length) yield rows;
}

// The caller owns a separate store, and checks for edits, disconnects,
// device changes and unload before each new piece of work.
/** @returns {Promise<{count:number,bytes:number,reused:boolean}>} */
export async function prepareUpgrade(
  files,
  store,
  feed,
  pause,
  { rebuild = false } = {},
) {
  await pause();
  const binding = source(files, feed);
  let old;
  try {
    old = previous(files.c, store);
  } catch {
    /* Disposable cache. Recovery never touches the beta state. */
  }
  const present = old?.pages.every((p, i) => store.has(pageKey(i, p.slot)));
  if (
    !rebuild &&
    present &&
    old.binding === binding &&
    old.count === files.disk.size
  )
    return { count: old.count, bytes: old.bytes, reused: true };
  const pages = [];
  let count = 0,
    bytes = 0;
  for await (const rows of projected(files, pause)) {
    const i = pages.length,
      prior = old?.pages[i],
      print = hash(rows);
    count += rows.length;
    for (const row of rows) bytes += row.size;
    if (
      !rebuild &&
      prior?.hash === print &&
      store.has(pageKey(i, prior.slot))
    ) {
      pages.push(prior);
      continue;
    }
    await pause();
    const slot = prior?.slot === 0 ? 1 : 0;
    const key = pageKey(i, slot);
    await store.write(key, sealLocal(files.c, domain + key, rows));
    store.unpin?.(key);
    pages.push({ slot, hash: print });
  }
  await pause();
  check(source(files, feed) === binding);
  const index = { v: 1, binding, count, bytes, pages };
  await store.write(head, sealLocal(files.c, domain + head, index));
  return { count, bytes, reused: false };
}

async function contentDigest(data) {
  // Avoid hashing a large attachment synchronously on the editor thread.
  const subtle = globalThis.crypto?.subtle;
  return data.length >= 65536 && subtle
    ? Buffer.from(await subtle.digest("SHA-256", data)).toString("hex")
    : digest(data);
}

// Profiles and file iteration order can differ between devices. Compare the
// canonical values, never the device-bound ciphertext or a rounded byte count.
export function upgradeProfiles(files) {
  return [...files.history.profiles]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([device, { id, sequence, pixels }]) => [
      device,
      id,
      sequence,
      pixels,
    ]);
}

// Explicit read-only check. A rehearsal may collect verified files into
// disposable storage only. The whole result is invalid until the last
// directory, feed and cancellation checks pass. Re-read at real cutover.
export async function verifyUpgrade(
  files,
  store,
  feed,
  pause,
  { list, read, progress, stage = undefined },
) {
  await pause();
  const binding = source(files, feed);
  const index = previous(files.c, store);
  check(index?.binding === binding && index.count === files.disk.size);
  const paths = new Set(),
    leaves = [];
  let bytes = 0,
    i = 0;
  for await (const rows of projected(files, pause)) {
    const page = index.pages[i];
    check(page?.hash === hash(rows));
    const key = pageKey(i++, page.slot);
    const raw = store.fetch ? await store.fetch(key) : store.read(key);
    const saved = openLocal(files.c, domain + key, raw);
    check(hash(saved) === page.hash);
    for (const row of saved) {
      await pause();
      const data = await read(row.path);
      if (
        !data ||
        data.length !== row.size ||
        (await contentDigest(data)) !== row.digest
      )
        throw new UpgradeIssue(
          "A local file differs from its synced version. Rescan the vault and check again.",
        );
      leaves.push(
        hash([row.file, row.path, row.name, row.body, row.digest, row.size]),
      );
      paths.add(row.path);
      bytes += data.length;
      if (stage) await stage(row, data);
      progress(paths.size, index.count);
    }
  }
  check(
    paths.size === index.count &&
      bytes === index.bytes &&
      i === index.pages.length,
  );
  await pause();
  for (const path of await list(pause))
    if (!paths.delete(path))
      throw new UpgradeIssue(
        "An extra or duplicate local file needs review. Rescan the vault.",
      );
  if (paths.size)
    throw new UpgradeIssue("A synced file is missing. Rescan the vault.");
  await pause();
  check(source(files, feed) === binding);
  const { space, epoch = 0, secret } = files.c;
  const checkpoint = hmac(
    Buffer.from(secret, "base64"),
    JSON.stringify([
      domain + "checkpoint",
      space,
      epoch,
      feed.size,
      feed.hash,
      leaves.sort(),
      upgradeProfiles(files),
    ]),
  ).toString("hex");
  return { count: index.count, bytes, checkpoint };
}
