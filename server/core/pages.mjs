import { productName, commandName } from "../../shared/product.mjs";
// The server's own small website: first-run setup and the dashboard.
// Plain HTML and one script, no framework, strict CSP. Portable.

const esc = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );

export const security = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
};

function layout(title, body) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} · ${productName}</title>
<link rel="stylesheet" href="/app.css?v=4">
<script src="/app.js?v=6" defer></script>
</head><body><main>
<header><svg class="mark" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80" fill="none"><path fill="#2047D7" d="M10 55.3333V29C10 -5 70 -5 70 29V32.6667L47 48V28A7 7 0 0 0 33 28V40Z"/><path fill="#4084FF" d="M10 63.7463 40 43.7463 40 61.0796 70 41.0796 70 47C70 63 57 76 40 76 25 76 16 72 10 63.7463Z"/></svg>${productName}</header>
${body}
</main></body></html>`;
}

export function setupRestricted() {
  return layout(
    "Private setup",
    `<h1>Only the server owner can set this up</h1>
<p class="lede">Connect to Tailscale with the account chosen during installation, then reopen this page.</p>`,
  );
}

export function setupWelcome(passkey, totp) {
  const resume = passkey || totp;
  return layout(
    "Set up",
    `<section id="welcome" aria-live="polite">
  <div id="intro" ${resume ? "hidden" : ""}>
    <h1>Welcome to ${productName}</h1>
    <p class="lede">Choose how to sign in, then connect your first Obsidian vault.</p>
    <button type="button" id="begin">Set up ${productName}</button>
  </div>
  <div id="owner" ${resume ? "" : "hidden"}>
    <p class="fine" id="step">Step 1 of 2</p>
    <h1 tabindex="-1" id="owner-title">Secure your server</h1>
    <p class="lede" id="hint">Choose how you’ll verify it’s you when adding devices or managing recovery.</p>
    <button type="button" id="proceed" data-resume="${resume}">Create sign-in passkey</button>
    <button type="button" class="link" id="use-app" ${resume ? "hidden" : ""}>Use an authenticator app</button>
    <form id="setup-app" ${totp ? "" : "hidden"}>
      <div id="setup-secret"></div>
      <label for="setup-otp">Authenticator code</label>
      <input id="setup-otp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="123456" required>
      <button type="submit">Continue</button>
    </form>
    <p role="alert" id="problem" class="error"></p>
  </div>
  <div id="connect" hidden>
    <p class="fine">Step 2 of 2</p>
    <h1 tabindex="-1">Connect your first device</h1>
    <p class="lede">Enable ${productName} in your Obsidian vault. Open the link on this device or scan the code with your phone.</p>
    <details><summary>Need to install the plugin?</summary>
      <p>Extract the ${productName} ZIP into your test vault’s <code>.obsidian/plugins/</code> folder. Restart Obsidian and turn on ${productName} in Settings → Community plugins.</p>
    </details>
    <div id="pair"></div>
    <p class="fine">Keep this code private. Use the same Tailscale account on your first device.</p>
  </div>
  <noscript>Turn on JavaScript to set up this server.</noscript>
</section>`,
  );
}

export function setupForm(error = "") {
  return layout(
    "Set up",
    `<h1>Set up this server</h1>
<p class="lede">Enter the setup code from the server log. It looks like <code>ABCD-EFGH-JKMN-PQRS</code>.</p>
<form method="post" action="/setup" class="card">
  <label for="code">Setup code</label>
  <input id="code" name="code" autocomplete="off" autocapitalize="characters" spellcheck="false" required placeholder="XXXX-XXXX-XXXX-XXXX">
  ${error ? `<p class="error">${esc(error)}</p>` : ""}
  <button type="submit">Continue</button>
</form>
<p class="fine">No code? On the server, run <code>docker exec ${commandName} ${commandName} setup</code> for a new one.</p>`,
  );
}

export function setupReady({ link, qr, expires }) {
  return layout(
    "Connect Obsidian",
    `<h1>Connect your first device</h1>
<p class="lede">Enable <strong>${productName}</strong> in your Obsidian vault. Open the link here or scan the code with your phone.</p>
<p>Keep this link private. The first device becomes the owner.</p>
<div class="card qr">${qr}</div>
<p class="actions"><a class="button" href="${esc(link)}">Open in Obsidian</a>
<button type="button" data-copy="${esc(link)}">Copy link</button></p>
<p class="fine">This link works once and expires at <time data-at="${expires}"></time>.</p>`,
  );
}

export function connect(hasPasskey) {
  return layout(
    "Connect this device",
    `<section id="connect-device" aria-live="polite">
  <h1>Connect this device</h1>
  ${hasPasskey
    ? '<p class="lede">Use your sign-in passkey here. Then approve the request on a device that already syncs.</p><button id="request-link">Use sign-in passkey</button><p class="error" role="alert"></p>'
    : '<p class="lede">On a connected device, open Settings → ' + productName + ' → Add a device. Send the link to this device and open it in Obsidian.</p>'}
  <p class="fine">Lost your other devices? Choose <strong>Use recovery kit</strong> in Obsidian.</p>
