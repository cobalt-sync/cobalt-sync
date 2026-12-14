// Keep Markdown readable on GitHub. Refresh tracked text after changing the name.
import { readFile, writeFile } from "node:fs/promises";
import { productId, productName } from "../shared/product.mjs";
const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
for (const path of [
  "README.md",
  "DEVELOPMENT.md",
  "ALPHA.md",
  "site/index.html",
  "SELF-HOSTING.md",
  "SECURITY-DESIGN.md",
  "TESTING.md",
  "RECOVERY.md",
  "PLAN.md",
  "ONBOARDING.md",
  "RELEASE.md",
  "walkthrough.html",
]) {
  const original = await readFile(path, "utf8");
  const updated = original.replaceAll(manifest.name, productName);
  if (updated !== original) await writeFile(path, updated);
}
await writeFile(
  "manifest.json",
  JSON.stringify({ ...manifest, id: productId, name: productName }, null, 2) +
    "\n",
);
