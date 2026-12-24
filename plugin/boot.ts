import { preflight } from "../shared/preflight.mjs";
import { productId } from "../shared/product.mjs";
import type { Plugin } from "obsidian";
import { checkDevice } from "../shared/device.mjs";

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
export function loadDevice(plugin: Plugin): string | null {
  const secrets = plugin.app.secretStorage;
  const id = secretId(plugin);
  const saved = secrets.getSecret(id);
  if (saved) return saved;
  const legacy: unknown = plugin.app.loadLocalStorage(legacyKey);
  if (typeof legacy !== "string" || !legacy) return null;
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
  const serialized = JSON.stringify(c);
  plugin.app.secretStorage.setSecret(secretId(plugin), serialized);
  if (loadDevice(plugin) !== serialized)
    throw Error("Could not save this device in secret storage.");
}
/** Forget the keys of this vault. Obsidian has no call to remove a secret. */
export function forgetDevice(plugin: Plugin) {
  plugin.app.saveLocalStorage(legacyKey, null);
  plugin.app.secretStorage.setSecret(secretId(plugin), "");
  if (loadDevice(plugin)) throw Error("Could not remove the saved keys.");
}

export async function checkProviders(plugin: Plugin, root: string) {
  try {
    const community: unknown = JSON.parse(
      await plugin.app.vault.adapter.read(
        plugin.app.vault.configDir + "/community-plugins.json",
      ),
    );
    return preflight({
      community,
      root,
      isolated: true,
      coreEnabled: undefined,
    }).reason;
  } catch {
    return "Could not verify enabled plugins";
  }
}
