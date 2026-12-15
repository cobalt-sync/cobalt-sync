// First run, the way a new user does it, in real Obsidian and a real browser:
//   an empty server prints a setup link → a fresh vault connects through
//   settings → the recovery kit appears → the dashboard opens from Obsidian →
//   a passkey (Chromium's virtual authenticator) and an authenticator app are
//   added → a phone displays the code and the owner verifies → both sync →
//   passkey sign-in and passkey approval work → a third device restores with
//   the recovery key → a removed device stops.
// Synthetic vaults only; no lab keys are used.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import {
  mkdirSync,
  writeFileSync,
  truncateSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  existsSync,
  lstatSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";
import { launch } from "../scripts/desktop.mjs";
import { setup } from "../scripts/fixtures.mjs";
import { totpCode } from "../server/core/factors.mjs";

const lab = setup(3);
console.log("Synthetic lab", lab.dir);
const evidence = resolve("evidence");
mkdirSync(evidence, { recursive: true });
const data = mkdtempSync(join(tmpdir(), "cobalt-sync-setup-"));
const apps = [];
let proc, browser;
async function stopServer() {
  if (proc && proc.exitCode === null && !proc.killed) {
    const closed = new Promise((resolve) => proc.once("exit", resolve));
    proc.kill();
    await closed;
  }
}

async function until(reason, fn, ms = 20000) {
  let last;
  for (let t = Date.now(); Date.now() - t < ms;) {
    try {
      if ((last = await fn())) {
        console.log("PASS", reason);
        return last;
      }
    } catch (e) {
      last = e.message;
    }
    await delay(200);
  }
  throw Error("Timeout: " + reason + " · " + JSON.stringify(last));
}
const freePort = () =>
  new Promise((done) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const { port } = s.address();
      s.close(() => done(port));
    });
  });
const plugin = (p, fn, arg) =>
  p.evaluate(
    ([fn, arg]) =>
      new Function("t", "arg", "return (" + fn + ")(t, arg)")(
        app.plugins.plugins["cobalt-sync"],
        arg,
      ),
    [fn.toString(), arg],
  );
const label = (p) => plugin(p, (t) => t?.channel && t.label);
// Recent Obsidian opens Settings in its own window, and modals opened from
// there appear in that window: find the page that shows a selector.
const find = (p, selector) =>
  until("found " + selector, async () => {
    for (const page of p.context().pages())
      if (
        await page
          .locator(selector)
          .count()
          .catch(() => 0)
      )
        return page;
  });
async function openSettings(p) {
  await plugin(p, (t) => t.openSettings());
  return find(p, ".cobalt-sync-settings");
}
// Authenticator codes work once per 30 s step: wait for a fresh one.
let usedStep = 0;
async function freshCode(secret) {
  while (Math.floor(Date.now() / 30_000) <= usedStep) await delay(500);
  usedStep = Math.floor(Date.now() / 30_000);
  return totpCode(secret, usedStep);
}
function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    const info = lstatSync(path); // Chromium leaves dangling Singleton* links
    if (info.isSymbolicLink()) return [];
    return info.isDirectory() ? walk(path) : [path];
  });
}

