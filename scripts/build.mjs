import { build } from "esbuild";
import { productId, productName } from "../shared/product.mjs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const fixtures = process.argv.includes("--fixtures");
const desktopRecovery = process.argv.includes("--desktop-recovery");
const out = fixtures
  ? ".lab/plugin"
  : desktopRecovery
    ? ".lab/desktop-recovery"
    : "dist";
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

// Only the universal private beta includes the read-only upgrade preview.
const preview =
  !fixtures && !desktopRecovery && manifest.version.includes("-beta.");
const result = await build({
  entryPoints: ["plugin/main.ts"],
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: "es2022",
  inject: ["plugin/buffer-shim.ts"],
  external: ["obsidian", "electron", "@codemirror/*", "fs", "path", "node:*"],
  define: {
    __UPGRADE_PREVIEW__: String(preview),
    __COBALT_FIXTURES__: String(fixtures),
    __DESKTOP_RECOVERY__: String(desktopRecovery),
  },
  minifySyntax: true, // Drop the disabled fixture branches without renaming symbols.
  metafile: true,
  write: false,
});

const code = result.outputFiles[0].text;
if (
  [
    "migration-ready",
    "migration-return",
    "migration-activate",
    "migrateOnLoopback",
    "confirmActivation",
  ].some((marker) => code.includes(marker))
)
  throw Error("Activation code in a rehearsal-only plugin");
for (const marker of [
  "migration-connect",
  "migration-rehearsal",
  "rehearsal-receipt",
  "Run rehearsal",
  "cobalt/upgrade/1/",
  "Sync upgrade preview",
  "cobalt/upgrade/check/1",
  "Check files",
]) {
  if (code.includes(marker) !== preview)
    throw Error("Unexpected upgrade preview contents in " + out);
}
if (!fixtures && !desktopRecovery) {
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
  !fixtures &&
  /COBALT_SYNC_(FIXTURE|MOBILE_IO)|device\.json|checkpoint\.json|Field notes\.md|shared\/node-(disk|store)\.mjs/.test(
    code,
  )
)
  throw Error("Test device provisioning leaked into the release bundle.");

// Obsidian only installs three files. Keep notices with the code they cover.
const packages = new Set();
for (const path of Object.keys(result.metafile.inputs)) {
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
if (desktopRecovery) {
  await writeFile(
    join(out, "manifest.json"),
    JSON.stringify({ ...manifest, isDesktopOnly: true }, null, 2) + "\n",
  );
} else await copyFile("manifest.json", join(out, "manifest.json"));
await copyFile("plugin/styles.css", join(out, "styles.css"));