</section>`,
  );
}

export function dashboard() {
  return layout(
    "Dashboard",
    `<div id="app" aria-live="polite"><p class="lede">Loading…</p></div>
<template id="signed-out">
  <h1>Sign in</h1>
  <p class="lede">Open Obsidian, go to <strong>Settings → ${productName}</strong> and choose <strong>Open dashboard</strong>.</p>
  <p class="passkey-only" hidden><button type="button" data-passkey-signin>Sign in with a passkey</button></p>
</template>
<template id="step-up">
  <h1>Confirm it’s you</h1>
  <p class="lede">Enter the 6-digit code from your authenticator app.</p>
  <form class="card" data-code-form>
    <label for="otp">Code</label>
    <input id="otp" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" required>
    <p class="error" data-error></p>
    <button type="submit">Continue</button>
  </form>
  <p class="passkey-only" hidden><button type="button" class="secondary" data-passkey-signin>Use a passkey</button></p>
</template>`,
  );
}

export function verifyOwner() {
  return layout("Confirm in Obsidian",
    '<div id="owner-check"><h1>Checking request…</h1><p class="error" role="alert"></p></div>');
}

export function approve() {
  return layout(
    "Verify your invitation",
    `<div id="approve"><h1>Verify your invitation</h1>
<p class="lede">Use your sign-in passkey only if you just opened an invitation in Obsidian on this device. Your notes stay encrypted.</p>
<p><button type="button" data-approve>Use sign-in passkey</button></p>
<p class="error" data-error></p>
</div>`,
  );
}

export const css = `
:root{--bg:#f7f6f3;--fg:#1f1e1c;--muted:#6b6862;--line:#e4e1da;--card:#fff;--primary:#2254cf;--accent:#2254cf;--bad:#c92a2a;color-scheme:light dark}
@media (prefers-color-scheme:dark){:root{--bg:#191918;--fg:#ecebe8;--muted:#9c9a94;--line:#2e2d2b;--card:#222220;--primary:#355feb;--accent:#8daaff;--bad:#ff8787}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Inter,sans-serif}
main{max-width:640px;margin:0 auto;padding:32px 20px 64px}
header{display:flex;align-items:center;gap:10px;font-weight:600;margin-bottom:40px}
.mark{width:30px;height:30px}
h1{font-size:28px;line-height:1.2;margin:0 0 10px;letter-spacing:-.01em}
h2{font-size:15px;margin:36px 0 10px;color:var(--muted);font-weight:600}
.lede{color:var(--muted);margin:0 0 24px}
.fine{color:var(--muted);font-size:14px}
code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--line);padding:2px 6px;border-radius:5px}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px}
.qr{width:min(260px,100%);background:white;padding:14px;margin:8px 0 20px}.qr svg{display:block;width:100%;height:auto;border-radius:6px}
label{display:block;font-weight:600;margin-bottom:8px}
input{width:100%;font:18px ui-monospace,Menlo,monospace;letter-spacing:.08em;padding:12px 14px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--fg)}
button,.button{display:inline-block;font:inherit;font-weight:600;border:0;border-radius:10px;padding:10px 16px;background:var(--primary);color:#fff;cursor:pointer;text-decoration:none;margin-top:14px}
button.quiet{background:transparent;color:var(--bad);border:1px solid var(--line);padding:6px 12px;margin:0;font-size:14px}
.actions{display:flex;gap:10px;flex-wrap:wrap}.actions button{background:var(--card);color:var(--fg);border:1px solid var(--line)}
.error{color:var(--bad);margin:10px 0 0}
.steps{padding-left:20px;margin:0 0 20px}.steps li{margin:6px 0}
.list{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden}
.row{display:flex;align-items:center;gap:12px;padding:14px 16px;border-top:1px solid var(--line)}.row:first-child{border-top:0}
.row .who,h1{overflow-wrap:anywhere}.row .who{flex:1;min-width:0}.row .sub{color:var(--muted);font-size:14px}
.dot{width:32px;height:32px;border-radius:50%;display:grid;place-items:center;color:#fff;font-weight:600;font-size:14px;flex:none}
.iris{background:#284fc5}.jade{background:#087460}
.tag{font-size:12px;color:var(--muted);border:1px solid var(--line);border-radius:99px;padding:1px 8px;margin-left:6px}
[data-code-form],.verify{max-width:390px}
#otp,#remove-code{display:block;width:14ch;letter-spacing:.18em}
.verify form{margin-top:18px}
button.danger{background:#b42318}
button:disabled{opacity:.58;cursor:wait}
:is(button,.button):focus-visible{outline:3px solid var(--accent);outline-offset:3px}
@media(hover:hover){
  :is(button:enabled,.button):hover{filter:brightness(.88)}
  :is(button.secondary,button.quiet,.actions button):enabled:hover{background:color-mix(in srgb,var(--fg) 9%,var(--card));border-color:var(--muted);filter:none}
  button.link:enabled:hover{text-decoration:underline;filter:none}
}
@media(max-width:480px){.row{flex-wrap:wrap}.row .who{flex-basis:70%}.row>button{width:100%;margin:0;min-height:44px}.row .key-actions{width:100%}.row .key-actions button{flex:1;min-height:44px}.row.key .who{flex-basis:100%}main{padding:20px 16px}header{margin-bottom:28px}}
.empty{padding:14px 16px;color:var(--muted)}
.key-actions{display:flex;gap:10px;align-items:center}.row .key-actions button{margin:0;padding:8px 12px;font-size:14px}.key-actions .quiet{background:var(--card)}
button.link{background:none;color:var(--accent);padding:0;margin:0;font-weight:600}
button.secondary{background:var(--card);color:var(--fg);border:1px solid var(--line)}
#welcome #use-app{display:block;margin-top:12px;min-height:40px}
#setup-app label{display:block;margin-top:16px}
#setup-otp{width:100%;letter-spacing:.14em}
#setup-app button{width:100%;margin-top:12px}
#welcome{max-width:490px}#welcome h1:focus{outline:none}#welcome .lede{margin-bottom:12px}
#welcome details{margin:16px 0;overflow-wrap:anywhere}#welcome summary{cursor:pointer;color:var(--accent);font-weight:600}
#welcome .qr{margin:22px 0 0}#welcome .actions{margin:0}#welcome .actions>*{text-align:center}
#welcome .fine{margin:12px 0}#welcome .error:empty{display:none}
.setup{margin-top:12px}.setup .qr{margin:12px 0}
.ok{color:#2b8a3e;font-weight:600}
[hidden]{display:none!important}
`;

// Dashboard client. Talks only to this origin; actions need a custom header
// so other sites cannot trigger them (plus SameSite=Strict cookies).
export const js = `
const $ = (s) => document.querySelector(s);
const api = (path, body) => fetch(path, body === undefined ? {} : {
  method: "POST", headers: { "content-type": "application/json", "x-cobalt-sync": "1" }, body: JSON.stringify(body),
}).then(async (r) => { const data = await r.json().catch(() => ({})); if (!r.ok) throw Object.assign(new Error(data.error || "Request failed"), { status: r.status }); return data; });
const when = (t) => new Date(t).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
const ago = (t) => { if (!t) return "never"; const m = Math.round((Date.now() - t) / 60000); return m < 2 ? "just now" : m < 60 ? m + " min ago" : m < 1440 ? Math.round(m / 60) + " h ago" : when(t); };
function el(tag, attrs = {}, ...kids) { const e = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) k === "class" ? (e.className = v) : k.startsWith("on") ? e.addEventListener(k.slice(2), v) : e.setAttribute(k, v); for (const k of kids) if (k !== "" && k != null) e.append(k); return e; }
const svg = (text) => new DOMParser().parseFromString(text, "image/svg+xml").documentElement;
for (const t of document.querySelectorAll("time[data-at]")) t.textContent = when(Number(t.dataset.at));
for (const b of document.querySelectorAll("[data-copy]")) b.addEventListener("click", async () => { await navigator.clipboard.writeText(b.dataset.copy); b.textContent = "Copied"; });

// WebAuthn: passkeys and security keys. JSON <-> ArrayBuffer by hand so this
// works in every current browser.
const dec = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/").padEnd(Math.ceil(s.length / 4) * 4, "=")), (c) => c.charCodeAt(0)).buffer;
const enc = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\\+/g, "-").replace(/\\//g, "_").replace(/=+$/, "");
const passkeys = () => window.isSecureContext && "PublicKeyCredential" in window;
async function createPasskey(o) {
  o.challenge = dec(o.challenge); o.user.id = dec(o.user.id);
  o.excludeCredentials = (o.excludeCredentials || []).map((c) => ({ ...c, id: dec(c.id) }));
  const c = await navigator.credentials.create({ publicKey: o });
  return { id: c.id, rawId: enc(c.rawId), type: c.type, clientExtensionResults: {}, authenticatorAttachment: c.authenticatorAttachment,
    response: { clientDataJSON: enc(c.response.clientDataJSON), attestationObject: enc(c.response.attestationObject), transports: c.response.getTransports ? c.response.getTransports() : [] } };
}
async function usePasskey(path="/v1/auth/passkey/options",body={}) {
  const o = await api(path,body);
  o.challenge = dec(o.challenge);
  o.allowCredentials = (o.allowCredentials || []).map((c) => ({ ...c, id: dec(c.id) }));
  const c = await navigator.credentials.get({ publicKey: o });
  return { id: c.id, rawId: enc(c.rawId), type: c.type, clientExtensionResults: {}, authenticatorAttachment: c.authenticatorAttachment,
    response: { clientDataJSON: enc(c.response.clientDataJSON), authenticatorData: enc(c.response.authenticatorData), signature: enc(c.response.signature), userHandle: c.response.userHandle ? enc(c.response.userHandle) : undefined } };
}
function setupPage() {
  const button = $("#proceed");
  const app = $("#setup-app");
  const useApp = $("#use-app");
  const otp = $("#setup-otp");
  const secret = $("#setup-secret");
  const problem = $("#problem");
  let enroll = button.dataset.resume !== "true";
  function resume() {
    enroll = false;
    useApp.hidden = true;
    button.hidden = !app.hidden;
    secret.replaceChildren();
    otp.value = "";
    $("#step").textContent = "Step 2 of 2";
    $("#owner-title").textContent = "Finish connecting your first device";
    $("#hint").textContent =
      app.hidden ? "Use your sign-in passkey to get a new code." : "Enter a fresh code from your authenticator app.";
    button.textContent = "Get a new code";
  }
  if (!enroll) resume();
  $("#begin").onclick = () => {
    $("#intro").hidden = true;
    $("#owner").hidden = false;
    $("#owner-title").focus();
  };
  if (!passkeys() && app.hidden) {
    button.disabled = true;
    problem.textContent = enroll
      ? "This browser can’t create passkeys. Use an authenticator app instead."
      : "Open this page in a browser that supports passkeys.";
  }
  button.onclick = () => proceed(false);
  useApp.onclick = async () => {
    if (!app.hidden) {
      app.hidden = true;
      button.hidden = false;
      useApp.textContent = "Use an authenticator app";
      secret.replaceChildren();
      otp.value = problem.textContent = "";
      return;
    }
    button.disabled = useApp.disabled = true;
    problem.textContent = "";
    try {
      const t = await api("/v1/setup/totp/start", { enroll });
      secret.replaceChildren(
        el("p", { class:"fine" }, "Scan with your authenticator app, then enter the six digits it shows."),
        el("div", { class:"card qr" }, svg(t.qr)),
        el("details", {}, el("summary", {}, "Can’t scan?"), el("code", {}, t.secret))
      );
      app.hidden = false;
      button.hidden = true;
      useApp.hidden = !passkeys();
      useApp.textContent = "Use a passkey instead";
      otp.focus();
    } catch(e) { problem.textContent = e.message; }
    finally {
      useApp.disabled = false;
      button.disabled = !passkeys();
    }
  };
  app.onsubmit = e => { e.preventDefault(); proceed(true); };
  async function proceed(withApp) {
    const submit = app.querySelector("button");
    button.disabled = useApp.disabled = submit.disabled = true;
    problem.textContent = "";
    try {
      const path = "/v1/setup/options";
      const proof = withApp ? { code: otp.value } : { response: enroll
        ? await createPasskey(await api(path, { enroll }))
        : await usePasskey(path, { enroll }) };
      const code = await api("/v1/setup/finish", { ...proof, enroll });
      resume();
      showFirstDevice(code, withApp);
    } catch (e) {
      problem.textContent = e.name === "NotAllowedError"
        ? "Passkey request canceled. Try again when you’re ready." : e.message;
      if (withApp) otp.select();
    } finally {
      button.disabled = !passkeys();
      useApp.disabled = submit.disabled = false;
    }
  }
}
function showFirstDevice({ link, qr, expires }, withApp) {
  $("#owner").hidden = true;
  $("#connect").hidden = false;
  $("#connect h1").focus();
  const copy = el(
    "button",
    {
      onclick: async () => {
        try {
          await navigator.clipboard.writeText(link);
          copy.textContent = "Copied";
        } catch {
          copy.textContent = "Copy unavailable. Scan instead.";
        }
      },
    },
    "Copy link",
  );
  const clock = el("p", { class: "fine" });
  const box = $("#pair");
  box.replaceChildren(
    el("div", { class: "card qr" }, svg(qr)),
    el(
      "div",
      { class: "actions" },
      el("a", { class: "button", href: link }, "Open in Obsidian"),
      copy,
    ),
    clock,
  );
  function tick() {
    if (!clock.isConnected) return;
    const seconds = Math.ceil((expires - Date.now()) / 1000);
    if (seconds <= 0) {
      box.replaceChildren();
      $("#connect").hidden = true;
      $("#owner").hidden = false;
      $("#hint").textContent = withApp
        ? "The code expired. Enter a fresh code from your authenticator app."
        : "The code expired. Use your passkey to get a new one.";
      return;
    }
    clock.textContent =
      "Use once · Expires in " +
      Math.floor(seconds / 60) +
      ":" +
      String(seconds % 60).padStart(2, "0");
    setTimeout(tick, 500);
  }
  tick();
  async function check() {
    if (!clock.isConnected) return;
    const state = await api("/v1/auth").catch(() => null);
    if (!clock.isConnected) return;
    if (state?.claimed) {
      $("#welcome").replaceChildren(
        el("h1", {}, "Your first device is connected"),
        el(
          "p",
          { class: "lede" },
          "Save your recovery kit in Obsidian. You’ll need it if you lose access to your devices.",
        ),
        withApp
          ? el(
              "p",
              {},
              "To open the dashboard, go to Settings → ${productName} → Open dashboard in Obsidian.",
            )
          : el("a", { class: "button", href: "/dashboard" }, "Open dashboard"),
      );
    } else setTimeout(check, 2500);
  }
  check();
}
if ($("#welcome")) setupPage();
function connectDevice(root) {
  const button = $("#request-link");
  if (!button) return;
  const error = root.querySelector("[role=alert]");
  if (!passkeys()) {
    button.hidden = true;
    root.querySelector(".lede").textContent = "Use HTTPS in a browser that supports passkeys, or send a link from a connected device.";
    return;
  }
  button.onclick = async () => {
    button.disabled = true;
    error.textContent = "";
    try {
      const purpose = "connect";
      const response = await usePasskey("/v1/auth/passkey/options", { purpose });
      const {link, until} = await api("/v1/auth/passkey/verify", { purpose, response });
      const open = el("a", { class:"button", href:link }, "Open in Obsidian");
      const hint = el("p", { class:"lede" }, "Choose “Approve on another device” in Obsidian. This link expires in five minutes.");
      root.replaceChildren(el("h1", {}, "Continue in Obsidian"), hint, open);
      const expire = () => {
        if (Date.now() < until) return false;
        open.removeAttribute("href");
        root.replaceChildren(el("h1", {}, "Link expired"),
          el("button", {onclick:()=>location.reload()}, "Try again"));
        return true;
      };
      open.onclick = e => { if (expire()) e.preventDefault(); };
      setTimeout(expire, Math.max(0, until-Date.now()));
    } catch(e) {
      button.disabled = false;
      error.textContent = e.name === "NotAllowedError" ? "Sign-in cancelled. Try again when you’re ready." : e.message;
    }
  };
}
async function passkeySignIn(where) {
  try { await api("/v1/auth/passkey/verify", { response: await usePasskey(), purpose: "signin" }); load(); }
  catch (e) { const err = where.querySelector("[data-error]"); if (err) err.textContent = e.message; else alert(e.message); }
}
async function showPasskeyOptions(root) {
  const auth = await api("/v1/auth").catch(() => ({}));
  const form=root.querySelector("[data-code-form]");
  if(form && !auth.totp){
    form.hidden=true;
    root.querySelector(".lede").textContent=passkeys()?"Use your passkey to continue.":"Open this page over HTTPS to use a passkey.";
  }
  for (const p of root.querySelectorAll(".passkey-only")) p.hidden = !(auth.passkeys && passkeys());
  for (const b of root.querySelectorAll("[data-passkey-signin]")) b.addEventListener("click", () => passkeySignIn(root));
}

async function load() {
  if ($("#connect-device")) return connectDevice($("#connect-device"));
  if ($("#owner-check")) return ownerPage();
  const app = $("#app"); if (!app) return approvePage();
  const token = location.hash.slice(1);
  if (token) {
    history.replaceState(null, "", location.pathname);
    try { await api("/v1/session", { token }); }
    catch (e) {
      if (e.status !== 401) { app.replaceChildren(el("h1", {}, "Link expired"), el("p", { class: "lede" }, e.message)); return; }
      app.replaceChildren($("#step-up").content.cloneNode(true));
      await showPasskeyOptions(app);
      $("[data-code-form]").addEventListener("submit", async (ev) => {
        ev.preventDefault();
        try { await api("/v1/session", { token, code: $("#otp").value }); load(); }
        catch (e) { $("[data-error]").textContent = e.message; $("#otp").select(); }
      });
      $("#otp").focus();
      return;
    }
  }
  let d; try { d = await api("/v1/admin"); } catch (e) { app.replaceChildren($("#signed-out").content.cloneNode(true)); await showPasskeyOptions(app); return; }
  render(app, d);
}

function confirmRemoval(app,d,m){
  const problem=el("p",{class:"error",role:"alert"});
  const card=el("div",{class:"card verify"});
  const cancel=el("button",{class:"secondary",onclick:load},"Cancel");
  const submit=async(method)=>{
    const buttons=card.querySelectorAll("button");
    buttons.forEach(b=>b.disabled=true);
    try {
      const device=m.device;
      const proof=method==="passkey"
        ? {response:await usePasskey("/v1/admin/remove/options",{device})}
        : {code:$("#remove-code").value.trim()};
      await api("/v1/admin/remove",{device,...proof});
      await load();
    } catch(e) {
      problem.textContent=e.name==="NotAllowedError"?"Passkey cancelled. Try again.":e.message;
      buttons.forEach(b=>b.disabled=false);
      $("#remove-code")?.select();
    }
  };
  const s=d.security;
  if(s.passkeys.length && passkeys())
    card.append(el("button",{onclick:()=>submit("passkey")},"Remove with sign-in passkey"));
  if(s.totp){
    const input=el("input",{id:"remove-code",inputmode:"numeric",autocomplete:"one-time-code",pattern:"[0-9]{6}",maxlength:"6",required:""});
    card.append(el("form",{onsubmit:e=>{e.preventDefault();submit("code")}},
      el("label",{for:"remove-code"},"6-digit authenticator code"),input,
      el("button",{type:"submit",class:"danger"},"Remove device")));
  } else if(!s.passkeys.length || !passkeys()) {
    card.append(el("p",{},s.passkeys.length?"Open this page over HTTPS to use your passkey.":"Add a passkey or authenticator app under Sign-in security first."));
  }
  card.append(problem,cancel);
  app.replaceChildren(el("h1",{},"Remove "+(m.label||"device")+"?"),
    el("p",{class:"lede"},m.name+" · Added "+when(m.added)),
    el("p",{},"This device will stop syncing. Files already on it will stay there. Unused invites will expire."),
    el("p",{},"Open Obsidian on another owner device to finish and save a new recovery kit."),card);
  $("#remove-code")?.focus();
}

async function addDevice(app,button) {
  button.disabled=true;
  try {
    const {link,qr,until}=await api("/v1/admin/add-device",{});
    const clock=el("p",{class:"fine"});
    const copy=el("button",{class:"secondary",onclick:async()=>{try{await navigator.clipboard.writeText(link);copy.textContent="Copied";}catch{copy.textContent="Copy unavailable. Scan the code instead.";}}},"Copy link");
    const card=el("div",{class:"card qr"},svg(qr));
    const back=el("button",{class:"secondary",onclick:load},"Back");
    app.replaceChildren(el("h1",{},"Add a device"),
      el("p",{class:"lede"},"Open this link in Obsidian on the new device. Approve it on a connected device or use your recovery kit."),
      card,clock,el("a",{class:"button",href:link},"Open in Obsidian"),copy,back,
      el("p",{class:"fine"},"Your sign-in passkey can’t unlock your notes. Only enter a recovery key in Obsidian."));
    function tick(){
      if(!clock.isConnected)return;
      const seconds=Math.max(0,Math.ceil((until-Date.now())/1000));
      clock.textContent=seconds?"Use once · Expires in "+Math.floor(seconds/60)+":"+String(seconds%60).padStart(2,"0"):"This code expired.";
      if(seconds)setTimeout(tick,500);
      else {card.remove();copy.replaceWith(el("button",{onclick:e=>addDevice(app,e.currentTarget)},"Create new code"));}
    }
    tick();
  }catch(e){button.disabled=false;button.after(el("p",{role:"alert"},e.message));}
}
function render(app, d) {
  const active = d.members.filter((m) => !m.removed && m.device!==d.pending);
  const owners=active.filter(m=>m.role==="owner");
  const needsSetup = d.owner && !d.security.totp && !d.security.passkeys.length;
  const rows = active.map((m) => el("div", { class: "row" },
    el("span", { class: "dot " + m.tone }, m.name.slice(0, 1).toUpperCase()),
    el("div", { class: "who" }, el("div", {}, m.label || "Device", m.role === "owner" ? el("span", { class: "tag" }, "Owner") : "", m.device === d.me ? el("span", { class: "tag" }, "You") : ""),
      el("div", { class: "sub" }, m.name + " · added " + when(m.added) + (m.seen ? " · Last seen " + ago(m.seen) : " · Hasn’t connected yet"))),
    !d.owner || d.pending ? "" : (m.role==="owner" && owners.length===1)
      ? el("span",{class:"sub"},"Only owner")
      : el("button",{class:"quiet",onclick:()=>confirmRemoval(app,d,m)},"Remove device")));
  const invites = d.invites.map((i) => el("div", { class: "row" },
    el("div", { class: "who" }, el("div", {}, i.label || (i.role === "owner" ? "Your device" : "Someone new")), el("div", { class: "sub" }, "Expires " + when(i.expires))),
    el("button", { class: "quiet", onclick: async () => { await api("/v1/admin/revoke", { id: i.id }); load(); } }, "Cancel invite")));
  app.replaceChildren(
    el("h1", {}, "Your vault"),
    el("p", { class: "lede" }, "Your notes and attachments are encrypted on your devices."),
    d.pending ? el("p",{class:"card",role:"status"},"Device disconnected. Sync will resume when an owner opens Obsidian to update the vault key.") :
    d.epoch ? el("p",{class:"fine"},"After removing a device, save the latest recovery kit in Obsidian.") : "",
    el("h2", {class:"stats"}, "Devices ("+active.length+")"), el("div", { class: "list" }, ...rows),
    d.owner && !d.pending && !needsSetup ? el("button",{onclick:e=>addDevice(app,e.currentTarget)},"Add a device"):"",
    owners.length===1 && d.owner ? el("p",{class:"fine"},"Add another owner device before removing the last one.") : "",
    ...(invites.length ? [el("h2", {}, "Pending invites"), el("div", { class: "list" }, ...invites)] : []),
    needsSetup && d.me !== "operator" ? el("section",{class:"card"},
      el("h2", {}, "Set up sign-in"),
      el("p", {}, "Use a one-time dashboard link from the server to add a passkey or authenticator app. You’ll need it to approve devices and manage recovery."),
      el("details", {}, el("summary", {}, "How to get the link"), el("p", {}, "In the server terminal, run "), el("code", {}, "docker exec cobalt-sync cobalt-sync login")))
    : d.owner ? security(d.security) : "",
    el("h2", {}, "Server"),
    el("p", { class: "fine" }, d.storage.events.toLocaleString()+(d.storage.events===1?" change":" changes")+" stored · " + (d.storage.log==="postgres"?"PostgreSQL":"SQLite") + " · " + (d.storage.blobs==="s3"?"S3 storage":"Local files")),
    el("button", { class: "secondary", onclick: async () => { await api("/v1/logout", {}); load(); } }, "Sign out"));
  if(d.pending) setTimeout(()=>{if(app.querySelector(".stats")) load();},2500);
}

async function changeSecurity(s,path,data={}) {
  let proof;
  if (s.passkeys.length && passkeys()) {
    try {
      proof={response:await usePasskey("/v1/admin/security/options",{path,id:data.id})};
    } catch (e) {
      if (!s.totp || e.name!=="NotAllowedError") throw e;
    }
  }
  if (!proof && s.totp) {
    const code=prompt("Enter a fresh 6-digit code from your current authenticator app.");
    if (code===null) return;
    proof={code:code.trim()};
  }
  await api(path,{...data,proof});
  await load();
}
function security(s) {
  const onlyMethod = s.passkeys.length + Number(s.totp) === 1;
  function keyRow(k, recovery) {
    const path = recovery ? "/v1/admin/recovery-passkey/" : "/v1/admin/passkey/";
    const current = !recovery && k.id === s.current;
    async function rename() {
      const name = prompt("Name this passkey", k.name)?.trim();
      if (!name || name === k.name) return;
      try { await changeSecurity(s,path+"rename",{id:k.id,name}); }
      catch(e) { alert(e.message); }
    }
    async function remove() {
      const effect = recovery ? "This stops future downloads for this recovery passkey. It won’t erase copies already saved."
        : "You won’t be able to sign in with this passkey.";
      if (!confirm("Remove “"+k.name+"”? "+effect+(current?" This will sign you out.":""))) return;
      try { await changeSecurity(s,path+"remove",{id:k.id}); }
      catch(e) { alert(e.message); }
    }
    const info = [k.created ? "Added "+when(k.created) : "", recovery ? "" : k.used ? "Last used "+ago(k.used) : "Not used yet"].filter(Boolean).join(" · ");
    return el("div",{class:"row key"},
      el("div",{class:"who"},el("div",{},el("span",{},k.name),current ? el("span",{class:"tag"},"Used to sign in") : ""),el("div",{class:"sub"},info)),
      el("div",{class:"key-actions"},el("button",{class:"secondary",onclick:rename},"Rename"),!recovery && onlyMethod ? "" : el("button",{class:"quiet",onclick:remove},"Remove")));
  }
  const addKey = el("div", { class: "row" },
    el("div", { class: "who" }, el("div", {}, "Phone, computer or security key"),
      el("div", { class: "sub" }, passkeys() ? "Use Face ID, Windows Hello or a YubiKey." : "Passkeys need HTTPS. Open this page through your HTTPS address.")),
    el("button", { class: "secondary", ...(passkeys() ? {} : { disabled: "" }), onclick: async () => {
      const name = prompt("Name this passkey", "Passkey"); if (name === null) return;
      try { const o = await api("/v1/admin/passkey/options", {}); await changeSecurity(s,"/v1/admin/passkey/add",{response:await createPasskey(o),name}); }
      catch (e) { if (e.name !== "NotAllowedError") alert(e.message); }
    } }, "Add sign-in passkey"));
  const totpRow = s.totp
    ? el("div", { class: "row" }, el("div", { class: "who" }, el("div", {}, "Authenticator app ", el("span", { class: "ok" }, "On")), el("div", { class: "sub" }, "6-digit codes from Google Authenticator, 1Password, Authy and others.")),
        onlyMethod ? "" : el("button", { class: "quiet", onclick: async () => { if (!confirm("Turn off authenticator codes?")) return; try { await changeSecurity(s,"/v1/admin/totp/remove"); } catch(e) { alert(e.message); } } }, "Turn off"))
    : el("div", { class: "row" }, el("div", { class: "who" }, el("div", {}, "Authenticator app"), el("div", { class: "sub" }, "6-digit codes from Google Authenticator, 1Password, Authy and others."), el("div", { class: "setup", id: "totp-setup" })),
        el("button", { class: "secondary", onclick: () => startTotp(s) }, "Set up"));
  return el("div", {},
    el("h2", {}, "Sign-in passkeys ("+s.passkeys.length+")"),
    onlyMethod ? el("p", {class:"fine"}, "Add a second sign-in method before removing your only one.") : "",
    el("p",{class:"fine"},"Open the dashboard and confirm sensitive actions. This won’t unlock your notes."),
    el("div", { class: "list" }, ...s.passkeys.map(k=>keyRow(k,false)), addKey),
    el("h2", {}, "Verification codes"),
    el("div", { class: "list" }, totpRow),
    el("h2", {}, "Recovery passkeys ("+s.recovery.length+")"),
    el("p",{class:"fine"}, s.recovery.length
      ? "Use these in Obsidian to restore your vault without another device."
      : "To restore your vault without a paired device, use your recovery kit or add a recovery passkey in Obsidian on desktop (experimental)."),
    ...(s.recovery.length ? [el("div",{class:"list"},...s.recovery.map(k=>keyRow(k,true)))] : []));
}
async function startTotp(s) {
  const t = await api("/v1/admin/totp/start", {});
  const box = $("#totp-setup");
  const input = el("input", { inputmode: "numeric", autocomplete: "one-time-code", maxlength: "6", placeholder: "123456" });
  const error = el("p", { class: "error" });
  box.replaceChildren(
    el("p", { class: "fine" }, "Scan with your authenticator app, then enter the code it shows."),
    el("div", { class: "card qr" }, svg(t.qr)),
    el("p", { class: "fine" }, "Can’t scan? Enter this key: ", el("code", {}, t.secret)),
    input, error,
    el("button", { onclick: async () => { try { await changeSecurity(s,"/v1/admin/totp/confirm",{code:input.value.trim()}); } catch (e) { error.textContent = e.message; } } }, "Turn on"));
  input.focus();
}

async function ownerPage() {
  const root = $("#owner-check"), token = location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
  const error = root.querySelector(".error");
  try {
    const info = await api("/v1/owner/info", {token});
    const controls = el("div");
    root.replaceChildren(el("h1", {}, info.title),
      el("p", {class:"lede"}, "Requested in Obsidian on " + info.label + ". Only confirm if you started this action."),
      controls, error);
    async function confirm(code) {
      const inputs = controls.querySelectorAll("button,input");
      for (const input of inputs) input.disabled = true;
      try {
        const proof = code === undefined ? {response: await usePasskey("/v1/owner/options", {token})} : {code};
        await api("/v1/owner/verify", {token, ...proof});
        root.replaceChildren(el("h1", {}, "Verified"), el("p", {class:"lede"}, "Return to Obsidian on " + info.label + " to finish."));
      } catch (e) {
        error.textContent = e.message;
        for (const input of inputs) input.disabled = false;
      }
    }
    if (info.passkeys && passkeys())
      controls.append(el("button", {type:"button", onclick:()=>confirm()}, "Use sign-in passkey"));
    if (info.totp) {
      const code = el("input", {inputmode:"numeric", autocomplete:"one-time-code", maxlength:"6", required:"", pattern:"[0-9]{6}"});
      controls.append(el("form", {onsubmit:e=>{e.preventDefault(); confirm(code.value); code.value="";}},
        el("label", {}, "Authenticator code", code), el("button", {type:"submit"}, "Verify code")));
    }
    if (!controls.childElementCount) error.textContent = "Use a browser with passkey support over HTTPS.";
  } catch(e) {
    root.querySelector("h1").textContent = "Couldn’t verify";
    error.textContent = e.message;
  }
}

async function approvePage() {
  const root = $("#approve"); if (!root) return;
  const invite = location.hash.slice(1);
  const button = root.querySelector("[data-approve]");
  if (!passkeys()) { button.disabled = true; root.querySelector("[data-error]").textContent = "Passkeys need HTTPS and a compatible browser. Return to Obsidian to try another method."; return; }
  button.addEventListener("click", async () => {
    try {
      button.disabled = true;
      await api("/v1/auth/passkey/verify", { response: await usePasskey("/v1/auth/passkey/options",{purpose:"approve",invite}), purpose: "approve", invite });
      root.replaceChildren(el("h1", {}, "Identity verified"), el("p", { class: "lede" }, "Return to Obsidian to review the invitation."));
    } catch (e) { button.disabled = false; root.querySelector("[data-error]").textContent = e.message; }
  });
}
window.addEventListener("hashchange",()=>{ if(!location.hash) return; if($("#owner-check")) location.reload(); else if($("#app")) load(); });
load();
`;
