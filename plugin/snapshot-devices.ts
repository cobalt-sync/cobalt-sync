import { confirmBrowser } from "./browser-confirm";
import { Modal, Notice, Setting, type Plugin } from "obsidian";
import { renderSVG } from "uqr";
import { checkDevice } from "../shared/device.mjs";
import { readWriter, pairedConfig } from "../shared/paired-state.mjs";
import {
  deviceLink,
  openDevices,
  receiveDevice,
} from "../shared/snapshot-pair.mjs";
import { loadDevice } from "./boot";
import { deviceLabel, http, Unreachable, type Joined } from "./connect";
import { scanView } from "./scan";
import type { Config } from "./channel";

type Control = Awaited<ReturnType<typeof openDevices>>;
type Invitation = Awaited<ReturnType<Control["create"]>>;
type Input = string | Record<string, string>;
export type PairMode = "scan" | "paste" | { input: Input };
export async function ownerChannel(plugin: Plugin) {
  const raw = loadDevice(plugin);
  if (!raw) throw Error("Missing device");
  const c = JSON.parse(raw) as Config & {
    recovered?: { token: string; initial: string; keys: Config["keys"] };
  };
  if (checkDevice(c)) throw Error("Invalid device");
  const path = plugin.manifest.dir! + "/writer/writer.json";
  const adapter = plugin.app.vault.adapter;
  // A newly joined device already pinned its roster. The initial journal is
  // created on layout ready, which may run just after Settings refreshes.
  if (c.recovered && !(await adapter.exists(path)))
    return openDevices(pairedConfig(c, { ...c.recovered, phase: "active" }));
  const text = await adapter.read(path);
  const route: unknown = readWriter(c, { has: () => true, read: () => text });
  return openDevices(pairedConfig(c, route));
}

// The browser can keep a phone away long enough to lose the connection. Ask
// again on a new one, and return the connection to continue with.
export async function confirmOwner(
  plugin: Plugin,
  el: HTMLElement,
  channel: Control,
  { url, wait }: { url: string; wait: string },
  signal: AbortSignal,
) {
  let over = false;
  try {
    return await confirmBrowser(el, url, signal, async () => {
      const ask = async () =>
        (await channel.authorized(wait)) ? channel : undefined;
      try {
        return await ask();
      } catch {
        channel.close();
        channel = await ownerChannel(plugin);
        if (over) channel.close();
        return ask();
      }
    });
  } catch (error) {
    over = true;
    channel.close();
    throw error;
  }
}

export async function listDevices(plugin: Plugin, el: HTMLElement) {
  let channel: Control | undefined;
  try {
    channel = await ownerChannel(plugin);
    const { members } = await channel.list();
    if (!el.isConnected) return;
    el.empty();
    for (const m of members.sort((a, b) => Number(b.self) - Number(a.self))) {
      new Setting(el)
        .setName((m.label || "Device") + (m.self ? " · This device" : ""))
        .setDesc(m.name + " · " + (m.role === "owner" ? "Owner" : "Member"));
    }
  } catch {
    el.setText("Couldn’t load devices. Check your connection and refresh.");
  } finally {
    channel?.close();
  }
}

