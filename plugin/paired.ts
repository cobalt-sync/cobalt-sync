import {
  FileSystemAdapter,
  PluginSettingTab,
  Setting,
  type Plugin,
} from "obsidian";
import { checkDevice } from "../shared/device.mjs";
import { verifyDevice } from "./verify-device";
import { connectPaired, pairedEndpoint } from "../shared/current-socket.mjs";
import {
  pairedConfig,
  readWriter,
  restoreWriter,
} from "../shared/paired-state.mjs";
import { removeOldArchive } from "../shared/old-archive.mjs";
import { AdapterStore } from "./adapter-store";
import { checkProviders, loadDevice, saveDevice } from "./boot";
import type { Config } from "./channel";
import { SnapshotSession } from "./snapshot-session";
import { listDevices, type PairMode } from "./snapshot-devices";

type Route = {
  keys: Config["keys"];
  token: string;
  phase: "active";
};

export async function installRecovered(
  plugin: Plugin,
  joined: Record<string, unknown>,
) {
  const c = joined as Config;
  if (!joined.recovered || checkDevice(c))
    throw Error("Use the recovery kit for a snapshot vault.");
  pairedEndpoint(c);
  await checkNewVault(plugin);
  const paused = await readPaused(plugin);
  saveDevice(plugin, joined);
  return resumePaired(plugin, { raw: JSON.stringify(joined), paused });
}

export async function checkNewVault(plugin: Plugin) {
  if (loadDevice(plugin)) throw Error("This vault is already connected.");
  const adapter = plugin.app.vault.adapter;
  const conflict = await checkProviders(
    plugin,
    adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "",
  );
  if (conflict) throw Error(conflict);
  if (await adapter.exists(plugin.manifest.dir! + "/writer"))
    throw Error(
      "This vault is already configured. Open a new vault to connect another device.",
    );
}

export class SnapshotSettings extends PluginSettingTab {
  constructor(
    private plugin: Plugin,
    private session: () => SnapshotSession | null | undefined,
    private restore: () => void,
    private pair: (mode: PairMode) => void,
    private add: () => void,
    private setup: () => void,
    private owner: (purpose: "dashboard" | "kit") => void,
  ) {
    super(plugin.app, plugin);
    this.icon = "cloud-check";
  }
  display() {
    this.renderSettings();
  }
  renderSettings() {
    const el = this.containerEl;
    el.empty();
    el.addClass("cobalt-sync-ui", "cobalt-sync-settings");
    const current = this.session();
    if (current === undefined) {
      new Setting(el).setName("Checking this device…");
      return;
    }
    if (!current) {
      new Setting(el)
        .setName("Connect this device")
        .setDesc(
          "On a connected device, open Settings → Cobalt Sync → Add a device.",
        )
        .addButton((b) =>
          b
            .setCta()
            .setButtonText("Scan QR code")
            .onClick(() => this.pair("scan")),
        )
        .addButton((b) =>
          b.setButtonText("Paste link").onClick(() => this.pair("paste")),
        );
      new Setting(el)
        .setName("Restore this device")
        .setDesc("Use the latest recovery kit to download the current vault.")
        .addButton((b) =>
          b.setButtonText("Use recovery kit").onClick(() => this.restore()),
        );
      new Setting(el)
        .setName("New server")
        .setDesc("Create the first vault on an empty Cobalt server.")
        .addButton((b) =>
          b.setButtonText("Set up a new server").onClick(this.setup),
        );
      return;
    }
    const status = new Setting(el).setName("Snapshot sync");
    const update = () =>
      status.setDesc(
        [current.label, ...current.review.slice(0, 8)].join(" · "),
      );
    update();
    status.addButton((b) =>
      b.setButtonText("Refresh").onClick(() => {
        update();
        refreshDevices();
      }),
    );
    new Setting(el)
      .setName("Sync on this device")
      .setDesc("Reopen the vault after changing this setting.")
      .addToggle((b) => {
        void this.plugin
          .loadData()
          .then((state: Record<string, unknown> | null) => {
            b.setValue(!state?.paused).onChange(async (value) => {
              await this.plugin.saveData({ ...state, paused: !value });
              if (!value) {
                current.stop();
                current.set("Sync paused on this device");
                update();
              }
            });
          });
      });
    let server = "",
      canInvite = false;
    try {
      const config = JSON.parse(loadDevice(this.plugin) ?? "null") as Config;
      server = new URL(config.server!).host;
      canInvite = !!config.ownerRoot;
    } catch {
      /* Keep the sync error visible if the local identity is unavailable. */
    }
    if (canInvite) {
      new Setting(el)
        .setName("Dashboard")
        .setDesc("Manage devices, passkeys and your authenticator.")
        .addButton((b) =>
          b
            .setButtonText("Open dashboard")
            .onClick(() => this.owner("dashboard")),
        );
      new Setting(el)
        .setName("Recovery kit")
        .setDesc("Keep a private copy outside your vault.")
        .addButton((b) =>
          b.setButtonText("View recovery kit").onClick(() => this.owner("kit")),
        );
    }
    const devices = new Setting(el).setName("Devices");
    if (server) devices.setDesc(server);
    if (canInvite)
      devices.addButton((b) =>
        b.setCta().setButtonText("Add a device").onClick(this.add),
      );
    else devices.setDesc("Use a connected owner device to add another device.");
    const list = el.createDiv({ cls: "cobalt-sync-devices" });
    const refreshDevices = () => {
      list.empty();
      const target = list.createDiv({ text: "Loading devices…" });
      void listDevices(this.plugin, target);
    };
    refreshDevices();
  }
}

