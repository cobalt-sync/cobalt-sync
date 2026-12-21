import {
  AddSnapshotDevice,
  JoinSnapshotDevice,
  type PairMode,
} from "./snapshot-devices";
import { SnapshotSetup, SnapshotOwner } from "./snapshot-owner";
import { productId } from "../shared/product.mjs";
import { Plugin, Notice, type Modal } from "obsidian";
import { loadDevice } from "./boot";
import { RestoreModal, type Joined } from "./connect";
import {
  checkNewVault,
  installRecovered,
  SnapshotSettings,
  resumePaired,
} from "./paired";
import type { SnapshotSession } from "./snapshot-session";

export default class PairedPlugin extends Plugin {
  private session?: SnapshotSession;
  get label() {
    return this.session?.label;
  }
  async onload() {
    const preferences = (await this.loadData()) as Record<
      string,
      unknown
    > | null;
    if (preferences && typeof preferences.sharing === "boolean") {
      delete preferences.sharing;
      await this.saveData(preferences).catch(() => undefined);
    }
    let modal: Modal | undefined;
    let unloaded = false;
    this.register(() => {
      unloaded = true;
      modal?.close();
    });
    const show = (next: Modal) => {
      modal?.close();
      modal = next;
      next.open();
    };
    const finish = async (config: Joined) => {
      if (unloaded || this.session)
        throw Error("This vault cannot connect again.");
      this.session = await installRecovered(this, config);
      if (tab.containerEl.isConnected) tab.display();
    };
    const restore = () =>
      show(
        new RestoreModal(this.app, finish, undefined, undefined, () =>
          checkNewVault(this),
        ),
      );
    const setup = () =>
      show(new SnapshotSetup(this, () => checkNewVault(this), finish));
    const owner = (purpose: "dashboard" | "kit") =>
      show(new SnapshotOwner(this, purpose));
    const pair = (mode: PairMode) => {
      if (this.session) {
        new Notice(
          "This vault is already connected. Open an empty vault on the new device.",
        );
        return;
      }
      show(
        new JoinSnapshotDevice(this, mode, () => checkNewVault(this), finish),
      );
    };
    const add = () =>
      show(
        new AddSnapshotDevice(this, () => {
          if (tab.containerEl.isConnected) tab.display();
        }),
      );
    const tab = new SnapshotSettings(
      this,
      () => this.session,
      restore,
      pair,
      add,
      setup,
      owner,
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
    if (
      loadDevice(this) ||
      (await this.app.vault.adapter.exists(this.manifest.dir! + "/writer"))
    )
      this.session = await resumePaired(this);
    else
      this.addCommand({
        id: "restore",
        name: "Restore from recovery kit",
        checkCallback: (checking) => {
          if (this.session) return false;
          if (!checking) restore();
          return true;
        },
      });
  }
}
