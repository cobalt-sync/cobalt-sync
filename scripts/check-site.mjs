import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "node:http";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { extname, join } from "node:path";

// Serves addresses without .html, like the real host.
const types = {
  ".css": "text/css",
  ".html": "text/html",
  ".js": "text/javascript",
  ".svg": "image/svg+xml",
};
const server = createServer((req, res) => {
  const path = new URL(req.url, "http://site").pathname;
  const file = [path, path + ".html", path.replace(/\/$/, "/index.html")].find(
    (p) => extname(p) && existsSync(join("dist/site", p)),
  );
  res.writeHead(file ? 200 : 404, {
    "Content-Type": types[extname(file ?? "")] ?? "",
  });
  res.end(file && readFileSync(join("dist/site", file)));
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const origin = "http://127.0.0.1:" + server.address().port;
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (req) => {
    if (!req.url().startsWith(origin)) errors.push(req.url());
  });
  page.on("requestfailed", (req) => errors.push(req.url()));
  page.on("response", (res) => {
    if (res.status() >= 400) errors.push(res.status() + " " + res.url());
  });
  await page.goto(origin + "/");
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
  const dashboard = readFileSync("server/core/shell.mjs", "utf8");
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
  }
  assert.equal(
    await page.locator("#motion").getAttribute("aria-label"),
    "Play animation",
  );
  const paused = () =>
    page
      .locator(".paperstack")
      .evaluate((e) => getComputedStyle(e).animationPlayState);
  assert(await page.locator(".paperstack").isVisible());
  assert.equal(await paused(), "paused");
  await page.evaluate(() => scrollTo({ top: 0, behavior: "instant" }));
  await page.locator("#motion").click();
  assert.equal(
    await page.locator("#motion").getAttribute("aria-label"),
    "Pause animation",
  );
  assert(!(await page.locator("body.still").count()));
  for (const mode of ["conflict", "offline", "live"]) {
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
  const ids = new Map();
  const links = new Set();
  async function collect(path) {
    const found = await page.evaluate(() => [
      [...document.querySelectorAll("[id]")].map((e) => e.id),
      [...document.links].map((a) => a.href),
    ]);
    ids.set(path, found[0]);
    for (const href of found[1]) if (href.startsWith(origin)) links.add(href);
  }
  await collect("/");
  const guides = readdirSync("docs").map((file) => file.replace(".md", ""));
  for (const guide of guides) {
    const path = "/docs/" + (guide === "index" ? "" : guide);
    await page.goto(origin + path);
    assert.equal(await page.locator("h1").count(), 1);
    assert.equal(await page.locator("aside [aria-current]").count(), 1);
    assert.equal(
      await page.locator('link[rel="canonical"]').getAttribute("href"),
      "https://cobaltsync.app" + path,
    );
    for (const width of [320, 390, 768, 861, 1440]) {
      await page.setViewportSize({ width, height: 844 });
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth),
        width,
        path + " is too wide at " + width,
      );
    }
    await collect(path);
  }
  for (const href of links) {
    const { pathname, hash } = new URL(href);
    assert(ids.has(pathname), "Broken link " + pathname);
    assert(
      !hash || ids.get(pathname).includes(hash.slice(1)),
      "Broken link " + pathname + hash,
    );
  }
  assert.deepEqual(errors, []);
  console.log(
    `Site passed. Home page, ${guides.length} guides, ${links.size} links, widths, motion, encryption demo, no outside requests.`,
  );
} finally {
  await browser.close();
  server.close();
}
