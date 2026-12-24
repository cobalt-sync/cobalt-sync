import { confirmBrowser, verificationUrl } from "./browser-confirm";
import { destination } from "../shared/product.mjs";
import {
  App,
  Modal,
  Notice,
  setIcon,
  Platform,
  requestUrl,
  type RequestUrlParam,
} from "obsidian";
import { readRecoveryText } from "../shared/recovery.mjs";
import { recover } from "../shared/join.mjs";
import {
  type parseLink,
  serverAddress,
  parseRecoveryKey,
  serverAllowed,
} from "../shared/pairing.mjs";

export type Joined = Record<string, unknown>;
type Link = NonNullable<ReturnType<typeof parseLink>>;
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

/** Restore a vault with the recovery kit. */
export class KitModal extends Modal {
  private closed = false;
  private prompt?: AbortController;
  private server = "";
  private source?: Link | Omit<ReturnType<typeof readRecoveryText>, "key">;
  constructor(
    app: App,
    private done: (config: Joined) => Promise<void>,
    private preflight?: () => Promise<void>,
  ) {
    super(app);
  }
  onOpen(): void | Promise<void> {
    this.styleModal();
    this.file();
  }
  private styleModal() {
    this.modalEl.addClass(
      "cobalt-sync-ui",
      "cobalt-sync-connect",
      "cobalt-sync-restore",
    );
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
  private resetSource() {
    this.source = undefined;
    this.server = "";
  }
  private file() {
    this.resetSource();
    this.screen(
      "Restore your vault",
      "Choose the text file you saved with your recovery key.",
    );
    this.picker();
  }
  private picker() {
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
  private acceptKit(parsed: ReturnType<typeof readRecoveryText>) {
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
  private ready(key: string) {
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
