import { parentPort, workerData } from "node:worker_threads";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { backupPaired } from "./paired-backup.mjs";
import { copies } from "./snapshot-schedule.mjs";
const { dir, out, keep } = workerData;
mkdirSync(out, { recursive: true, mode: 0o700 });
// Only one worker runs at a time. An unmarked copy was interrupted, so it
// can never be used for a restore and would only fill the disk.
for (const { path, verified } of copies(out))
  if (!verified) rmSync(path, { recursive: true });
const destination = join(out, "snapshot-" + Date.now());
try {
  backupPaired(dir, destination);
} catch (error) {
  rmSync(destination, { recursive: true, force: true });
  throw error;
}
// Retention applies only to successful backups in the new namespace.
const previous = copies(out).filter((c) => c.path !== destination);
for (const { path } of previous.slice(keep - 1))
  rmSync(path, { recursive: true });
parentPort.postMessage(true);
