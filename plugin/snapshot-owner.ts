import { Modal, Notice, Platform, type Plugin } from "obsidian";
import { prepareVault } from "../shared/snapshot-setup.mjs";
import { recoveryText } from "../shared/recovery.mjs";
import { recoveryKey, vaultSecret } from "../shared/pairing.mjs";
import { loadDevice } from "./boot";
import { http, deviceLabel, type Joined } from "./connect";
import { browserLink } from "./browser-confirm";
import { confirmOwner, ownerChannel } from "./snapshot-devices";
import type { Config } from "./channel";

type Kit = { server: string; space: string; ownerRoot: string; epoch?: number };
function kitFile(el: HTMLElement, kit: Kit) {
  const text = recoveryText(kit);
  const row = el.createDiv({ cls: "cobalt-sync-invite-actions" });
  const message = el.createEl("p", { attr: { role: "status" } });
  const download = row.createEl("button", {
    text: "Download kit",
    cls: "mod-cta",
  });
  download.onclick = async () => {
    try {
      const file = new File(
        [text],
        "cobalt-sync-recovery-" + kit.space.slice(0, 8) + ".txt",
        { type: "text/plain" },
      );
      if (Platform.isMobile && navigator.canShare?.({ files: [file] }))
        await navigator.share({ files: [file] });
      else {
        const a = el.createEl("a");
        a.download = file.name;
        const url = URL.createObjectURL(file);
        a.href = url;
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(url), 30000);
      }
      message.setText("Check that the file is saved outside your vault.");
    } catch {
      message.setText(
        "Couldn’t save the file. Try again or copy the kit to a password manager.",
      );
    }
  };
  row.createEl("button", { text: "Copy kit" }).onclick = async () => {
    try {
      await el.win.navigator.clipboard.writeText(text);
      message.setText(
        "Copied. Store the kit in a password manager and clear the clipboard.",
      );
    } catch {
      message.setText("Couldn’t copy the kit. Download it instead.");
    }
  };
}

export class SnapshotOwner extends Modal {
  private cancel = new AbortController();
  private timer?: number;
  private hide = () => {
    if (this.contentEl.ownerDocument.hidden) this.close();
  };
  constructor(
    private plugin: Plugin,
    private purpose: "dashboard" | "kit",
  ) {
    super(plugin.app);
  }
  async onOpen() {
    const el = this.contentEl;
    this.modalEl.addClass(
      "cobalt-sync-ui",
      "cobalt-sync-connect",
      "cobalt-sync-verify-owner",
    );
    this.titleEl.setText(
      this.purpose === "dashboard" ? "Dashboard" : "Recovery kit",
    );
    el.setText("Checking access…");
    const { signal } = this.cancel;
    let channel: Awaited<ReturnType<typeof ownerChannel>> | undefined;
    try {
      channel = await ownerChannel(this.plugin);
      if (signal.aborted) return;
      const ticket = await channel.authorize(this.purpose);
      if (signal.aborted) return;
      if (this.purpose === "dashboard") {
        if (Platform.isDesktopApp) {
          el.win.open(ticket.url);
          this.close();
          return;
        }
        el.empty();
        el.createEl("p", {
          text: "This private link works once and expires in two minutes.",
        });
        const link = browserLink(el, ticket.url);
        link.onclick = () => window.setTimeout(() => this.close(), 0);
        this.timer = window.setTimeout(() => this.close(), 120000);
        return;
      }
      if (!ticket.approved)
        channel = await confirmOwner(this.plugin, el, channel, ticket, signal);
      if (signal.aborted || el.ownerDocument.hidden) return this.close();
      const c = JSON.parse(loadDevice(this.plugin) ?? "null") as Config;
      if (
        !c.server ||
        !c.ownerRoot ||
        vaultSecret(c.space, c.ownerRoot) !== c.secret
      )
        throw Error("Kit unavailable");
      el.empty();
      el.createEl("p", {
        text: "Store this file outside your vault. You’ll need it to recover your notes if you lose all your devices.",
      });
      const card = el.createDiv({ cls: "cobalt-sync-kit-card" });
      card.createDiv({ cls: "cobalt-sync-kit-label", text: "Recovery key" });
      card.createDiv({
        cls: "cobalt-sync-kit-key",
        text: recoveryKey(c.ownerRoot),
      });
      card.createDiv({ cls: "cobalt-sync-kit-label", text: "Server" });
      card.createDiv({ cls: "cobalt-sync-kit-server", text: c.server });
      el.createEl("p", {
        cls: "setting-item-description",
        text: "Keep this key private. This view closes after 30 seconds or when you switch apps.",
      });
      kitFile(el, {
        space: c.space,
        server: c.server,
        ownerRoot: c.ownerRoot,
        epoch: c.epoch,
      });
      this.timer = window.setTimeout(() => this.close(), 30000);
      el.ownerDocument.addEventListener("visibilitychange", this.hide);
      el.win.addEventListener("blur", this.blur);
    } catch {
      if (!signal.aborted)
        el.setText(
          "Couldn’t verify owner access. Check your connection and open a new link.",
        );
    } finally {
      channel?.close();
    }
  }
  private blur = () => this.close();
  onClose() {
    this.cancel.abort();
    window.clearTimeout(this.timer);
    this.contentEl.ownerDocument.removeEventListener(
      "visibilitychange",
      this.hide,
    );
    this.contentEl.win.removeEventListener("blur", this.blur);
    this.contentEl.empty();
  }
}

