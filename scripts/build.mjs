import { build } from "esbuild";
import { productId, productName } from "../shared/product.mjs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const out = "dist";
const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
const pkg = JSON.parse(await readFile("package.json", "utf8"));
if (manifest.id !== productId || manifest.name !== productName)
  throw Error("Use the name and ID from shared/product.mjs in manifest.json.");
if (
  manifest.version !== pkg.version ||
  !/^\d+\.\d+\.\d+(?:-beta\.[1-9]\d*)?$/.test(manifest.version)
)
  throw Error(
    "Use the same release or beta version in package.json and manifest.json.",
  );

const browser = {
  bundle: true,
  platform: "browser",
  target: "es2022",
  inject: ["plugin/buffer-shim.ts"],
  metafile: true,
  write: false,
};
// Obsidian installs only main.js, styles.css and the manifest. Keep the
// verifier self-contained so no worker code has to be fetched at runtime.
const worker = await build({
  ...browser,
  entryPoints: ["plugin/key-worker.ts"],
  format: "iife",
  minify: true,
});
const result = await build({
  ...browser,
  entryPoints: ["plugin/paired-only.ts"],
  format: "cjs",
  external: ["obsidian", "electron", "@codemirror/*", "fs", "path", "node:*"],
  define: {
    __KEY_WORKER__: JSON.stringify(worker.outputFiles[0].text),
  },
  minifySyntax: true,
});

const code = result.outputFiles[0].text;
// Server code, scripts and tests must never reach the plugin.
for (const { metafile } of [result, worker])
  for (const { inputs } of Object.values(metafile.outputs))
    for (const [path, { bytesInOutput }] of Object.entries(inputs))
      if (bytesInOutput && /^(?:server|scripts|test)\//.test(path))
        throw Error("Unexpected code in the plugin: " + path);
for (const { imports } of Object.values(result.metafile.outputs))
  for (const { path, kind } of imports)
    if (
      !((path === "fs" || path === "path") && kind === "require-call") &&
      path !== "obsidian" &&
      !path.startsWith("@codemirror/")
    )
      throw Error("Unsupported runtime dependency in the plugin: " + path);

// Obsidian only installs three files. Keep notices with the code they cover.
const packages = new Set();
for (const path of Object.keys({
  ...result.metafile.inputs,
  ...worker.metafile.inputs,
})) {
  const folder = path.match(/^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+/);
  if (folder) packages.add(folder[0]);
}
const notices = [
  productName + " (plugin and shared code) — Apache-2.0",
  await readFile("LICENSE", "utf8"),
];
for (const dir of [...packages].sort()) {
  const { name, version, license } = JSON.parse(
    await readFile(join(dir, "package.json"), "utf8"),
  );
  notices.push(
    name + " " + version + " (" + license + ")",
    await readFile(join(dir, "LICENSE"), "utf8"),
  );
}
const licenses = notices
  .join("\n\n")
  .replaceAll("*/", "* /")
  .replaceAll("\r\n", "\n");
await mkdir(out, { recursive: true });
await writeFile(join(out, "main.js"), code + "\n/*!\n" + licenses + "\n*/\n");
await copyFile("manifest.json", join(out, "manifest.json"));
const styles = await readFile("plugin/styles.css", "utf8");
for (const [, name] of styles.matchAll(
  /\.((?:cobalt-sync-|cs-unlock-)[a-z-]+)/g,
)) {
  if (!code.includes(name)) throw Error("Unused plugin style: " + name);
}
await writeFile(join(out, "styles.css"), styles);