export class AddSnapshotDevice extends Modal {
  private channel?: Control;
  private cancel = new AbortController();
  private timer?: number;
  private expiry?: number;
  private closed = false;
  constructor(
    private plugin: Plugin,
    private refresh: () => void,
  ) {
    super(plugin.app);
  }
  async onOpen() {
    this.modalEl.addClass("cobalt-sync-ui", "cobalt-sync-invite");
    this.titleEl.setText("Add a device");
    const el = this.contentEl;
    el.createEl("p", { text: "Preparing a one-time link…" });
    try {
      let channel = await ownerChannel(this.plugin);
      if (this.closed) return channel.close();
      this.channel = channel;
      const ticket = await channel.authorize("pair");
      if (this.closed) return;
      if (!ticket.approved)
        this.channel = channel = await confirmOwner(
          this.plugin,
          el,
          channel,
          ticket,
          this.cancel.signal,
        );
      if (this.closed) return channel.close();
      const invite = await channel.create(ticket.wait);
      if (this.closed) return;
      el.empty();
      el.createEl("p", {
        text: "On your other device, open an empty vault or one with the same notes. Go to Settings → Cobalt Sync → Scan QR code or paste the link there.",
      });
      const box = el.createDiv({ cls: "cobalt-sync-qr" });
      box.appendChild(
        new DOMParser().parseFromString(
          renderSVG(invite.link, { border: 2 }),
          "image/svg+xml",
        ).documentElement,
      );
      const row = el.createDiv({ cls: "cobalt-sync-invite-actions" });
      const copy = row.createEl("button", { text: "Copy link" });
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(invite.link);
          copy.setText("Copied");
        } catch {
          const input = row.createEl("input", {
            attr: { "aria-label": "Device link" },
          });
          input.readOnly = true;
          input.value = invite.link;
          copy.remove();
          input.select();
        }
      };
      const left = Math.max(0, invite.expires - Date.now());
      el.createEl("p", {
        cls: "setting-item-description",
        text: "Keep this window open. This link expires in five minutes.",
      });
      this.expiry = window.setTimeout(
        () =>
          this.fail(
            "This code expired. Close this window and create a new one.",
          ),
        left,
      );
      void this.poll(invite);
    } catch {
      this.fail(
        "Couldn’t create a code. Check your connection and use a connected owner device.",
      );
    }
  }
  private async poll(invite: Invitation) {
    try {
      const state = await invite.poll();
      if (this.closed || !this.channel) return;
      if (state === "finished") {
        this.close();
        this.refresh();
        new Notice("Device added.");
        return;
      }
      if (state === "confirm") return this.confirm(invite);
      this.timer = window.setTimeout(() => void this.poll(invite), 1250);
    } catch {
      this.fail();
    }
  }
  private confirm(invite: Invitation) {
    const el = this.contentEl;
    el.empty();
    this.titleEl.setText("Approve your other device");
    el.createEl("p", {
      text: "Enter the eight digits shown on the new device. Approving gives it owner access to this vault, including all notes and attachments.",
    });
    const input = el.createEl("input", {
      cls: "cobalt-sync-pair-code",
      attr: {
        "aria-label": "Pairing code",
        inputmode: "numeric",
        autocomplete: "off",
        placeholder: "0000 0000",
        maxlength: "9",
      },
    });
    const problem = el.createEl("p", {
      cls: "cobalt-sync-connect-error",
      attr: { role: "alert" },
    });
    const row = el.createDiv({ cls: "cobalt-sync-invite-actions" });
    row.createEl("button", { text: "Cancel" }).onclick = () => this.close();
    const approve = row.createEl("button", {
      text: "Approve device",
      cls: "mod-cta",
    });
    approve.onclick = async () => {
      if (!/^\d{8}$/.test(input.value.replace(/\s/g, "")))
        return problem.setText("Enter all eight digits.");
      approve.disabled = true;
      try {
        const ok = await invite.approve(input.value);
        if (this.closed || !this.channel) return;
        if (!ok) {
          problem.setText("That code didn’t match. Check the other device.");
          input.select();
          approve.disabled = false;
          return;
        }
        el.empty();
        this.titleEl.setText("Finishing setup");
        el.createEl("p", {
          text: "Keep both devices open while the new device connects.",
        });
        void this.poll(invite);
      } catch {
        this.fail();
      }
    };
    input.onkeydown = (e) => {
      if (e.key === "Enter") approve.click();
    };
    input.focus();
  }
  private fail(
    message = "Pairing ended. Close this window and create a new code.",
  ) {
    if (this.closed) return;
    this.stop();
    this.titleEl.setText("Add a device");
    this.contentEl.empty();
    this.contentEl.createEl("p", {
      cls: "cobalt-sync-connect-error",
      text: message,
      attr: { role: "alert" },
    });
  }
  private stop() {
    this.cancel.abort();
    window.clearTimeout(this.timer);
    window.clearTimeout(this.expiry);
    this.channel?.close();
    this.channel = undefined;
  }
  onClose() {
    this.closed = true;
    this.stop();
    this.contentEl.empty();
  }
}

