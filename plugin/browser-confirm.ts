import { validId } from "../shared/wire.mjs";

export function browserLink(
  el: HTMLElement,
  url: string,
  label = "Open in browser",
) {
  const link = el.createEl("a", {
    cls: "cobalt-sync-dashboard-link",
    text: label,
    href: url,
    attr: {
      target: "_blank",
      rel: "noopener noreferrer",
      referrerpolicy: "no-referrer",
    },
  });
  return link;
}

// A real, user-initiated tap also works in mobile WebKit. Never navigate to
// a URL supplied by an API response. Keep the polling secret in Obsidian.
export function verificationUrl(server: string, token: unknown) {
  if (!validId(token)) throw Error("Invalid verification link.");
  return new URL(server).origin + "/dashboard#" + String(token);
}

export function confirmBrowser<T>(
  el: HTMLElement,
  url: string,
  signal: AbortSignal,
  check: () => Promise<T | undefined>,
) {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(Error("Cancelled"));
      return;
    }
    el.empty();
    el.createEl("p", {
      text: "Verify with your passkey or authenticator, then return here and choose Continue.",
    });
    browserLink(el, url, "Verify in browser");
    const next = el.createEl("button", { text: "Continue", cls: "mod-cta" });
    const status = el.createEl("p", { attr: { role: "status" } });
    const end = () => {
      signal.removeEventListener("abort", stop);
      window.clearTimeout(timer);
    };
    const stop = () => {
      end();
      reject(Error("Verification ended. Start again."));
    };
    const timer = window.setTimeout(stop, 120000);
    signal.addEventListener("abort", stop, { once: true });
    next.onclick = async () => {
      next.disabled = true;
      try {
        const result = await check();
        if (result !== undefined) {
          end();
          resolve(result);
          return;
        }
        status.setText("Finish verification in your browser first.");
      } catch (e) {
        end();
        reject(e instanceof Error ? e : Error("Verification failed"));
      } finally {
        next.disabled = false;
      }
    };
  });
}
