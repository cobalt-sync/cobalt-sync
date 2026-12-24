import { confirmBrowser, verificationUrl } from "./browser-confirm";
import { newRequest, acceptOffer } from "../shared/scan.mjs";
import { generateKeyPair } from "../shared/crypto.mjs";
import { renderSVG } from "uqr";
import { scanView } from "./scan";
import {
  productName,
  productId,
  destination,
  cloudConnectUrl,
} from "../shared/product.mjs";
import {
  App,
  Modal,
  Notice,
  setIcon,
  Platform,
  Setting,
  requestUrl,
  type RequestUrlParam,
} from "obsidian";
import { localPasskey } from "./recovery-passkey";
import {
  readRecoveryText,
  passkeyLookup,
  unlockRoot,
  validWrap,
} from "../shared/recovery.mjs";
import { join, preview, recover, recoveryState } from "../shared/join.mjs";
import {
  parseLink,
  serverAddress,
  parseRecoveryKey,
  serverAllowed,
} from "../shared/pairing.mjs";

// Connecting this vault: from a setup link (first device of a new server) or
// an invite link (another device or person). Links arrive by QR code through
// Obsidian's obsidian://cobalt-sync handler, or are pasted in settings.

export type Joined = Record<string, unknown>;
type Link = NonNullable<ReturnType<typeof parseLink>>;
type RestoreLink = Extract<Link, { kind: "restore" }>;
type Grant = Awaited<ReturnType<typeof preview>>["grant"];
function fields(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw Error("Unexpected server response.");
  return value as Record<string, unknown>;
}

export class Unreachable extends Error {}
async function requestUrlOrFail(request: RequestUrlParam) {
  try {
    return await requestUrl(request);
  } catch {
    throw new Unreachable(
      "Can’t reach the server. Check the address and your connection.",
    );
  }
}

export const http = async (server: string, route: string, body: unknown) => {
  const res = await requestUrlOrFail({
    url: server + route,
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify(body),
    throw: false,
  });
  let json: unknown = null;
  try {
    json = res.json;
  } catch {
    /* Network errors may return HTML. */
  }
  return { status: res.status, json };
};

export function deviceLabel() {
  if (Platform.isIosApp) return Platform.isTablet ? "iPad" : "iPhone";
  if (Platform.isAndroidApp)
    return Platform.isTablet ? "Android tablet" : "Android phone";
  if (Platform.isMacOS) return "Mac";
  if (Platform.isWin) return "Windows PC";
  if (Platform.isLinux) return "Linux computer";
  return "Device";
}

/** Count notes and files already in this vault, to warn before sharing them. */
const count = (n: number) => n + (n === 1 ? " file" : " files");
function vaultFiles(app: App) {
  return app.vault.getFiles().length;
}

