import { parentPort, workerData } from "node:worker_threads";
import { mkdirSync, readdirSync, existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { backupPaired } from "./paired-backup.mjs";
const { dir, out, keep } = workerData;
mkdirSync(out, { recursive: true, mode: 0o700 });
const destination = join(out, "snapshot-" + Date.now());
backupPaired(dir, destination);
// Retention applies only to successful backups in the new namespace.
const previous = readdirSync(out, { withFileTypes: true })
  .filter((e) => e.isDirectory() && /^snapshot-\d{13}$/.test(e.name))
  .map((e) => join(out, e.name))
  .filter((p) => p !== destination && existsSync(join(p, "verified.json")))
  .sort()
  .reverse();
for (const path of previous.slice(keep - 1)) rmSync(path, { recursive: true });
parentPort.postMessage(true);
