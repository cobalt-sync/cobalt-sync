// For an owner who lost every passkey and authenticator. Only someone with a
// shell on the server can run this. Restart the container right afterwards:
//   docker exec cobalt-sync node server/reset-sign-in.mjs
//   docker restart cobalt-sync
//
// Without a connected device either, add --allow-kit. The recovery kit then
// works once within 30 minutes, even if devices were removed before. A removed
// device knows the same key, so use the kit right away.
import { DatabaseSync } from "node:sqlite";
import { lstatSync } from "node:fs";
import { join } from "node:path";

const kit = process.argv.includes("--allow-kit");
const path = join(process.env.DATA_DIR || "/data", "vault.sqlite");
lstatSync(path);
const db = new DatabaseSync(path);
db.exec("PRAGMA busy_timeout=15000; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;");
const table = db
  .prepare("SELECT 1 FROM sqlite_master WHERE name='snapshot_access'")
  .get();
const row = table && db.prepare("SELECT policy FROM snapshot_access").get();
if (row)
  // Removed devices stay removed.
  db.prepare("UPDATE snapshot_access SET policy=?").run(
    JSON.stringify({
      ...JSON.parse(row.policy),
      passkeys: [],
      totp: null,
      kitUntil: kit ? Date.now() + 30 * 60000 : undefined,
    }),
  );
db.exec("COMMIT");
db.close();
console.log(
  "Sign-in methods cleared. Restart the container now, " +
    (kit
      ? "then use your recovery kit in Obsidian within 30 minutes and add a new sign-in method."
      : "open the dashboard from Obsidian and add a new one."),
);
