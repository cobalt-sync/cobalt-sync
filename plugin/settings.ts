import {
  ButtonComponent,
  Platform,
  PluginSettingTab,
  Setting,
  setIcon,
} from "obsidian";
import { photoControls } from "./photo";
import type CobaltSync from "./main";
import { connectView } from "./connect";
import { RecoveryKit, replaceKitSetting, recoveryPasskeySetting } from "./kit";
import { SyncDetails } from "./sync-details";
import { deviceList } from "./devices";

export class Preferences extends PluginSettingTab {
  private badge?: HTMLElement;
  private stopPasskey?: () => void;
  private stopDashboard?: () => void;
  private last = "";
  private button?: HTMLButtonElement;
  private upgradeStatus?: HTMLElement;
  private checkFiles?: ButtonComponent;
  private rehearsal?: ButtonComponent;
  private transition?: ButtonComponent;
  constructor(private host: CobaltSync) {
    super(host.app, host);
    this.icon = "cloud-check";
  }
  private stopScan?: () => void;
  requestSlot?: HTMLElement;
  private visible = false;
  hide() {
    this.visible = false;
    this.requestSlot = undefined;
    this.host.showRequest();
    this.cleanup();
  }
  private cleanup() {
    this.stopPasskey?.();
    this.stopPasskey = undefined;
    this.stopDashboard?.();
    this.stopDashboard = undefined;
    this.stopScan?.();
    this.stopScan = undefined;
  }
  display() {
    this.visible = true;
    this.refresh();
  }
  refresh() {
    if (!this.visible) return;
    this.cleanup();
    const p = this.host,
      el = this.containerEl;
    this.last = "";
    el.empty();
    el.addClass("cobalt-sync-ui", "cobalt-sync-settings");
    if (p.blockedReason) {
      el.createEl("p", { text: p.blockedReason });
      return;
    }
    if (!p.setUp) {
      this.stopScan = connectView(
        el,
        (link) => {
          // Settings may be its own window; connect in the main one.
          p.settingsWindow?.close();
          window.setTimeout(() => p.openLink(link), 50);
        },
        (choice) => {
          p.settingsWindow?.close();
          window.setTimeout(() => p.openRestore(choice), 50);
        },
      );
      return;
    }
    if (!p.files) {
      el.createEl("p", {
        text: "Sync is paused. Reopen the vault to try again.",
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
    this.requestSlot = el.createDiv({ cls: "cobalt-sync-request-slot" });
    p.showRequest();
    new Setting(el)
      .setName("Live sync")
      .setDesc("Edit notes together. Offline edits sync when you reconnect.")
      .addButton((b) => {
        this.button = b.buttonEl;
        b.onClick(() => p.toggle());
      });
    if (p.firstSync) {
      new Setting(el)
        .setName("First sync")
        .setDesc("Check what will change before sharing files.")
        .addButton((b) =>
          b
            .setCta()
            .setButtonText("Review files")
            .onClick(() => p.review()),
        );
      this.refreshStatus();
      return;
    }
    new Setting(el)
      .setName("Share my cursor and selection")
      .setDesc("Others can still see when you’re here.")
      .addToggle((t) =>
        t.setValue(p.books.sharing).onChange((v) => p.setSharing(v)),
      );
    new Setting(el)
      .setName("Sync details")
      .setDesc("See what’s synced and what’s waiting on this device.")
      .addButton((b) =>
        b.setButtonText("View").onClick(() => new SyncDetails(p).open()),
      );
    new Setting(el)
      .setName("File history")
      .setDesc("Review missing files and recover earlier versions.")
      .addButton((b) => b.setButtonText("Review").onClick(() => p.review()));
    if (__UPGRADE_PREVIEW__ && p.upgrade) {
      const preview = p.upgrade;
      const setting = new Setting(el)
        .setName("Sync upgrade preview")
        .setDesc(
          "Check files on each device and leave Obsidian open. Checked devices compare encrypted checkpoints for 10 minutes. Beta sync stays active.",
        )
        .addButton((b) => {
          this.checkFiles = b;
          b.setButtonText("Check files").onClick(() => preview.run(true));
        });
      if (p.channel.rehearsal) {
        new Setting(el)
          .setName("Server rehearsal")
          .setDesc(
            "Run this on every device and keep Obsidian open. It checks your files and verifies a separate encrypted copy. Sync stays on beta.",
          )
          .addButton((b) => {
            this.rehearsal = b;
            b.setButtonText("Run rehearsal").onClick(() => preview.rehearse());
          });
      }
      if (p.channel.transition && p.c.server) {
        new Setting(el)
          .setName("Switch to snapshot sync")
          .setDesc(
            "Approve on every device to freeze beta and start snapshot sync. Stop editing and keep Obsidian open until all devices confirm.",
          )
          .addButton((b) => {
            this.transition = b;
            b.setButtonText("Approve switch").onClick(() =>
              preview.switchVault(),
            );
          });
      }
      this.upgradeStatus = setting.descEl.createDiv({
        attr: { "aria-live": "polite" },
      });
    }
    if (p.c.server) {
      new Setting(el).setName("Devices").setHeading();
      this.devices = el.createDiv();
      this.refreshDevices();
      new Setting(el).setName("Recovery and security").setHeading();
      if (p.members.find((m) => m.device === p.c.device)?.role === "owner") {
        const stopPasskey = passkeySettings(el, p);
        new Setting(el)
          .setName("Recovery kit")
          .setDesc("Save your key in case you lose access to your devices.")
          .addButton((b) =>
            b.setButtonText("View").onClick(() => new RecoveryKit(p).open()),
          );
        const stopReplacement = replaceKitSetting(el, p);
        this.stopPasskey = () => {
          stopPasskey?.();
          stopReplacement();
        };
      }
      this.stopDashboard = dashboardSetting(el, p);
    }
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
    if (!this.badge?.isConnected || !this.button) return;
    const p = this.host;
    if (__UPGRADE_PREVIEW__ && p.upgrade && this.upgradeStatus?.isConnected) {
      const status = [p.upgrade.message, p.upgrade.peerStatus]
        .filter(Boolean)
        .join(" · ");
      if (this.upgradeStatus.textContent !== status)
        this.upgradeStatus.setText(status);
      this.checkFiles?.setDisabled(!p.upgrade.available);
      this.rehearsal?.setDisabled(!p.upgrade.canRehearse);
      this.transition?.setDisabled(!p.upgrade.canSwitch);
    }
    const key = p.label + p.channel.paused;
    if (key === this.last) return;
    this.last = key;
    this.badge.setText(p.label);
    this.button.setText(p.channel.paused ? "Resume" : "Pause");
  }
}

function passkeySettings(el: HTMLElement, host: CobaltSync) {
  const signIn = new Setting(el)
    .setName("Sign-in passkeys")
    .setDesc(
      "Open the dashboard and confirm sensitive actions. These keys can’t unlock your notes.",
    );
  const recovery = new Setting(el)
    .setName("Recovery passkeys")
    .setDesc("Restore this vault on another computer without a paired device.");
  const stop = recoveryPasskeySetting(recovery, host, refresh);
  recovery.settingEl.hidden = !stop;
  const signInNames = signIn.infoEl.createDiv({ cls: "cobalt-sync-key-names" });
  const recoveryNames = recovery.infoEl.createDiv({
    cls: "cobalt-sync-key-names",
  });
  let latest = 0;
  function refresh() {
    if (!host.channel.supportsKeyNames || !host.channel.online) return;
    const version = ++latest;
    void host.channel.request({ type: "keyNames" }).then((reply) => {
      if (!signIn.settingEl.isConnected || version !== latest) return;
      if (!Array.isArray(reply.signIn) || !Array.isArray(reply.recovery))
        return;
      if (reply.protected === false)
        signIn.setDesc(
          "Set up a sign-in passkey or authenticator app to approve devices and manage recovery. Open the dashboard for instructions.",
        );
      signInNames.setText(reply.signIn.join(" · "));
      recoveryNames.setText(reply.recovery.join(" · "));
      recovery.settingEl.hidden = !stop && !reply.recovery.length;
    });
  }
  refresh();
  return stop;
}

function dashboardSetting(el: HTMLElement, host: CobaltSync) {
  const owner = host.members.some(
    (m) => m.device === host.c.device && m.role === "owner",
  );
  const description = owner
    ? "Manage devices and rename or remove passkeys."
    : "View connected devices.";
  const setting = new Setting(el).setName("Dashboard").setDesc(description);
  setting.descEl.setAttribute("aria-live", "polite");
  const controls = setting.controlEl;
  const win = el.win;
  let closed = false;
  let expiry: number | undefined;

  function reset(message = description) {
    win.clearTimeout(expiry);
    controls.empty();
    setting.setDesc(message);
    const button = new ButtonComponent(controls);
    button.setButtonText("Open dashboard").onClick(async () => {
      button.setDisabled(true).setButtonText("Getting link…");
      // Count from the request, so network delays cannot extend the link.
      const until = Date.now() + 120_000;
      try {
        const url = await host.dashboardLink();
        if (closed || !controls.isConnected) return;
        if (Platform.isMobile || el.ownerDocument.body.hasClass("is-mobile")) {
          showLink(url, until);
        } else {
          win.open(url);
          reset();
        }
      } catch (error) {
        if (!closed)
          reset(
            error instanceof Error
              ? error.message
              : "Check your connection and try again.",
          );
      }
    });
  }

  // WebKit may block window.open after the server round trip. A real link
  // keeps navigation on a direct tap without preparing credentials on load.
  function showLink(url: string, until: number) {
    controls.empty();
    setting.setDesc("Use once within 2 minutes.");
    const link = controls.createEl("a", {
      cls: "cobalt-sync-dashboard-link",
      text: "Open in browser",
      href: url,
      attr: {
        target: "_blank",
        rel: "noopener noreferrer",
        referrerpolicy: "no-referrer",
      },
    });
    const expired = () =>
      reset("Link expired. Open the dashboard again for a new link.");
    expiry = win.setTimeout(expired, Math.max(0, until - Date.now()));
    link.onclick = (event) => {
      if (Date.now() >= until) {
        event.preventDefault();
        expired();
      }
    };
    const button = new ButtonComponent(controls);
    button.setButtonText("Copy link").onClick(async () => {
      if (Date.now() >= until) return expired();
      try {
        await win.navigator.clipboard.writeText(url);
        if (link.isConnected) button.setButtonText("Copied");
      } catch {
        if (link.isConnected)
          setting.setDesc("Press and hold Open in browser to copy the link.");
      }
    });
    link.focus({ preventScroll: true });
  }

  reset();
  return () => {
    closed = true;
    win.clearTimeout(expiry);
    controls.empty();
  };
}
