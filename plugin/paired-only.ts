import { Plugin } from "obsidian";
import { loadDevice } from "./boot";
import { RestoreModal } from "./connect";
import { installRecovered, SnapshotSettings, resumePaired } from "./paired";
import type { SnapshotSession } from "./snapshot-session";

export default class PairedPlugin extends Plugin {
  private session?: SnapshotSession;
  get label() {
    return this.session?.label;
  }
  async onload() {
    const restore = () =>
      new RestoreModal(this.app, async (config) => {
        this.session = await installRecovered(this, config);
        tab.display();
      }).open();
    const tab = new SnapshotSettings(this, () => this.session, restore);
    this.addSettingTab(tab);
    if (
      loadDevice(this) ||
      (await this.app.vault.adapter.exists(this.manifest.dir! + "/writer"))
    )
      this.session = await resumePaired(this, true);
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
