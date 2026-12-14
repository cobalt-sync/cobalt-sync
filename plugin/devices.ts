import { productName } from "../shared/product.mjs";
import { Modal, Notice, Setting, requestUrl, setIcon } from "obsidian";
import { renderSVG } from "uqr";
import type { DeviceRequest } from "./channel";
import { matchCode, approveScan, requestId } from "../shared/scan.mjs";
import { parseLink } from "../shared/pairing.mjs";
import { protectedRequest } from "./verify";
import { invite } from "../shared/join.mjs";
import type CobaltSync from "./main";

export type Member = {
  device: string;
  name: string;
  label: string;
  role: "owner" | "member";
  tone: string;
  added: number;
  removed?: number;
};

async function serverTime(server: string) {
  try {
    const { headers } = await requestUrl({ url: server + "/health" });
    return Date.parse(headers.date ?? headers.Date);
  } catch {
    // A reverse proxy may not expose /health. The server still checks expiry.
    return undefined;
  }
}

// Adding devices and people, from a device that already holds the vault key.
// The QR code carries a one-time link; the secret part never reaches the
// server, and the link stops working once used or expired.
export class InviteModal extends Modal {
  private verification = new AbortController();
  private known: Set<string>;
  /** The current link, for tests and the copy button. */
  link = "";
  constructor(
    private host: CobaltSync,
    private kind: "device" | "person",
    private incoming?: DeviceRequest,
  ) {
    super(host.app);
    this.known = new Set(host.members.map((m) => m.device));
  }
  onOpen() {
    this.modalEl.addClass("cobalt-sync-ui", "cobalt-sync-invite");
    this.titleEl.setText(
      this.kind === "device" ? "Add a device" : "Invite someone",
    );
    if (this.kind === "person") return this.askName();
    void this.prepare();
  }
  private askName() {
    let name = "";
    this.contentEl.createEl("p", {
      cls: "cobalt-sync-connect-lede",
      text: "They’ll be able to read and edit everything in this vault.",
    });
    new Setting(this.contentEl)
      .setName("Their name")
      .addText((t) => t.setPlaceholder("Name").onChange((v) => (name = v)))
      .addButton((b) =>
        b
          .setCta()
          .setButtonText("Create link")
          .onClick(() => void this.prepare(name)),
      );
  }
  private async prepare(name?: string) {
    // Obsidian can size a phone sheet before the server replies. Mount the
    // content immediately and keep space for the QR while the request runs.
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("p", {
      cls: "cobalt-sync-connect-lede",
      text:
        this.kind === "device"
          ? "Preparing your QR code…"
          : "Creating your invitation…",
      attr: { role: "status" },
    });
    try {
      await this.createInvite(name);
    } catch {
      if (this.closed) return;
      this.revokeActive();
      this.showError(
        name,
        "Couldn’t create a link. Check your connection and try again.",
      );
    }
  }
  private showError(name: string | undefined, message: string) {
    this.contentEl.empty();
    this.contentEl.createEl("p", {
      cls: "cobalt-sync-connect-error",
      text: message,
      attr: { role: "alert" },
    });
    if (
      this.incoming &&
      (this.incoming.until <= Date.now() ||
        this.host.request?.id !== this.incoming.id)
    ) {
      this.contentEl.createEl("button", { text: "Close" }).onclick = () =>
        this.close();
      return;
    }
    this.contentEl.createEl("button", {
      text: "Try again",
      cls: "mod-cta",
    }).onclick = () => void this.prepare(name);
  }
  private revokeActive() {
    const id = this.activeId;
    this.activeId = "";
    this.link = "";
    if (id)
      void this.host.channel.request({ type: "revoke", id }).catch(() => {});
  }
  private async createInvite(name?: string) {
    const { contentEl } = this;
    const role = this.host.members.find(
      (m) => m.device === this.host.c.device,
    )?.role;
    const server = this.host.c.server;
    const now =
      this.kind === "device" && !this.incoming && server
        ? await serverTime(server)
        : undefined;
    if (this.closed) return;
    const made = invite(this.host.c, {
      serverTime: now,
      kind: this.kind,
      name,
      role,
      request: this.incoming,
    });
    if (made.expires <= Date.now()) {
      this.showError(
        name,
        this.incoming
          ? "This request expired. Start again on the new device."
          : "Check the time on this device and your server, then try again.",
      );
      return;
    }
    if (this.kind === "device") this.activeId = made.record.id;
    const message = {
      type: "invite",
      invite: made.record,
      offer: "offer" in made ? made.offer : undefined,
    };
    const reply =
      this.kind === "person"
        ? await protectedRequest(
            this.host,
            message,
            made.record.id,
            this.verification.signal,
          )
        : await this.host.channel.request(message);
    if (this.closed) return;
    if (!reply.ok) {
      this.revokeActive();
      this.showError(
        name,
        reply.error === "Create a fresh device QR code"
          ? "Couldn’t verify this invitation. Check the time on this device and your server, then try again."
          : reply.error || "Couldn’t create the invitation.",
      );
      return;
    }
    contentEl.empty();
    if (this.incoming) {
      this.titleEl.setText("Check the other device");
      contentEl.createEl("p", {
        text: "Keep Obsidian open. A code will appear on the new device.",
      });
    } else {
      this.link = made.link;
      contentEl.createEl("p", {
        cls: "cobalt-sync-connect-lede",
        text:
          this.kind === "device"
            ? `Enable ${productName} in the other vault, then scan this code or paste the link in Settings.`
            : "Anyone you invite can read and edit this entire vault.",
      });
      const qr = contentEl.createDiv({ cls: "cobalt-sync-qr" });
      // uqr returns a self-contained SVG string built from the link only.
      qr.appendChild(
        new DOMParser().parseFromString(
          renderSVG(made.link, { border: 1 }),
          "image/svg+xml",
        ).documentElement,
      );
      const row = contentEl.createDiv({ cls: "cobalt-sync-invite-actions" });
      const copy = row.createEl("button", { text: "Copy link" });
      copy.onclick = async () => {
        try {
          await navigator.clipboard.writeText(made.link);
          copy.setText("Copied");
        } catch {
          const input = row.createEl("input", {
            type: "text",
            attr: { "aria-label": "Invitation link" },
          });
          input.readOnly = true;
          input.value = made.link;
          copy.remove();
          input.select();
        }
      };
    }
    const expiry = contentEl.createEl("p", {
      cls: "setting-item-description",
      text:
        this.kind === "device"
          ? "Keep this window open. This code expires in five minutes."
          : "Use once within 3 days. Keep this link private.",
    });
    this.status = contentEl.createDiv({ cls: "cobalt-sync-invite-status" });
    setIcon(this.status.createSpan(), "loader");
    this.status.setAttribute("role", "status");
    const waiting =
      this.kind === "device"
        ? "Waiting for the other device…"
        : "Waiting for them to join…";
    const progress = this.status.createSpan({ text: waiting });
    if (this.kind === "device") {
      this.recipient = "";
      const tick = () => {
        if (this.closed || !this.activeId) return;
        const remaining = Math.ceil((made.expires - Date.now()) / 1000);
        if (remaining <= 0) {
          window.clearTimeout(this.timer);
          this.link = "";
          this.verification.abort();
          this.titleEl.setText("This code expired");
          contentEl.empty();
          contentEl.createEl("button", { text: "Create a new code" }).onclick =
            () => {
              this.close();
              this.host.openInvite("device");
            };
          return;
        }
        expiry.setText(
          "Keep this window open. Expires in " +
            Math.floor(remaining / 60) +
            ":" +
            String(remaining % 60).padStart(2, "0"),
        );
        this.clock = window.setTimeout(tick, 500);
      };
      tick();
      const check = async () => {
        if (this.closed) return;
        const result = await this.host.channel.request({
          type: "pairing",
          id: made.record.id,
        });
        if (this.closed || !this.status || Date.now() >= made.expires) return;
        if (!result.ok) {
          // iOS can suspend the socket while the user copies a link to another device.
          if (result.retryable && !this.host.channel.error) {
            progress.setText(
              "Reconnecting… Keep Obsidian open on this device.",
            );
            this.timer = window.setTimeout(() => void check(), 2500);
          } else this.status.setText(result.error ?? "Create a new code.");
          return;
        }
        if (!result.scan) {
          if (progress.textContent !== waiting) progress.setText(waiting);
          this.timer = window.setTimeout(() => void check(), 1250);
          return;
        }
        const request = result.scan;
        let code;
        try {
          if (this.incoming && this.incoming.id !== requestId(request))
            throw Error();
          code = matchCode(parseLink(made.link), request);
        } catch {
          this.status.setText(
            "This request doesn’t match. Close this window and start again.",
          );
          return;
        }
        this.recipient = request.device;
        this.titleEl.setText("Enter the code");
        contentEl.empty();
        contentEl.createEl("p", {
          text: "Use the eight digits shown in Obsidian on the device you’re adding. Never use a code someone sends you.",
        });
        const input = contentEl.createEl("input", {
          cls: "cobalt-sync-pair-code",
          attr: {
            type: "text",
            inputmode: "numeric",
            pattern: "[0-9]{8}",
            maxlength: "8",
            autocomplete: "off",
            enterkeyhint: "done",
            "aria-label": "Eight-digit code",
            placeholder: "00000000",
          },
        });
        const problem = contentEl.createEl("p", {
          cls: "cobalt-sync-connect-error",
          attr: { role: "alert" },
        });
        input.onpaste = (event) => {
          const digits =
            event.clipboardData?.getData("text").replace(/\s/g, "") ?? "";
          event.preventDefault();
          if (/^[0-9]{8}$/.test(digits)) {
            input.value = digits;
            input.dispatchEvent(new Event("input"));
          } else problem.setText("Paste all eight digits.");
        };
        let misses = 0;
        contentEl.appendChild(expiry);
        this.status = contentEl.createDiv({ cls: "cobalt-sync-invite-status" });
        new Setting(contentEl)
          .addButton((b) =>
            b.setButtonText("Cancel").onClick(() => this.close()),
          )
          .addButton((b) => {
            const update = () => {
              input.value = input.value.replace(/[^0-9]/g, "");
              problem.empty();
              b.setDisabled(input.disabled || input.value.length !== 8);
            };
            input.oninput = update;
            input.onkeydown = (event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                b.buttonEl.click();
              }
            };
            update();
            b.setCta()
              .setButtonText("Approve device")
              .onClick(async () => {
                if (
                  this.closed ||
                  !this.status ||
                  input.disabled ||
                  !this.activeId ||
                  Date.now() >= made.expires
                )
                  return;
                const entered = input.value;
                input.value = "";
                update();
                if (entered !== code.replace(" ", "")) {
                  if (++misses >= 3) {
                    this.revokeActive();
                    this.showError(
                      undefined,
                      "Too many incorrect codes. Start again.",
                    );
                  } else {
                    problem.setText(
                      "That code didn’t match. Check the new device and try again.",
                    );
                    input.focus();
                  }
                  return;
                }
                input.disabled = true;
                try {
                  const packet = approveScan(this.host.c, made, request);
                  const approval = {
                    type: "pairing",
                    id: made.record.id,
                    packet,
                  };
                  const approved =
                    role === "owner"
                      ? await protectedRequest(
                          this.host,
                          approval,
                          made.record.id,
                          this.verification.signal,
                        )
                      : await this.host.channel.request(approval);
                  if (!approved.ok)
                    throw Error(approved.error || "Create a new QR code.");
                  this.activeId = "";
                  expiry.remove();
                  if (!this.status.hasClass("is-done"))
                    this.status.setText(
                      "Approved. Waiting for the device to connect…",
                    );
                } catch (e) {
                  input.disabled = false;
                  update();
                  this.status.setText((e as Error).message);
                }
              });
          });
        input.focus();
      };
      void check();
    }
  }
  private timer?: number;
  private clock?: number;
  private closed = false;
  private recipient = "";
  private activeId = "";
  private status?: HTMLElement;
  /** Called when the roster changes. */
  update(members: Member[]) {
    const joined = members.find(
      (m) =>
        (this.kind === "device"
          ? this.recipient === m.device
          : !this.known.has(m.device)) && !m.removed,
    );
    if (!joined || !this.status) return;
    this.status.empty();
    this.status.addClass("is-done");
    setIcon(this.status.createSpan(), "check-circle");
    this.status.createSpan({
      text: "Device list updated",
    });
    window.setTimeout(() => this.close(), 2500);
  }
  onClose() {
    this.contentEl.empty();
    this.verification.abort();
    this.closed = true;
    window.clearTimeout(this.timer);
    window.clearTimeout(this.clock);
    this.revokeActive();
    if (this.host.inviting === this) {
      this.host.inviting = undefined;
      this.host.showRequest();
    }
  }
}

