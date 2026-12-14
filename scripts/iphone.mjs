// Pair a real iPhone with the lab, without touching any existing vault.
//
//   npm run lab:iphone
//
// 1. Starts the server on this Mac (loopback only, port 8787).
// 2. Publishes it to your tailnet only with `tailscale serve` (HTTPS/WSS with
//    a real certificate, never the public internet). Removed on exit.
// 3. Creates a NEW iCloud vault "Cobalt Sync Test" with the plugin and this
//    phone's device.json, so Obsidian on the iPhone can open it.
// 4. Opens a desktop test vault here (Maya) to collaborate with the phone (Leo).
//
// The keys are synthetic lab keys. device.json sits in iCloud Drive; delete
// the vault when you are done.
import { spawn, execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { setup, initial, note } from "./fixtures.mjs";
import { launch } from "./desktop.mjs";
import { productId, productName } from "../shared/product.mjs";
import { startSyncServer } from "../server/sync-server.mjs";

const port = 8787,
  https = 8443;
const status = JSON.parse(
  execFileSync("tailscale", ["status", "--json"], { encoding: "utf8" }),
);
const host = status.Self?.DNSName?.replace(/\.$/, "");
if (!host) throw Error("Tailscale is not running or has no MagicDNS name");
const url = `wss://${host}:${https}/v1`;

const container = join(
  homedir(),
  "Library/Mobile Documents/iCloud~md~obsidian/Documents",
);
if (!existsSync(container))
  throw Error("No Obsidian iCloud folder. Open Obsidian once with iCloud on.");
const vaultName = process.env.COBALT_SYNC_VAULT || productName + " Test";
const vault = join(container, vaultName);
if (existsSync(vault))
  throw Error(
    vault + " already exists. Delete it (or set COBALT_SYNC_VAULT) to start fresh.",
  );

const lab = setup(2);
console.log("Synthetic lab", lab.dir);
const server = await startSyncServer({
  roster: lab.roster,
  dir: lab.serverDir,
  port,
});
const [mac, phone] = lab.prepare(port, { fixtures: true });

// The phone vault: plugin, device identity, seeded note. Nothing else.
const plugin = join(vault, ".obsidian/plugins", productId);
mkdirSync(plugin, { recursive: true });
for (const f of ["main.js", "manifest.json", "styles.css"])
  copyFileSync(resolve(".lab/plugin", f), join(plugin, f));
const device = JSON.parse(readFileSync(phone.config, "utf8"));
delete device.root;
device.relay = url;
writeFileSync(join(plugin, "device.json"), JSON.stringify(device), {
  mode: 0o600,
});
writeFileSync(
  join(vault, ".obsidian/community-plugins.json"),
  JSON.stringify([productId]),
);
writeFileSync(
  join(vault, ".obsidian/app.json"),
  JSON.stringify({ attachmentFolderPath: "Media", livePreview: true }),
);
mkdirSync(join(vault, "Media"));
writeFileSync(join(vault, note), initial);

const serve = spawn(
  "tailscale",
  ["serve", "--https=" + https, "http://127.0.0.1:" + port],
  { stdio: ["ignore", "inherit", "inherit"] },
);
const desk = await launch(mac, false);
console.log(`
Server   ${url}  (tailnet only)
Vault   ${vault}

On the iPhone (Tailscale on):
  1. Open Obsidian → Open folder as vault / switch vault → iCloud → "${vaultName}".
     If it is not listed yet, wait a moment for iCloud to download it.
  2. Tap "Turn on community plugins" when asked, and trust the vault.
  3. Open "Field notes". The chip in the header should settle to a faint cloud.

The Mac window is Maya's vault. Type in either one.
Press Ctrl-C here to stop the server and remove the tailnet route.
`);
let stopping = false;
async function stop() {
  if (stopping) return;
  stopping = true;
  serve.kill("SIGINT");
  try {
    execFileSync("tailscale", ["serve", "--https=" + https, "off"], {
      stdio: "ignore",
    });
  } catch {}
  await desk.app.close().catch(() => {});
  await server.close();
  process.exit(0);
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
desk.app.waitForEvent("close").then(() => console.log("Mac vault closed. Server still running; Ctrl-C to stop."));
