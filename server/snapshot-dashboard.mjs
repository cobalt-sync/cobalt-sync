import { security, layout, css, webauthn } from "./core/shell.mjs";
import { VaultError } from "./core/error.mjs";

const page = layout(
  "Dashboard",
  `<section id="app" aria-live="polite">
<h1>Open your dashboard</h1>
<p class="lede">On a connected owner device, open Obsidian and choose <strong>Settings → Cobalt Sync → Open dashboard</strong>.</p>
<p class="fine">To connect another device, choose Add a device in the same settings. To restore a vault, choose Use recovery kit on the new device.</p>
</section><p role="alert" class="error" id="error"></p>`,
);
const setupPage = layout(
  "Set up",
  `<h1>Connect your first device</h1>
<p class="lede">In Obsidian, open Settings → Cobalt Sync → Set up a new server.</p>
<p>Use this server’s HTTPS address and the one-time setup code stored in the server’s data directory. In Docker, run <code>docker exec cobalt-sync cat /data/setup-code.txt</code>.</p>
<p class="fine">Save the recovery kit outside your vault before starting sync. Keep the setup code private.</p>`,
);

// No third-party assets, cookies, local storage, query credentials or HTML
// assembled from device names. The fragment is exchanged exactly once.
function client(build) {
  const { passkeys, createPasskey, usePasskey } = build(api);
  const app = document.querySelector("#app"),
    error = document.querySelector("#error");
  if (!app) return;
  window.addEventListener("hashchange", () => {
    if (location.hash) location.reload();
  });
  const link = location.hash.slice(1);
  if (!link) return;
  history.replaceState(null, "", location.pathname);
  let session, timeout;
  function el(tag, cls, ...kids) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    node.append(...kids);
    return node;
  }
  function attempt(fn) {
    return async (event) => {
      event?.preventDefault();
      const button = event?.currentTarget;
      if (button) button.disabled = true;
      error.textContent = "";
      try {
        await fn();
      } catch (e) {
        error.textContent = e.message;
        error.scrollIntoView({ block: "nearest" });
      } finally {
        if (button) button.disabled = false;
      }
    };
  }
  function btn(label, fn, cls = "") {
    const b = el("button", cls, label);
    b.onclick = attempt(fn);
    return b;
  }
  function end(title, message) {
    session = undefined;
    clearTimeout(timeout);
    app.replaceChildren(el("h1", "", title), el("p", "lede", message));
    error.textContent = "";
  }
  function expire() {
    end(
      "Session ended",
      "Choose Open dashboard in Cobalt Sync settings to sign in again.",
    );
  }
  async function api(action, data = {}) {
    const r = await fetch("/v1/dashboard", {
      method: "POST",
      credentials: "omit",
      redirect: "error",
      headers: { "Content-Type": "application/json", "X-Cobalt-Sync": "1" },
      body: JSON.stringify({ action, ...data, session }),
    });
    const reply = await r.json();
    if (!r.ok) {
      if (reply.expired) expire();
      throw Error(reply.error || "Please open a new link from Obsidian.");
    }
    return reply;
  }
  function otp(callback) {
    const code = el("input");
    code.placeholder = "6 digits";
    code.inputMode = "numeric";
    code.maxLength = 6;
    code.autocomplete = "one-time-code";
    const submit = btn("Verify code", async () => {
      const value = code.value.trim();
      code.value = "";
      await callback(value);
    });
    code.onkeydown = (e) => {
      if (e.key === "Enter") submit.click();
    };
    return el(
      "div",
      "verify",
      el("label", "", "Authenticator code", code),
      submit,
    );
  }
  function show(s) {
    if (s.session) session = s.session;
    clearTimeout(timeout);
    if (s.approved) return end("Verified", "Return to Obsidian to finish.");
    if (s.done)
      return end(
        "Changes saved",
        "Open the dashboard again in Obsidian to continue.",
      );
    timeout = setTimeout(expire, s.verify ? 120000 : 300000);
    if (s.verify) {
      const title = {
        dashboard: "Open your dashboard",
        pair: "Add a device",
        recover: "Restore with a recovery kit",
        kit: "View your recovery kit",
      }[s.verify];
      app.replaceChildren(
        el("h1", "", title),
        el(
          "p",
          "lede",
          "Only approve this request if you started it in Obsidian.",
        ),
      );
      if (s.passkey && passkeys())
        app.append(
          btn("Use passkey", async () =>
            show(
              await api("verify", { response: await usePasskey("challenge") }),
            ),
          ),
        );
      if (s.totp)
        app.append(otp(async (code) => show(await api("verify", { code }))));
      else if (!passkeys())
        app.append(
          el("p", "", "Use a browser with passkey support over HTTPS."),
        );
      return;
    }
    function row(title, sub, ...buttons) {
      return el(
        "div",
        "row",
        el("div", "who", el("strong", "", title), el("div", "sub", sub)),
        ...buttons,
      );
    }
    const secure = s.totp || s.passkeys.length > 0;
    const devices = el("div", "list");
    for (const m of s.devices.sort((a, b) => Number(b.self) - Number(a.self))) {
      const actions = [];
      const name = m.label || "Device",
        suffix = m.device.slice(0, 6);
      if (!m.self && secure)
        actions.push(
          btn(
            "Remove",
            async () => {
              if (
                confirm(
                  "Remove " +
                    name +
                    " (" +
                    suffix +
                    ")? This stops sync and signs it out. Any copies already on that device will remain.",
                )
              )
                show(await api("remove", { device: m.device }));
            },
            "quiet",
          ),
        );
      devices.append(
        row(
          name + (m.self ? " · This device" : ""),
          m.name +
            " · " +
            (m.role === "owner" ? "Owner" : "Member") +
            " · " +
            suffix,
          ...actions,
        ),
      );
    }
    const methods = el("div", "list");
    for (const key of s.passkeys) {
      const actions = [
        btn(
          "Rename",
          async () => {
            const name = prompt("Name this passkey", key.name)?.trim();
            if (name && name !== key.name)
              show(await api("rename", { id: key.id, name }));
          },
          "secondary",
        ),
      ];
      if (s.totp || s.passkeys.length > 1)
        actions.push(
          btn(
            "Remove",
            async () => {
              if (confirm("Remove " + key.name + " from this server?"))
                show(await api("passkey-remove", { id: key.id }));
            },
            "quiet",
          ),
        );
      methods.append(
        row(key.name, "Sign-in passkey", el("div", "key-actions", ...actions)),
      );
    }
    if (s.totp)
      methods.append(
        row(
          "Authenticator app",
          "Six-digit codes",
          ...(s.passkeys.length
            ? [
                btn(
                  "Remove",
                  async () => {
                    if (confirm("Turn off authenticator codes?"))
                      show(await api("totp-remove"));
                  },
                  "quiet",
                ),
              ]
            : []),
        ),
      );
    const actions = el("div", "actions");
    if (passkeys())
      actions.append(
        btn("Add passkey", async () => {
          const name = prompt("Name this passkey", "Passkey")?.trim();
          if (name)
            show(
              await api("register", {
                name,
                response: await createPasskey(await api("register-options")),
              }),
            );
        }),
      );
    if (!s.totp)
      actions.append(
        btn("Set up authenticator", async () => {
          const { qr, secret } = await api("totp-start");
          const img = el("img", "qr");
          img.src = "data:image/svg+xml," + encodeURIComponent(qr);
          img.alt = "Authenticator setup code";
          app.replaceChildren(
            el("h1", "", "Set up an authenticator"),
            el(
              "p",
              "lede",
              "Scan this QR code with your authenticator app or enter the key manually.",
            ),
            img,
            el("div", "", el("code", "", secret)),
            otp(async (code) => show(await api("totp-confirm", { code }))),
            btn("Cancel", () => show(s), "secondary"),
          );
        }),
      );
    app.replaceChildren(
      el("h1", "", "Your vault"),
      el(
        "p",
        "lede",
        s.files.toLocaleString() +
          " " +
          (s.files === 1 ? "file" : "files") +
          " · Snapshot " +
          s.sequence +
          " · " +
          s.devices.length +
          " " +
          (s.devices.length === 1 ? "device" : "devices"),
      ),
      el(
        "p",
        "fine",
        s.backup === undefined
          ? "Automatic backups are off."
          : s.backup
            ? "Last backup: " + new Date(s.backup).toLocaleString()
            : "No backup yet. The first one starts soon after files arrive. If this stays, check the server log.",
      ),
      el("h2", "", "Connected devices"),
      devices,
      el(
        "p",
        "fine",
        "To pair another device, choose Add a device in Obsidian → Settings → Cobalt Sync." +
          (secure ? "" : " Set up a sign-in method below to remove devices."),
      ),
      el("h2", "", "Security"),
      el(
        "p",
        "fine",
        "Sign-in methods protect the dashboard, device pairing and recovery. Save a second method so you can still sign in if you lose one.",
      ),
      ...(secure ? [methods] : []),
      actions,
      el("h2", "", "Recovery"),
      el(
        "div",
        "card",
        "Choose View recovery kit on a connected owner device in Cobalt Sync settings. Save it outside the vault. " +
          (secure
            ? "You’ll also need a sign-in method to restore."
            : "Anyone with the kit can restore your notes."),
      ),
      el(
        "div",
        "actions",
        btn("Refresh", async () => show(await api("status"))),
        btn("Sign out", async () => {
          try {
            await api("logout");
          } finally {
            expire();
          }
        }),
      ),
    );
  }
  window.addEventListener("pagehide", expire);
  attempt(async () => show(await api("open", { link })))();
}

