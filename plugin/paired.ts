import {
  FileSystemAdapter,
  Modal,
  Notice,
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
import { checkProviders, forgetDevice, loadDevice, saveDevice } from "./boot";
import type { Config } from "./config";
import { SnapshotSession } from "./snapshot-session";
import { listDevices, type PairMode } from "./snapshot-devices";
import { kindOfLabel } from "../shared/status.mjs";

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
  if (loadDevice(plugin))
    throw Error(
      "This vault is already connected. Choose Disconnect in Settings → Cobalt Sync first.",
    );
  const adapter = plugin.app.vault.adapter;
  const conflict = await checkProviders(
    plugin,
    adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "",
  );
  if (conflict) throw Error(conflict);
  if (await adapter.exists(plugin.manifest.dir! + "/writer"))
    throw Error(
      "This vault still has sync records. Choose Disconnect in Settings → Cobalt Sync first.",
    );
}

/** Forget the vault on this device. Its notes and files are not touched. */
export async function disconnect(plugin: Plugin, session: SnapshotSession) {
  await session.finish();
  forgetDevice(plugin);
  const { adapter } = plugin.app.vault;
  const dir = plugin.manifest.dir!;
  const { folders } = await adapter.list(dir);
  for (const folder of folders) {
    const name = folder.slice(folder.lastIndexOf("/") + 1);
    if (name === "writer" || /^current-[0-9a-f]{48}$/.test(name))
      await adapter.rmdir(folder, true);
  }
  await setPaused(plugin, false);
}

class Confirm extends Modal {
  constructor(
    plugin: Plugin,
    private title: string,
    private text: string,
    private action: string,
    private run: () => Promise<void> | void,
  ) {
    super(plugin.app);
  }
  onOpen() {
    this.modalEl.addClass("cobalt-sync-ui");
    this.titleEl.setText(this.title);
    this.contentEl.createEl("p", { text: this.text });
    new Setting(this.contentEl)
      .addButton((b) =>
        b
          .setWarning()
          .setButtonText(this.action)
          .onClick(async () => {
            b.setDisabled(true);
            try {
              await this.run();
            } catch (error) {
              new Notice(error instanceof Error ? error.message : "Failed");
            }
            this.close();
          }),
      )
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()));
  }
  onClose() {
    this.contentEl.empty();
  }
}

// A few names are enough to recognize what this is about.
function names(paths: string[]) {
  const more = paths.length - 8;
  return (
    paths.slice(0, 8).join(" · ") + (more > 0 ? " · and " + more + " more" : "")
  );
}
const plural = (n: number) => n + (n === 1 ? " file" : " files");

export class SnapshotSettings extends PluginSettingTab {
  constructor(
    private plugin: Plugin,
    private session: () => SnapshotSession | null | undefined,
    private restore: () => void,
    private pair: (mode: PairMode) => void,
    private add: () => void,
    private setup: () => void,
    private owner: (purpose: "dashboard" | "kit") => void,
    private restart: () => Promise<void>,
    private leave: () => Promise<void>,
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
    const status = new Setting(el).setName("Status").setDesc(current.label);
    status.addButton((b) =>
      b.setButtonText("Refresh").onClick(() => this.renderSettings()),
    );
    const files = el.createDiv();
    this.showFiles(files, current);
    const listed = () => JSON.stringify([current.review, current.unsynced()]);
    let shown = listed();
    current.onLabel = () => {
      if (!files.isConnected) return (current.onLabel = undefined);
      status.setDesc(current.label);
      // The lists are complete between passes. Leave the buttons alone while
      // the same files wait for an answer.
      if (kindOfLabel(current.label) === "busy") return;
      const now = listed();
      if (now === shown) return;
      shown = now;
      this.showFiles(files, current);
    };
    new Setting(el).setName("Sync on this device").addToggle((b) => {
      void readPaused(this.plugin).then((paused) => {
        b.setValue(!paused).onChange(async (value) => {
          b.setDisabled(true);
          await setPaused(this.plugin, !value);
          await this.restart();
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
    new Setting(el)
      .setName("Disconnect this vault")
      .setDesc(
        "Stop syncing here. You can then connect again, for example after your server got a new address.",
      )
      .addButton((b) =>
        b
          .setButtonText("Disconnect")
          .onClick(() =>
            new Confirm(
              this.plugin,
              "Disconnect this vault?",
              "Your notes stay on this device. Edits that haven’t synced yet stay only here. The device remains in the dashboard until you remove it there.",
              "Disconnect",
              this.leave,
            ).open(),
          ),
      );
  }
  private showFiles(el: HTMLElement, current: SnapshotSession) {
    el.empty();
    if (current.review.length)
      void this.showReview(el.createDiv(), current).catch(() => undefined);
    const unsynced = current.unsynced();
    if (unsynced.length)
      new Setting(el)
        .setName(plural(unsynced.length) + " not synced")
        .setDesc(
          names(unsynced.map(({ path, reason }) => path + " (" + reason + ")")),
        );
  }
  private async showReview(el: HTMLElement, current: SnapshotSession) {
    const missing = await current.missing();
    const other = current.review.filter((path) => !missing.includes(path));
    if (missing.length) {
      const settle = (back: boolean) => {
        current.settleMissing(missing, back);
        el.empty();
      };
      new Setting(el)
        .setName(plural(missing.length) + " missing on this device")
        .setDesc(
          "Removed outside Obsidian. Your other devices still have them: " +
            names(missing),
        )
        .addButton((b) =>
          b
            .setCta()
            .setButtonText("Put back")
            .onClick(() => settle(true)),
        )
        .addButton((b) =>
          b
            .setButtonText("Delete everywhere")
            .onClick(() =>
              new Confirm(
                this.plugin,
                "Delete " + plural(missing.length) + " on every device?",
                "Your other devices move them to their vault’s trash folder. " +
                  names(missing),
                "Delete everywhere",
                () => settle(false),
              ).open(),
            ),
        );
    }
    if (other.length)
      new Setting(el)
        .setName(plural(other.length) + " to check")
        .setDesc(
          "Changed or renamed in two places at once, or unreadable. Rename the file here to continue: " +
            names(other),
        );
  }
}

async function setPaused(plugin: Plugin, paused: boolean) {
  const state = (await plugin.loadData()) as Record<string, unknown> | null;
  await plugin.saveData({ ...state, paused });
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
    // Sync records without keys cannot be continued, only disconnected.
    const { adapter } = plugin.app.vault;
    const known = await adapter.exists(plugin.manifest.dir! + "/writer");
    return known ? { raw: "", paused: false } : null;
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
  const session = new SnapshotSession(plugin, connectPaired);
  session.onSettled = () => removeOldArchive(adapter, dir);
  const { signal } = session;
  async function resume(identity: Device | undefined) {
    try {
      if (!identity) throw Error("Unknown device");
      if (identity.paused) {
        session.set("Sync paused on this device");
        return;
      }
      const c = JSON.parse(identity.raw) as Config & {
        recovered?: { token: string };
        seed?: unknown;
        note?: unknown;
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
        session.set(
          identity?.raw === ""
            ? "Sync paused · this device’s keys are missing. Disconnect in Settings → Cobalt Sync, then connect again."
            : "Sync paused · could not open this device’s sync records",
        );
    }
  }
  void resume(device);
  return session;
}
