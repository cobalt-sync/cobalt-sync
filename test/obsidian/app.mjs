// Start the real Obsidian app with a generated profile and vault.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright";

export function profile(home) {
  const root = join(home, "Test vault");
  const settings = join(root, ".obsidian");
  const plugin = join(settings, "plugins/cobalt-sync");
  const vault = randomBytes(8).toString("hex");
  mkdirSync(plugin, { recursive: true });
  mkdirSync(join(home, "profile"));
  writeFileSync(join(settings, "community-plugins.json"), '["cobalt-sync"]');
  writeFileSync(join(settings, "app.json"), '{"livePreview":true}');
  writeFileSync(
    join(home, "profile/obsidian.json"),
    JSON.stringify({
      updateDisabled: true,
      vaults: { [vault]: { path: root, ts: Date.now(), open: true } },
    }),
  );
  return { home, root, plugin, vault };
}

export async function launch({ home, root, vault }, phone) {
  const data = join(home, "profile");
  const active = join(data, "DevToolsActivePort");
  rmSync(active, { force: true });
  const proc = spawn(
    "/obsidian/obsidian",
    [
      "--no-sandbox",
      "--disable-gpu",
      "--password-store=basic",
      "--user-data-dir=" + data,
      "--remote-debugging-port=0",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
    ],
    { env: { ...process.env, XDG_CONFIG_HOME: home }, stdio: "ignore" },
  );
  const closed = once(proc, "exit");
  let address;
  for (let i = 0; i < 200 && !address && proc.exitCode === null; i++) {
    await delay(100);
    try {
      const [port, path] = readFileSync(active, "utf8").trim().split("\n");
      if (path) address = "ws://127.0.0.1:" + port + path;
    } catch {
      /* Not written yet. */
    }
  }
  if (!address) throw Error("Obsidian did not start");
  const browser = await chromium.connectOverCDP(address);
  const context = browser.contexts()[0];
  const page = context.pages()[0] ?? (await context.waitForEvent("page"));
  page.setDefaultTimeout(15000);
  page.on("pageerror", (e) => console.error("Obsidian:", e.message));
  const ready = () =>
    page.waitForFunction(
      (root) =>
        window.app?.workspace?.layoutReady &&
        window.app.vault.adapter.getBasePath() === root,
      root,
    );
  await ready();
  // Obsidian asks before it runs plugins in a vault it has not seen.
  const reload = await page.evaluate((vault) => {
    const key = "enable-plugin-" + vault;
    if (localStorage.getItem(key)) return false;
    localStorage.setItem(key, "true");
    return true;
  }, vault);
  if (reload) {
    await page.reload();
    await ready();
  }
  if (phone) {
    await page.setViewportSize({ width: 393, height: 852 });
    if (!(await page.evaluate(() => app.isMobile)))
      await page.evaluate(() => {
        app.emulateMobile(true);
      });
    await page.waitForFunction(
      () => window.app?.isMobile && window.app.workspace?.layoutReady,
    );
  }
  return {
    page,
    kill: () => proc.kill("SIGKILL"),
    async close() {
      if (proc.exitCode !== null) return;
      await page.close({ runBeforeUnload: true }).catch(() => {});
      await browser.close().catch(() => {});
      await Promise.race([closed, delay(1200)]);
      if (proc.exitCode === null) proc.kill();
    },
  };
}