export class ConnectModal extends Modal {
  private name = "";
  private label = deviceLabel();
  private busy = false;
  private timer?: number;
  private returnFromBrowser?: () => void;
  private closed = false;
  private clearWait() {
    window.clearTimeout(this.timer);
    if (this.returnFromBrowser)
      this.contentEl.win.removeEventListener("focus", this.returnFromBrowser);
    this.returnFromBrowser = undefined;
  }
  constructor(
    app: App,
    private link: Link,
    private done: (config: Joined) => Promise<void>,
    private externalLink = false,
  ) {
    super(app);
  }
  private post = (route: string, body: unknown) =>
    http(this.link.server, route, body);
  async onOpen() {
    this.modalEl.addClass("cobalt-sync-ui", "cobalt-sync-connect");
    this.titleEl.setText(`Connect to ${productName}`);
    // A website can launch an obsidian:// link. Ask here before sending a
    // request. Scanning or pasting in Settings already expressed that intent.
    if (this.externalLink && this.link.kind === "invite" && this.link.pair) {
      this.titleEl.setText("Connect this vault?");
      this.contentEl.createDiv({
        cls: "cobalt-sync-connect-host",
        text: destination(this.link.server),
      });
      this.contentEl.createEl("p", {
        text: "Continue only if you started this on your other device.",
      });
      this.contentEl.createEl("button", {
        cls: "mod-cta",
        text: "Show pairing code",
      }).onclick = () => void this.check();
      return;
    }
    await this.check();
  }
  /** Only the issuing device can release a device grant. */
  private async check(code?: string, browserUntil?: number) {
    if (this.closed || this.busy) return;
    this.clearWait();
    const { contentEl } = this;
    const waiting = contentEl.querySelector(".cobalt-sync-match");
    if (!waiting && !browserUntil) {
      contentEl.empty();
      contentEl.createDiv({
        cls: "cobalt-sync-connect-host",
        text: destination(this.link.server),
      });
    }
    const intro =
      contentEl.querySelector<HTMLElement>(".cobalt-sync-connect-lede") ??
      contentEl.createEl("p", {
        cls: "cobalt-sync-connect-lede",
        text: "Checking the link…",
      });
    let grant: Grant;
    try {
      const result = await preview(this.link, this.post, code);
      if (this.closed || !contentEl.contains(intro)) return;
      if (browserUntil) contentEl.querySelector("button")?.remove();
      if (result.waiting) {
        this.titleEl.setText("Check your other device");
        intro.setText(
          "Enter this code on your other device. Once you approve, this device connects automatically. Never share the code.",
        );
        if (!waiting)
          contentEl.createDiv({
            cls: "cobalt-sync-match",
            text: result.waiting,
          });
        this.timer = window.setTimeout(() => void this.check(), 3000);
        return;
      }
      waiting?.remove();
      grant = result.grant;
      if (grant?.kind === "device" && grant.role === "owner" && grant.name) {
        this.busy = true;
        try {
          intro.setText("Connecting this device…");
          const config = await join(this.link, {
            label: this.label,
            autoLabel: true,
            http: this.post,
          });
          // Pair now, but let first sync review local uploads even when the
          // other vault is empty. Keep that protection across restarts.
          await this.done({ ...config, reviewUploads: true });
          this.close();
          new Notice(productName + " is connected.");
          return;
        } finally {
          this.busy = false;
        }
      }
    } catch (error) {
      if (this.closed || !contentEl.contains(intro)) return;
      if (
        (error instanceof Error &&
          "approval" in error &&
          error.approval === true) ||
        (code && (error as Error).message.includes("didn’t match"))
      ) {
        if (browserUntil && Date.now() < browserUntil)
          return this.waitForBrowser(browserUntil);
        return this.approve(
          browserUntil
            ? "Verification timed out. Try again."
            : code
              ? (error as Error).message
              : "",
        );
      }
      waiting?.remove();
      intro.setText((error as Error).message);
      intro.addClass("mod-warning");
      return;
    }
    this.form(intro, grant);
  }
  // Focus can return before WebAuthn finishes, or never fire when the
  // browser is on another screen. Wait for the server in either case.
  private waitForBrowser(until: number) {
    this.clearWait();
    const resume = () => void this.check(undefined, until);
    this.returnFromBrowser = resume;
    this.contentEl.win.addEventListener("focus", resume, { once: true });
    this.timer = window.setTimeout(resume, 4000);
  }
  private async approve(problem: string) {
    if (this.closed || this.link.kind !== "invite") return;
    const { contentEl } = this;
    const { id, server, pair } = this.link;
    contentEl.empty();
    this.titleEl.setText(pair ? "Add this device" : "Join this vault");
    contentEl.createDiv({
      cls: "cobalt-sync-connect-host",
      text: destination(server),
    });
    const methods = await requestUrl({
      url: server + "/v1/auth",
      method: "GET",
    })
      .then((r) => fields(r.json))
      .catch(() => null);
    if (this.closed) return;
    if (!methods || (!methods.totp && !methods.passkeys)) {
      contentEl.createEl("p", { text: "Couldn’t check verification options." });
      new Setting(contentEl).addButton((b) =>
        b.setButtonText("Try again").onClick(() => this.check()),
      );
      return;
    }
    const method = methods.totp
      ? methods.passkeys
        ? "Use your sign-in passkey or enter an authenticator code."
        : "Enter the 6-digit code from your authenticator app."
      : "Use your sign-in passkey for this server.";
    contentEl.createEl("p", {
      cls: "cobalt-sync-connect-lede",
      text:
        method +
        (pair
          ? " This older server requires verification before you can enter the code."
          : ""),
    });
    if (problem)
      contentEl.createEl("p", {
        cls: "cobalt-sync-connect-error",
        attr: { role: "alert" },
        text: problem,
      });
    if (methods.passkeys) {
      const button = contentEl.createEl("button", {
        cls: "mod-cta cobalt-sync-verify",
        text: "Verify in browser",
      });
      button.onclick = () => {
        contentEl.empty();
        this.titleEl.setText("Verify in your browser");
        contentEl.createDiv({
          cls: "cobalt-sync-connect-host",
          text: destination(server),
        });
        contentEl.createEl("p", {
          cls: "cobalt-sync-connect-lede",
          text: "Use your sign-in passkey, then return here. Obsidian will continue automatically.",
          attr: { role: "status" },
        });
        const back = contentEl.createEl("button", { text: "Back" });
        back.onclick = () => {
          this.clearWait();
          void this.approve("");
        };
        this.waitForBrowser(Date.now() + 120000);
        contentEl.win.open(server + "/approve#" + id);
      };
    }
    if (methods.totp) {
      let code = "";
      new Setting(contentEl)
        .setName("Authenticator code")
        .addText((t) => {
          t.inputEl.inputMode = "numeric";
          t.inputEl.autocomplete = "one-time-code";
          t.inputEl.maxLength = 6;
          t.setPlaceholder("123456").onChange((v) => (code = v.trim()));
        })
        .addButton((b) => {
          if (!methods.passkeys) b.setCta();
          b.setButtonText("Verify code").onClick(() => {
            if (!code) return;
            void this.check(code);
          });
        });
    }
    if (problem) contentEl.querySelector("input")?.focus();
  }
  private form(intro: HTMLElement, grant: Grant) {
    const { contentEl } = this;
    this.titleEl.setText(grant ? "Join this vault" : "Set up this server");
    const files = vaultFiles(this.app);
    const mine = grant && grant.role === "owner";
    if (!grant)
      intro.setText(
        "This device will be the first owner. It encrypts your notes before syncing them.",
      );
    else if (mine) intro.setText(`Add this device to ${grant.from}’s vault.`);
    else intro.setText(`${grant.from} invited you to share a vault.`);

    if (!grant?.name)
      new Setting(contentEl)
        .setName("Your name")
        .setDesc("Shown to people you share with.")
        .addText((t) =>
          t.setPlaceholder("Your name").onChange((v) => (this.name = v)),
        );
    new Setting(contentEl)
      .setName("This device")
      .addText((t) => t.setValue(this.label).onChange((v) => (this.label = v)));
    if (grant && files)
      contentEl.createEl("p", {
        cls: "cobalt-sync-connect-warning",
        text: mine
          ? `We’ll check the ${count(files)} here against your other devices first.`
          : `This vault already has ${count(files)}. Everyone in ${grant.from}’s vault will be able to read them. Use an empty vault to keep them private.`,
      });
    const error = contentEl.createEl("p", { cls: "cobalt-sync-connect-error" });
    new Setting(contentEl)
      .addButton((b) => b.setButtonText("Cancel").onClick(() => this.close()))
      .addButton((b) =>
        b
          .setCta()
          .setButtonText(grant ? "Join" : "Set up")
          .onClick(async () => {
            if (this.busy) return;
            this.busy = true;
            b.setDisabled(true).setButtonText("Connecting…");
            error.setText("");
            try {
              const config = await join(this.link, {
                name: this.name,
                label: this.label,
                http: this.post,
              });
              await this.done(config);
              this.close();
              new Notice(`${productName} is connected.`);
            } catch (e) {
              error.setText((e as Error).message);
              b.setDisabled(false).setButtonText(grant ? "Join" : "Set up");
            } finally {
              this.busy = false;
            }
          }),
      );
  }
  onClose() {
    this.closed = true;
    this.clearWait();
    this.contentEl.empty();
  }
}

