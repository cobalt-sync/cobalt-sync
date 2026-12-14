import { chromium } from "playwright";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { note } from "./fixtures.mjs";

export async function launch(
  client,
  hidden = true,
  { phone, env = {}, emptyVault = false } = {},
) {
  const exe =
    process.env.OBSIDIAN_EXE ||
    (process.platform === "darwin" &&
      "/Applications/Obsidian.app/Contents/MacOS/Obsidian") ||
    join(
      process.env.LOCALAPPDATA || "",
      "Programs",
      "Obsidian",
      "Obsidian.exe",
    );
  if (!existsSync(exe))
    throw Error("Set OBSIDIAN_EXE to the Obsidian desktop executable");
  const { profile, vaultId, root, config, home } = client;
  const active = join(profile, "DevToolsActivePort");
  rmSync(active, { force: true });
  const proc = spawn(
    exe,
    [
      "--user-data-dir=" + profile,
      "--remote-debugging-port=0",
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      // macOS stops animation frames for occluded or off-screen windows,
      // which stalls Playwright's default waitForFunction polling.
      "--disable-backgrounding-occluded-windows",
      // With HOME pointed at the throwaway profile, macOS has no login
      // keychain and Electron blocks on safe storage. Never touch the real one.
      ...(process.platform === "darwin" ? ["--use-mock-keychain"] : []),
      ...(hidden ? ["--window-position=-3000,-3000"] : []),
    ],
    {
      env: {
        ...process.env,
        APPDATA: home,
        XDG_CONFIG_HOME: home,
        ...(process.platform === "darwin" ? { HOME: home } : {}),
        COBALT_SYNC_FIXTURE: config,
        ...env,
      },
      windowsHide: hidden,
      stdio: "ignore",
    },
  );
  const closed = once(proc, "exit");
  let browser, page;
  const app = {
    waitForEvent: () => closed,
    async close() {
      if (proc.exitCode !== null) return;
      await page?.close({ runBeforeUnload: true }).catch(() => {});
      await browser?.close().catch(() => {});
      await Promise.race([closed, delay(1200)]);
      if (proc.exitCode === null && !proc.killed) proc.kill();
    },
  };
  try {
    // Chromium exposes the file before it finishes writing both lines.
    // On Windows the writer may still hold an exclusive lock.
    let port, path;
    for (let i = 0; i < 150 && proc.exitCode === null; i++) {
      try {
        [port, path] = readFileSync(active, "utf8").trim().split(/\r?\n/);
        if (/^\d+$/.test(port) && path?.startsWith("/devtools/browser/")) break;
      } catch (err) {
        if (!["ENOENT", "EBUSY", "EPERM"].includes(err.code)) throw err;
      }
      await delay(100);
    }
    if (!/^\d+$/.test(port) || !path?.startsWith("/devtools/browser/"))
      throw Error("Obsidian did not publish a debugging endpoint");
    browser = await chromium.connectOverCDP("ws://127.0.0.1:" + port + path, {
      timeout: 10000,
    });
    const context = browser.contexts()[0];
    page =
      context.pages()[0] ||
      (await context.waitForEvent("page", { timeout: 12000 }));
    page.setDefaultTimeout(10000);
    page.on("pageerror", (e) =>
      console.error("Renderer:", e.message.slice(0, 140)),
    );
    page.on("console", (m) => {
      if (
        m.type() === "error" &&
        !m.text().startsWith("WebSocket connection to 'ws://127.0.0.1")
      )
        console.error("Obsidian:", m.text().slice(0, 200));
    });
    const check = async () => {
      await page.waitForFunction(
        () =>
          !!window.app?.vault?.adapter?.getBasePath &&
          window.app.workspace?.layoutReady,
      );
      const actual = await page.evaluate(() => app.vault.adapter.getBasePath());
      if (actual !== root) throw Error("Test vault mismatch, stopping.");
    };
    await check();
    // Only this generated profile and vault ID, never a system profile.
    const reload = await page.evaluate((id) => {
      const key = "enable-plugin-" + id;
      if (localStorage.getItem(key) === "true") return false;
      localStorage.setItem(key, "true");
      return true;
    }, vaultId);
    if (reload) {
      await page.reload();
      await check();
    }
    if (phone) {
      await page.setViewportSize(phone);
      if (!(await page.evaluate(() => app.isMobile))) {
        await page.evaluate(() => {
          app.emulateMobile(true);
        });
      }
      await page.waitForFunction(
        () =>
          window.app?.isMobile &&
          document.body.classList.contains("is-phone") &&
          window.app.workspace?.layoutReady,
      );
      await check();
    }
    if (emptyVault) return { app, page };
    await page.waitForFunction(
      (name) => window.app.vault.getFileByPath(name),
      note,
    );
    await page.evaluate(async (name) => {
      await app.workspace
        .getLeaf(false)
        .openFile(app.vault.getFileByPath(name));
    }, note);
    if (!phone) {
      await page.waitForSelector(".cobalt-sync-status", {
        state: "attached",
        timeout: 4000,
      });
    }
    await page.waitForSelector(".markdown-source-view .cm-content");
    return { app, page };
  } catch (err) {
    console.error(
      await page
        ?.evaluate(() => [
          Object.keys(app.plugins.manifests),
          Object.keys(app.plugins.plugins),
          Object.keys(localStorage).filter((k) => k.includes("plugin")),
          app.appId,
          !!process.env.COBALT_SYNC_FIXTURE,
        ])
        .catch(() => {}),
    );
    console.error(
      (
        await page
          ?.locator("body")
          .innerText()
          .catch(() => "")
      )?.slice(-420),
    );
    await app.close().catch(() => {});
    throw err;
  }
}
