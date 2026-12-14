// Desktop only. The browser must never run server-provided code with PRF access.
// The loopback origin is unique to this vault. A random URL fragment protects
// the one-shot, encrypted response to the plugin, even from another browser tab.
import { createServer } from "node:http";
import { randomBytes, decrypt, sha256Hex } from "../shared/crypto.mjs";
import { credentialOK, passkeyName } from "../shared/recovery.mjs";
import { validId } from "../shared/wire.mjs";
import { productName } from "../shared/product.mjs";

import { b64url as b64 } from "../shared/pairing.mjs";

function page(nonce, options) {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${productName} recovery</title>
<style nonce="${nonce}">body{font:17px/1.6 system-ui;max-width:26rem;margin:12vh auto;padding:1rem;color:#17233e;background:#fafaff}h1{line-height:1.2;font-size:1.75rem}button{background:#224ed8;color:white;border:0;border-radius:9px;font:inherit;padding:.55em 1em}button:enabled{cursor:pointer}button:disabled{opacity:.55;cursor:wait}
label{display:block;margin:1.25rem 0;font-weight:600}input{display:block;box-sizing:border-box;width:100%;margin:.35rem 0;padding:.5em .7em;border:1px solid #8894ac;border-radius:9px;color:inherit;font:inherit;font-weight:400}small{font-weight:400}
input:focus-visible,button:focus-visible{outline:3px solid #224ed8;outline-offset:3px}
@media(hover:hover){button:enabled:hover{background:#193da9}}
button:enabled:active{background:#132e80}</style>
<main><strong>${productName} · On this computer</strong>
<h1>${!options.enroll ? "Unlock your vault" : "Create a recovery passkey"}</h1>
<p id="message" role="status">${!options.enroll ? "Choose the recovery passkey you added in Obsidian. Your sign-in passkey can’t unlock notes." : "Save a new passkey, then use it once to test it. Back in Obsidian, you may need your sign-in passkey or authenticator code to approve the change."}</p>
${options.canName ? '<label>Passkey name (optional)<input id="label" maxlength="40" autocomplete="off" placeholder="Blue YubiKey" aria-describedby="hint"><small id="hint">Vault owners can see this name.</small></label>' : ""}
<button id="go">Continue</button></main>
<script nonce="${nonce}">
const settings=${JSON.stringify(options)};
const secret=location.hash.slice(1);
history.replaceState(null,"","/");
const go=document.querySelector("#go"), statusText=document.querySelector("#message");
const bytes=s=>Uint8Array.from(atob(s.replace(/-/g,"+").replace(/_/g,"/")),c=>c.charCodeAt(0));
const random=n=>crypto.getRandomValues(new Uint8Array(n));
const encode=a=>btoa(String.fromCharCode(...new Uint8Array(a)));
const field=document.querySelector("#label");
go.onclick=async()=>{
 const label=field?.value.trim() || "";
 if(/[\\p{Cc}\\p{Bidi_Control}]/u.test(label)){
   statusText.textContent="Choose a different passkey name.";field.focus();return;
 }
 go.disabled=true;
 if(field)field.disabled=true;
 try{
  const key=await crypto.subtle.importKey("raw",bytes(secret),"AES-GCM",false,["encrypt"]);
  let ids=settings.ids.map(bytes);
  if(settings.enroll){
   const account=label || "Vault "+settings.name;
   const registered=await navigator.credentials.create({publicKey:{
    rp:{name:"${productName} recovery"},user:{id:random(32),name:account,displayName:account},
    challenge:random(32),pubKeyCredParams:[-7,-257].map(alg=>({type:"public-key",alg})),
    authenticatorSelection:{userVerification:"required",residentKey:"required"},timeout:60000,extensions:{prf:{}}
   }});
   if(!registered?.getClientExtensionResults().prf?.enabled)throw Error("unsupported");
   ids=[registered.rawId];
  }
  const c=await navigator.credentials.get({publicKey:{
   challenge:random(32),allowCredentials:ids.map(id=>({type:"public-key",id})),timeout:60000,
   userVerification:"required",extensions:{prf:{eval:{first:bytes(settings.salt)}}}
  }});
  const output=c?.getClientExtensionResults().prf?.results?.first;
  if(output?.byteLength!==32)throw Error("unsupported");
  const iv=random(12);
  let encrypted;
  try {
   if(!(new Uint8Array(c.response.authenticatorData)[32] & 4) ||
      (ids.length && !ids.some(id=>encode(id)===encode(c.rawId))))throw Error("unverified");
   const additionalData=new TextEncoder().encode(JSON.stringify([encode(c.rawId),label]));
   encrypted=await crypto.subtle.encrypt({name:"AES-GCM",iv,additionalData},key,output);
  } finally { new Uint8Array(output).fill(0); }
  const result=await fetch("/complete",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({id:encode(c.rawId),label,iv:encode(iv),box:encode(encrypted)})});
  if(!result.ok)throw Error("expired");
  statusText.textContent=settings.enroll?"Passkey tested. Return to Obsidian to finish adding it to your vault.":"Return to Obsidian to finish. You can close this tab.";
  field?.parentElement.remove();go.remove();
 }catch(e){
   statusText.textContent=e.message==="unsupported"?"This browser or key doesn’t support recovery. Try another passkey provider or use your recovery kit.":"Couldn’t confirm your passkey. Try again in Obsidian or use your text kit.";
   if(field)field.disabled=false;
   go.disabled=false;
 }
};
</script>`;
}

/** @param {{space:string,canName?:boolean,epoch?:number,ids?:string[],discover?:boolean,open:(url:string)=>void,signal:AbortSignal}} options
 * @returns {Promise<{credential:string,secret:Uint8Array,name?:string}>} */
export function localPasskey({
  space,
  epoch = 0,
  ids = [],
  discover = false,
  canName = false,
  open,
  signal,
}) {
  if (
    !validId(space) ||
    !Number.isSafeInteger(epoch) ||
    epoch < 0 ||
    (discover && ids.length) ||
    ids.length > 12 ||
    !ids.every(credentialOK)
  )
    throw Error("Invalid recovery options.");
  const enroll = !discover && !ids.length;
  const host = "cobalt-" + space + ".localhost",
    key = randomBytes(32),
    nonce = b64(randomBytes(16));
  const salt = b64(
    Buffer.from(sha256Hex("cobalt/pq2/prf|", space, "|", String(epoch)), "hex"),
  );
  return new Promise((resolve, reject) => {
    let origin,
      finished = false;
    const listener = createServer(async (req, res) => {
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Referrer-Policy", "no-referrer");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; connect-src 'self'; script-src 'nonce-" +
          nonce +
          "'; style-src 'nonce-" +
          nonce +
          "'",
      );
      const deny = () => {
        res.writeHead(403);
        res.end();
      };
      if (finished || "http://" + req.headers.host !== origin) return deny();
      if (req.method === "GET" && req.url === "/") {
        res.setHeader("Content-Type", "text/html; charset=utf-8");
        return res.end(
          page(nonce, {
            ids,
            enroll,
            canName: enroll && canName,
            salt,
            name: space.slice(0, 8),
          }),
        );
      }
      if (
        req.method !== "POST" ||
        req.url !== "/complete" ||
        req.headers.origin !== origin ||
        req.headers["content-type"] !== "application/json"
      )
        return deny();
      try {
        req.setEncoding("utf8");
        let text = "";
        for await (const chunk of req) {
          text += chunk;
          if (text.length > 2048) return deny();
        }
        const data = JSON.parse(text),
          raw = Buffer.from(data.id, "base64"),
          credential = b64(raw);
        const iv = Buffer.from(data.iv, "base64"),
          box = Buffer.from(data.box, "base64");
        if (
          finished ||
          !credentialOK(credential) ||
          (ids.length && !ids.includes(credential)) ||
          iv.length !== 12 ||
          box.length !== 48
        )
          return deny();
        const name = passkeyName(data.label);
        if (data.label !== "" && (!enroll || !canName || !name)) return deny();
        const aad = Buffer.from(JSON.stringify([data.id, data.label]));
        const secret = decrypt(key, iv, aad, box);
        res.writeHead(204, { Connection: "close" });
        res.end();
        finish({ credential, secret, name });
      } catch {
        deny();
      }
    });
    const cancel = () => finish();
    const timer = setTimeout(cancel, 150000);
    function finish(result) {
      if (finished) return;
      finished = true;
      key.fill(0);
      clearTimeout(timer);
      signal?.removeEventListener("abort", cancel);
      listener.close();
      listener.closeIdleConnections();
      if (result) resolve(result);
      else
        reject(
          Error(
            "Passkey setup closed or timed out. Try again or use your text kit.",
          ),
        );
    }
    if (signal?.aborted) return cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    listener.on("error", cancel);
    listener.listen(0, "127.0.0.1", () => {
      if (finished) return listener.close();
      origin = "http://" + host + ":" + listener.address().port;
      try {
        open(origin + "/#" + b64(key));
      } catch {
        cancel();
      }
    });
  });
}