export type RecoveryChoice = { server: string; method: "kit" | "passkey" };

/** Kit recovery is the only restore flow shipped by the snapshot plugin. */
export class KitModal extends Modal {
  protected closed = false;
  protected prompt?: AbortController;
  protected server = "";
  protected source?: Link | Omit<ReturnType<typeof readRecoveryText>, "key">;
  constructor(
    app: App,
    protected done: (config: Joined) => Promise<void>,
    private preflight?: () => Promise<void>,
  ) {
    super(app);
  }
  onOpen(): void | Promise<void> {
    this.styleModal();
    this.file();
  }
  protected styleModal() {
    this.modalEl.addClass(
      "cobalt-sync-ui",
      "cobalt-sync-connect",
      "cobalt-sync-restore",
    );
  }
  protected post = (route: string, body: unknown) =>
    http(this.server, route, body);
  protected screen(title: string, description: string) {
    this.titleEl.setText(title);
    const el = this.contentEl;
    el.empty();
    if (this.server)
      el.createDiv({ cls: "cs-unlock-origin", text: destination(this.server) });
    el.createEl("p", { cls: "cs-unlock-lede", text: description });
  }
  protected button(
    text: string,
    fn: () => void,
    secondary = false,
    icon?: string,
  ) {
    const b = this.contentEl.createEl("button", {
      text,
      cls: secondary ? "cs-unlock-alt" : "mod-cta cs-unlock-next",
    });
    if (icon) {
      const glyph = b.createSpan({ attr: { "aria-hidden": "true" } });
      setIcon(glyph, icon);
      b.prepend(glyph);
    }
    b.onclick = fn;
    return b;
  }
  protected problem(text: string) {
    this.contentEl.querySelector("[role=alert]")?.remove();
    this.contentEl.createEl("p", {
      cls: "cobalt-sync-connect-error",
      attr: { role: "alert" },
      text,
    });
  }
  protected resetSource() {
    this.source = undefined;
    this.server = "";
  }
  protected file() {
    this.resetSource();
    this.screen(
      "Restore your vault",
      "Choose the text file you saved with your recovery key.",
    );
    this.picker();
  }
  protected picker() {
    const picker = this.contentEl.createEl("input", {
      attr: { type: "file", accept: ".txt,text/plain" },
    });
    picker.hidden = true;
    this.button(
      "Choose recovery kit",
      () => picker.click(),
      false,
      "file-text",
    );
    this.button("Enter key instead", () => this.manual(), true);
    picker.onchange = async () => {
      const file = picker.files?.[0];
      picker.value = "";
      if (!file) return;
      try {
        if (file.size > 4096)
          throw Error("Choose the original recovery text file.");
        const parsed = readRecoveryText(await file.text());
        if (!picker.isConnected || this.closed) return;
        this.acceptKit(parsed);
        if (!this.server) return this.manual(parsed.key);
        this.ready(parsed.key);
      } catch (e) {
        this.problem((e as Error).message);
      }
    };
  }
  protected acceptKit(parsed: ReturnType<typeof readRecoveryText>) {
    this.source = parsed;
    this.server = parsed.server ?? "";
  }
  private field(name: string, type: string, placeholder: string) {
    const input = this.contentEl.createEl("input", {
      cls: "cs-unlock-input",
      attr: {
        type,
        placeholder,
        "aria-label": name,
        autocomplete: "off",
        autocapitalize: "off",
      },
    });
    input.spellcheck = false;
    return input;
  }
  private manual(key = "") {
    this.resetSource();
    this.screen(
      "Enter recovery key",
      "You’ll find it in your latest recovery kit.",
    );

    const address = this.server
      ? null
      : this.field("Server address", "url", "https://notes.example.com");
    const input = this.field("Recovery key", "password", "Recovery key");
    input.value = key;
    const next = this.button("Continue", () => {
      if (address) this.server = serverAddress(address.value);
      if (!serverAllowed(this.server))
        return this.problem("Check your server address.");
      if (!parseRecoveryKey(input.value))
        return this.problem("Check your recovery key and try again.");
      this.ready(input.value);
    });
    input.onkeydown = (e) => {
      if (e.key === "Enter") next.click();
    };
    this.button("Choose a file instead", () => this.file(), true);
    (address ?? input).focus();
  }
  protected ready(key: string) {
    const files = vaultFiles(this.app);
    this.screen(
      "Start syncing?",
      files
        ? "This will also share the " +
            count(files) +
            " in this vault. Use an empty vault to keep existing files private."
        : "Sync this vault and its existing files with the server above.",
    );
    this.button("Start syncing", () => void this.finish(key));
    this.button("Cancel", () => this.close(), true);
  }
  protected async finish(key: string) {
    if (this.closed) return;
    this.screen("Connecting…", "Getting your notes ready.");
    try {
      await this.preflight?.();
      if (this.closed) return;
      const config = await recover({
        server: this.server,
        key,
        name: "Owner",
        label: deviceLabel(),
        autoLabel: true,
        source: this.source,
        http: async (route: string, body: Record<string, unknown>) => {
          if (route !== "/v1/recover" || !this.preflight)
            return this.post(route, body);
          const origin = new URL(this.server).origin;
          if (
            new URL(origin).protocol !== "https:" &&
            new URL(origin).hostname !== "127.0.0.1"
          )
            throw Error("Use the HTTPS server address.");
          const start = await this.post(route, { ...body, origin });
          if (start.status !== 202 || this.closed) return start;
          const pending = fields(fields(start.json).pending);
          const url = verificationUrl(origin, pending.link);
          this.titleEl.setText("Verify recovery");
          this.prompt = new AbortController();
          return confirmBrowser(
            this.contentEl,
            url,
            this.prompt.signal,
            async () => {
              const result = await this.post(route, {
                ...body,
                origin,
                wait: pending.wait,
              });
              return result.status === 202 ? undefined : result;
            },
          );
        },
      });
      // The server has added this device now, so finish even if closed.
      await this.done(config);
      this.close();
      new Notice("Connected.");
    } catch (e) {
      if (this.closed) return;
      this.screen("Couldn’t connect", (e as Error).message);
      this.button("Try again", () => void this.finish(key));
      this.button("Use another kit", () => this.file(), true);
    }
  }
  onClose() {
    this.closed = true;
    this.prompt?.abort();
    this.contentEl.empty();
  }
}

