import { productId, productName } from "../shared/product.mjs";
import { FileSystemAdapter, Platform, type Plugin } from "obsidian";
import type { Config } from "./channel";
import { AdapterStore, ObsidianDisk, type Disk, type Store } from "./io";
import { checkDevice } from "../shared/device.mjs";

export type Booted = { c: Config; store: Store; disk: Disk; root: string };
export const notSetUp = "Not set up on this device";
const legacyKey = "tandem-device";

// Device keys live in Obsidian's SecretStorage, which encrypts them with the
// operating system's keychain on desktop. The id includes the vault's app id
// because one device holds a different key for each vault.
function secretId(plugin: Plugin) {
  const appId = String(
    (plugin.app as unknown as { appId?: string }).appId ?? "",
  );
  const tag = appId.toLowerCase().replace(/[^a-z0-9]/g, "");
  const suffix = tag ? "-" + tag : "";
  // Reuse an existing keychain entry in place. A second copy could become
  // stale after rotation and leave a removed key on disk.
  const oldId = legacyKey + suffix;
  if (plugin.app.secretStorage.getSecret(oldId)) return oldId;
  return productId + "-device" + suffix;
}

/** Read this vault's device keys, moving any older plaintext copy into SecretStorage. */
function loadDevice(plugin: Plugin): string | null {
  const secrets = plugin.app.secretStorage;
  const id = secretId(plugin);
  const saved = secrets.getSecret(id);
  if (saved) return saved;
  const legacy = plugin.app.loadLocalStorage(legacyKey);
  if (!legacy) return null;
  secrets.setSecret(id, legacy);
  if (secrets.getSecret(id) === legacy)
    plugin.app.saveLocalStorage(legacyKey, null);
  return legacy;
}

/** Save a newly connected device. Refuses to replace an existing one. */
export function saveDevice(plugin: Plugin, c: Record<string, unknown>) {
  const problem = checkDevice(c);
  if (problem) throw Error(problem);
  if (loadDevice(plugin)) throw Error("This vault is already connected");
  plugin.app.secretStorage.setSecret(secretId(plugin), JSON.stringify(c));
}
// Commit the new epoch before accepting or producing any frames with it.
export function saveEpoch(plugin: Plugin, c: Config) {
  const existing = loadDevice(plugin);
  if (!existing || JSON.parse(existing).device !== c.device)
    throw Error("Wrong device");
  const { note, seed, root, ...saved } = c;
  const value = JSON.stringify(saved);
  plugin.app.secretStorage.setSecret(secretId(plugin), value);
  if (loadDevice(plugin) !== value)
    throw Error("Could not save the updated vault key");
}
/** Real vaults have no seeded demo note; give the demo room nothing to match. */
function normalize(c: Config) {
  c.note ??= "";
  c.seed ??= "AAA="; // an empty Yjs document
}

// Pick the storage backends for this device.
//
// Desktop lab: a throwaway profile prepared by our launcher (COBALT_SYNC_FIXTURE),
// state kept outside the vault, hard-link staged disk writes.
// Mobile, or Obsidian's phone emulation: device.json beside the plugin,
// encrypted state in the plugin folder, all I/O through Obsidian's adapter.
// Node modules are only required on the desktop branch.
export async function boot(plugin: Plugin): Promise<Booted | string> {
  const adapter = plugin.app.vault.adapter;
  const desktop = adapter instanceof FileSystemAdapter;
  const vars = typeof process !== "undefined" ? process.env : undefined;
  const fixture = vars?.COBALT_SYNC_FIXTURE;
  // Lets the desktop lab run the exact mobile storage path from first launch.
  const mobile =
    Platform.isMobile || !desktop || vars?.COBALT_SYNC_MOBILE_IO === "1";

  if (fixture && desktop && !mobile) {
    const fs: typeof import("node:fs") = require("fs");
    const path: typeof import("node:path") = require("path");
    const c = JSON.parse(fs.readFileSync(fixture, "utf8")) as Config;
    const problem = checkDevice(c);
    if (problem) return problem;
    normalize(c);
    // Refuse to run outside the profile prepared by our test launcher.
    if (
      c.root !== adapter.getBasePath() ||
      c.root !== fs.realpathSync(c.root) ||
      path.dirname(c.root) !== path.dirname(fixture)
    )
      return `Not a ${productName} test vault`;
    const { NodeStore } = require("../shared/node-store.mjs");
    const { NodeDisk } = require("../shared/node-disk.mjs");
    return {
      c,
      store: new NodeStore(path.dirname(fixture)),
      disk: new NodeDisk(c.root),
      root: c.root,
    };
  }

  const dir = plugin.manifest.dir!;
  const oldId = "tandem-lab";
  const oldState = plugin.app.vault.configDir + "/plugins/" + oldId + "/state";
  const state = dir + "/state";
  const plugins = (plugin.app as any).plugins;
  if (plugins?.enabledPlugins?.has(oldId))
    return `Disable Tandem and restart Obsidian before enabling ${productName}`;
  // Connected devices keep their keys in SecretStorage, never in the vault
  // folder, which iCloud or Dropbox may be syncing. Lab vaults are
  // provisioned with device.json beside the plugin instead.
  const file = dir + "/device.json";
  const saved = loadDevice(plugin);
  let c: Config;
  if (saved) c = JSON.parse(saved);
  else if (await adapter.exists(file)) c = JSON.parse(await adapter.read(file));
  else return notSetUp;
  const problem = checkDevice(c);
  if (problem) return problem;
  normalize(c);
  // Move the encrypted archive and unsent edits together on the first upgrade.
  // Refuse to choose a winner if someone has already created two archives.
  if (saved && (await adapter.exists(oldState))) {
    if (await adapter.exists(state))
      return "Two sync archives found. Back up both plugin folders before continuing.";
    await adapter.rename(oldState, state);
  }
  return {
    c,
    store: await AdapterStore.load(adapter, state),
    disk: new ObsidianDisk(plugin.app, plugin.app.vault.configDir),
    root: desktop ? adapter.getBasePath() : "",
  };
}