try {
  // 1. A brand-new server prints its setup link and QR code.
  const port = await freePort();
  // "localhost" so browsers allow passkeys over plain http in this test.
  const base = "http://localhost:" + port;
  let log = "";
  proc = spawn(process.execPath, ["server/main.mjs"], {
    env: {
      ...process.env,
      DATA_DIR: data,
      PORT: String(port),
      PUBLIC_URL: base,
      BACKUP_HOURS: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stdout.on("data", (d) => (log += d));
  proc.stderr.on("data", (d) => (log += d));
  const link = await until("server log shows a setup link and QR code", () => {
    const found = /obsidian:\/\/cobalt-sync\?\S+/.exec(log)?.[0];
    return found && log.includes("▀") && found;
  });
  const code = /Setup code: (\S+)/.exec(log)[1];

  // The browser path shows the same link as a QR, without using the code.
  browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 760, height: 1000 },
  });
  const web = await context.newPage();
  web.on("dialog", (d) =>
    d.accept(d.type() === "prompt" ? "Windows Hello" : undefined),
  );
  await web.goto(base);
  await web.fill("#code", code);
  await web.click("button[type=submit]");
  await web.waitForSelector(".qr svg");
  await web.screenshot({
    path: join(evidence, "setup-page.png"),
    mask: [web.locator(".qr svg")],
    maskColor: "#d9dde5",
    fullPage: true,
  });
  console.log("PASS setup page shows the QR code for a valid code");

  // 2. A fresh desktop Obsidian with Cobalt Sync installed but not connected.
  const desktopRecovery = process.argv.includes("--desktop-recovery");
  const [deskClient, phoneClient, restoreClient] = lab.prepare(port, {
    // Always exercise the universal bundle on the emulated phone.
    desktopRecovery: desktopRecovery ? [0, 2] : [],
  });
  // Join with matching, different, device-only and server-only notes.
  for (const client of [deskClient, phoneClient]) {
    writeFileSync(join(client.root, "Packing list.md"), "Water and snacks");
    writeFileSync(join(client.root, "Hotel.md"), "Room 5");
    writeFileSync(join(client.root, "Old tickets.md"), "Cancelled");
    writeFileSync(
      join(client.root, "Trip.md"),
      client === deskClient ? "By train" : "By car",
    );
  }
  writeFileSync(join(phoneClient.root, "Tickets.md"), "Two seats");
  for (const client of [phoneClient, restoreClient])
    renameSync(
      join(client.root, "Field notes.md"),
      join(client.home, "fixture.md"),
    );
  // Neither the launcher environment nor a stray test file may enroll a release build.
  writeFileSync(
    join(deskClient.root, ".obsidian/plugins/cobalt-sync/device.json"),
    "{}",
    { flag: "wx" },
  );
  const desk = await launch(deskClient, true);
  apps.push(desk);
  const a = desk.page;
  await until("unconnected vault shows Connect in the status bar", () =>
    a.evaluate(() =>
      document
        .querySelector(".status-bar")
        ?.textContent?.includes("Cobalt Sync · Connect"),
    ),
  );
  const settings = await openSettings(a);
  async function byAddress(view, desktop) {
    await view.getByRole("button", { name: "Enter address or link" }).click();
    const address = view.getByLabel("Server address or link");
    await address.fill("not a server");
    const next = view.getByRole("button", { name: "Continue", exact: true });
    await next.click();
    await view.locator(".cobalt-sync-start [role=alert]").waitFor();
    await address.fill(base + "/dashboard");
    await next.click();
    const panel = view.locator(".cobalt-sync-start");
    const webLink = panel.getByRole("link", { name: "Open server in browser" });
    assert.equal(
      await webLink.getAttribute("href"),
      base + "/dashboard?connect",
    );
    const useKey = panel.getByRole("button", { name: "Use recovery passkey" });
    assert.equal(await useKey.count(), desktop ? 1 : 0);
    return useKey;
  }
  await byAddress(settings, desktopRecovery);
  await settings.locator(".cobalt-sync-start").getByText("Back").click();
  await settings.locator(".cobalt-sync-start").getByText("Back").click();
  // Desktop uses the default webcam, without a phone lens preference.
  await settings.evaluate(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      value: async (opts) => {
        if (opts.audio !== false || opts.video !== true)
          throw Error("Unexpected desktop constraints");
        throw new DOMException("No webcam", "NotFoundError");
      },
    });
  });
  await settings.getByRole("button", { name: "Scan QR code" }).click();
  await settings
    .getByText("No camera found.", { exact: false })
    .waitFor({ timeout: 4000 });
  await settings.evaluate(() => {
    delete navigator.mediaDevices.getUserMedia;
  });
  await settings
    .getByRole("button", { name: "Paste link", exact: true })
    .click();
  await settings.locator(".cobalt-sync-settings input[type=text]").fill(link);
  await settings.locator(".cobalt-sync-settings button.mod-cta").click();
  const modal = (await find(a, ".modal.cobalt-sync-connect")).locator(
    ".modal.cobalt-sync-connect",
  );
  await modal.locator("input[placeholder='Your name']").fill("Maya Chen");
  await modal.screenshot({ path: join(evidence, "connect-setup.png") });
  await modal.locator("button.mod-cta").click();
  await until(
    "desktop set up the server and is syncing",
    async () => (await label(a)) === "Up to date",
  );

  // 3. The recovery kit appears right after setup.
  const kit = a.locator(".modal.cobalt-sync-kit");
  await kit.waitFor();
  assert.match(await kit.textContent(), /Cobalt Sync recovery kit/);
  const recoveryKey = (
    await kit.locator(".cobalt-sync-kit-key").textContent()
  ).trim();
  assert.match(recoveryKey, /^[0-9A-Z]{4}(-[0-9A-Z]{1,4}){13}$/);
  await kit.screenshot({
    mask: [kit.locator(".cobalt-sync-kit-key")],
    maskColor: "#d9dde5",
    path: join(evidence, "recovery-kit.png"),
  });
  await kit.locator("button.mod-cta").click();
  console.log("PASS recovery kit shown after setup");

  // 4. Dashboard from Obsidian; add a passkey and an authenticator app.
  const cdp = await context.newCDPSession(web);
  await cdp.send("WebAuthn.enable");
  await cdp.send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2",
      ctap2Version: "ctap2_1",
      hasPrf: true,
      hasHmacSecret: true,
      transport: "internal",
      hasResidentKey: true,
      hasUserVerification: true,
      isUserVerified: true,
    },
  });
  const signIn = async () =>
    (await plugin(a, (t) => t.channel.request({ type: "dashboard" }))).token;
  const dashboardSettings = await openSettings(a);
  // Capture external navigation in the Settings window, never launch a real browser.
  await dashboardSettings.evaluate(() => {
    const original = window.open;
    window.open = (url) => {
      window.open = original;
      window.testDashboard = String(url);
      return null;
    };
  });
  await dashboardSettings
    .getByRole("button", { name: "Open dashboard", exact: true })
    .click();
  const desktopLink = await until(
    "desktop dashboard button opens a sign-in link",
    () => dashboardSettings.evaluate(() => window.testDashboard),
  );
  assert(desktopLink.startsWith(base + "/dashboard#"));
  await plugin(a, (t) => t.app.setting.close());
  await web.goto(desktopLink);
  await web.getByRole("heading", { name: "Set up sign-in" }).waitFor();
  assert.equal(await web.getByText("Add sign-in passkey").count(), 0);
  const operator = execFileSync(process.execPath, ["server/cli.mjs", "login"], {
    env: {
      ...process.env,
      DATA_DIR: data,
      PUBLIC_URL: base,
      PORT: String(port),
    },
    encoding: "utf8",
  });
  await web.goto("about:blank");
  await web.goto(operator.match(/http:\/\/localhost:\d+\/dashboard#\S+/)[0]);
  await web
    .getByRole("button", { name: "Add sign-in passkey", exact: true })
    .click();
  await web.getByText("Windows Hello", { exact: true }).waitFor();
  console.log("PASS passkey added with WebAuthn");
  await web.getByRole("button", { name: "Set up" }).click();
  const totpSecret = (
    await web.locator("#totp-setup code").textContent()
  ).trim();
  await web.locator("#totp-setup input").fill(await freshCode(totpSecret));
  await web.getByRole("button", { name: "Turn on" }).click();
  // Fail promptly when the authenticator form rejects confirmation. Never log form contents.
  await web.waitForSelector(".ok, #totp-setup .error:not(:empty)");
  if (!(await web.locator(".ok").isVisible()))
    throw Error("Authenticator setup rejected after passkey enrollment");
  await web.screenshot({
    path: join(evidence, "dashboard-security.png"),
    fullPage: true,
  });
  console.log("PASS authenticator app turned on");

  // Signing in from Obsidian now asks for a code; a passkey signs in alone.
  await web.getByRole("button", { name: "Sign out" }).click();
  await web.getByRole("button", { name: "Sign in with a passkey" }).waitFor();
  await web.goto(base + "/dashboard#" + (await signIn()));
  await web.waitForSelector("#otp");
  await web.screenshot({ path: join(evidence, "dashboard-step-up.png") });
  await web.fill("#otp", await freshCode(totpSecret));
  await web.click("[data-code-form] button[type=submit]");
  await web.waitForSelector(".stats");
  console.log(
    "PASS dashboard link from Obsidian needs a code once security is on",
  );
  await web.getByRole("button", { name: "Sign out" }).click();
  await web.getByRole("button", { name: "Sign in with a passkey" }).click();
  await web.waitForSelector(".stats");
  console.log("PASS passkey signs in to the dashboard");

  async function verifyOwner(title, keyName) {
    const dialog = await find(a, ".modal.cobalt-sync-verify-owner");
    if (keyName) {
      const prompt = dialog.locator(".cobalt-sync-verify-owner");
      await prompt.getByText("Approve recovery passkey").waitFor();
      assert((await prompt.innerText()).includes(keyName));
      assert((await prompt.innerText()).includes("existing sign-in passkey"));
    }
    const link = dialog.locator(".cobalt-sync-verify-owner a");
    const url = await link.getAttribute("href");
    assert(url.startsWith(base + "/verify#"));
    await link.evaluate((el) => {
      el.addEventListener("click", (e) => e.preventDefault(), { once: true });
      el.click();
    });
    await web.goto(url);
    await web
      .getByRole("heading", { name: title, exact: true })
      .waitFor({ timeout: 5000 });
    assert(!web.url().includes("#"));
    assert.equal(await a.locator(".cobalt-sync-kit-key").count(), 0);
    await web.getByRole("button", { name: "Use sign-in passkey" }).click();
    await web
      .getByRole("heading", { name: "Verified", exact: true })
      .waitFor({ timeout: 7000 });
    await dialog.bringToFront();
    await link.waitFor({ state: "detached", timeout: 8000 });
    console.log("PASS fresh owner verification for " + title);
  }
  const ownerSettings = await openSettings(a);
  await ownerSettings
    .locator(".cobalt-sync-settings .setting-item")
    .filter({ hasText: "Recovery kit" })
    .getByRole("button", { name: "View", exact: true })
    .click();
  await verifyOwner("View recovery kit");
  const unlocked = await find(a, ".cobalt-sync-kit-key");
  await unlocked.evaluate(() => window.dispatchEvent(new Event("blur")));
  await unlocked
    .locator(".cobalt-sync-kit")
    .waitFor({ state: "hidden", timeout: 5000 });
  await plugin(a, (t) => t.app.setting.close());
  console.log("PASS kit closes on blur");

  // The phone still holds the earlier room number and a cancelled ticket.
  await plugin(a, async (t) => {
    const v = t.app.vault;
    await v.modify(v.getFileByPath("Hotel.md"), "Room 8");
    await v.delete(v.getFileByPath("Old tickets.md"));
  });
  await until("owner sees the missing note", () =>
    plugin(a, (t) => t.files.missing.has("Old tickets.md")),
  );
  await plugin(a, (t) =>
    t.files.confirmDelete(
      "Old tickets.md",
      t.files.disk.get("Old tickets.md").body,
    ),
  );
  await until(
    "owner synced the update and deletion",
    async () => (await label(a)) === "Up to date",
  );

  // 5. Device links require a fresh recipient and a matching signed approval.
  await plugin(a, (t) => t.openInvite("device"));
  await until("invite QR code is ready", () =>
    plugin(
      a,
      (t) => document.querySelector(".cobalt-sync-qr svg") && t.inviting?.link,
    ),
  );
  await a.locator(".modal.cobalt-sync-invite").screenshot({
    mask: [a.locator(".cobalt-sync-qr svg")],
    maskColor: "#d9dde5",
    path: join(evidence, "invite-qr.png"),
  });
  const phoneApp = await launch(phoneClient, true, {
    emptyVault: true,
    phone: { width: 393, height: 852 },
    env: { COBALT_SYNC_FIXTURE: "" },
  });
  apps.push(phoneApp);
  const b = phoneApp.page;
  await plugin(b, async (t) => {
    const app = t.app;
    await app.workspace
      .getLeaf(false)
      .openFile(app.vault.getFileByPath("Trip.md"));
  });
  // Exercise both mobile entry points with the actual QR shown to the owner.
  // No hardware access and no invite images written to disk.
  const qr = await a.locator(".cobalt-sync-qr").screenshot();
  const phoneSettings = await openSettings(b);
  const start = phoneSettings.locator(".cobalt-sync-start");
  await byAddress(phoneSettings, false);
  await start.getByText("Back").click();
  await start.getByText("Back").click();
  const scan = start.getByRole("button", { name: "Scan QR code" });
  await scan.waitFor();
  for (const [theme, color] of [
    ["dark", "rgb(53, 95, 235)"],
    ["light", "rgb(34, 84, 207)"],
  ]) {
    await phoneSettings.evaluate((theme) => {
      document.body.removeClass("theme-dark", "theme-light");
      document.body.addClass("theme-" + theme);
    }, theme);
    await scan.evaluate(async (b) => {
      await new Promise(requestAnimationFrame);
      await Promise.all(
        b
          .getAnimations()
          .filter((a) => a instanceof CSSTransition)
          .map((a) => a.finished),
      );
    });
    const actual = await scan.evaluate((b) => {
      const style = getComputedStyle(b);
      return [
        style.backgroundColor,
        style.color,
        style.borderRadius,
        b.clientHeight >= 44,
        b.scrollWidth <= b.clientWidth,
      ];
    });
    assert.deepEqual(actual, [color, "rgb(255, 255, 255)", "10px", true, true]);
    await start.screenshot({
      path: join(lab.dir, "connect-" + theme + ".png"),
    });
  }
  console.log("PASS light and dark mobile actions match dashboard colors");

  await start.screenshot({ path: join(evidence, "connect-phone.png") });
  assert(await start.locator("button.mod-cta svg").count());
  await phoneSettings.evaluate(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      value: async () => {
        throw new DOMException("Permission denied", "NotAllowedError");
      },
    });
  });
  await scan.click();
  await start
    .getByText("Camera access is blocked.", { exact: false })
    .waitFor();
  const upload = start.locator('input[type="file"]');
  await upload.setInputFiles({
    name: "test.png",
    mimeType: "image/png",
    buffer: readFileSync("site/cobalt.png"),
  });
  await start.getByText("No QR code found.", { exact: false }).waitFor();
  await upload.setInputFiles({
    name: "invite.png",
    mimeType: "image/png",
    buffer: qr,
  });
  const joinModal = b.locator(".modal.cobalt-sync-connect");
  await joinModal
    .getByText("Check your other device")
    .waitFor({ timeout: 7000 });
  await b.keyboard.press("Escape");
  await joinModal.waitFor({ state: "hidden" });
  console.log(
    "PASS camera denied, invalid photo rejected, QR photo opens confirmation",
  );

  // The cancelled scan reserved its own keys. Issue a fresh QR for the camera.
  await plugin(a, (t) => {
    t.inviting.close();
    t.openInvite("device");
  });
  await until("fresh camera link ready", () =>
    plugin(a, (t) => t.inviting?.link),
  );
  const cameraQR = await a.locator(".cobalt-sync-qr").screenshot();
  const phonePage = await openSettings(b);
  const panel = phonePage.locator(".cobalt-sync-start");
  const live = panel.getByRole("button", { name: "Scan QR code" });
  await phonePage.evaluate(async (png) => {
    const image = new Image();
    image.src = "data:image/png;base64," + png;
    await image.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 420;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "white";
    ctx.fillRect(0, 0, 420, 420);
    window.showCode = () => ctx.drawImage(image, 94, 94, 232, 232);
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      configurable: true,
      value: async (opts) => {
        if (
          opts.audio !== false ||
          opts.video.facingMode.ideal !== "environment"
        )
          throw Error("Unexpected constraints");
        const stream = canvas.captureStream(10);
        // captureStream only delivers frames when its canvas changes.
        const track = stream.getVideoTracks()[0];
        const draw = setInterval(() => {
          if (track.readyState === "ended") clearInterval(draw);
          else ctx.fillRect(0, 0, 1, 1);
        }, 100);
        window.cameraTrack = track;
        return stream;
      },
    });
  }, cameraQR.toString("base64"));
  await live.click();
  await panel.locator("video").waitFor({ state: "visible" });
  await panel.getByRole("button", { name: "Back" }).click();
  assert.equal(
    await phonePage.evaluate(() => window.cameraTrack.readyState),
    "ended",
  );
  await live.click();
  await panel.getByText("Point your camera", { exact: false }).waitFor();
  await phonePage.evaluate(() => window.showCode());
  await joinModal
    .getByText("Check your other device")
    .waitFor({ timeout: 8000 });
  assert.equal(
    await phonePage.evaluate(() => window.cameraTrack.readyState),
    "ended",
  );
  await phonePage.evaluate(() => {
    delete navigator.mediaDevices.getUserMedia;
    delete window.cameraTrack;
    delete window.showCode;
  });
  console.log(
    "PASS live camera reads owner QR and stops on cancel and success",
  );
  await b.keyboard.press("Escape");
  await joinModal.waitFor({ state: "hidden" });
  await plugin(a, (t) => {
    t.inviting.close();
    t.openInvite("device");
  });
  const invite = await until("fresh device link ready", () =>
    plugin(a, (t) => t.inviting?.link),
  );
  await plugin(
    b,
    (t, link) => t.openLink(Object.fromEntries(new URL(link).searchParams)),
    invite,
  );
  // An external protocol link alone cannot initiate pairing. Cancel it,
  // then paste the same link in Settings with a conflicting note open.
  await joinModal.getByRole("button", { name: "Show pairing code" }).waitFor();
  assert.equal(await joinModal.locator(".cobalt-sync-match").count(), 0);
  await b.keyboard.press("Escape");
  await joinModal.waitFor({ state: "hidden" });
  const paste = await openSettings(b);
  await paste.getByRole("button", { name: "Enter address or link" }).click();
  await paste.getByLabel("Server address or link").fill(invite);
  await paste.getByRole("button", { name: "Continue", exact: true }).click();
  await joinModal.locator(".cobalt-sync-match").waitFor({ timeout: 8000 });
  assert.doesNotMatch(
    await joinModal.innerText(),
    /browser|dashboard|passkey|authenticator|recovery/i,
  );
  const approveMatching = async (joining) => {
    const issuer = a.locator(".modal.cobalt-sync-invite");
    const code = await joining
      .locator(".cobalt-sync-match")
      .innerText({ timeout: 12000 });
    assert.match(code, /^\d{4} \d{4}$/);
    const digits = code.replace(" ", "");
    const input = issuer.locator(".cobalt-sync-pair-code");
    await input.waitFor({ timeout: 12000 });
    const approve = issuer.getByRole("button", { name: "Approve device" });
    assert(await approve.isDisabled());
    assert.equal(await input.inputValue(), "");
    assert(!(await issuer.innerText()).includes(code));
    await input.fill(digits === "00000001" ? "00000002" : "00000001");
    await approve.click();
    await issuer.getByText(/That code didn’t match/).waitFor({ timeout: 4000 });
    assert.equal(await a.locator(".cobalt-sync-verify-owner").count(), 0);
    assert.equal(await input.inputValue(), "");
    assert(await joining.locator(".cobalt-sync-match").isVisible());
    await input.fill(digits);
    await approve.click();
    await verifyOwner("Approve a new device");
  };
  await approveMatching(joinModal);
  await joinModal.waitFor({ state: "hidden", timeout: 12000 });
  await until(
    "populated vault joins after owner approval without another click",
    () =>
      a.evaluate(
        () =>
          document.querySelector(".cobalt-sync-invite-status.is-done")
            ?.textContent,
      ),
  );
  const first = b.locator(".modal.cobalt-sync-first");
  await first.getByText("Already match").waitFor({ timeout: 15000 });
  await first.screenshot({ path: join(lab.dir, "first-sync.png") });
  await first.getByRole("button", { name: "Later" }).click();
  await until(
    "first sync waits for review",
    async () => (await label(b)) === "Review files",
  );
  assert.equal(
    await plugin(a, (t) => !!t.app.vault.getFileByPath("Tickets.md")),
    false,
  );
  const pendingSettings = await openSettings(b);
  await pendingSettings
    .locator(".cobalt-sync-settings")
    .getByRole("button", { name: "Review files" })
    .click();
  await first.getByRole("button", { name: "Review files" }).click();
  await first.getByText("Old tickets.md", { exact: true }).waitFor();
  await first.getByRole("button", { name: "Delete local copy" }).click();
  await first.getByText("Trip.md", { exact: true }).waitFor();
  assert(
    await plugin(b, (t) => !!t.app.vault.getFileByPath("Old tickets.md")),
    "no changes until final confirmation",
  );
  await first.getByText("By car", { exact: true }).waitFor();
  await first.getByText("By train", { exact: true }).waitFor();
  await first.screenshot({ path: join(lab.dir, "first-review.png") });
  assert(
    await first.evaluate((el) =>
      [...el.querySelectorAll("button")].every(
        (b) => b.scrollWidth <= b.clientWidth && b.clientWidth > 0,
      ),
    ),
  );
  await first.getByRole("button", { name: "Keep both" }).click();
  assert.equal(
    await plugin(b, (t) => t.app.workspace.activeEditor.editor.getValue()),
    "By car",
  );
  await first.getByRole("button", { name: "Start syncing" }).click();
  await until("first sync updates the open note in place", () =>
    plugin(
      b,
      (t) =>
        t.app.workspace.activeEditor?.file?.path === "Trip.md" &&
        t.app.workspace.activeEditor.editor.getValue() === "By train",
    ),
  );
  await until("both copies reach the owner", () =>
    plugin(a, async (t) => {
      const v = t.app.vault;
      return (
        !!v.getFileByPath("Tickets.md") &&
        (await v.read(v.getFileByPath("Trip (this device).md"))) === "By car" &&
        (await v.read(v.getFileByPath("Trip.md"))) === "By train" &&
        v.getFiles().filter((f) => f.path.startsWith("Packing list")).length ===
          1
      );
    }),
  );
  await until(
    "phone is syncing",
    async () => (await label(b)) === "Up to date",
  );

  assert(
    await plugin(b, async (t) => {
      const v = t.app.vault;
      return (
        !v.getFileByPath("Old tickets.md") &&
        (await v.read(v.getFileByPath("Hotel.md"))) === "Room 8"
      );
    }),
    "stale note updated and confirmed deletion respected",
  );
  await plugin(b, (t) => t.app.setting.close());
  // Exercise the phone as the issuer as well as the scanner.
  const issuerPage = await openSettings(b);
  const mobileSettings = issuerPage.locator(".cobalt-sync-settings");
  assert.doesNotMatch(
    await mobileSettings.innerText(),
    /In this note|No one else is here/i,
  );
  await mobileSettings
    .locator(".setting-item")
    .filter({ hasText: "Sign-in passkeys" })
    .getByText("Windows Hello", { exact: true })
    .waitFor({ timeout: 4000 });
  const openDashboard = mobileSettings.getByRole("button", {
    name: "Open dashboard",
    exact: true,
  });
  const mobileLink = mobileSettings.getByRole("link", {
    name: "Open in browser",
  });
  assert.equal(await mobileLink.count(), 0);
  await plugin(b, (t) => {
    const original = t.channel.request.bind(t.channel);
    t.channel.request = async (message) => {
      if (message.type === "dashboard") {
        t.channel.request = original;
        return { ok: false, error: "Connect to the server first" };
      }
      return original(message);
    };
  });
  await openDashboard.click();
  await mobileSettings
    .getByText("Connect to the server first", { exact: true })
    .waitFor({ timeout: 3000 });
  await openDashboard.click();
  await mobileLink.waitFor({ timeout: 4000 });
  const mobileHref = await mobileLink.getAttribute("href");
  assert(mobileHref.startsWith(base + "/dashboard#"));
  assert.equal(await mobileLink.getAttribute("target"), "_blank");
  assert.equal(await mobileLink.getAttribute("rel"), "noopener noreferrer");
  // Keep the disposable sign-in link off the system clipboard.
  await issuerPage.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: async (value) => {
        window.copiedMatchingLink =
          value === document.querySelector(".cobalt-sync-dashboard-link").href;
      },
    });
  });
  await mobileSettings
    .getByRole("button", { name: "Copy link", exact: true })
    .click();
  assert(
    await issuerPage.evaluate(() => {
      delete navigator.clipboard.writeText;
      return window.copiedMatchingLink;
    }),
  );
  await mobileLink.scrollIntoViewIfNeeded();
  assert(
    await mobileLink.evaluate((a) => {
      const range = document.createRange();
      range.selectNodeContents(a);
      const r = a.getBoundingClientRect();
      return (
        range.getClientRects().length === 1 &&
        r.width > 240 &&
        r.right <= innerWidth &&
        a.scrollWidth <= a.clientWidth
      );
    }),
    "The dashboard link should fit on one line at phone width",
  );
  assert.equal(
    await mobileLink.evaluate((a) => getComputedStyle(a).backgroundColor),
    "rgb(34, 84, 207)",
  );
  await issuerPage.screenshot({ path: join(lab.dir, "mobile-dashboard.png") });
  const mobileBrowser = await browser.newPage();
  await mobileBrowser.goto(mobileHref);
  await mobileBrowser.locator("#otp").waitFor({ timeout: 5000 });
  assert.equal(new URL(mobileBrowser.url()).hash, "");
  await mobileBrowser.close();
  await plugin(b, (t) => t.tab.display());
  assert.equal(await mobileLink.count(), 0);
  await openDashboard.waitFor();
  console.log("PASS mobile dashboard link, retry, copy, step-up and cleanup");
  const issue = issuerPage.getByRole("button", {
    name: "Add a device",
    exact: true,
  });
  const sheet = issuerPage.locator(".modal.cobalt-sync-invite");
  await plugin(b, (t) => {
    const original = t.channel.request.bind(t.channel);
    t.channel.request = async (message) => {
      if (message.type === "invite") {
        t.channel.request = original;
        throw Error("Synthetic disconnect");
      }
      return original(message);
    };
  });
  await issue.click();
  await sheet.getByRole("alert").waitFor({ timeout: 4000 });
  await sheet.getByRole("button", { name: "Try again" }).click();
  await sheet.locator(".cobalt-sync-qr svg").waitFor({ timeout: 5000 });
  await sheet.getByRole("button", { name: "Copy link" }).waitFor();
  assert(
    await sheet.locator(".cobalt-sync-qr").evaluate((el) => {
      const rect = el.getBoundingClientRect(),
        parent = el.closest(".modal-content").getBoundingClientRect();
      return (
        rect.height > 180 &&
        rect.top >= parent.top &&
        rect.bottom <= parent.bottom + 1
      );
    }),
    "Phone invitation QR must fit inside the visible sheet",
  );
  await issuerPage.screenshot({
    path: join(lab.dir, "phone-add-device.png"),
    mask: [sheet.locator(".cobalt-sync-qr")],
  });
  await plugin(b, (t) => t.inviting.close());
  await plugin(b, (t) => t.app.setting.close());
  console.log(
    "PASS phone shows retry after creation failure and displays a full QR",
  );

  // 6. Both directions sync. This was once a reserved demo filename.
  await plugin(a, async (t) => {
    const f = t.app.vault.getFileByPath("Field notes.md");
    await t.app.vault.process(f, (text) => text + "\nReal field notes.\n");
  });
  await until("Field notes.md syncs like every other note", () =>
    plugin(b, async (t) =>
      (
        await t.app.vault.read(t.app.vault.getFileByPath("Field notes.md"))
      ).includes("Real field notes."),
    ),
  );
  await plugin(a, (t) =>
    t.app.vault
      .create("Welcome.md", "Hello from the desktop.")
      .then(() => true),
  );
  await until("note from the desktop reached the phone", () =>
    plugin(b, async (t) => {
      const f = t.app.vault.getAbstractFileByPath("Welcome.md");
      return f && (await t.app.vault.read(f)) === "Hello from the desktop.";
    }),
  );
  await plugin(b, (t) =>
    t.app.vault
      .create("From phone.md", "Written on the phone.")
      .then(() => true),
  );
  await until("note from the phone reached the desktop", () =>
    plugin(a, (t) =>
      Boolean(t.app.vault.getAbstractFileByPath("From phone.md")),
    ),
  );
  // Use an ordinary Markdown editor on the shipping path. One synchronous
  // typing burst should reach the other open editor as one signed change.
  for (const page of [a, b]) {
    await plugin(page, async (t) => {
      await t.app.workspace
        .getLeaf()
        .openFile(t.app.vault.getFileByPath("Welcome.md"));
    });
  }
  await until("both editors see a collaborator", async () =>
    (
      await Promise.all(
        [a, b].map((page) =>
          plugin(page, (t) => t.books.current("Welcome.md")?.peers.size === 1),
        ),
      )
    ).every(Boolean),
  );
  const burst = "Fast typing. ";
  const revisions = await plugin(
    a,
    (t, value) => {
      const count = t.files.history.revisions.size;
      const editor = t.app.workspace.activeLeaf.view.editor;
      for (const [ch, char] of [...value].entries())
        editor.replaceRange(char, { line: 0, ch });
      if (!t.books.edits.pending || t.label === "Up to date")
        throw Error("Missing queued edit");
      return count;
    },
    burst,
  );
  await until("live batch reaches the second editor", () =>
    plugin(
      b,
      (t, value) =>
        t.app.workspace.activeLeaf.view.editor.getValue() ===
        value + "Hello from the desktop.",
      burst,
    ),
  );
  await until("live batch is acknowledged and local draft retired", () =>
    plugin(a, (t) => t.channel.current && !t.store.list("drafts").length),
  );
  assert.equal(
    await plugin(a, (t) => t.files.history.revisions.size),
    revisions + 1,
  );
  console.log("PASS typing burst produced one revision");
  await plugin(a, (t) => {
    t.channel.pause(true);
    const editor = t.app.workspace.activeLeaf.view.editor;
    editor.replaceRange("Offline ", { line: 0, ch: 0 });
    editor.replaceRange("edit. ", { line: 0, ch: 8 });
  });
  await until("offline typing is durable in one outbox entry", () =>
    plugin(a, (t) => t.channel.pending === 1 && !t.store.list("drafts").length),
  );
  await plugin(b, (t) => {
    const editor = t.app.workspace.activeLeaf.view.editor;
    editor.replaceRange(" From phone.", {
      line: 0,
      ch: editor.getLine(0).length,
    });
  });
  await until("phone commits its concurrent edit", () =>
    plugin(b, (t) => !t.books.edits.pending && t.channel.current),
  );
  await plugin(a, (t) => t.channel.pause(false));
  await until("both live editors converge after reconnect", async () =>
    (
      await Promise.all(
        [a, b].map((page) =>
          plugin(
            page,
            (t, value) =>
              t.app.workspace.activeLeaf.view.editor.getValue() ===
              "Offline edit. " + value + "Hello from the desktop. From phone.",
            burst,
          ),
        ),
      )
    ).every(Boolean),
  );
  const after = await openSettings(a);
  await after.locator(".cobalt-sync-devices").waitFor();
  assert.equal(
    await after.locator(".cobalt-sync-devices .setting-item").count(),
    2,
  );
  await after
    .locator(".vertical-tab-content")
    .screenshot({ path: join(evidence, "settings-devices.png") });
  await plugin(a, (t) => t.app.setting.close());
  console.log("PASS settings list both devices");

  // 7. The dashboard starts a request. Sign-in alone cannot unlock the vault.
  await web.goto(base + "/");
  const issued = web.waitForResponse((r) =>
    r.url().endsWith("/v1/admin/add-device"),
  );
  await web.getByRole("button", { name: "Add a device", exact: true }).click();
  const second = (await (await issued).json()).link;
  // A fourth isolated, empty vault exercises the fast path. Redirect only
  // the external browser launch to our separate Chromium authenticator.
  const blank = setup(1);
  const [fresh] = blank.prepare(port);
  renameSync(
    join(fresh.root, "Field notes.md"),
    join(fresh.home, "fixture.md"),
  );
  renameSync(join(fresh.root, "Media"), join(fresh.home, "fixture-media"));
  const extra = await launch(fresh, true, {
    emptyVault: true,
    env: { COBALT_SYNC_FIXTURE: "" },
  });
  apps.push(extra);
  const d = extra.page;
  // Copy a link from a phone to a desktop after a simulated disconnect.
  await plugin(b, (t) => {
    const request = t.channel.request.bind(t.channel);
    t.channel.request = (message, ...args) => {
      if (message.type === "pairing") {
        t.channel.request = request;
        return Promise.resolve({
          ok: false,
          retryable: true,
          error: "Disconnected",
        });
      }
      return request(message, ...args);
    };
    t.openInvite("device");
  });
  const phoneInvite = b.locator(".modal.cobalt-sync-invite");
  await phoneInvite.getByText(/Reconnecting…/).waitFor({ timeout: 5000 });
  await b.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: async (value) => {
        window.transfer = value;
      },
    });
  });
  await phoneInvite.getByRole("button", { name: "Copy link" }).click();
  const copied = await b.evaluate(() => {
    delete navigator.clipboard.writeText;
    const url = window.transfer;
    delete window.transfer;
    return url;
  });
  const newSettings = await openSettings(d);
  await d.evaluate(() => {
    window.open = (url) => {
      window.approvalUrl = url;
      return null;
    };
  });
  await newSettings
    .getByRole("button", { name: "Enter address or link", exact: true })
    .click();
  await newSettings
    .locator(".cobalt-sync-settings input[type=text]")
    .fill(copied);
  await newSettings.locator(".cobalt-sync-settings button.mod-cta").click();
  const pasted = d.locator(".modal.cobalt-sync-connect");
  const match = await pasted
    .locator(".cobalt-sync-match")
    .innerText({ timeout: 10000 });
  const keypad = phoneInvite.locator(".cobalt-sync-pair-code");
  await keypad.waitFor({ timeout: 9000 });
  assert.equal(await keypad.getAttribute("inputmode"), "numeric");
  assert.equal(await keypad.getAttribute("type"), "text");
  assert.equal(await keypad.getAttribute("maxlength"), "8");
  assert.equal(await keypad.inputValue(), "");
  assert(!(await phoneInvite.innerText()).includes(match));
  await keypad.fill("0012345");
  assert.equal(await keypad.inputValue(), "0012345");
  assert(
    await phoneInvite
      .getByRole("button", { name: "Approve device" })
      .isDisabled(),
  );
  await keypad.evaluate((input, text) => {
    const data = new DataTransfer();
    data.setData("text/plain", text);
    input.dispatchEvent(
      new ClipboardEvent("paste", { clipboardData: data, cancelable: true }),
    );
  }, match);
  assert.equal(await keypad.inputValue(), match.replace(" ", ""));
  assert.doesNotMatch(
    await pasted.innerText(),
    /dashboard|browser|passkey|recover|authenticator/i,
  );
  assert.equal(await d.evaluate(() => window.approvalUrl), undefined);
  assert.equal(await plugin(d, (t) => !!t.setUp), false);
  await phoneInvite.getByRole("button", { name: "Cancel" }).click();
  await d.keyboard.press("Escape");
  await pasted.waitFor({ state: "hidden" });
  console.log(
    "PASS phone reconnect, numeric keypad, leading zeroes, spaced paste and cancellation",
  );

  // A separate person invitation still uses the configured second factor.
  await plugin(a, (t) => t.openInvite("person"));
  const share = a.locator(".modal.cobalt-sync-invite");
  await share.locator("input").fill("Sam");
  await share.getByRole("button", { name: "Create link" }).click();
  await verifyOwner("Invite someone");
  const sharedLink = await until("person invite ready", () =>
    plugin(a, (t) => t.inviting?.link),
  );
  await plugin(d, (t, url) => t.openLink(url), sharedLink);
  await pasted.locator("input[placeholder='123456']").fill("12345");
  await pasted.getByRole("button", { name: "Verify code" }).click();
  await pasted.getByText("That code didn’t match").waitFor();
  await pasted.screenshot({ path: join(evidence, "connect-approve.png") });
  await pasted.getByRole("button", { name: "Verify in browser" }).click();
  const inviteId = new URL(sharedLink).searchParams.get("invite").split(".")[0];
  const verifyUrl = await d.evaluate(() => window.approvalUrl);
  assert(verifyUrl === base + "/approve#" + inviteId);
  await d.evaluate(() => window.dispatchEvent(new Event("focus")));
  await web.goto(verifyUrl);
  const purposeCheck = await web.evaluate(async (invite) => {
    const options = await fetch("/v1/auth/passkey/options", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ purpose: "approve", invite }),
    });
    const invalid = await fetch("/v1/auth/passkey/options", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ purpose: "approve" }),
    });
    return {
      verification: (await options.json()).userVerification,
      invalid: invalid.status,
    };
  }, inviteId);
  assert.deepEqual(purposeCheck, { verification: "required", invalid: 400 });
  const verified = web.waitForResponse((r) =>
    r.url().endsWith("/v1/auth/passkey/verify"),
  );
  await web.getByRole("button", { name: "Use sign-in passkey" }).click();
  assert.equal((await verified).headers()["set-cookie"], undefined);
  await web.getByRole("heading", { name: "Identity verified" }).waitFor();
  await pasted.getByText(/invited you to share/).waitFor({ timeout: 10000 });
  await d.keyboard.press("Escape");
  await pasted.waitFor({ state: "hidden" });
  await plugin(a, (t) => t.inviting.close());
  console.log(
    "PASS a person invite still requires separate verification without signing in",
  );

  await plugin(
    d,
    (t, link) => {
      window.open = (url) => {
        window.approvalUrl = url;
        return null;
      };
      t.openLink(link);
    },
    second,
  );
  const freshModal = d.locator(".modal.cobalt-sync-connect");
  await freshModal
    .getByRole("button", { name: "Approve on another device" })
    .click();
  await freshModal.getByText("Show QR code").click();
  await freshModal.locator(".cobalt-sync-qr svg").waitFor();
  const incoming = await until("owner sees request", () =>
    plugin(a, (t) => t.request?.id),
  );
  const card = b.locator(".cobalt-sync-request-notice .cobalt-sync-request");
  await card.waitFor({ timeout: 5000 });
  const countdown = await card.getByRole("timer").innerText();
  await delay(16_000); // Outlast the old 15-second toast.
  assert(await card.isVisible());
  assert.notEqual(await card.getByRole("timer").innerText(), countdown);
  const received = await openSettings(b);
  await received
    .locator(".cobalt-sync-settings")
    .getByRole("button", { name: "Review request" })
    .waitFor({ timeout: 5000 });
  assert.equal(await card.count(), 0);
  assert.equal(
    await received
      .locator(".cobalt-sync-settings")
      .getByRole("button", { name: "Add a device" })
      .count(),
    0,
  );
  await plugin(b, (t) => t.app.setting.close());
  await card.waitFor({ timeout: 5000 });
  await plugin(
    a,
    (t, id) => {
      t.openLink({ server: t.c.server, approve: id });
      return true;
    },
    incoming,
  );
  await until("owner starts approval", () =>
    plugin(a, (t) => t.inviting?.activeId),
  );
  await card.waitFor({ state: "detached", timeout: 5000 });
  await approveMatching(freshModal);
  await until("empty vault pairs after number match without another form", () =>
    plugin(d, (t) => t.setUp && !!t.c),
  );
  const tabletName = await until("new device name filled automatically", () =>
    plugin(d, (t) => t.members.find((m) => m.device === t.c.device)?.label),
  );
  assert.match(tabletName, / · [A-F0-9]{4}$/);
  assert(
    (await plugin(d, (t) => t.c.secret)) ===
      (await plugin(a, (t) => t.c.secret)),
  );
  await extra.app.close();
  apps.pop();

  // 8. Keys never sit in a vault folder (it may be synced by iCloud).
  const firstRoot = await plugin(a, (t) => t.c.ownerRoot);
  const secret = await plugin(a, (t) => t.c.secret);
  // Queue an edit offline. It must be republished with its original ID
  // under the new key only after replaying the missing transition.
  await plugin(b, (t) => t.channel.pause(true));
  await plugin(b, (t) =>
    t.app.vault.create("Queued.md", "Before removal").then(() => true),
  );
  await until("offline phone queued a change", () =>
    plugin(b, (t) => t.channel.pending > 0),
  );
  // A dashboard session alone cannot remove a device. Request a fresh
  // passkey specifically for the tablet, then recover using the updated kit.
  await web.goto(base + "/");
  const tablet = web.locator(".row").filter({ hasText: tabletName });
  await tablet.getByRole("button", { name: "Remove device" }).click();
  await web.getByText("Remove " + tabletName + "?").waitFor();
  await web.screenshot({ path: join(evidence, "dashboard-remove.png") });
  const removal = web.waitForResponse(
    (r) => r.url().endsWith("/v1/admin/remove"),
    { timeout: 10000 },
  );
  await web
    .getByRole("button", { name: "Remove with sign-in passkey" })
    .click();
  assert.equal((await removal).status(), 200);
  await until("owner rotates after dashboard approval", () =>
    plugin(a, (t) => t.c.epoch === 1),
  );
  const secondRoot = await plugin(a, (t) => t.c.ownerRoot);
  const middle = await plugin(a, (t) => t.c.secret);
  await plugin(b, (t) => t.channel.pause(false));
  await until("owner reads queued phone change", () =>
    plugin(a, (t) => !!t.app.vault.getAbstractFileByPath("Queued.md")),
  );
  await until(
    "remaining devices agree on the new key",
    async () =>
      (await plugin(a, (t) => t.c.epoch === 1)) &&
      (await plugin(b, (t) => t.c.epoch === 1)),
  );
  await kit.waitFor();
  assert.equal(await kit.locator(".cobalt-sync-kit-key").count(), 0);
  assert.equal(await b.locator(".cobalt-sync-kit-key").count(), 0);
  await kit.getByRole("button", { name: "View recovery kit" }).click();
  await verifyOwner("View recovery kit");
  await kit.locator(".cobalt-sync-kit-key").waitFor({ timeout: 5000 });
  const updatedKey = (
    await kit.locator(".cobalt-sync-kit-key").textContent()
  ).trim();
  assert(updatedKey !== recoveryKey);
  // Collect the generated file in memory rather than writing any keys to Downloads.
  await a.evaluate(() => {
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () {
      if (!this.download.startsWith("cobalt-sync-recovery-"))
        return click.call(this);
      window.kitDownload = fetch(this.href).then((r) => r.text());
      HTMLAnchorElement.prototype.click = click;
    };
  });
  await kit.getByRole("button", { name: "Download kit" }).click();
  const fileText = await a.evaluate(() => window.kitDownload);
  assert(fileText?.includes(updatedKey) && fileText.includes(base));
  async function passkeyFromObsidian(page, button, keyName) {
    await page.evaluate(() => {
      window.localRecoveryUrl = null;
      const old = window.open;
      window.open = (url) => {
        window.localRecoveryUrl = url;
        window.open = old;
        return null;
      };
    });
    await button.click();
    await page.waitForFunction(() => !!window.localRecoveryUrl, null, {
      timeout: 7000,
    });
    const url = await page.evaluate(() => window.localRecoveryUrl);
    assert(/^http:\/\/cobalt-[a-f0-9]{48}\.localhost:\d+\/#/.test(url));
    const cancel = page.getByRole("button", { name: "Cancel", exact: true });
    await cancel.waitFor();
    await web.goto(url);
    const field = web.getByLabel("Passkey name");
    if (keyName) await field.fill(keyName);
    else assert.equal(await field.count(), 0);
    const proceed = web.getByRole("button", { name: "Continue" });
    const initial = await proceed.evaluate(
      (el) => getComputedStyle(el).backgroundColor,
    );
    await proceed.hover();
    assert.notEqual(
      await proceed.evaluate((el) => getComputedStyle(el).backgroundColor),
      initial,
    );
    assert.equal(
      await proceed.evaluate((el) => getComputedStyle(el).cursor),
      "pointer",
    );
    await cancel.hover();
    assert(await cancel.isEnabled());
    assert.equal(
      await cancel.evaluate((el) => getComputedStyle(el).cursor),
      "pointer",
    );
    assert.equal(await cancel.locator(".loading-spinner, .spinner").count(), 0);
    assert.equal(
      await cancel.evaluate((el) => el.matches(".is-loading, .mod-loading")),
      false,
    );
    await proceed.click();
    await web
      .getByText("Return to Obsidian", { exact: false })
      .waitFor({ timeout: 12000 });
  }
  assert.equal(await kit.getByText("Add recovery passkey").count(), 0);
  await kit.locator("button.mod-cta").click();
  if (desktopRecovery) {
    const security = await openSettings(a);
    const addKey = security.getByRole("button", {
      name: "Add recovery passkey",
    });
    await security.evaluate(() => {
      const original = window.open;
      window.open = () => {
        window.open = original;
        return null;
      };
    });
    await addKey.click();
    await security
      .getByText("Continue in your browser on this computer.")
      .waitFor();
    const cancel = security.getByRole("button", {
      name: "Cancel",
      exact: true,
    });
    // Offscreen Electron windows can report no mouse. Exercise the actual
    // :hover rule in the Settings renderer even on a headless CI worker.
    const css = await security.context().newCDPSession(security);
    await css.send("DOM.enable");
    await css.send("CSS.enable");
    const { root } = await css.send("DOM.getDocument");
    const { nodeId } = await css.send("DOM.querySelector", {
      nodeId: root.nodeId,
      selector:
        ".cobalt-sync-settings .setting-item:has(.cobalt-sync-key-names) button",
    });
    const color = () =>
      cancel.evaluate((el) => getComputedStyle(el).backgroundColor);
    const resting = await color();
    await css.send("CSS.forcePseudoState", {
      nodeId,
      forcedPseudoClasses: ["hover"],
    });
    assert.notEqual(await color(), resting);
    await css.detach();
    await cancel.click();
    await addKey.waitFor({ timeout: 3000 });
    console.log(
      "PASS recovery setup can be cancelled and retried with visible hover feedback",
    );
    const keyName = "Blue YubiKey";
    await passkeyFromObsidian(security, addKey, keyName);
    await verifyOwner("Add a recovery passkey", keyName);
    await security
      .getByText(/Recovery passkey saved and verified/)
      .waitFor({ timeout: 10000 });
    await security
      .locator(".setting-item")
      .filter({ hasText: "Recovery passkeys" })
      .locator(".cobalt-sync-key-names")
      .filter({ hasText: keyName })
      .waitFor({ timeout: 5000 });
    await plugin(a, (t) => t.app.setting.close());
    console.log(
      "PASS recovery passkey enrolled and verified directly in Settings",
    );
  }
  await plugin(b, (t) => t.kit.close());
  await plugin(a, (t) =>
    t.app.vault.create("Updated.md", "After removal").then(() => true),
  );
  await until("phone receives a change after rotation", () =>
    plugin(b, (t) => !!t.app.vault.getAbstractFileByPath("Updated.md")),
  );
  // 9. Every device lost? A new one restores with the recovery key.
  const third = await launch(restoreClient, true, {
    emptyVault: true,
    env: { COBALT_SYNC_FIXTURE: "" },
  });
  apps.push(third);
  const c = third.page;
  await plugin(c, (t) => t.openRestore());
  const restore = c.locator(".modal.cobalt-sync-connect");
  await restore.locator("input[type=file]").setInputFiles({
    name: "kit.txt",
    mimeType: "text/plain",
    buffer: Buffer.from(fileText),
  });
  await restore.getByRole("button", { name: "Start syncing" }).waitFor();
  assert.equal(
    await restore.locator(".cs-unlock-origin").innerText(),
    new URL(base).host,
  );
  assert.equal(await restore.locator("input").count(), 0);
  await c.keyboard.press("Escape");
  await restore.waitFor({ state: "hidden" });
  console.log("PASS imported recovery file fills the correct key and server");
  await web.goto(base + "/");
  const response = web.waitForResponse((r) =>
    r.url().endsWith("/v1/admin/add-device"),
  );
  await web.getByRole("button", { name: "Add a device", exact: true }).click();
  const dashboardLink = (await (await response).json()).link;
  await web.locator(".qr svg").waitFor();
  await web.screenshot({
    path: join(evidence, "dashboard-add.png"),
    mask: [web.locator(".qr svg")],
    maskColor: "#d9dde5",
  });
  await plugin(c, (t, url) => t.openLink(url), dashboardLink);
  if (!desktopRecovery)
    await restore.getByRole("button", { name: "Use recovery instead" }).click();
  const use = restore.getByRole("button", {
    name: "Use recovery passkey",
    exact: true,
  });
  if (desktopRecovery) {
    await use.waitFor();
    assert.equal(await restore.locator("input").count(), 0);
    await restore.screenshot({ path: join(evidence, "restore.png") });
    await restore.getByText("Use recovery kit instead").click();
  } else {
    await restore.getByText("Choose recovery kit").waitFor();
    assert.equal(await use.count(), 0);
  }
  await restore.screenshot({ path: join(evidence, "restore-file.png") });
  await restore.getByText("Enter key instead").click();
  assert.equal(await restore.locator("input").count(), 1);
  await restore.locator("input[type=password]").fill(updatedKey.toLowerCase());
  await restore.getByRole("button", { name: "Continue" }).click();
  await restore.getByRole("button", { name: "Start syncing" }).waitFor();
  if (desktopRecovery) {
    await restore.getByRole("button", { name: "Cancel" }).click();
    await plugin(c, (t, url) => t.openLink(url), dashboardLink);
    await passkeyFromObsidian(c, use);
    await restore.getByRole("button", { name: "Start syncing" }).waitFor();
    assert.equal(await restore.locator("input").count(), 0);
    console.log("PASS dashboard QR unlocks with enrolled PRF passkey");
    await restore.getByRole("button", { name: "Cancel" }).click();
    // Lose both owner connections, the dashboard session and the ticket.
    for (const peer of [a, b]) {
      await plugin(peer, (t) => t.toggle());
      assert.equal(await plugin(peer, (t) => t.channel.paused), true);
    }
    await context.clearCookies();
    const fresh = await openSettings(c);
    const next = await byAddress(fresh, true);
    await passkeyFromObsidian(c, next);
    await restore.getByRole("button", { name: "Start syncing" }).waitFor();
    assert.equal(await restore.locator("input").count(), 0);
    assert.equal(
      await restore.locator(".cs-unlock-origin").innerText(),
      new URL(base).host,
    );
    console.log(
      "PASS recovery passkey unlocks without a QR, dashboard session or connected owner",
    );
  } else console.log("PASS dashboard QR restores with typed recovery key");
  await restore.locator("button.mod-cta").click();
  await until(
    "recovery accepted",
    async () => {
      if (!(await restore.isVisible())) return true;
      const err = await restore
        .locator(".cobalt-sync-connect-error")
        .textContent({ timeout: 500 })
        .catch(() => "");
      if (err) throw Error(err);
      return false;
    },
    8000,
  );
  await until(
    "restored device has the vault's notes",
    () =>
      plugin(c, (t) =>
        Boolean(t.app.vault.getAbstractFileByPath("From phone.md")),
      ),
    30000,
  );

  await until("recovery also restores new history", () =>
    plugin(c, (t) => !!t.app.vault.getAbstractFileByPath("Updated.md")),
  );
  if (desktopRecovery) {
    for (const peer of [a, b]) {
      await plugin(peer, (t) => t.toggle());
      await until("owner back online", () =>
        plugin(peer, (t) => t.channel.online),
      );
    }
    console.log(
      "PASS passkey alone restores pre- and post-rotation notes to a fresh vault",
    );
  }
  // 10. Removing the phone stops it.
  const phoneId = await plugin(b, (t) => t.c.device);
  const prefs = await openSettings(a);
  const index = await plugin(
    a,
    (t, id) =>
      t.members.filter((x) => !x.removed).findIndex((x) => x.device === id),
    phoneId,
  );
  assert(index >= 0);
  await prefs
    .locator(".cobalt-sync-devices .setting-item")
    .nth(index)
    .getByRole("button", { name: "Remove" })
    .click();
  const dialog = await find(a, ".cobalt-sync-remove");
  await dialog
    .locator(".cobalt-sync-remove")
    .screenshot({ path: join(evidence, "remove-device.png") });
  await dialog
    .locator(".cobalt-sync-remove")
    .getByRole("button", { name: "Remove device", exact: true })
    .click();
  await verifyOwner("Remove a device");
  await until(
    "settings removal rotates again",
    async () =>
      (await plugin(a, (t) => t.c.epoch === 2)) &&
      (await plugin(c, (t) => t.c.epoch === 2)),
  );
  await until(
    "removed phone stops syncing",
    async () => (await label(b)) === "This device was removed from the vault",
  );
  await web.goto(base + "/");
  if (desktopRecovery)
    await web.getByRole("button", { name: "Sign in with a passkey" }).click();
  await web.waitForSelector(".stats");
  await web.screenshot({
    path: join(evidence, "dashboard.png"),
    fullPage: true,
  });
  const thirdRoot = await plugin(a, (t) => t.c.ownerRoot);
  const beforeReplace = await plugin(a, (t) => t.c.secret);
  await until("owner has a locked replacement prompt", () =>
    plugin(a, (t) => !!t.kit),
  );
  await plugin(a, (t) => {
    t.kit.close();
    t.app.setting.close();
  });
  const recoverySettings = await openSettings(a);
  await recoverySettings
    .getByRole("button", { name: "Replace", exact: true })
    .click();
  const replacement = await find(a, ".modal.cobalt-sync-replace-kit");
  await replacement
    .getByRole("button", { name: "Replace key", exact: true })
    .click();
  await verifyOwner("Replace recovery key");
  await until(
    "verified replacement keeps both owners connected",
    async () =>
      (await plugin(
        a,
        (t) =>
          t.c.epoch === 3 && t.members.filter((m) => !m.removed).length === 2,
      )) && (await plugin(c, (t) => t.c.epoch === 3)),
  );
  const fourthRoot = await plugin(a, (t) => t.c.ownerRoot);
  const current = await plugin(a, (t) => t.c.secret);
  assert(current !== beforeReplace && fourthRoot !== thirdRoot);
  assert(current !== secret && current !== middle);
  // Reproduce an upgrade from the earlier plugin directory and secret ID.
  await plugin(c, (t) => {
    const storage = t.app.secretStorage;
    const key = storage
      .listSecrets()
      .find((x) => x.startsWith("cobalt-sync-device"));
    if (!key) throw Error("Missing device key");
    storage.setSecret(
      key.replace("cobalt-sync-device", "tandem-device"),
      storage.getSecret(key),
    );
    storage.setSecret(key, "");
  });
  await third.app.close();
  apps.pop();
  const plugins = join(restoreClient.root, ".obsidian", "plugins");
  const oldState = join(plugins, "tandem-lab", "state");
  mkdirSync(join(plugins, "tandem-lab"), { recursive: true });
  renameSync(join(plugins, "cobalt-sync", "state"), oldState);
  const reopened = await launch(restoreClient, true, {
    emptyVault: true,
    env: { COBALT_SYNC_FIXTURE: "" },
  });
  apps.push(reopened);
  await until(
    "cold restart loads the rotated key and can replay old history",
    async () =>
      (await label(reopened.page)) === "Up to date" &&
      (await plugin(
        reopened.page,
        (t) =>
          t.c.epoch === 3 && !!t.app.vault.getAbstractFileByPath("Updated.md"),
      )),
  );
  assert(current === (await plugin(reopened.page, (t) => t.c.secret)));
  assert(!existsSync(oldState));
  assert(existsSync(join(plugins, "cobalt-sync", "state")));
  console.log(
    "PASS recovered a PQ2 profile from the former plugin path and secret ID",
  );
  // Reject a synthetic state write after verifying the real cold restart.
  // Nothing in the live vault or machine settings is changed.
  assert(
    await plugin(reopened.page, async (t) => {
      const store = t.channel.store;
      await store.settled();
      const adapter = store.adapter;
      const original = adapter.write;
      adapter.write = async function (path, ...args) {
        if (path.endsWith("/write-test.json.tmp"))
          throw Error("Synthetic write failure");
        return original.call(this, path, ...args);
      };
      try {
        await store.write("write-test.json", "{}").catch(() => {});
        await store.settled();
        return t.channel.error?.includes("save sync data");
      } finally {
        adapter.write = original;
      }
    }),
  );
  console.log("PASS local write failure stops sync");
  // Opening an over-budget archive must not claim this is an unpaired vault.
  await reopened.app.close();
  apps.pop();
  const large = join(plugins, "cobalt-sync", "state", "limit-test.json");
  writeFileSync(large, "{}", { flag: "wx" });
  truncateSync(large, 64 * 1024 * 1024 + 1);
  const limited = await launch(restoreClient, true, { emptyVault: true });
  apps.push(limited);
  await until("large archive stops before replay and keeps pairing", () =>
    plugin(
      limited.page,
      (t) => t?.setUp && !t.channel && t.blockedReason.includes("64 MiB"),
    ),
  );
  const heldSettings = await openSettings(limited.page);
  const heldTab = heldSettings.locator(".cobalt-sync-settings");
  assert.match(await heldTab.innerText(), /64 MiB/);
  assert.equal(await heldTab.locator("input").count(), 0);
  await limited.app.close();
  apps.pop();
  rmSync(large);
  // Windows holds exclusive locks on Chromium profile files and SQLite
  // while running. Close all writers before scanning every file.
  for (const x of apps) await x.app.close();
  apps.length = 0;
  await stopServer();
  const secrets = [
    secret,
    middle,
    beforeReplace,
    current,
    firstRoot,
    secondRoot,
    thirdRoot,
    fourthRoot,
  ];
  for (const key of secrets) assert(!log.includes(key));
  for (const dir of [
    data,
    ...[deskClient, phoneClient, restoreClient, fresh].flatMap((c) => [
      c.profile,
      c.root,
    ]),
  ]) {
    for (const f of walk(dir)) {
      const bytes = readFileSync(f);
      for (const key of secrets)
        assert(
          !bytes.includes(key) && !bytes.includes(Buffer.from(key, "base64")),
          f,
        );
    }
  }
  console.log(
    "PASS all epoch keys absent from vaults, profiles, server log and storage",
  );
  console.log("SETUP SUITE PASSED");
} finally {
  for (const x of apps) await x.app.close().catch(() => {});
  await browser?.close().catch(() => {});
  await stopServer();
  rmSync(data, { recursive: true, force: true });
}
