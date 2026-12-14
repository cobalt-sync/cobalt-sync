import { Modal, Notice } from "obsidian";
import { validId } from "../shared/wire.mjs";
import type CobaltSync from "./main";
import type { Reply } from "./channel";

// The browser verifies the specific action. Only this device can finish it,
// over its authenticated connection, even after mobile suspends the socket.
export async function protectedRequest(
  host: CobaltSync,
  message: Record<string, unknown> & {
    type: string;
    record?: { name?: string };
  },
  target: string,
  signal: AbortSignal,
): Promise<Reply> {
  const { channel, c } = host;
  const epoch = c.epoch ?? 0;
  const cancelled = () =>
    signal.aborted ||
    host.c !== c ||
    host.channel !== channel ||
    (c.epoch ?? 0) !== epoch;
  const stopped = { ok: false, error: "Verification cancelled. Try again." };
  if (cancelled()) return stopped;
  if (!channel.supportsOwnerCheck || !c.server)
    return {
      ok: false,
      error: "Update the Cobalt Sync server to verify this action.",
    };
  const check = await channel.request({
    type: "ownerCheck",
    action: message.type,
    target,
    epoch,
  });
  if (!check.ok) return check;
  if (cancelled()) return stopped;
  if (check.unprotected) {
    new Notice(
      "Anyone using this device can do this. Add a passkey or authenticator in the dashboard to require verification.",
      8000,
    );
  } else {
    const token = check.token;
    if (!token || !validId(token)) return stopped;
    const problem = await new Promise<string>((resolve) => {
      new VerifyOwner(
        host,
        token,
        signal,
        resolve,
        message.type,
        message.record?.name,
      ).open();
    });
    if (problem || cancelled()) {
      void channel.request({ type: "ownerCheck", token, cancel: true });
      return { ...stopped, error: problem || stopped.error };
    }
  }
  return channel.request({ ...message, verification: check.token });
}

class VerifyOwner extends Modal {
  private timer?: number;
  private finished = false;
  private cancel = () => this.close();
  constructor(
    private host: CobaltSync,
    private token: string,
    private signal: AbortSignal,
    private finish: (problem: string) => void,
    private action: string,
    private keyName?: string,
  ) {
    super(host.app);
  }

  onOpen() {
    this.modalEl.addClass("cobalt-sync-ui", "cobalt-sync-verify-owner");
    const enrolling = this.action === "recoveryPasskey";
    this.titleEl.setText(
      enrolling ? "Approve recovery passkey" : "Confirm it’s you",
    );
    const url = new URL("/verify", this.host.c.server);
    url.hash = this.token;
    const el = this.contentEl;
    el.createEl("p", {
      text: enrolling
        ? "Your new passkey works. Use your existing sign-in passkey or authenticator code to approve adding " +
          (this.keyName ? "“" + this.keyName + "”" : "it") +
          " to this vault within two minutes."
        : "Use your sign-in passkey or authenticator code, then return to Obsidian. This request expires in two minutes.",
    });
    const link = el.createEl("a", {
      cls: "cobalt-sync-dashboard-link",
      text: "Verify in browser",
      href: url.href,
      attr: {
        target: "_blank",
        rel: "noopener noreferrer",
        referrerpolicy: "no-referrer",
      },
    });
    const until = Date.now() + 120000;
    const done = (problem: string) => {
      if (this.finished) return;
      this.finish(problem);
      this.close();
    };
    let checking = false;
    const poll = async () => {
      if (this.finished || checking) return;
      if (Date.now() >= until) return done("Verification expired. Try again.");
      checking = true;
      const result = await this.host.channel.request({
        type: "ownerCheck",
        token: this.token,
      });
      checking = false;
      if (this.finished) return;
      if (
        result.ok &&
        result.verified &&
        !el.ownerDocument.hidden &&
        (this.action !== "kit" || el.ownerDocument.hasFocus())
      )
        return done("");
      if (!result.ok && !result.retryable)
        return done(result.error ?? "Try again.");
      this.timer = window.setTimeout(() => void poll(), 1500);
    };
    link.onclick = () => {
      window.clearTimeout(this.timer);
      this.timer = window.setTimeout(() => void poll(), 1000);
    };
    this.signal.addEventListener("abort", this.cancel, { once: true });
    if (this.signal.aborted) this.close();
  }
  onClose() {
    this.finished = true;
    this.signal.removeEventListener("abort", this.cancel);
    window.clearTimeout(this.timer);
    this.finish("Verification cancelled. Try again.");
    this.contentEl.empty();
  }
}
