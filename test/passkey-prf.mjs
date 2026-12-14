// Feasibility test only. No Cobalt account, server or real recovery material.
// An HTTPS test origin is intercepted by Playwright before any network I/O.
import assert from "node:assert/strict";
import { chromium } from "playwright";
const b = await chromium.launch();
try {
  const ctx = await b.newContext(),
    page = await ctx.newPage();
  await ctx.route("**/*", (r) =>
    r.fulfill({
      status: 200,
      contentType: "text/html",
      body: "<!DOCTYPE html><title>Local passkey capability test</title>",
    }),
  );
  await page.goto("https://cobalt.example.test/");
  const cdp = await ctx.newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      ctap2Version: "ctap2_1",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      hasPrf: true,
      hasHmacSecret: true,
    },
  });
  const result = await page.evaluate(async () => {
    const random = (n) => crypto.getRandomValues(new Uint8Array(n));
    const register = () =>
      navigator.credentials.create({
        publicKey: {
          rp: { name: "Cobalt local test" },
          user: { id: random(16), name: "synthetic", displayName: "Synthetic" },
          challenge: random(32),
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: {
            residentKey: "required",
            userVerification: "required",
          },
          timeout: 6000,
          extensions: { prf: {} },
        },
      });
    const reg = await register();
    if (!reg.getClientExtensionResults().prf?.enabled) return "PRF unavailable";
    const read = async (salt, credential = reg) => {
      const cred = await navigator.credentials.get({
        publicKey: {
          challenge: random(32),
          allowCredentials: [{ type: "public-key", id: credential.rawId }],
          timeout: 6000,
          userVerification: "required",
          extensions: { prf: { eval: { first: salt } } },
        },
      });
      return new Uint8Array(cred.getClientExtensionResults().prf.results.first);
    };
    const salt = random(32),
      initial = await read(salt),
      next = await read(salt),
      other = await read(random(32));
    const replacement = await register(),
      differentKey = await read(salt, replacement);
    const aes = async (bytes) =>
      crypto.subtle.importKey("raw", bytes, "AES-GCM", false, [
        "encrypt",
        "decrypt",
      ]);
    const params = {
      name: "AES-GCM",
      iv: random(12),
      additionalData: new TextEncoder().encode("synthetic test only"),
    };
    const root = random(32),
      blob = await crypto.subtle.encrypt(params, await aes(initial), root);
    const matches = async (bytes) => {
      try {
        const plaintext = new Uint8Array(
          await crypto.subtle.decrypt(params, await aes(bytes), blob),
        );
        return root.every((v, i) => v === plaintext[i]);
      } catch (e) {
        if (e.name === "OperationError") return false;
        throw e;
      }
    };
    return {
      length: initial.length,
      original: await matches(next),
      wrongSalt: await matches(other),
      replacement: await matches(differentKey),
    };
  });
  assert.deepEqual(result, {
    length: 32,
    original: true,
    wrongSalt: false,
    replacement: false,
  });
  console.log(
    "PASS Only the pre-enrolled virtual passkey with the same PRF input reopens the synthetic recovery secret.",
  );
} finally {
  await b.close();
}