class RemoveDevice extends Modal {
  private verification = new AbortController();
  onClose() {
    this.verification.abort();
  }
  constructor(
    private host: CobaltSync,
    private member: Member,
  ) {
    super(host.app);
  }
  onOpen() {
    const m = this.member;
    this.modalEl.addClass("cobalt-sync-ui", "cobalt-sync-remove");
    this.titleEl.setText("Remove " + m.label + "?");
    this.contentEl.createEl("p", {
      text: m.name + " · Added " + new Date(m.added).toLocaleString(),
    });
    this.contentEl.createEl("p", {
      text: "This device will stop syncing. Files already on it will stay there. Unused invites will expire. Save a new recovery kit after removal.",
    });
    const error = this.contentEl.createEl("p", {
      cls: "cobalt-sync-connect-error",
    });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setDestructive()
          .setButtonText("Remove device")
          .onClick(async () => {
            b.setDisabled(true);
            const result = await protectedRequest(
              this.host,
              { type: "remove", device: m.device },
              m.device,
              this.verification.signal,
            );
            if (result.ok) {
              this.close();
              new Notice(m.label + " disconnected");
            } else {
              error.setText(result.error ?? "Could not remove this device.");
              b.setDisabled(false);
            }
          }),
      );
  }
}

export function deviceList(el: HTMLElement, host: CobaltSync) {
  const me = host.members.find((m) => m.device === host.c.device);
  const owner = me?.role === "owner";
  const list = el.createDiv({ cls: "cobalt-sync-devices" });
  for (const m of host.members.filter((x) => !x.removed)) {
    const self = m.device === host.c.device;
    const setting = new Setting(list)
      .setName(m.label + (self ? " · This device" : ""))
      .setDesc(m.name + (m.role === "owner" ? " · Owner" : ""));
    if (!self && owner)
      setting.addButton((b) =>
        b
          .setClass("cobalt-sync-danger")
          .setButtonText("Remove")
          .onClick(() => new RemoveDevice(host, m).open()),
      );
  }
  const actions = new Setting(el);
  if (!host.request)
    actions.addButton((b) =>
      b
        .setCta()
        .setButtonText("Add a device")
        .onClick(() => host.openInvite("device")),
    );
  if (owner)
    actions.addButton((b) =>
      b
        .setButtonText("Invite someone")
        .onClick(() => host.openInvite("person")),
    );
}