const js =
  '"use strict";(' +
  client.toString() +
  ")(function(api){" +
  webauthn +
  ";return {passkeys,createPasskey,usePasskey};});";
export function dashboardPage(req, res, setup) {
  if (req.method !== "GET") return false;
  let body, type;
  switch (req.url) {
    case "/":
    case "/dashboard":
    case "/dashboard/":
      body = setup ? setupPage : page;
      type = "text/html";
      break;
    case "/app.css?v=4":
      body = css + "code{overflow-wrap:anywhere} .verify{margin-top:18px}";
      type = "text/css";
      break;
    case "/app.js?v=6":
      body = js;
      type = "text/javascript";
      break;
    default:
      return false;
  }
  res
    .writeHead(200, { ...security, "content-type": type + "; charset=utf-8" })
    .end(body);
  return true;
}
export async function dashboardRequest(req, res, handler) {
  const respond = (status, value) =>
    res
      .writeHead(status, { ...security, "content-type": "application/json" })
      .end(JSON.stringify(value));
  try {
    if (
      !req.headers.origin ||
      req.headers["x-cobalt-sync"] !== "1" ||
      req.headers["content-type"] !== "application/json" ||
      (req.headers["sec-fetch-site"] &&
        req.headers["sec-fetch-site"] !== "same-origin")
    )
      return respond(403, {});
    let n = 0;
    const parts = [];
    for await (const part of req) {
      if ((n += part.length) > 65536) return respond(413, {});
      parts.push(part);
    }
    const reply = await handler.dashboard(
      req.headers.origin,
      JSON.parse(Buffer.concat(parts).toString()),
    );
    return respond(200, reply);
  } catch (e) {
    if (e instanceof VaultError) return respond(e.status, { error: e.message });
    return respond(403, {
      expired: true,
      error: "This request is unavailable. Open a fresh link from Obsidian.",
    });
  }
}
