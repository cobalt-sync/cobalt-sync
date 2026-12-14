import { newRequest, acceptOffer } from "../shared/scan.mjs";
import { generateKeyPair } from "../shared/crypto.mjs";
import { renderSVG } from "uqr";
import { scanView } from "./scan";
import { productName, productId, destination } from "../shared/product.mjs";
import {
  App,
  Modal,
  Notice,
  setIcon,
  Platform,
  Setting,
  requestUrl,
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
  origin,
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

export const http = async (server: string, route: string, body: unknown) => {
  const res = await requestUrl({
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
  private consent = false;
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
  ) {
    super(app);
  }
  private post = (route: string, body: unknown) =>
    http(this.link.server, route, body);
  async onOpen() {
    this.modalEl.addClass("cobalt-sync-ui", "cobalt-sync-connect");
    this.titleEl.setText(`Connect to ${productName}`);
    await this.check();
  }
  /** Read the invite; with sign-in security on, approve the device first. */
  private async check(code?: string) {
    if (this.closed || this.busy) return;
    this.clearWait();
    const { contentEl } = this;
    const waiting = contentEl.querySelector(".cobalt-sync-match");
    if (!waiting) {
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
      if (this.closed) return;
      if (result.waiting) {
        this.titleEl.setText("Check your other device");
        intro.setText("Approve only if both devices show this number.");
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
      if (
        this.consent &&
        grant?.kind === "device" &&
        grant.name &&
        vaultFiles(this.app) === 0
      ) {
        const disk = await this.app.vault.adapter.list("/");
        if (
          !disk.files.length &&
          disk.folders.every((f) => f.startsWith(".")) &&
          !this.closed
        ) {
          this.busy = true;
          try {
            intro.setText("Connecting this device…");
            const config = await join(this.link, {
              label: this.label,
              autoLabel: true,
              http: this.post,
            });
            await this.done(config);
            this.close();
            new Notice(productName + " is connected.");
            return;
          } finally {
            this.busy = false;
          }
        }
      }
    } catch (error) {
      if (
        (error instanceof Error &&
          "approval" in error &&
          error.approval === true) ||
        (code && (error as Error).message.includes("didn’t match"))
      )
        return this.approve(code ? (error as Error).message : "");
      waiting?.remove();
      intro.setText((error as Error).message);
      intro.addClass("mod-warning");
      return;
    }
    this.form(intro, grant);
  }
  private async approve(problem: string) {
    const { contentEl } = this;
    contentEl.empty();
    this.titleEl.setText("Confirm it’s you");
    contentEl.createDiv({
      cls: "cobalt-sync-connect-host",
      text: destination(this.link.server),
    });
    const methods = await requestUrl({
      url: this.link.server + "/v1/auth",
      method: "GET",
    })
      .then((r) => fields(r.json))
      .catch(() => null);
    if (!methods) {
      contentEl.createEl("p", { text: "Couldn’t reach the server." });
      new Setting(contentEl).addButton((b) =>
        b.setButtonText("Try again").onClick(() => this.check()),
      );
      return;
    }
    contentEl.createEl("p", {
      cls: "cobalt-sync-connect-lede",
      text: methods.totp
        ? "Enter the 6-digit code from your authenticator app."
        : "Confirm your dashboard sign-in, then compare the numbers on both devices.",
    });
    const empty =
      this.link.kind === "invite" &&
      !!this.link.pair &&
      vaultFiles(this.app) === 0;
    if (empty)
      contentEl.createEl("p", {
        text: "After you approve on your other device, this empty vault will start syncing.",
      });
    const resume = () => {
      this.consent = empty;
      return this.check();
    };
    let code = "";
    contentEl.createEl("p", {
      cls: "cobalt-sync-connect-error",
      text: problem,
    });
    if (methods.totp)
      new Setting(contentEl)
        .setName("Code")
        .addText((t) => {
          t.inputEl.inputMode = "numeric";
          t.inputEl.autocomplete = "one-time-code";
          t.inputEl.maxLength = 6;
          t.setPlaceholder("123456").onChange((v) => (code = v.trim()));
        })
        .addButton((b) =>
          b
            .setCta()
            .setButtonText(empty ? "Connect" : "Continue")
            .onClick(() => {
              if (code) {
                this.consent = empty;
                void this.check(code);
              }
            }),
        );
    const id = this.link.kind === "invite" ? this.link.id : "";
    if (methods.passkeys)
      new Setting(contentEl)
        .setName("Use a passkey")
        .setDesc("Opens your browser. Approve there, then come back.")
        .addButton((b) =>
          b.setButtonText("Approve in browser").onClick(() => {
            this.clearWait();
            this.returnFromBrowser = () => void resume();
            this.contentEl.win.addEventListener(
              "focus",
              this.returnFromBrowser,
              { once: true },
            );
            window.open(this.link.server + "/approve#" + id);
          }),
        )
        .addButton((b) => b.setButtonText("Check approval").onClick(resume));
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

/** Dashboard links identify the vault. Recovery material stays in the plugin. */
export class RestoreModal extends Modal {
  private closed = false;
  private deadline?: number;
  private expired = false;
  private prompt?: AbortController;
  private wraps: { credential: string; box: string }[] = [];
  private server = "";
  private source?: Link | Omit<ReturnType<typeof readRecoveryText>, "key">;
  constructor(
    app: App,
    private done: (config: Joined) => Promise<void>,
    private link?: RestoreLink,
    private direct = false,
  ) {
    super(app);
  }
  async onOpen() {
    this.modalEl.addClass(
      "cobalt-sync-ui",
      "cobalt-sync-connect",
      "cobalt-sync-restore",
    );
    this.server = this.link?.server ?? "";
    this.source = this.link;
    if (!this.link)
      return this.direct && localPasskey && Platform.isDesktopApp
        ? this.address()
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
  private post = (route: string, body: unknown) =>
    http(this.server, route, body);
  private screen(title: string, description: string) {
    this.titleEl.setText(title);
    const el = this.contentEl;
    el.empty();
    if (this.server)
      el.createDiv({ cls: "cs-unlock-origin", text: destination(this.server) });
    el.createEl("p", { cls: "cs-unlock-lede", text: description });
  }
  private button(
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
  private problem(text: string) {
    this.contentEl.querySelector("[role=alert]")?.remove();
    this.contentEl.createEl("p", {
      cls: "cobalt-sync-connect-error",
      attr: { role: "alert" },
      text,
    });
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
  private address() {
    const previous = this.server;
    this.server = "";
    this.source = undefined;
    this.screen(
      "Use recovery passkey",
      "Enter the address you used when you saved your passkey in Obsidian.",
    );
    const address = this.field(
      "Server address",
      "url",
      "https://notes.example.com",
    );
    address.value = previous;
    const next = this.button("Continue", () => {
      const url = address.value.trim();
      if (!serverAllowed(url))
        return this.problem("Check your server address.");
      this.server = origin(url);
      void this.unlock();
    });
    address.onkeydown = (e) => {
      if (e.key === "Enter") next.click();
    };
    this.button("Use recovery kit instead", () => this.file(), true);
    address.focus();
  }
  private async unlock() {
    if (!localPasskey) return this.file();
    const link = this.link;
    const prompt = (this.prompt = new AbortController());
    const retry = () => (link ? this.passkey() : this.address());
    this.screen("Confirm in your browser", "Return here when you’re done.");
    this.button(
      "Cancel",
      () => {
        prompt.abort();
        retry();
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
        await this.ready(key);
      } finally {
        secret.fill(0);
      }
    } catch (e) {
      if (this.closed || prompt.signal.aborted) return;
      retry();
      this.problem((e as Error).message);
    }
  }
  private file() {
    this.source = this.link;
    this.server = this.link?.server ?? "";
    this.screen(
      this.link ? "Add this device" : "Restore your vault",
      this.link
        ? "Your dashboard passkey signs you in. To unlock your notes, use your recovery kit or pair from another device in Obsidian."
        : "Choose the text file you saved with your recovery key.",
    );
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
    if (this.wraps.length)
      this.button("Back to passkey", () => this.passkey(), true);
    picker.onchange = async () => {
      const file = picker.files?.[0];
      picker.value = "";
      if (!file) return;
      try {
        if (file.size > 4096)
          throw Error("Choose the original recovery text file.");
        const parsed = readRecoveryText(await file.text());
        if (!picker.isConnected || this.closed) return;
        const link = this.link;
        if (
          link &&
          parsed.server &&
          (parsed.server !== link.server ||
            parsed.space !== link.space ||
            parsed.epoch !== link.epoch)
        )
          throw Error("Choose the latest kit for this vault.");
        this.source = link ?? parsed;
        this.server = link?.server ?? parsed.server ?? "";
        if (!this.server) return this.manual(parsed.key);
        await this.ready(parsed.key);
      } catch (e) {
        this.problem((e as Error).message);
      }
    };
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
    this.source = this.link;
    this.server = this.link?.server ?? "";
    this.screen(
      "Enter recovery key",
      "You’ll find it in your latest recovery kit.",
    );

    const address = this.link
      ? null
      : this.field("Server address", "url", "https://notes.example.com");
    const input = this.field("Recovery key", "password", "Recovery key");
    input.value = key;
    const next = this.button("Continue", () => {
      if (address) this.server = address.value.trim().replace(/\/+$/, "");
      if (!serverAllowed(this.server))
        return this.problem("Check your server address.");
      if (!parseRecoveryKey(input.value))
        return this.problem("Check your recovery key and try again.");
      void this.ready(input.value);
    });
    input.onkeydown = (e) => {
      if (e.key === "Enter") next.click();
    };
    this.button("Choose a file instead", () => this.file(), true);
    (address ?? input).focus();
  }
  private async ready(key: string) {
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
  private async finish(key: string) {
    if (this.closed || this.expired) return;
    if (this.link && Date.now() >= Number(this.link.until))
      return this.expire();
    window.clearTimeout(this.deadline);
    this.screen("Connecting…", "Getting your notes ready.");
    try {
      const config = await recover({
        server: this.server,
        key,
        name: "Owner",
        label: deviceLabel(),
        autoLabel: true,
        source: this.source,
        http: this.post,
      });
      await this.done(config);
      this.close();
      new Notice("Connected.");
    } catch (e) {
      if (this.closed || this.expired) return;
      this.screen("Couldn’t connect", (e as Error).message);
      this.button("Try again", () => void this.finish(key));
      this.button("Use another kit", () => this.file(), true);
    }
  }
  onClose() {
    this.closed = true;
    this.cancelRequest?.();
    window.clearTimeout(this.deadline);
    this.prompt?.abort();
    this.contentEl.empty();
  }
}

/** Settings view before this device is connected. */
export function connectView(
  el: HTMLElement,
  open: (link: string) => void,
  restore: (direct?: boolean) => void,
) {
  const panel = el.createDiv({ cls: "cobalt-sync-start" });
  let stop: (() => void) | undefined;
  function reset(title: string) {
    stop?.();
    stop = undefined;
    panel.empty();
    panel.createEl("h2", { text: title });
  }
  function home() {
    reset("Connect this vault");
    panel.createEl("p", {
      cls: "setting-item-description",
      text: "Use the QR code or link from your other device or server.",
    });
    const scan = panel.createEl("button", { cls: "mod-cta" });
    setIcon(scan.createSpan(), "scan-qr-code");
    scan.createSpan({ text: "Scan QR code" });
    scan.onclick = () => {
      reset("Scan QR code");
      stop = scanView(panel, open, home, paste);
    };
    panel.createEl("button", { text: "Paste link" }).onclick = paste;
    if (localPasskey && Platform.isDesktopApp)
      panel.createEl("button", { text: "Use recovery passkey" }).onclick = () =>
        restore(true);
    panel.createEl("button", {
      cls: "cobalt-sync-restore-link",
      text: "Use recovery kit",
    }).onclick = () => restore();
  }
  function paste() {
    reset("Paste link");
    const input = panel.createEl("input", {
      type: "text",
      attr: {
        placeholder: `obsidian://${productId}?…`,
        "aria-label": "Setup or invite link",
        autocomplete: "off",
        autocapitalize: "off",
        spellcheck: "false",
      },
    });
    const error = panel.createDiv({
      cls: "cobalt-sync-connect-error",
      attr: { role: "alert" },
    });
    const next = panel.createEl("button", { cls: "mod-cta", text: "Continue" });
    next.onclick = () => {
      const value = input.value.trim();
      if (!parseLink(value)) {
        error.setText(
          `Paste the full ${productName} link, starting with obsidian://.`,
        );
        return;
      }
      input.value = "";
      open(value);
    };
    input.onkeydown = (e) => {
      if (e.key === "Enter") next.click();
    };
    panel.createEl("button", { text: "Back" }).onclick = home;
    input.focus();
  }
  home();
  return () => stop?.();
}
