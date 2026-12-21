import { build } from "esbuild";
import { productId, productName } from "../shared/product.mjs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const out = "dist";
const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
const pkg = JSON.parse(await readFile("package.json", "utf8"));
if (manifest.id !== productId || manifest.name !== productName)
  throw Error(
    "Run node scripts/product-docs.mjs to refresh the plugin identity.",
  );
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
    __COBALT_FIXTURES__: "false",
    __DESKTOP_RECOVERY__: "false",
    __KEY_WORKER__: JSON.stringify(worker.outputFiles[0].text),
  },
  minifySyntax: true, // Drop the disabled fixture branches without renaming symbols.
});

const code = result.outputFiles[0].text;
for (const marker of [
  "cobalt/upgrade/1/",
  "Sync upgrade preview",
  "upgrade-preview",
  "/v1/claim",
  "/v1/device-request",
  "/v1/auth",
  "ConnectModal",
  "Use recovery passkey",
  "cobalt/upgrade/check/1",
  "Check files",
  "Run rehearsal",
  "rehearsal",
  "migration-source",
  "migration-export",
  "migration-connect",
  "migration-return",
  "recoverDecision",
  "Waiting for signed activation",
  "Approve switch",
  "/activate",
]) {
  if (code.includes(marker)) throw Error("Unexpected upgrade code in " + out);
}
{
  // Inspect only emitted code. Type imports and tree-shaken modules are fine.
  const legacy =
    /^(?:plugin\/(?:channel|main|upgrade)\.ts|shared\/(?:(?:migration|upgrade)-[^/]+|feed|history|vault)\.mjs)$/;
  for (const output of [
    ...Object.values(result.metafile.outputs),
    ...Object.values(worker.metafile.outputs),
  ])
    for (const [path, input] of Object.entries(output.inputs))
      if (
        input.bytesInOutput &&
        (legacy.test(path) || /^(?:server|scripts|test)\//.test(path))
      )
        throw Error("Legacy sync code in snapshot build: " + path);
  if (code.includes("refresh-snapshot") || code.includes("Check current files"))
    throw Error("Unexpected check command in snapshot build");
}
{
  for (const output of Object.values(result.metafile.outputs)) {
    for (const { path, kind } of output.imports) {
      if (
        !((path === "fs" || path === "path") && kind === "require-call") &&
        path !== "obsidian" &&
        !path.startsWith("@codemirror/")
      )
        throw Error(
          "Unsupported runtime dependency in community build: " + path,
        );
    }
  }
}
if (
  /COBALT_SYNC_(FIXTURE|MOBILE_IO)|device\.json|checkpoint\.json|Field notes\.md|shared\/node-(disk|store)\.mjs/.test(
    code,
  )
)
  throw Error("Test device provisioning leaked into the release bundle.");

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
