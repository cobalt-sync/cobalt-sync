import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { fixture, env } from "./setup-proxy.mjs";
import { join } from "../shared/join.mjs";
import { parseLink } from "../shared/pairing.mjs";

async function setupBrowser(t, usePasskey) {
  const { send, restart } = await fixture(t);
  const browser = await chromium.launch();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(8000);
  if (usePasskey) {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        ctap2Version: "ctap2_1",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
      },
    });
  } else {
    await page.addInitScript(() => {
      delete window.PublicKeyCredential;
    });
  }
  let registration;
  await page.route(env.PUBLIC_URL + "/**", async (route) => {
    const req = route.request(),
      body = req.postDataJSON();
    if (body?.enroll && body.response) registration = body;
    const cookie = await req.headerValue("cookie");
    const { status, headers, text } = await send(
      new URL(req.url()).pathname + new URL(req.url()).search,
      body ?? undefined,
      {
        cookie: cookie || "",
        ...(req.method() === "POST"
          ? {
              origin: req.headers().origin,
              "x-cobalt-sync": req.headers()["x-cobalt-sync"],
            }
          : {}),
      },
    );
    await route.fulfill({ status, headers, body: text });
  });
  await page.goto(env.PUBLIC_URL);
  const click = (name) =>
    page.getByRole("button", { name, exact: true }).click();
  const link = async () => {
    const a = page.getByRole("link", { name: "Open in Obsidian" });
    await a.waitFor();
    return a.getAttribute("href");
  };
  return { send, restart, click, link, page, registration: () => registration };
}

test("owner can skip the passkey in a browser without WebAuthn, renew and claim", async (t) => {
  const { send, page, click, link } = await setupBrowser(t, false);
  await click("Set up Cobalt Sync");
  assert.ok(await page.locator("#proceed").isDisabled());
  await click("Continue without a passkey");
  await link();
  await page.clock.setFixedTime(new Date(Date.now() + 310000));
  await page.getByText("The code expired.", { exact: false }).waitFor();
  await page.clock.setFixedTime(new Date());
  await click("Continue without a passkey");
  await join(await link(), { name: "Alex", label: "Laptop", http: send });
  await page.getByText("Your first device is connected").waitFor();
  await page.getByText("To open the dashboard", { exact: false }).waitFor();
  assert.equal((await send("/v1/auth")).json.passkeys, false);
});

test("Tailscale first run, passkey renewal after restart and one-time Obsidian claim", async (t) => {
  const { send, restart, click, link, page, registration } = await setupBrowser(
    t,
    true,
  );
  await page.screenshot({ path: ".lab/guided-welcome.png" });
  await click("Set up Cobalt Sync");
  await page.screenshot({ path: ".lab/guided-choice.png" });
  const skipped = await send("/v1/setup/without-passkey", {});
  await click("Create sign-in passkey");
  const old = await link();
  await assert.rejects(
    join(skipped.json.link, { name: "Test", label: "Old", http: send }),
    /new link/,
  );
  assert.equal((await send("/v1/setup/without-passkey", {})).status, 409);
  await page.screenshot({
    path: ".lab/guided-connect.png",
    mask: [page.locator(".qr")],
  });
  await page.clock.setFixedTime(new Date(Date.now() + 310000));
  await page.getByText("The code expired.", { exact: false }).waitFor();
  assert.equal(await page.locator("#pair a").count(), 0);
  await page.clock.setFixedTime(new Date());
  assert.equal((await send("/v1/setup/finish", registration())).status, 409);
  await restart();
  await page.reload();
  assert.ok(await page.locator("#skip").isHidden());
  assert.equal((await send("/v1/setup/without-passkey", {})).status, 409);
  await click("Get a new code");
  const fresh = await link();
  assert.ok(fresh !== old);
  const claim = (url, http = send) =>
    join(url, { name: "Test", label: "Test phone", http });
  await assert.rejects(claim(old), /new link/);
  await assert.rejects(
    claim(fresh, (p, b) =>
      send(p, b, { "tailscale-user-login": "other@example.test" }),
    ),
    /Tailscale/,
  );
  await claim(fresh);
  await assert.rejects(claim(fresh), /already set up/);
  await page.getByText("Your first device is connected").waitFor();
  assert.equal(
    (await send("/v1/setup/options", { enroll: false })).status,
    409,
  );
  assert.equal((await send("/v1/admin")).status, 401);
  await page.reload();
  assert.doesNotMatch(await page.locator("body").innerText(), /docker exec/i);
  await click("Sign in with a passkey");
  await page.getByText("Test phone", { exact: false }).first().waitFor();
  await page.getByText("Owner passkey", { exact: true }).waitFor();
  await page.getByText("Used to sign in").waitFor();
  await page.getByRole("heading", { name: "Sign-in passkeys (1)" }).waitFor();
  await page.getByRole("heading", { name: "Recovery passkeys (0)" }).waitFor();
  page.once("dialog", (d) => d.accept("Blue YubiKey"));
  await click("Rename");
  await page.getByText("Blue YubiKey").waitFor();
  await page.screenshot({ path: ".lab/keys-phone.png", fullPage: true });
  page.once("dialog", (d) => d.accept());
  await click("Remove");
  await page.waitForSelector("#app .row", { state: "detached" });
  assert.equal((await send("/v1/auth")).json.passkeys, false);
  assert.equal(
    await page.evaluate(async () => (await fetch("/v1/admin")).status),
    401,
  );
});

test("connect by address with a sign-in key gives only a short-lived request", async (t) => {
  const { send, click, link, page } = await setupBrowser(t, true);
  const entry = env.PUBLIC_URL + "/dashboard?connect";
  await page.goto(entry);
  await click("Set up Cobalt Sync");
  await click("Create sign-in passkey");
  await join(await link(), { name: "Alex", label: "Laptop", http: send });
  await page.goto(entry);
  const wait = page.waitForRequest((r) =>
    r.url().endsWith("/v1/auth/passkey/verify"),
  );
  await click("Use sign-in passkey");
  const request = (await wait).postDataJSON();
  assert.equal(request.purpose, "connect");
  const parsed = parseLink(await link());
  assert.equal(parsed.kind, "restore");
  assert.equal(parsed.server, env.PUBLIC_URL);
  assert(parsed.until <= Date.now() + 300000 && parsed.until > Date.now());
  const state = await send("/v1/vault", { ticket: parsed.ticket });
  assert.deepEqual(state.json.approvers, ["Laptop"]);
  assert.equal((await page.context().cookies()).length, 0);
  assert.equal((await send("/v1/admin")).status, 401);
  assert.equal((await send("/v1/auth/passkey/verify", request)).status, 400);
  assert.equal(
    (
      await send("/v1/auth/passkey/verify", {
        ...request,
        purpose: "signin",
      })
    ).status,
    400,
  );
  await page.clock.setFixedTime(new Date(Date.now() + 310000));
  await page
    .getByRole("link", { name: "Open in Obsidian" })
    .evaluate((el) => el.click());
  await page.getByText("Link expired").waitFor();
  assert.equal(await page.locator('a[href^="obsidian:"]').count(), 0);
});

test("server address gives a usable fallback without a sign-in passkey", async (t) => {
  const { click, link, page, send } = await setupBrowser(t, false);
  await click("Set up Cobalt Sync");
  await click("Continue without a passkey");
  await join(await link(), { name: "Alex", label: "Tablet", http: send });
  await page.goto(env.PUBLIC_URL + "/dashboard?connect");
  await page.getByText(/On a connected device/).waitFor();
  assert.equal(await page.locator("button").count(), 0);
  assert.equal(await page.locator("input").count(), 0);
});
