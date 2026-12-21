// Run with node --test test/snapshot-dashboard.browser.mjs after installing Chromium.
// Every browser request stays within this process and the local test fixture.
import { defer } from "./cleanup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { fresh, post } from "./dashboard-fixture.mjs";
import { totpCode } from "../server/core/factors.mjs";
import { recoveryKey } from "../shared/pairing.mjs";
import { recover } from "../shared/join.mjs";
import { chromium } from "playwright";
import { requestChannel } from "../shared/current-socket.mjs";
test("dashboard with a virtual platform authenticator on desktop and phone", async (t) => {
  const { origin, c, ch } = await fresh(t);
  const site = "https://vault.example.test";
  const socket = await requestChannel(
    new WebSocket(c.relay + "/current"),
    c,
    "paired-connect",
    () => {},
    () => {},
  );
  defer(t, () => socket.close());
  const browser = await chromium.launch({ headless: true });
  defer(t, () => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  page.setDefaultTimeout(5000);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
      automaticPresenceSimulation: true,
    },
  });
  page.on("pageerror", (e) => console.log("pageerror", e.message));
  page.on("dialog", (d) =>
    d.accept(
      d.defaultValue() === "Simulated phone" ? "Phone 2" : "Simulated phone",
    ),
  );
  await page.route("**/*", async (route) => {
    const req = route.request(),
      u = new URL(req.url());
    if (u.origin !== site) return route.abort();
    const headers = await req.allHeaders();
    const r = await fetch(origin + u.pathname + u.search, {
      method: req.method(),
      headers: {
        "content-type": headers["content-type"] || "",
        origin: headers.origin || "",
        "x-cobalt-sync": headers["x-cobalt-sync"] || "",
      },
      body: req.postData() ?? undefined,
    });
    if (!r.ok) console.log("error", r.status, u.pathname);
    await route.fulfill({
      status: r.status,
      headers: Object.fromEntries(r.headers),
      body: await r.text(),
    });
  });
  const btn = (name) => page.getByRole("button", { name, exact: true });
  const title = async (text) => {
    try {
      await page.getByRole("heading", { name: text, exact: true }).waitFor();
    } catch (e) {
      console.log(
        "header",
        await page.locator("h1").textContent(),
        await page.locator("#error").textContent(),
      );
      throw e;
    }
  };
  async function enter(link) {
    if (!link)
      ({ link } = await socket.request({
        devices: "authorize",
        purpose: "dashboard",
        origin: site,
      }));
    await page.goto(site + "/dashboard#" + link);
    await page.waitForFunction(() => !location.hash);
  }
  await enter();
  await title("Your vault");
  assert(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= innerWidth,
    ),
  );
  await btn("Add passkey").click();
  await title("Changes saved");
  await enter();
  await btn("Use passkey").click();
  await title("Your vault");
  await btn("Rename").click();
  await title("Changes saved");
  await page.setViewportSize({ width: 920, height: 740 });
  await enter();
  await btn("Use passkey").click();
  await title("Your vault");
  await btn("Set up authenticator").click();
  await title("Set up an authenticator");
  assert(
    await page.evaluate(async () => {
      const img = document.querySelector("img");
      await img.decode();
      return img.naturalWidth > 0;
    }),
  );
  const s = await page.locator("code").textContent();
  await page
    .locator("input")
    .fill(totpCode(s, Math.floor(Date.now() / 30000) - 1));
  await btn("Verify code").click();
  await title("Changes saved");
  await enter();
  await page.locator("input").fill(totpCode(s, Math.floor(Date.now() / 30000)));
  await btn("Verify code").click();
  await title("Your vault");
  await btn("Refresh").click();
  await btn("Sign out").click();
  await title("Session ended");
  const extra = await recover({
    server: origin,
    key: recoveryKey(c.ownerRoot),
    name: "Restore",
    http: async (path, q) => {
      if (path !== "/v1/recover") return post(origin, path, q);
      const r = await post(origin, path, { ...q, origin: site });
      assert.equal(r.status, 202);
      await enter(r.json.pending.link);
      await title("Restore with a recovery kit");
      await btn("Use passkey").click();
      await title("Verified");
      const data = { ...q, origin: site, wait: r.json.pending.wait };
      const result = await post(origin, path, data);
      assert.equal(result.status, 200);
      assert.equal((await post(origin, path, data)).status, 403);
      return result;
    },
  });
  assert(extra.recovered);
  const ticket = await socket.request({
    devices: "authorize",
    purpose: "pair",
    origin: site,
  });
  await enter(ticket.link);
  await title("Add a device");
  await btn("Use passkey").click();
  await title("Verified");
  assert(
    (await socket.request({ devices: "authorized", wait: ticket.wait }))
      .approved,
  );
  assert.equal((await ch.list()).members.length, 2);
  await enter();
  await btn("Use passkey").click();
  await title("Your vault");
  await page
    .locator(".row")
    .filter({ hasText: "Restore" })
    .getByRole("button", { name: "Remove" })
    .click();
  await title("Changes saved");
  assert.equal((await ch.list()).members.length, 1);
});