export class SnapshotSetup extends Modal {
  private closed = false;
  constructor(
    private plugin: Plugin,
    private preflight: () => Promise<void>,
    private finish: (device: Joined) => Promise<void>,
  ) {
    super(plugin.app);
  }
  onOpen() {
    const el = this.contentEl;
    this.modalEl.addClass(
      "cobalt-sync-ui",
      "cobalt-sync-connect",
      "cobalt-sync-restore",
    );
    this.titleEl.setText("Set up a new server");
    el.empty();
    el.createEl("p", {
      text: "For a new, empty Cobalt server only. To join an existing vault, scan a QR code or paste a device link.",
    });
    const field = (label: string, placeholder: string, type = "text") => {
      const box = el.createEl("label", { text: label });
      return box.createEl("input", {
        cls: "cs-unlock-input",
        attr: { type, placeholder, autocomplete: "off", autocapitalize: "off" },
      });
    };
    const address = field("Server address", "https://notes.example.com", "url");
    const code = field("Setup code", "From setup-code.txt", "password");
    const name = field("Your name", "Owner");
    name.value = "Owner";
    const problem = el.createEl("p", {
      cls: "cobalt-sync-connect-error",
      attr: { role: "alert" },
    });
    const next = el.createEl("button", { text: "Continue", cls: "mod-cta" });
    next.onclick = async () => {
      next.disabled = true;
      try {
        await this.preflight();
        if (this.closed) return;
        const setup = prepareVault(
          address.value,
          code.value,
          name.value,
          deviceLabel(),
        );
        await setup.checkServer(http);
        if (this.closed) return;
        this.saveKit(setup);
      } catch (e) {
        problem.setText(
          e instanceof Error ? e.message : "Check the address and setup code.",
        );
        next.disabled = false;
      }
    };
    address.focus();
  }
  private saveKit(setup: ReturnType<typeof prepareVault>) {
    const el = this.contentEl;
    el.empty();
    this.titleEl.setText("Save your recovery kit");
    el.createEl("p", {
      text:
        "Keep a copy outside this vault before creating it on " +
        setup.kit.server +
        ".",
    });
    kitFile(el, setup.kit);
    const count = this.plugin.app.vault.getFiles().length;
    if (count)
      el.createEl("p", {
        cls: "cobalt-sync-connect-warning",
        text:
          "This will upload " +
          count +
          " existing " +
          (count === 1 ? "file" : "files") +
          " from this vault.",
      });
    const start = el.createEl("button", {
      text: "I’ve saved it. Start syncing",
      cls: "mod-cta",
    });
    start.onclick = async () => {
      start.disabled = true;
      try {
        await this.preflight();
        if (this.closed) return;
        const device = await setup.create(http);
        // The server belongs to this vault now, so finish even if closed.
        await this.finish(device);
        this.close();
        new Notice("Vault created. Open the dashboard to secure your account.");
      } catch (error) {
        if (this.closed) return;
        el.querySelector("[role=alert]")?.remove();
        el.createEl("p", {
          cls: "cobalt-sync-connect-error",
          text:
            (error instanceof Error ? error.message + " " : "") +
            "Try again. If the server says it is already set up, close this and choose Use recovery kit with the kit you just saved.",
          attr: { role: "alert" },
        });
        start.disabled = false;
      }
    };
  }
  onClose() {
    this.closed = true;
    this.contentEl.empty();
  }
}