// Earlier dashboard links and local recovery passkeys belong only to the
// historical desktop fixtures. Keeping them in this subclass lets the build
// discard their code, including the previous device-request protocol.
export class RestoreModal extends KitModal {
  private deadline?: number;
  private expired = false;
  private wraps: { credential: string; box: string }[] = [];
  constructor(
    app: App,
    done: (config: Joined) => Promise<void>,
    private link?: RestoreLink,
    private choice?: RecoveryChoice,
  ) {
    super(app, done);
  }
  async onOpen() {
    this.styleModal();
    this.server = this.link?.server ?? this.choice?.server ?? "";
    this.source = this.link;
    if (!this.link)
      return this.choice?.method === "passkey" &&
        localPasskey &&
        Platform.isDesktopApp
        ? this.unlock()
        : this.file();
    const remaining = Number(this.link.until) - Date.now();
    if (remaining <= 0) return this.expire();
    this.deadline = window.setTimeout(
      () => this.expire(),
      Math.min(remaining, 300000),
    );
    this.screen("Add this device", "Checking your code…");
    try {
      const state = await recoveryState(this.server, this.post, this.link);
      if (this.closed || this.expired) return;
      if (
        localPasskey &&
        Platform.isDesktopApp &&
        Array.isArray(state.wraps) &&
        state.wraps.length > 0 &&
        state.wraps.length <= 12 &&
        state.wraps.every(validWrap)
      ) {
        this.wraps = state.wraps;
      }
      if (Array.isArray(state.approvers) && state.approvers.length) {
        const labels = state.approvers.slice(0, 3).join(" or ");
        this.screen(
          "Add this device",
          "You can approve in Obsidian on " + labels + ".",
        );
        this.button("Approve on another device", () => this.startRequest());
        if (this.wraps.length) {
          this.button("Use recovery passkey", () => void this.unlock(), true);
          this.button("Use recovery kit instead", () => this.file(), true);
        } else this.button("Use recovery instead", () => this.recovery(), true);
      } else this.recovery();
    } catch (e) {
      if (this.closed || this.expired) return;
      this.screen("Can’t use this code", (e as Error).message);
      this.button("Close", () => this.close());
    }
  }
  private cancelRequest?: () => void;
  private recovery() {
    this.cancelRequest?.();
    if (this.wraps.length) this.passkey();
    else this.file();
  }
  private startRequest() {
    const link = this.link;
    if (!link || link.kind !== "restore" || this.closed || this.expired) return;
    const state = newRequest(generateKeyPair);
    const { id, key } = state.request;
    const path = "/v1/device-request";
    const query = { ticket: link.ticket, id };
    let stopped = false;
    let timer: number | undefined;
    const cancel = () => {
      stopped = true;
      window.clearTimeout(timer);
      this.cancelRequest = undefined;
      void this.post(path, { ...query, cancel: true }).catch(() => {});
    };
    this.cancelRequest = cancel;
    this.screen(
      "Check your other device",
      "Open Obsidian and tap Review request. You can also find it in Settings → " +
        productName +
        ".",
    );
    const qr = this.button("Show QR code", () => {
      const url =
        "obsidian://" +
        productId +
        "?" +
        new URLSearchParams({ server: this.server, approve: id }).toString();
      const box = this.contentEl.createDiv({ cls: "cobalt-sync-qr" });
      box.append(
        new DOMParser().parseFromString(
          renderSVG(url, { border: 1 }),
          "image/svg+xml",
        ).documentElement,
      );
      qr.replaceWith(box);
    });
    this.button("Use recovery instead", () => this.recovery(), true);
    const poll = async (first = false) => {
      try {
        const result = await this.post(
          path,
          first ? { ...query, key, label: deviceLabel() } : query,
        );
        if (stopped) {
          if (first) cancel();
          return;
        }
        if (this.closed || this.expired) return;
        const { error, offer } = fields(result.json);
        if (result.status !== 200)
          throw Error(
            typeof error === "string"
              ? error
              : "Couldn’t reach the other device.",
          );
        if (!offer) {
          timer = window.setTimeout(() => void poll(), 1500);
          return;
        }
        const { until } = fields(offer);
        if (typeof until !== "number" || until > link.until)
          throw Error("Request expired.");
        const invitation = acceptOffer(state, this.server, offer);
        this.cancelRequest = undefined;
        this.close();
        new ConnectModal(this.app, invitation, this.done).open();
      } catch (e) {
        if (stopped || this.closed || this.expired) return;
        cancel();
        this.screen("Request ended", (e as Error).message);
        this.button("Use recovery instead", () => this.recovery());
      }
    };
    void poll(true);
  }
  private expire() {
    this.cancelRequest?.();
    if (this.closed) return;
    this.expired = true;
    this.prompt?.abort();
    this.wraps = [];
    this.screen("This code expired", "Create a new code on your dashboard.");
    this.button("Close", () => this.close());
  }
  private passkey() {
    this.screen(
      "Add this device",
      "Use your recovery passkey to unlock your notes.",
    );
    this.button(
      "Use recovery passkey",
      () => void this.unlock(),
      false,
      "key-round",
    );
    this.button("Use recovery kit instead", () => this.file(), true);
  }
  private async unlock() {
    if (!localPasskey) return this.file();
    const link = this.link;
    const prompt = (this.prompt = new AbortController());
    this.screen("Confirm in your browser", "Return here when you’re done.");
    this.button(
      "Cancel",
      () => {
        prompt.abort();
        this.passkey();
      },
      true,
    );
    try {
      if (link && Date.now() >= Number(link.until)) return this.expire();
      const state =
        link ?? (await recoveryState(this.server, this.post, undefined, true));
      if (prompt.signal.aborted) return;
      if (
        !link &&
        !("directRecovery" in state && state.directRecovery === true)
      )
        throw Error(
          "This server needs a dashboard link. Choose Add a device on your dashboard, then open the link in Obsidian.",
        );
      const source = {
        server: this.server,
        space: state.space,
        epoch: state.epoch,
      };
      const { secret, credential } = await localPasskey({
        space: source.space,
        epoch: source.epoch,
        discover: !link,
        ids: this.wraps.map((r) => r.credential),
        open: (url: string) => window.open(url),
        signal: prompt.signal,
      });
      try {
        if (prompt.signal.aborted) return;
        const wraps = link
          ? this.wraps
          : (
              await recoveryState(
                this.server,
                this.post,
                source,
                passkeyLookup(source, credential, secret),
              )
            ).wraps;
        if (prompt.signal.aborted) return;
        if (
          !Array.isArray(wraps) ||
          (!link && wraps.length !== 1) ||
          !wraps.every(validWrap)
        )
          throw Error(
            "Couldn’t find your recovery passkey. Try your latest recovery kit.",
          );
        const record = wraps.find((r) => r.credential === credential);
        const key = unlockRoot(source, record, secret);
        this.source = link ?? source;
        this.ready(key);
      } finally {
        secret.fill(0);
      }
    } catch (e) {
      if (this.closed || prompt.signal.aborted) return;
      this.passkey();
      this.problem((e as Error).message);
    }
  }
  protected resetSource() {
    this.source = this.link;
    this.server = this.link?.server ?? this.choice?.server ?? "";
  }
  protected file() {
    this.resetSource();
    this.screen(
      this.link ? "Add this device" : "Restore your vault",
      this.link
        ? "Your sign-in passkey can’t unlock notes. To unlock your notes, use your recovery kit or pair from another device in Obsidian."
        : "Choose the text file you saved with your recovery key.",
    );
    this.picker();
    if (this.wraps.length || this.choice?.method === "passkey")
      this.button("Back to recovery passkey", () => this.passkey(), true);
  }
  protected acceptKit(parsed: ReturnType<typeof readRecoveryText>) {
    const link = this.link;
    if (
      link &&
      parsed.server &&
      (parsed.server !== link.server ||
        parsed.space !== link.space ||
        parsed.epoch !== link.epoch)
    )
      throw Error("Choose the latest kit for this vault.");
    if (this.choice && parsed.server && this.choice.server !== parsed.server)
      throw Error("This kit belongs to another server.");
    this.source = link ?? parsed;
    this.server = link?.server ?? this.choice?.server ?? parsed.server ?? "";
  }
  protected async finish(key: string) {
    if (this.closed || this.expired) return;
    if (this.link && Date.now() >= Number(this.link.until))
      return this.expire();
    window.clearTimeout(this.deadline);
    await super.finish(key);
  }
  onClose() {
    this.cancelRequest?.();
    window.clearTimeout(this.deadline);
    super.onClose();
  }
}