export class JoinSnapshotDevice extends Modal {
  private closed = false;
  private timer?: number;
  private stopCamera?: () => void;
  constructor(
    private plugin: Plugin,
    private mode: PairMode,
    private preflight: () => Promise<void>,
    private finish: (data: Joined) => Promise<void>,
  ) {
    super(plugin.app);
  }
  onOpen() {
    this.modalEl.addClass("cobalt-sync-ui", "cobalt-sync-connect");
    this.titleEl.setText("Connect this device");
    if (this.mode === "scan") {
      this.stopCamera = scanView(
        this.contentEl,
        (link) => this.review(link),
        () => this.close(),
        () => this.paste(),
      );
    } else if (this.mode === "paste") this.paste();
    else this.review(this.mode.input);
  }
  private paste(message = "") {
    this.stopCamera?.();
    const el = this.contentEl;
    el.empty();
    el.createEl("p", {
      text: "On an owner device, choose Add a device → Copy link.",
    });
    if (message)
      el.createEl("p", {
        text: message,
        cls: "cobalt-sync-connect-error",
        attr: { role: "alert" },
      });
    const field = el.createEl("input", {
      cls: "cs-unlock-input",
      attr: {
        "aria-label": "Device link",
        placeholder: "Paste device link",
        autocomplete: "off",
        autocapitalize: "off",
      },
    });
    field.spellcheck = false;
    const next = el.createEl("button", { text: "Continue", cls: "mod-cta" });
    next.onclick = () => this.review(field.value);
    field.onkeydown = (e) => {
      if (e.key === "Enter") next.click();
    };
    field.focus();
  }
  private review(input: Input) {
    this.stopCamera?.();
    let link: ReturnType<typeof deviceLink>;
    try {
      link = deviceLink(input);
    } catch {
      return this.paste(
        "Use an unexpired Cobalt device link from your other device.",
      );
    }
    const el = this.contentEl;
    el.empty();
    el.createDiv({
      cls: "cobalt-sync-connect-host",
      text: new URL(link.server).host,
    });
    el.createEl("p", {
      text: "Continue only if you created this link on your own device. After approval, this vault will sync with the server above.",
    });
    const count = this.app.vault.getFiles().length;
    if (count)
      el.createEl("p", {
        cls: "cobalt-sync-connect-warning",
        text:
          "This vault already contains " +
          count +
          " local " +
          (count === 1 ? "file" : "files") +
          ". Existing files may be uploaded. Use an empty vault to keep them private.",
      });
    const next = el.createEl("button", {
      text: "Show pairing code",
      cls: "mod-cta",
    });
    el.createEl("button", { text: "Cancel" }).onclick = () => this.close();
    const label = deviceLabel();
    const receive = receiveDevice(
      link,
      (path: string, data: unknown) => {
        if (this.closed) throw Error("Pairing cancelled.");
        return http(link.server, path, data);
      },
      label,
    );
    const poll = async () => {
      if (this.closed) return;
      try {
        const result = await receive();
        if (result.config) {
          await this.finish(result.config);
          this.close();
          new Notice("Device connected. Downloading the current snapshot.");
          return;
        }
        if (this.closed) return;
        if (!el.querySelector(".cobalt-sync-match")) {
          el.empty();
          this.titleEl.setText("Check your other device");
          el.createEl("p", {
            text: "Enter this code on the device that showed the QR code. Keep both vaults open until connected.",
          });
          el.createDiv({ cls: "cobalt-sync-match", text: result.waiting });
        }
        this.timer = window.setTimeout(() => void poll(), 2000);
      } catch (error) {
        if (this.closed) return;
        // A dropped request is not an answer. The link still counts.
        if (error instanceof Unreachable && Date.now() < link.until!) {
          this.timer = window.setTimeout(() => void poll(), 2000);
          return;
        }
        this.paste(
          "Couldn’t connect. Check the server and create a fresh link on the other device.",
        );
      }
    };
    next.onclick = async () => {
      next.disabled = true;
      try {
        await this.preflight();
        if (this.closed) return;
        next.setText("Connecting…");
        await poll();
      } catch (error) {
        if (!this.closed)
          this.paste(
            error instanceof Error
              ? error.message
              : "Couldn’t check this vault.",
          );
      }
    };
  }
  onClose() {
    this.closed = true;
    this.stopCamera?.();
    window.clearTimeout(this.timer);
    this.contentEl.empty();
  }
}
