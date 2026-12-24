import {
  AddSnapshotDevice,
  JoinSnapshotDevice,
  type PairMode,
} from "./snapshot-devices";
import { SnapshotSetup, SnapshotOwner } from "./snapshot-owner";
import { productId } from "../shared/product.mjs";
import { Plugin, Notice, type Modal } from "obsidian";
import { KitModal, type Joined } from "./connect";
import {
  checkNewVault,
  detectDevice,
  disconnect,
  installRecovered,
  SnapshotSettings,
  resumePaired,
} from "./paired";
import type { SnapshotSession } from "./snapshot-session";

export default class PairedPlugin extends Plugin {
  // Undefined while checking storage, null only for a verified fresh vault.
  private session?: SnapshotSession | null;
  get label() {
    return this.session?.label;
  }
  onload() {
    let modal: Modal | undefined;
    let pendingInvite: PairMode | undefined;
    let timer: number | undefined;
    let unloaded = false;
    this.register(() => {
      unloaded = true;
      window.clearTimeout(timer);
      pendingInvite = undefined;
      modal?.close();
    });
    const show = (next: Modal) => {
      modal?.close();
      modal = next;
      next.open();
    };
    const refresh = () => {
      if (!unloaded && tab.containerEl.isConnected) tab.renderSettings();
    };
    const finish = async (config: Joined) => {
      if (unloaded || this.session !== null)
        throw Error("This vault cannot connect again.");
      this.session = await installRecovered(this, config);
      refresh();
    };
    const restore = () =>
      show(new KitModal(this.app, finish, () => checkNewVault(this)));
    const setup = () =>
      show(new SnapshotSetup(this, () => checkNewVault(this), finish));
    const owner = (purpose: "dashboard" | "kit") =>
      show(new SnapshotOwner(this, purpose));
    const pair = (mode: PairMode) => {
      if (this.session === undefined) {
        pendingInvite = mode;
        return;
      }
      if (this.session) {
        new Notice(
          "This vault is already connected. Open the link in another vault, or choose Disconnect in Settings → Cobalt Sync first.",
        );
        return;
      }
      show(
        new JoinSnapshotDevice(this, mode, () => checkNewVault(this), finish),
      );
    };
    const restart = async () => {
      await this.session?.finish();
      if (unloaded) return;
      this.session = undefined;
      await start();
    };
    const leave = async () => {
      if (!this.session) return;
      await disconnect(this, this.session);
      this.session = null;
      refresh();
    };
    const add = () => show(new AddSnapshotDevice(this, refresh));
    const tab = new SnapshotSettings(
      this,
      () => this.session,
      restore,
      pair,
      add,
      setup,
      owner,
      restart,
      leave,
    );
    this.registerObsidianProtocolHandler(productId, (params) => {
      if (params.invite && params.pair && params.until) pair({ input: params });
      else
        new Notice(
          "Create a new link in Cobalt Sync settings on a connected device.",
        );
    });
    this.addSettingTab(tab);
    this.addCommand({
      id: "open-dashboard",
      name: "Open dashboard",
      checkCallback: (checking) => {
        if (!this.session) return false;
        if (!checking) owner("dashboard");
        return true;
      },
    });
    this.addCommand({
      id: "add-device",
      name: "Add a device",
      checkCallback: (checking) => {
        if (!this.session) return false;
        if (!checking) add();
        return true;
      },
    });
    this.addCommand({
      id: "restore",
      name: "Restore from recovery kit",
      checkCallback: (checking) => {
        if (this.session !== null) return false;
        if (!checking) restore();
        return true;
      },
    });
    const start = async () => {
      if (unloaded) return;
      const device = await detectDevice(this);
      if (unloaded) return;
      this.session = device === null ? null : resumePaired(this, device);
      refresh();
      if (pendingInvite) {
        pair(pendingInvite);
        pendingInvite = undefined;
      }
    };
    // Obsidian awaits both onload and any promise returned by this callback.
    this.app.workspace.onLayoutReady(() => {
      if (!unloaded) timer = window.setTimeout(() => void start(), 0);
    });
  }
}
