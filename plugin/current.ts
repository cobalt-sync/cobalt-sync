// A separately built Obsidian entry point, restricted to generated lab vaults.
// No legacy channel, plugin state, pairing credentials or production server.
import { Platform, Plugin } from "obsidian";
import { connectCurrent } from "../shared/current-socket.mjs";
import { checkDevice } from "../shared/device.mjs";
import { SnapshotSession } from "./snapshot-session";
import { validId } from "../shared/wire.mjs";
import { AdapterStore } from "./adapter-store";
import type { Config } from "./channel";

type LabDevice = Config & {
  inviter: string;
  labVault: string;
  labMobile: boolean;
};
export default class CurrentPlugin extends Plugin {
  private session!: SnapshotSession;
  private timer?: number;
  private stopped = false;
  get label() {
    return this.session.label;
  }
  get sequence() {
    return this.session.sequence;
  }
  get writes() {
    return this.session.writes;
  }
  get published() {
    return this.session.published;
  }
  get nativeDisk() {
    return this.session.nativeDisk;
  }
  get review() {
    return this.session.review;
  }
  get remaining() {
    return this.session.remaining;
  }
  onload() {
    this.session = new SnapshotSession(this, connectCurrent, false);
    // Render local notes independently of relay availability, file checks
    // and the encrypted journal. The full audit covers changes before init.
    this.app.workspace.onLayoutReady(() => {
      if (this.stopped) return;
      this.timer = window.setTimeout(() => {
        void this.initialize().catch(() => {
          if (!this.stopped) this.session.set("Could not load sync data");
        });
      }, 0);
    });
  }
  private async initialize() {
    const vault = this.app.vault;
    const dir = this.manifest.dir!;
    const path = dir + "/fixture.json";
    if (
      this.manifest.id !== "cobalt-sync-current" ||
      !(await vault.adapter.exists(path))
    ) {
      this.session.set("Missing test fixture");
      return;
    }
    const c = JSON.parse(await vault.adapter.read(path)) as LabDevice;
    if (
      checkDevice(c) ||
      !validId(c.inviter) ||
      !c.keys[c.inviter] ||
      c.inviter === c.device ||
      c.labVault !== vault.getName() ||
      c.relay ||
      !c.port
    ) {
      this.session.set("Invalid test fixture");
      return;
    }
    // Obsidian initially loads the desktop renderer before switching its
    // emulation profile. Only the intended renderer should open a connection.
    if (c.labMobile !== Platform.isMobile) {
      this.session.set("Waiting for test layout");
      return;
    }

    const store = await AdapterStore.load(vault.adapter, dir + "/projection");
    await this.session.initialize(c, store);
  }
  onunload() {
    this.stopped = true;
    window.clearTimeout(this.timer);
    this.session?.stop();
  }
}
