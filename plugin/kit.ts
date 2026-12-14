import { protectedRequest } from "./verify";
import { createRotation } from "../shared/rotation.mjs";
import { sha256Hex } from "../shared/crypto.mjs";
import { http } from "./connect";
import { recoveryState } from "../shared/join.mjs";
import {
  recoveryText,
  protectRoot,
  unlockRoot,
  passkeyLookup,
} from "../shared/recovery.mjs";
import { localPasskey } from "./recovery-passkey";
import { productId, productName } from "../shared/product.mjs";
import { Modal, Platform, Setting } from "obsidian";
import { recoveryKey } from "../shared/pairing.mjs";
import type CobaltSync from "./main";

// The recovery kit: the owner recovery key written for people, plus where it lives.
// With every device gone, this and the server restore the vault.
export class RecoveryKit extends Modal {
  private verification = new AbortController();
  private timer?: number;
  private hide = () => this.close();
  private visibility = () => {
    if (this.contentEl.ownerDocument.hidden) this.close();
  };
  constructor(
    private host: CobaltSync,
    private first = false,
    private replaced = false,
  ) {
    super(host.app);
  }
  onOpen() {
    this.host.kit?.close();
    this.host.kit = this;
    this.modalEl.addClass("cobalt-sync-ui", "cobalt-sync-kit");
    if (this.first && !this.replaced) return this.reveal();
    this.titleEl.setText(
      this.replaced ? "Save a new recovery kit" : "Recovery kit",
    );
    const description = this.contentEl.createEl("p", {
      text: this.replaced
        ? "Your old kit and recovery passkeys have expired. Save a new kit to restore your vault later."
        : "Checking access…",
    });
    const button = this.contentEl.createEl("button", {
      cls: "mod-cta",
      text: "View recovery kit",
    });
    const check = async () => {
      button.disabled = true;
      const result = await protectedRequest(
        this.host,
        { type: "kit", epoch: this.host.c.epoch ?? 0 },
        "",
        this.verification.signal,
      );
      if (this.verification.signal.aborted) return;
      if (result.ok && result.reveal) return this.reveal();
      description.setText(result.error ?? "Couldn’t unlock the kit.");
      button.disabled = false;
    };
    button.onclick = () => void check();
    if (!this.replaced) void check();
  }

  private reveal() {
    const c = this.host.c;
    const doc = this.contentEl.ownerDocument;
    if (!c.ownerRoot || doc.hidden || this.verification.signal.aborted)
      return this.close();
    this.contentEl.empty();
    const key = recoveryKey(c.ownerRoot);
    const until = Date.now() + 30000;
    const available = () => {
      if (
        !this.verification.signal.aborted &&
        !doc.hidden &&
        Date.now() < until &&
        this.host.c === c &&
        c.ownerRoot &&
        recoveryKey(c.ownerRoot) === key
      )
        return true;
      this.close();
      return false;
    };
    this.timer = window.setTimeout(this.hide, 30000);
    this.contentEl.win.addEventListener("blur", this.hide);
    doc.addEventListener("visibilitychange", this.visibility);
    const server = c.server ?? "";
    this.titleEl.setText(
      this.replaced
        ? `Save a new ${productName} recovery kit`
        : this.first
          ? `Save your ${productName} recovery kit`
          : `${productName} recovery kit`,
    );
    const { contentEl } = this;
    contentEl.createEl("p", {
      cls: "cobalt-sync-connect-lede",
      text: this.replaced
        ? "Your old kit and recovery passkeys have expired. Save this kit now."
        : "Save the server address and recovery key together. You’ll need both if you lose access to all your devices.",
    });
    const card = contentEl.createDiv({ cls: "cobalt-sync-kit-card" });
    card.createDiv({ cls: "cobalt-sync-kit-label", text: "Recovery key" });
    card.createDiv({ cls: "cobalt-sync-kit-key", text: key });
    card.createDiv({ cls: "cobalt-sync-kit-label", text: "Server" });
    card.createDiv({ cls: "cobalt-sync-kit-server", text: server });
    contentEl.createEl("p", {
      cls: "setting-item-description",
      text: "This closes in 30 seconds or when you switch apps. Store the kit outside your vault. Anyone with it can restore your notes.",
    });
    const row = contentEl.createDiv({ cls: "cobalt-sync-invite-actions" });
    const message = contentEl.createEl("p", { attr: { role: "status" } });
    const save = row.createEl("button", { text: "Download kit" });
    save.onclick = async () => {
      if (!available() || !c.ownerRoot) return;
      const name =
        productId +
        "-recovery-" +
        c.space.slice(0, 8) +
        "-" +
        (c.epoch ?? 0) +
        ".txt";
      const file = new File(
        [recoveryText({ ...c, server, ownerRoot: c.ownerRoot })],
        name,
        { type: "text/plain" },
      );
      try {
        if (Platform.isMobile && navigator.canShare?.({ files: [file] })) {
          await navigator.share({ files: [file] });
        } else {
          const a = contentEl.createEl("a");
          a.download = name;
          a.href = URL.createObjectURL(file);
          a.click();
          a.remove();
          window.setTimeout(() => URL.revokeObjectURL(a.href), 60000);
        }
        message.setText(
          "Check that the text file is saved outside your vault.",
        );
      } catch {
        message.setText(
          "Couldn’t save the file. Copy the kit to a password manager instead.",
        );
      }
    };
    const copy = row.createEl("button", { text: "Copy kit" });
    copy.onclick = async () => {
      if (!available()) return;
      try {
        await contentEl.win.navigator.clipboard.writeText(
          `${productName} recovery key: ${key}\nServer: ${server}`,
        );
        copy.setText("Copied");
      } catch {
        message.setText(
          "Couldn’t copy the kit. Download it or write down the key.",
        );
      }
    };
    if (!Platform.isMobile) {
      const print = row.createEl("button", { text: "Print" });
      print.onclick = () => {
        if (available()) printKit(key, server);
      };
    }

    const done = row.createEl("button", {
      cls: "mod-cta",
      text: this.first ? "I’ve saved it" : "Done",
    });
    done.onclick = () => this.close();
  }
  onClose() {
    this.verification.abort();
    if (this.host.kit === this) this.host.kit = undefined;
    window.clearTimeout(this.timer);
    this.contentEl.win.removeEventListener("blur", this.hide);
    this.contentEl.ownerDocument.removeEventListener(
      "visibilitychange",
      this.visibility,
    );
    this.contentEl.empty();
  }
}

