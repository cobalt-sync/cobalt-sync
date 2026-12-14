import assert from "node:assert/strict";
import { chromium } from "playwright";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";

const browser = await chromium.launch();
try {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (req) => {
    if (!req.url().startsWith("file:")) errors.push(req.url());
  });
  page.on("requestfailed", (req) => errors.push(req.url()));
  await page.goto(pathToFileURL(resolve("site/index.html")).href);
  const homepage = "https://cobaltsync.app/";
  const meta = (name) =>
    page.locator('meta[property="' + name + '"]').getAttribute("content");
  assert.equal(
    await page.locator('link[rel="canonical"]').getAttribute("href"),
    homepage,
  );
  assert.equal(await meta("og:url"), homepage);
  assert.equal(await meta("og:image"), new URL("cover.png", homepage).href);
  const cover = readFileSync("site/cover.png");
  assert.equal(await meta("og:image:width"), String(cover.readUInt32BE(16)));
  assert.equal(await meta("og:image:height"), String(cover.readUInt32BE(20)));
  await page.evaluate(() => document.fonts.ready);
  assert(
    await page.evaluate(() =>
      [...document.fonts].every((face) => face.status === "loaded"),
    ),
  );
  const logo = readFileSync("site/cobalt.svg", "utf8").match(/<path [^>]+>/g);
  // Both diagonal slots have the same normal width as the vertical slot.
  const [x0, y0, x1, y1, x2, y2, x3, y3] = logo[1]
    .split('d="M')[1]
    .split("C")[0]
    .split(" ")
    .map(Number);
  // The shackle tips lie on 2x + 3y = 186 (left) and 238 (right).
  assert(
    logo[0].includes("M10 55.3333V29") &&
      logo[0].includes("70 29V32.6667L47 48V28") &&
      logo[0].includes("33 28V40Z"),
  );
  const gap = 47 - x1;
  assert.deepEqual([x0, x3], [10, 70]);
  assert.equal(x1 - x0, x3 - x2);
  assert.equal(x1, 40);
  assert.equal(x1, x2);
  assert.equal(gap, 7);
  for (const [x, y, intercept] of [
    [x0, y0, 186],
    [x1, y1, 186],
    [x2, y2, 238],
    [x3, y3, 238],
  ]) {
    assert(Math.abs((2 * x + 3 * y - intercept) / Math.sqrt(13) - gap) < 0.001);
  }
  const dashboard = readFileSync("server/core/pages.mjs", "utf8");
  assert(logo.length && logo.every((path) => dashboard.includes(path)));
  for (const width of [320, 375, 390, 540, 561, 720, 768, 1024, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth),
      width,
    );
    assert(
      await page.evaluate(
        () =>
          document.querySelector("h1").getBoundingClientRect().bottom <
          document.querySelector(".actions").getBoundingClientRect().top,
      ),
    );
    await page.locator("#open").click();
    assert(await page.locator("dialog").isVisible());
    assert(
      await page
        .locator("dialog")
        .evaluate((d) => d.scrollWidth <= d.clientWidth + 1),
    );
    await page.keyboard.press("Escape");
    assert(!(await page.locator("dialog").isVisible()));
  }
  assert.equal(
    await page.locator("#motion").getAttribute("aria-label"),
    "Play animation",
  );
  await page.locator("#motion").click();
  assert(await page.locator(".paperstack").isVisible());
  await page.goto(
    pathToFileURL(resolve("site/index.html")).href + "?look=lake",
  );
  await page.locator("#motion").click();
  const lake = () =>
    page.locator("#lake").evaluate((c) => c.toDataURL("image/png"));
  const a = await lake();
  await page.waitForTimeout(250);
  assert((await lake()) !== a);
  await page.locator("#motion").click();
  const still = await lake();
  await page.waitForTimeout(210);
  assert((await lake()) === still);
  for (const mode of ["history", "offline", "live"]) {
    await page.locator('[data-scene="' + mode + '"]').click();
    assert.equal(await page.locator(".stage").getAttribute("data-mode"), mode);
    assert.equal(await page.locator("#options [aria-pressed=true]").count(), 1);
  }
  const sample = page.locator("#sample"),
    output = page.locator("#cipher");
  const remember = await output.textContent();
  const message = "Sample note only";
  await sample.fill(message);
  await page.waitForFunction(
    (previous) => document.querySelector("#cipher").textContent !== previous,
    remember,
    { timeout: 3000 },
  );
  assert.equal(
    Buffer.from(await output.textContent(), "base64").length,
    Buffer.byteLength(message) + 28,
  );
  assert.equal(
    await page.evaluate(() => localStorage.length + sessionStorage.length),
    0,
  );
  for (const summary of await page.locator("summary").all()) {
    await summary.click();
    assert(await summary.evaluate((s) => s.parentElement.open));
  }
  const badLinks = await page.evaluate(
    () =>
      [...document.links].filter(
        (a) =>
          a.getAttribute("href").startsWith("#") &&
          !document.getElementById(a.hash.slice(1)),
      ).length,
  );
  assert.equal(badLinks, 0);
  await page.goto(pathToFileURL(resolve("designs.html")).href);
  for (const look of ["orbit", "lake", "paper"]) {
    await page.locator("[data-look=" + look + "]").click();
    await page
      .frameLocator("iframe")
      .locator("body." + look)
      .waitFor({ timeout: 5000 });
  }
  assert.deepEqual(errors, []);
  console.log(
    "Site passed. Nine widths, motion, keyboard, feature scenes, encryption, links, no network requests.",
  );
} finally {
  await browser.close();
}
