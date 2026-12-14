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
  private stopPasskey?: () => void;
  constructor(
    private host: CobaltSync,
    private first = false,
    private replaced = false,
  ) {
    super(host.app);
  }
  onOpen() {
    const c = this.host.c;
    if (!c.ownerRoot) {
      this.close();
      return;
    }
    const key = recoveryKey(c.ownerRoot);
    const server = c.server ?? "";
    this.modalEl.addClass("cobalt-sync-ui", "cobalt-sync-kit");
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
      text: "Keep this kit outside your vault, on paper or in a password manager. Anyone with it can restore your notes.",
    });
    const row = contentEl.createDiv({ cls: "cobalt-sync-invite-actions" });
    const message = contentEl.createEl("p", { attr: { role: "status" } });
    const save = row.createEl("button", { text: "Download kit" });
    save.onclick = async () => {
      if (!c.ownerRoot || recoveryKey(c.ownerRoot) !== key) {
        message.setText("Open the latest kit instead.");
        return;
      }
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
      print.onclick = () => printKit(key, server);
    }
    this.stopPasskey = recoveryPasskeySetting(contentEl, this.host);
    const done = row.createEl("button", {
      cls: "mod-cta",
      text: this.first ? "I’ve saved it" : "Done",
    });
    done.onclick = () => this.close();
  }
  onClose() {
    this.stopPasskey?.();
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
  el: HTMLElement,
  host: CobaltSync,
  refresh?: () => void,
) {
  if (!localPasskey || !Platform.isDesktopApp || !host.c.ownerRoot) return;
  const setting = new Setting(el).setName("Recovery passkey");
  const hint =
    "Unlock this vault on another computer with a passkey or security key. Keep your text kit too.";
  setting.setDesc(hint);
  let pending: AbortController | undefined;
  setting.addButton((b) =>
    b.setButtonText("Add recovery passkey").onClick(async () => {
      if (pending) {
        pending.abort();
        pending = undefined;
        setting.setDesc(hint);
        b.setButtonText("Add recovery passkey");
        return;
      }
      const request = (pending = new AbortController());
      b.setButtonText("Cancel");
      setting.setDesc("Continue in your browser on this computer.");
      try {
        const direct = await enroll(host, request.signal, (url) =>
          el.win.open(url),
        );
        if (!request.signal.aborted) {
          refresh?.();
          setting.setDesc(
            direct
              ? "Recovery passkey saved and verified. Choose Use recovery passkey on another computer."
              : "Recovery passkey saved. On another computer, open Add a device in your dashboard.",
          );
        }
      } catch (e) {
        if (!request.signal.aborted) setting.setDesc((e as Error).message);
      } finally {
        if (pending === request) {
          pending = undefined;
          b.setButtonText("Add recovery passkey");
        }
      }
    }),
  );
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
  const { credential, secret } = await localPasskey({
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
    const result = await host.channel.request({
      type: "recoveryPasskey",
      epoch,
      record: { ...record, lookup },
    });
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