function printKit(key: string, server: string) {
  const frame = activeDocument.body.createEl("iframe", {
    cls: "cobalt-sync-print",
  });
  const doc = frame.contentDocument!;
  const title = doc.createElement("title");
  title.textContent = `${productName} recovery kit`;
  doc.head.append(title);
  const style = doc.createElement("style");
  style.textContent =
    "body{font:15px -apple-system,Segoe UI,sans-serif;margin:48px;color:#111}h1{font-size:24px}code{display:block;font:20px ui-monospace,Menlo,monospace;letter-spacing:.06em;padding:16px;border:2px solid #111;border-radius:10px;margin:8px 0 24px;overflow-wrap:anywhere}p{max-width:520px;line-height:1.5}";
  doc.head.append(style);
  const add = (tag: string, text: string) => {
    const e = doc.createElement(tag);
    e.textContent = text;
    doc.body.append(e);
  };
  add("h1", `${productName} recovery kit`);
  add("p", "Recovery key");
  add("code", key);
  add("p", "Server");
  add("code", server);
  add(
    "p",
    `To restore your vault, enable ${productName} in Obsidian, open Settings → ${productName} → Use recovery kit, and enter the server and this key. Keep this page private. Anyone with it and access to your server can read your notes.`,
  );
  add("p", "Printed " + new Date().toLocaleDateString());
  frame.contentWindow!.focus();
  frame.contentWindow!.print();
  window.setTimeout(() => frame.remove(), 1000);
}

// Enrollment belongs to the vault. Neither the dashboard nor the sync server
// runs the browser code that gets the passkey secret.
export function recoveryPasskeySetting(
  setting: Setting,
  host: CobaltSync,
  refresh: () => void,
) {
  if (!localPasskey || !Platform.isDesktopApp || !host.c.ownerRoot) return;
  const hint =
    "Restore this vault on another computer without a paired device. Keep your recovery kit too.";
  setting.setDesc(hint);
  setting.descEl.setAttribute("aria-live", "polite");
  let pending: AbortController | undefined;
  setting.addButton((b) => {
    const reset = () => {
      pending = undefined;
      b.setButtonText("Add recovery passkey");
    };
    async function start(request: AbortController) {
      try {
        const direct = await enroll(host, request.signal, (url) =>
          setting.settingEl.win.open(url),
        );
        if (request.signal.aborted) return;
        refresh();
        setting.setDesc(
          direct
            ? "Recovery passkey saved and verified. Keep your recovery kit too."
            : "Recovery passkey saved. On another computer, open Add a device in your dashboard.",
        );
      } catch (e) {
        if (!request.signal.aborted) setting.setDesc((e as Error).message);
      } finally {
        if (pending === request) reset();
      }
    }
    reset();
    // Keep Cancel interactive. Obsidian shows a spinner on async button handlers.
    b.onClick(() => {
      if (pending) {
        pending.abort();
        reset();
        setting.setDesc(hint);
        return;
      }
      if (!host.channel.supportsOwnerCheck) {
        setting.setDesc(
          host.channel.online
            ? "Update the Cobalt Sync server before adding a recovery passkey."
            : "Reconnect to the server before adding a recovery passkey.",
        );
        return;
      }
      pending = new AbortController();
      b.setButtonText("Cancel");
      setting.setDesc("Continue in your browser on this computer.");
      void start(pending);
    });
  });
  return () => pending?.abort();
}

