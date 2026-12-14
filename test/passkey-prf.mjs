// Run the same localhost helper and envelope code as the desktop plugin.
// All credentials, hosts and vault details in this test are synthetic.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { localPasskey } from "../plugin/local-passkey.mjs";
import { id } from "../shared/wire.mjs";
import { recoveryKey } from "../shared/pairing.mjs";
import { randomBytes } from "../shared/crypto.mjs";
import { passkeyLookup, protectRoot, unlockRoot } from "../shared/recovery.mjs";

const browser = await chromium.launch();
const vault = {
  space: id(),
  server: "https://example.test",
  epoch: 2,
  ownerRoot: randomBytes(32).toString("base64"),
};
try {
  for (const transport of ["internal", "usb"]) {
    const context = await browser.newContext();
    const page = await context.newPage();
    page.setDefaultTimeout(10000);
    const cdp = await context.newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    async function authenticator(prf) {
      return cdp.send("WebAuthn.addVirtualAuthenticator", {
        options: {
          protocol: "ctap2",
          ctap2Version: "ctap2_1",
          transport,
          hasResidentKey: true,
          hasUserVerification: true,
          isUserVerified: true,
          hasPrf: prf,
          hasHmacSecret: prf,
        },
      });
    }

    async function run(options, unsupported = false) {
      const controller = new AbortController();
      const { promise: url, resolve: open } = Promise.withResolvers();
      const response = localPasskey({
        space: vault.space,
        epoch: vault.epoch,
        ...options,
        open,
        signal: controller.signal,
      });
      const result = response.catch(() => null);
      try {
        await page.goto(await Promise.race([url, response]));
        assert.equal(
          new URL(page.url()).hostname,
          "cobalt-" + vault.space + ".localhost",
        );
        assert.equal(new URL(page.url()).hash, "");
        const field = page.getByLabel("Passkey name");
        if (options.canName) await field.fill("  Clé bleue  ");
        else assert.equal(await field.count(), 0);
        await page.getByRole("button", { name: "Continue" }).click();
        if (unsupported) {
          await page.getByText(/doesn’t support recovery/).waitFor();
          controller.abort();
          await assert.rejects(response, /closed or timed out/);
          return;
        }
        await page.getByText(/Return to Obsidian/).waitFor();
        return await response;
      } finally {
        controller.abort();
        await result;
      }
    }

    const first = await authenticator(true);
    const enrolled = await run({ canName: true });
    assert.equal(enrolled.name, "Clé bleue");
    const record = protectRoot(vault, enrolled.credential, enrolled.secret);
    const lookup = passkeyLookup(vault, enrolled.credential, enrolled.secret);
    enrolled.secret.fill(0);
    for (const options of [{ discover: true }, { ids: [record.credential] }]) {
      const restored = await run(options);
      assert.equal(restored.credential, record.credential);
      assert.equal(
        passkeyLookup(vault, restored.credential, restored.secret),
        lookup,
      );
      assert.equal(
        unlockRoot(vault, record, restored.secret),
        recoveryKey(vault.ownerRoot),
      );
      restored.secret.fill(0);
    }
    const changed = await run({ discover: true, epoch: vault.epoch + 1 });
    assert.throws(() => unlockRoot(vault, record, changed.secret));
    changed.secret.fill(0);
    await cdp.send("WebAuthn.removeVirtualAuthenticator", first);
    const second = await authenticator(true);
    const replacement = await run({});
    assert.equal(replacement.name, undefined);
    assert.notEqual(replacement.credential, record.credential);
    assert.throws(() => unlockRoot(vault, record, replacement.secret));
    replacement.secret.fill(0);
    await cdp.send("WebAuthn.removeVirtualAuthenticator", second);
    await authenticator(false);
    await run({}, true);
    await context.close();
    console.log(
      "PASS virtual " +
        transport +
        " recovery, discovery, link, changed input, replacement, unsupported PRF and cancellation",
    );
  }
} finally {
  await browser.close();
}
