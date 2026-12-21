import {
  FileSystemAdapter,
  PluginSettingTab,
  Setting,
  type Plugin,
} from "obsidian";
import { checkDevice } from "../shared/device.mjs";
import {
  connectPaired,
  pairedEndpoint,
  recoverDecision,
} from "../shared/current-socket.mjs";
import {
  commitWriter,
  pairedConfig,
  readWriter,
  restoreWriter,
} from "../shared/paired-state.mjs";
import { AdapterStore } from "./adapter-store";
import { checkProviders, loadDevice, saveDevice } from "./boot";
import type { Config } from "./channel";
import { SnapshotSession } from "./snapshot-session";

type Route = {
  keys: Config["keys"];
  token: string;
  phase: "pending" | "active";
};

export async function installRecovered(
  plugin: Plugin,
  joined: Record<string, unknown>,
) {
  const c = joined as Config;
  if (!joined.recovered || checkDevice(c))
    throw Error("Use the recovery kit for a snapshot vault.");
  pairedEndpoint(c);
  const adapter = plugin.app.vault.adapter;
  const conflict = await checkProviders(
    plugin,
    adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "",
  );
  if (conflict) throw Error(conflict);
  if (await adapter.exists(plugin.manifest.dir! + "/writer"))
    throw Error("This vault has a previous writer decision.");
  saveDevice(plugin, joined);
  return resumePaired(plugin, true);
}

export class SnapshotSettings extends PluginSettingTab {
  constructor(
    private plugin: Plugin,
    private session: () => SnapshotSession | undefined,
    private restore?: () => void,
  ) {
    super(plugin.app, plugin);
  }
  display() {
    const el = this.containerEl;
    el.empty();
    const current = this.session();
    if (!current) {
      new Setting(el)
        .setName("Restore this device")
        .setDesc("Use the latest recovery kit to download the current vault.")
        .addButton((b) =>
          b.setButtonText("Use recovery kit").onClick(() => this.restore?.()),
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
  }
}

// An unreadable or incomplete decision must never select the previous writer.
// In the snapshot-only build a missing decision is also a hard stop.
export async function resumePaired(plugin: Plugin, required = false) {
  const vault = plugin.app.vault;
  const adapter = vault.adapter;
  const dir = plugin.manifest.dir!;
  const location = dir + "/writer";
  if (!required && !(await adapter.exists(location))) {
    const raw = loadDevice(plugin);
    if (!raw || !(JSON.parse(raw) as { recovered?: unknown }).recovered) return;
  }
  const session = new SnapshotSession(plugin, connectPaired, true);
  let stopped = false;
  let timer: number | undefined;
  plugin.register(() => {
    stopped = true;
    window.clearTimeout(timer);
  });
  async function resume() {
    if (stopped) return;
    try {
      const raw = loadDevice(plugin);
      if (!raw) throw Error("Missing device");
      const c = JSON.parse(raw) as Config & { recovered?: { token: string } };
      if (checkDevice(c) || c.seed !== undefined || c.note !== undefined)
        throw Error("Invalid device");
      pairedEndpoint(c);
      const conflict = await checkProviders(
        plugin,
        adapter instanceof FileSystemAdapter ? adapter.getBasePath() : "",
      );
      if (conflict) {
        session.set("Sync held · " + conflict);
        return;
      }
      const preferences = (await plugin.loadData()) as {
        paused?: boolean;
      } | null;
      if (preferences?.paused) {
        session.set("Sync paused on this device");
        return;
      }
      if (!(await adapter.exists(location)) && !c.recovered)
        throw Error("Missing decision");
      const routing = await AdapterStore.load(adapter, location);
      let route = readWriter(c, routing) as Route | undefined;
      if (!route && c.recovered && /^[0-9a-f]{48}$/.test(c.recovered.token)) {
        const fresh = await AdapterStore.load(
          adapter,
          dir + "/current-" + c.recovered.token,
        );
        route = (await restoreWriter(c, routing, fresh)) as Route;
      }
      if (!route) throw Error("Missing decision");
      const home = dir + "/current-" + route.token;
      if (!(await adapter.exists(home))) throw Error("Missing snapshot");
      const projection = await AdapterStore.load(adapter, home);
      if (!projection.has("projection.json")) throw Error("Missing snapshot");
      if (route.phase === "pending") {
        session.set("Waiting for signed activation");
        let votes: Uint8Array[];
        try {
          votes = (await recoverDecision(
            { ...c, keys: route.keys },
            route.token,
          )) as Uint8Array[];
        } catch {
          if (!stopped) timer = window.setTimeout(() => void resume(), 5000);
          return;
        }
        if (stopped) return;
        route = (await commitWriter(c, routing, projection, votes)) as Route;
      }
      if (!stopped)
        await session.initialize(pairedConfig(c, route) as Config, projection);
    } catch {
      if (!stopped) session.set("Sync paused · could not verify snapshot");
    }
  }
  plugin.app.workspace.onLayoutReady(() => {
    if (!stopped) timer = window.setTimeout(() => void resume(), 0);
  });
  return session;
}
