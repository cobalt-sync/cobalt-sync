import { productName, commandName } from "../shared/product.mjs";
import { config, describe, loadRoster } from "./config.mjs";
import { checkDatabaseDir } from "./filesystem.mjs";
import { openStorage } from "./storage/index.mjs";
import { scheduleBackups } from "./backups.mjs";
import { startSyncServer } from "./sync-server.mjs";
import { setupMessage } from "./announce.mjs";
import { setupMinutes } from "./core/vault.mjs";

const settings = config();
const where = describe(settings);
console.log("Database:", where.database);
console.log("File pieces:", where.blobs);

// SQLite needs a local disk; a network share can corrupt it.
if (!settings.databaseUrl) {
  const disk = checkDatabaseDir(settings.data);
  if (disk.level === "refuse" && !settings.allowNetworkDatabase) {
    console.error(disk.reason);
    process.exit(78);
  }
  if (disk.level !== "ok") console.warn("Warning:", disk.reason);
}

if (settings.transition) {
  const { startTransitionServer } = await import("./transition-host.mjs");
  const server = await startTransitionServer({
    ...settings,
    dir: settings.data,
    backups: {
      dir: settings.backups,
      hours: settings.backupHours,
      keep: settings.backupKeep,
    },
  });
  console.log(productName, "listening on port", server.port);
  for (const sig of ["SIGINT", "SIGTERM"])
    process.once(sig, () => server.close());
} else await startBeta();
async function startBeta() {
  const storage = await openStorage({
    dir: settings.data,
    blobs: settings.blobs,
    databaseUrl: settings.databaseUrl,
    blobUrl: settings.blobUrl,
    s3: settings.s3,
  });
  if (storage.health.removed)
    console.warn(
      "Removed",
      storage.health.removed,
      "unfinished file(s) from an earlier crash",
    );
  if (storage.health.missing)
    console.error(
      storage.health.missing,
      "stored file piece(s) are missing. Restore the blobs folder from backup.",
    );
  const stopBackups = storage.backup
    ? scheduleBackups(storage, {
        dir: settings.backups,
        hours: settings.backupHours,
        keep: settings.backupKeep,
      })
    : () => {};
  if (!storage.backup)
    console.log("Built-in backups are off: back up PostgreSQL with pg_dump.");
  const server = await startSyncServer({
    roster: settings.roster && loadRoster(settings.roster),
    storage,
    rehearsal: settings.rehearsal,
    port: settings.port,
    host: settings.host,
    publicUrl: settings.publicUrl,
    trustProxy: settings.trustProxy,
    tailscaleSetup: settings.tailscaleSetup,
  });
  console.log(`${productName} server listening on port`, server.port);

  // Until someone claims this server, keep a fresh setup code in the log.
  async function announce() {
    const vault = server.vault;
    if (vault.fixed || vault.claimed) return clearInterval(renew);
    if (settings.tailscaleSetup) {
      clearInterval(renew);
      console.log(
        "Open",
        settings.publicUrl,
        "with the configured Tailscale account to finish setup.",
      );
      return;
    }
    if (!settings.setupLog) {
      console.log(
        `Not set up yet. Run: docker exec ${commandName} ${commandName} setup`,
      );
      return;
    }
    const { code, expires } = await vault.newSetupCode();
    console.log(
      setupMessage({
        code,
        expires,
        publicUrl: settings.publicUrl,
        port: settings.port,
      }),
    );
  }
  const renew = setInterval(
    () => announce().catch(() => {}),
    setupMinutes * 60_000,
  );
  renew.unref();
  await announce();
  for (const sig of ["SIGINT", "SIGTERM"])
    process.once(sig, async () => {
      stopBackups();
      await server.close();
      await storage.close();
    });
}
