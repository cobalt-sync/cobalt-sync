import { mkdirSync, readdirSync, unlinkSync, renameSync } from "node:fs";
import { join } from "node:path";

// Periodic consistent copies of the database. Every frame is ciphertext, so
// backups are safe to copy anywhere. Blob files are immutable once written:
// back up the blobs folder after the database and the pair stays consistent.
const pattern = /^events-(\d{8}T\d{6}Z)\.sqlite$/;
const stamp = (d) =>
  d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z");

export function backupNow(storage, dir, keep, now = new Date()) {
  mkdirSync(dir, { recursive: true });
  const name = `events-${stamp(now)}.sqlite`;
  const tmp = join(dir, name + ".partial");
  storage.backup(tmp);
  renameSync(tmp, join(dir, name));
  const old = readdirSync(dir)
    .filter((f) => pattern.test(f))
    .sort()
    .reverse()
    .slice(keep);
  for (const f of old) unlinkSync(join(dir, f));
  for (const f of readdirSync(dir))
    if (f.endsWith(".partial") && f !== name + ".partial")
      unlinkSync(join(dir, f));
  return name;
}

/** @returns {() => void} stop */
export function scheduleBackups(storage, { dir, hours, keep, log = console }) {
  if (!hours || !keep) return () => {};
  const run = () => {
    try {
      log.info?.("Backup written", backupNow(storage, dir, keep));
    } catch (error) {
      log.error("Backup failed:", error.message);
    }
  };
  const first = setTimeout(run, 60_000);
  const timer = setInterval(run, hours * 3_600_000);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
