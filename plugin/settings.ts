import { PluginSettingTab, Setting, setIcon } from "obsidian";
import { avatar, photoControls } from "./photo";
import type CobaltSync from "./main";
import { connectView } from "./connect";
import { RecoveryKit } from "./kit";
import { deviceList } from "./devices";

export class Preferences extends PluginSettingTab {
  private badge?: HTMLElement;
  private list?: HTMLElement;
  private last = "";
  private button?: HTMLButtonElement;
  constructor(private host: CobaltSync) {
    super(host.app, host);
    this.icon = "cloud-check";
  }
  private stopScan?: () => void;
  hide() {
    this.stopScan?.();
    this.stopScan = undefined;
  }
  display() {
    this.hide();
    const p = this.host,
      el = this.containerEl;
    this.last = "";
    el.empty();
    el.addClass("cobalt-sync-settings");
    if (!p.setUp) {
      this.stopScan = connectView(
        el,
        (link) => {
          // Settings may be its own window; connect in the main one.
          (p.app as any).setting?.close();
          window.setTimeout(() => p.openLink(link), 50);
        },
        () => {
          (p.app as any).setting?.close();
          window.setTimeout(() => p.openRestore(), 50);
        },
      );
      return;
    }
    if (!p.files) {
      el.createEl("p", {
        text:
          p.blockedReason || "Sync is paused. Reopen the vault to try again.",
      });
      return;
    }
    const title = el.createDiv({ cls: "cobalt-sync-profile" });
    const identity = title.createDiv();
    identity.createEl("strong", { text: p.c.people[p.c.device].name });
    const server = p.c.server ? new URL(p.c.server).host : "";
    identity.createDiv({
      cls: "setting-item-description",
      text: server ? "Connected to " + server : "Local vault",
    });
    photoControls(
      title,
      identity,
      p.c.people[p.c.device],
      p.files.history.profiles.get(p.c.device)?.pixels ?? null,
      (pixels) => p.setPhoto(pixels),
    );
    this.badge = title.createSpan({ cls: "cobalt-sync-summary" });
    new Setting(el)
      .setName("Live sync")
      .setDesc("Edit notes together. Offline edits sync when you reconnect.")
      .addButton((b) => {
        this.button = b.buttonEl;
        b.onClick(() => p.toggle());
      });
    new Setting(el)
      .setName("Share my cursor and selection")
      .setDesc("Others can still see when you’re here.")
      .addToggle((t) =>
        t.setValue(p.room.sharing).onChange((v) => p.setSharing(v)),
      );
    new Setting(el)
      .setName("File history")
      .setDesc("Review missing files and recover earlier versions.")
      .addButton((b) => b.setButtonText("Review").onClick(() => p.review()));
    if (p.c.server) {
      new Setting(el).setName("Devices").setHeading();
      this.devices = el.createDiv();
      deviceList(this.devices, p);
      new Setting(el).setName("Recovery and security").setHeading();
      if (p.members.find((m) => m.device === p.c.device)?.role === "owner")
        new Setting(el)
          .setName("Recovery kit")
          .setDesc("Download a text kit or set up a recovery passkey on desktop.")
          .addButton((b) =>
            b.setButtonText("View").onClick(() => new RecoveryKit(p).open()),
          );
      new Setting(el)
        .setName("Dashboard")
        .setDesc("Manage devices, invites and sign-in methods.")
        .addButton((b) =>
          b.setButtonText("Open dashboard").onClick(() => p.openDashboard()),
        );
    }
    new Setting(el).setName("In this note").setHeading();
    this.list = el.createDiv({ cls: "cobalt-sync-people" });
    const security = el.createDiv({ cls: "cobalt-sync-security" });
    setIcon(security.createSpan(), "lock-keyhole");
    security.createSpan({
      text: "End-to-end encrypted",
    });
    el.createDiv({
      cls: "setting-item-description",
      text: server
        ? "Your devices encrypt notes and attachments before syncing."
        : "Local notes and attachments remain readable on this computer.",
    });
    this.refreshStatus();
  }
  private devices?: HTMLElement;
  refreshDevices() {
    if (!this.devices?.isConnected) return;
    this.devices.empty();
    deviceList(this.devices, this.host);
  }
  refreshStatus() {
    if (!this.badge?.isConnected || !this.list || !this.button) return;
    const p = this.host;
    const people = [...(p.activeRoom?.peers.values() ?? [])];
    const key =
      p.label +
      p.files.history.profileVersion +
      people.map((peer) => peer.person.name + p.describe(peer)).join() +
      p.channel.paused;
    if (key === this.last) return;
    this.last = key;
    this.badge.setText(p.label);
    this.button.setText(p.channel.paused ? "Resume" : "Pause");
    this.list.empty();
    if (!people.length)
      this.list.createDiv({
        cls: "setting-item-description",
        text: "No one else is here.",
      });
    people.forEach((peer) => {
      const row = this.list!.createDiv({ cls: "cobalt-sync-profile" });
      avatar(
        row,
        peer.person,
        p.files.history.profiles.get(peer.device)?.pixels,
      );
      row.createSpan({ text: peer.person.name });
      row.createSpan({ text: p.describe(peer), cls: "cobalt-sync-summary" });
    });
  }
}
