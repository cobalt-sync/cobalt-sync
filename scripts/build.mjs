import { build } from "esbuild";
import { productId, productName } from "../shared/product.mjs";
import { copyFile, readFile, writeFile } from "node:fs/promises";
// One bundle for desktop and mobile. Node modules are only required lazily on
// the desktop path, so they stay external and never load on a phone.
await build({
  entryPoints: ["plugin/main.ts"],
  outfile: "dist/main.js",
  bundle: true,
  // Keep the bundled QR decoder's Apache license with the mobile plugin.
  footer: {
    js:
      "/* jsQR\n" +
      (await readFile("node_modules/jsqr/LICENSE", "utf8")) +
      "\n*/",
  },
  format: "cjs",
  platform: "browser",
  target: "es2022",
  inject: ["plugin/buffer-shim.ts"],
  external: ["obsidian", "electron", "@codemirror/*", "fs", "path", "node:*"],
});
const manifest = JSON.parse(await readFile("plugin/manifest.json", "utf8"));
await writeFile(
  "dist/manifest.json",
  JSON.stringify({ ...manifest, id: productId, name: productName }, null, 2) +
    "\n",
);
await copyFile("plugin/styles.css", "dist/styles.css");