async function enroll(
  host: CobaltSync,
  signal: AbortSignal,
  open: (url: string) => void,
) {
  const { space, server, ownerRoot, epoch = 0 } = host.c;
  if (!localPasskey || !server || !ownerRoot)
    throw Error("Connect an owner device first.");
  const current = () => {
    if (
      signal.aborted ||
      host.c.space !== space ||
      host.c.server !== server ||
      (host.c.epoch ?? 0) !== epoch ||
      host.c.ownerRoot !== ownerRoot
    )
      throw Error("Your vault changed. Open the latest recovery kit.");
  };
  const { credential, secret, name } = await localPasskey({
    canName: host.channel.supportsRecoveryPasskeyNames,
    space,
    epoch,
    open,
    signal,
  });
  try {
    current();
    const source = { space, server, epoch };
    const lookup = passkeyLookup(source, credential, secret);
    const record = protectRoot({ ...source, ownerRoot }, credential, secret);
    const savedRecord = { ...record, lookup, ...(name ? { name } : {}) };
    const result = await protectedRequest(
      host,
      { type: "recoveryPasskey", epoch, record: savedRecord },
      sha256Hex(JSON.stringify(savedRecord)),
      signal,
    );
    current();
    if (!result.ok) throw Error(result.error ?? "Couldn’t save this passkey.");
    if (!result.directRecovery) return false; // Older servers require a dashboard link.
    const saved = await recoveryState(
      server,
      (route: string, body: unknown) => http(server, route, body),
      source,
      lookup,
    );
    current();
    const wrap = saved.wraps?.[0];
    if (
      saved.wraps?.length !== 1 ||
      !wrap ||
      wrap.credential !== credential ||
      unlockRoot(source, wrap, secret) !== recoveryKey(ownerRoot)
    )
      throw Error("Couldn’t verify the saved passkey. Keep your text kit.");
    return true;
  } finally {
    secret.fill(0);
  }
}

export function replaceKitSetting(el: HTMLElement, host: CobaltSync) {
  let dialog: ReplaceKit | undefined;
  new Setting(el)
    .setName("Replace recovery key")
    .setDesc("Use this if someone else may have your kit.")
    .addButton((b) =>
      b.setButtonText("Replace").onClick(() => {
        dialog = new ReplaceKit(host);
        dialog.open();
      }),
    );
  return () => dialog?.close();
}

class ReplaceKit extends Modal {
  private verification = new AbortController();
  constructor(private host: CobaltSync) {
    super(host.app);
  }
  onClose() {
    this.verification.abort();
  }
  onOpen() {
    this.modalEl.addClass("cobalt-sync-ui");
    this.modalEl.addClass("cobalt-sync-replace-kit");
    this.titleEl.setText("Replace recovery key?");
    this.contentEl.createEl("p", {
      text: "Your current kit and recovery passkeys will stop working. All paired devices keep access. Remove unfamiliar devices first and update Cobalt Sync on every device before continuing.",
    });
    const warning = this.contentEl.createEl("p", { attr: { role: "alert" } });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setDestructive()
          .setButtonText("Replace key")
          .onClick(async () => {
            b.setDisabled(true);
            try {
              const rotation = createRotation(
                this.host.c,
                this.host.members,
                null,
              );
              const reply = await protectedRequest(
                this.host,
                { type: "replaceKit", rotation },
                sha256Hex(JSON.stringify(rotation)),
                this.verification.signal,
              );
              if (!reply.ok)
                throw Error(reply.error ?? "Couldn’t replace the key.");
              this.close();
            } catch (e) {
              warning.setText((e as Error).message);
              b.setDisabled(false);
            }
          }),
      );
  }
}
