import { chromium } from "playwright";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";

const browser = await chromium.launch();
try {
  // Rasterize the same vector used by the site and the server dashboard.
  const page = await browser.newPage({
    reducedMotion: "reduce",
    viewport: { width: 1024, height: 1024 },
  });
  await page.goto(pathToFileURL(resolve("site/cobalt.svg")).href);
  await page.screenshot({ path: "site/cobalt.png", omitBackground: true });
  await page.setViewportSize({ width: 1200, height: 630 });
  await page.goto(pathToFileURL(resolve("site/index.html")).href);
  await page.addStyleTag({
    content: `
    .paper .hero { height:630px; min-height:0; }
    .hero nav,.hero .github,.intro p,.actions,#motion {display:none!important}
    .hero .bar { position:absolute;left:66px;top:56px;padding:0;margin:0;height:auto; }
    .hero .brand {font-size:28px}
    .hero .brand img {width:44px;height:44px}
    .paper .intro {position:absolute;left:66px;top:199px;margin:0}
    .paper .intro h1 { font-size:82px; margin:0 }
    .alternate {width:570px;top:50%;left:74%}
    .alternate * {animation:none!important}
  `,
  });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: "site/cover.png", animations: "disabled" });
} finally {
  await browser.close();
}
