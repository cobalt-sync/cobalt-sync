import { productName } from "../../shared/product.mjs";
export const security = {
  "content-security-policy":
    "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
  "cache-control": "no-store",
};

export function layout(title, body) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title} · ${productName}</title>
<link rel="stylesheet" href="/app.css?v=4">
<script src="/app.js?v=6" defer></script>
</head><body><main>
<header><svg class="mark" aria-hidden="true" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80" fill="none"><path fill="#2047D7" d="M10 55.3333V29C10 -5 70 -5 70 29V32.6667L47 48V28A7 7 0 0 0 33 28V40Z"/><path fill="#4084FF" d="M10 63.7463 40 43.7463 40 61.0796 70 41.0796 70 47C70 63 57 76 40 76 25 76 16 72 10 63.7463Z"/></svg>${productName}</header>
${body}
</main></body></html>`;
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
code{font:13px ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--line);padding:2px 6px;border-radius:5px;overflow-wrap:anywhere}
.card{background:var(--card);border:1px solid var(--line);border-radius:14px;padding:20px}
.qr{width:min(260px,100%);background:white;padding:14px;margin:8px 0 20px}
label{display:block;font-weight:600;margin-bottom:8px}
input{width:100%;font:18px ui-monospace,Menlo,monospace;letter-spacing:.08em;padding:12px 14px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--fg)}
button{display:inline-block;font:inherit;font-weight:600;border:0;border-radius:10px;padding:10px 16px;background:var(--primary);color:#fff;cursor:pointer;text-decoration:none;margin-top:14px}
button.quiet{background:transparent;color:var(--bad);border:1px solid var(--line);padding:6px 12px;margin:0;font-size:14px}
.actions{display:flex;gap:10px;flex-wrap:wrap}.actions button{background:var(--card);color:var(--fg);border:1px solid var(--line)}
.error{color:var(--bad);margin:10px 0 0}
.list{background:var(--card);border:1px solid var(--line);border-radius:14px;overflow:hidden}
.row{display:flex;align-items:center;gap:12px;padding:14px 16px;border-top:1px solid var(--line)}.row:first-child{border-top:0}
.row .who,h1{overflow-wrap:anywhere}.row .who{flex:1;min-width:0}.row .sub{color:var(--muted);font-size:14px}
.verify{max-width:390px;margin-top:18px}
button:disabled{opacity:.58;cursor:wait}
button:focus-visible{outline:3px solid var(--accent);outline-offset:3px}
@media(hover:hover){
  button:enabled:hover{filter:brightness(.88)}
  :is(button.secondary,button.quiet,.actions button):enabled:hover{background:color-mix(in srgb,var(--fg) 9%,var(--card));border-color:var(--muted);filter:none}
}
@media(max-width:480px){.row{flex-wrap:wrap}.row .who{flex-basis:70%}.row>button{width:100%;margin:0;min-height:44px}.row .key-actions{width:100%}.row .key-actions button{flex:1;min-height:44px}main{padding:20px 16px}header{margin-bottom:28px}}
.key-actions{display:flex;gap:10px;align-items:center}.row .key-actions button{margin:0;padding:8px 12px;font-size:14px}.key-actions .quiet{background:var(--card)}
button.secondary{background:var(--card);color:var(--fg);border:1px solid var(--line)}
`;

export const webauthn = `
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
async function usePasskey(path) {
  const o = await api(path);
  o.challenge = dec(o.challenge);
  o.allowCredentials = (o.allowCredentials || []).map((c) => ({ ...c, id: dec(c.id) }));
  const c = await navigator.credentials.get({ publicKey: o });
  return { id: c.id, rawId: enc(c.rawId), type: c.type, clientExtensionResults: {}, authenticatorAttachment: c.authenticatorAttachment,
    response: { clientDataJSON: enc(c.response.clientDataJSON), authenticatorData: enc(c.response.authenticatorData), signature: enc(c.response.signature), userHandle: c.response.userHandle ? enc(c.response.userHandle) : undefined } };
}
`;
