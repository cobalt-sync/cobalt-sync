// Use the durable SQLite fence as the routing decision on every boot.
// Once active, only the snapshot and recovery-kit routes are registered.
import { handoffLocked } from "./migration.mjs";
import { startSyncServer } from "./sync-server.mjs";
import { startPairedServer } from "./paired-host.mjs";
import { scheduleBackups } from "./backups.mjs";
import { Worker } from "node:worker_threads";
import { join } from "node:path";

export async function startTransitionServer({
  dir,
  transition,
  host = "127.0.0.1",
  port = 0,
  publicUrl,
  trustProxy,
  tailscaleSetup,
  backups,
  log = console,
}) {
  let server,
    switching,
    timer,
    stopped = false,
    stopBackups = () => {};
  const startSnapshots = async () => {
    server = await startPairedServer({ dir, host, port });
    if (backups?.hours && backups.keep) {
      let busy = false;
      const save = () => {
        if (busy || stopped) return;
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
        worker.once("error", (e) =>
          log.error("Snapshot backup failed", e.message),
        );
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
  };
  if (handoffLocked(dir)) await startSnapshots();
  else {
    const activated = () => {
      stopBackups();
      // Allow clients to collect the final certificate. A missing response
      // is recoverable on the new endpoint using the local pending record.
      timer = setTimeout(() => {
        switching = (async () => {
          await server.close();
          server = undefined;
          if (!stopped) await startSnapshots();
        })();
        switching.catch((error) => {
          log.error("Could not open the signed snapshot", error.message);
          process.exitCode = 1;
        });
      }, 2500);
    };
    server = await startSyncServer({
      dir,
      transition,
      port,
      host,
      publicUrl,
      trustProxy,
      tailscaleSetup,
      onActivated: activated,
      log,
    });
    port = server.port;
    if (backups)
      stopBackups = scheduleBackups(server.backupSource, { ...backups, log });
  }
  return {
    port: server.port,
    async close() {
      stopped = true;
      clearTimeout(timer);
      await switching;
      stopBackups();
      await server?.close();
    },
  };
}