/** Settings view before this device is connected. */
export function connectView(
  el: HTMLElement,
  open: (link: string) => void,
  restore: (choice?: RecoveryChoice) => void,
) {
  const panel = el.createDiv({ cls: "cobalt-sync-start" });
  let stop: (() => void) | undefined;
  function reset(title: string) {
    stop?.();
    stop = undefined;
    panel.empty();
    panel.createEl("h2", { text: title });
  }
  function action(text: string, click: () => void, quiet = false) {
    const button = panel.createEl("button", { text });
    if (quiet) button.addClass("cobalt-sync-restore-link");
    button.onclick = click;
    return button;
  }
  function browserLink(text: string, url: string) {
    return panel.createEl("a", {
      cls: "cobalt-sync-dashboard-link",
      text,
      href: url,
      attr: {
        target: "_blank",
        rel: "noopener noreferrer",
        referrerpolicy: "no-referrer",
      },
    });
  }
  function home() {
    reset("Connect this vault");
    const cloud = cloudConnectUrl();
    if (cloud) browserLink("Continue with Cobalt Cloud", cloud);
    else
      panel.createEl("p", {
        cls: "setting-item-description",
        text: "Use a code from another device or enter your server address.",
      });
    const scan = action("", () => {
      reset("Scan QR code");
      stop = scanView(panel, open, home, () => enter());
    });
    if (!cloud) scan.addClass("mod-cta");
    setIcon(scan.createSpan(), "scan-qr-code");
    scan.createSpan({ text: "Scan QR code" });
    action("Enter address or link", () => enter());
    action("Use recovery kit", () => restore(), true);
  }
  function serverOptions(server: string) {
    reset(destination(server));
    const canRecover = localPasskey && Platform.isDesktopApp;
    panel.createEl("p", {
      cls: "setting-item-description",
      text: canRecover
        ? "A recovery passkey unlocks your vault here. For setup or approval from another device, open your browser."
        : "Continue in your browser to set up this server or add this device.",
    });
    if (canRecover)
      action("Use recovery passkey", () =>
        restore({ server, method: "passkey" }),
      ).addClass("mod-cta");
    const link = browserLink(
      "Open server in browser",
      server + "/dashboard?connect",
    );
    if (canRecover) link.addClass("cobalt-sync-secondary");
    action("Use recovery kit", () => restore({ server, method: "kit" }), true);
    action("Back", () => enter(server), true);
  }
  function enter(previous = "") {
    reset("Server address or link");
    const input = panel.createEl("input", {
      type: "text",
      attr: {
        placeholder: "notes.example.com",
        "aria-label": "Server address or link",
        autocomplete: "off",
        autocapitalize: "off",
        autocorrect: "off",
        spellcheck: "false",
      },
    });
    input.value = previous;
    const error = panel.createDiv({
      cls: "cobalt-sync-connect-error",
      attr: { role: "alert" },
    });
    const next = action("Continue", () => {
      const value = input.value.trim();
      if (parseLink(value)) {
        input.value = "";
        open(value);
        return;
      }
      const server = serverAddress(value);
      if (server) return serverOptions(server);
      error.setText(
        "Enter your server address or paste the full Cobalt Sync link.",
      );
    });
    next.addClass("mod-cta");
    input.onkeydown = (e) => {
      if (e.key === "Enter" && !e.isComposing) next.click();
    };
    action("Back", home, true);
    input.focus();
  }
  home();
  return () => stop?.();
}
