import { Worker } from "node:worker_threads";
import { join } from "node:path";
import { startPairedServer } from "./paired-host.mjs";
import { checkDatabaseDir } from "./filesystem.mjs";

function setting(name, fallback, low, high) {
  const value = Number(process.env[name] || fallback);
  if (!Number.isSafeInteger(value) || value < low || value > high)
    throw Error("Invalid " + name);
  return value;
}
const dir = process.env.DATA_DIR || "/data";
const disk = checkDatabaseDir(dir);
if (disk.level === "refuse") throw Error(disk.reason);
const backups = {
  dir: process.env.BACKUP_DIR || join(dir, "backups"),
  hours: setting("BACKUP_HOURS", 24, 0, 720),
  keep: setting("BACKUP_KEEP", 7, 0, 365),
};
const server = await startPairedServer({
  dir,
  setup: process.env.COBALT_SETUP === "1",
  host:
    process.env.HOST ||
    (process.env.CONTAINER === "1" ? "0.0.0.0" : "127.0.0.1"),
  port: setting("PORT", 8787, 1, 65535),
});
console.log("Snapshot sync listening on port", server.port);
if (!server.ready())
  console.log(
    "Waiting for first device. Read setup-code.txt in the data directory.",
  );
let stopBackups = () => {},
  stopped = false;
const log = console;
if (backups?.hours && backups.keep) {
  let busy = false;
  const save = () => {
    if (busy || stopped || !server.ready()) return;
    busy = true;
    const worker = new Worker(
      new URL("./snapshot-backup-worker.mjs", import.meta.url),
      {
        workerData: {
          dir,
          out: join(backups.dir, "snapshots"),
          keep: backups.keep,
        },
      },
    );
    worker.once("message", () => log.info("Snapshot backup verified"));
    worker.once("error", (e) => log.error("Snapshot backup failed", e.message));
    worker.once("exit", () => {
      busy = false;
    });
  };
  const first = setTimeout(save, 60000);
  const interval = setInterval(save, backups.hours * 3600000);
  stopBackups = () => {
    clearTimeout(first);
    clearInterval(interval);
  };
}
for (const signal of ["SIGINT", "SIGTERM"])
  process.once(signal, async () => {
    if (stopped) return;
    stopped = true;
    stopBackups();
    await server.close();
  });