async function readPaused(plugin: Plugin) {
  const preferences = (await plugin.loadData()) as Record<
    string,
    unknown
  > | null;
  if (preferences && typeof preferences.sharing === "boolean") {
    delete preferences.sharing;
    await plugin.saveData(preferences).catch(() => undefined);
  }
  return !!preferences?.paused;
}

type Device = { raw: string; paused: boolean };

// Unknown or unreadable state must never enable setup over an existing vault.
export async function detectDevice(
  plugin: Plugin,
): Promise<Device | null | undefined> {
  try {
    const raw = loadDevice(plugin);
    if (raw) return { raw, paused: await readPaused(plugin) };
    if (
      !(await plugin.app.vault.adapter.exists(plugin.manifest.dir! + "/writer"))
    )
      return null;
  } catch {
    // Stay disconnected until the next successful load.
  }
  return undefined;
}

export function resumePaired(plugin: Plugin, device: Device | undefined) {
  const vault = plugin.app.vault;
  const adapter = vault.adapter;
  const dir = plugin.manifest.dir!;
  const location = dir + "/writer";
  const session = new SnapshotSession(plugin, connectPaired, true);
  session.onSettled = () => removeOldArchive(adapter, dir);
  const { signal } = session;
  async function resume(identity: Device | undefined) {
    try {
      if (!identity) throw Error("Missing device");
      if (identity.paused) {
        session.set("Sync paused on this device");
        return;
      }
      const c = JSON.parse(identity.raw) as Config & {
        recovered?: { token: string };
      };
      if (
        c.seed !== undefined ||
        c.note !== undefined ||
        !(await verifyDevice(c, signal))
      )
        throw Error("Invalid device");
      if (signal.aborted) return;
      pairedEndpoint(c);
      const conflict = await checkProviders(
        plugin,
        adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "",
      );
      if (signal.aborted) return;
      if (conflict) {
        session.set("Sync held · " + conflict);
        return;
      }
      if (!(await adapter.exists(location)) && !c.recovered)
        throw Error("Missing decision");
      const routing = await AdapterStore.load(adapter, location);
      if (signal.aborted) return;
      let route = readWriter(c, routing) as Route | undefined;
      if (!route && c.recovered && /^[0-9a-f]{48}$/.test(c.recovered.token)) {
        const fresh = await AdapterStore.load(
          adapter,
          dir + "/current-" + c.recovered.token,
        );
        if (signal.aborted) return;
        route = (await restoreWriter(c, routing, fresh)) as Route;
      }
      if (!route) throw Error("Missing decision");
      const home = dir + "/current-" + route.token;
      if (!(await adapter.exists(home))) throw Error("Missing snapshot");
      const projection = await AdapterStore.load(adapter, home);
      if (!projection.has("projection.json")) throw Error("Missing snapshot");
      if (!signal.aborted)
        await session.initialize(pairedConfig(c, route) as Config, projection);
    } catch {
      if (!signal.aborted)
        session.set("Sync paused · could not verify snapshot");
    }
  }
  void resume(device);
  return session;
}
