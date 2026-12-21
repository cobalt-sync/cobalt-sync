import { build } from "esbuild";
import { productId, productName } from "../shared/product.mjs";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

const paired = process.argv.includes("--paired");
const current = process.argv.includes("--current");
const preview = process.argv.includes("--upgrade-preview");
const release = process.argv.length === 2;
const fixtures = process.argv.includes("--fixtures");
const desktopRecovery = process.argv.includes("--desktop-recovery");
if (
  [paired, current, preview, fixtures, desktopRecovery].filter(Boolean).length >
  1
)
  throw Error("Select one test build");
const out = paired
  ? ".lab/paired"
  : preview
    ? ".lab/upgrade-preview"
    : current
      ? ".lab/current"
      : fixtures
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

const result = await build({
  entryPoints: [
    paired
      ? "plugin/paired-only.ts"
      : current
        ? "plugin/current.ts"
        : "plugin/main.ts",
  ],
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: "es2022",
  inject: ["plugin/buffer-shim.ts"],
  external: ["obsidian", "electron", "@codemirror/*", "fs", "path", "node:*"],
  define: {
    __COBALT_FIXTURES__: String(fixtures),
    __DESKTOP_RECOVERY__: String(desktopRecovery),
    __UPGRADE_PREVIEW__: String(preview || release),
  },
  minifySyntax: true, // Drop the disabled fixture branches without renaming symbols.
  metafile: true,
  write: false,
});

const code = result.outputFiles[0].text;
for (const marker of [
  "cobalt/upgrade/1/",
  "migration-connect",
  "Sync upgrade preview",
  "cobalt/upgrade/check/1",
  "Check files",
  "Run rehearsal",
  "Approve switch",
  "/activate",
]) {
  if (code.includes(marker) !== (preview || release))
    throw Error("Unexpected upgrade code in " + out);
}
if (current || paired) {
  // Inspect only emitted code. Type imports and tree-shaken modules are fine.
  const legacy =
    /^(?:plugin\/(?:channel|main|upgrade)\.ts|shared\/(?:(?:migration|upgrade)-[^/]+|feed|history|vault)\.mjs)$/;
  for (const output of Object.values(result.metafile.outputs))
    for (const [path, input] of Object.entries(output.inputs))
      if (input.bytesInOutput && legacy.test(path))
        throw Error("Legacy sync code in snapshot build: " + path);
  if (code.includes("refresh-snapshot") || code.includes("Check current files"))
    throw Error("Unexpected check command in snapshot build");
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
  !current &&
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
if (preview) {
  // Keep the existing plugin ID, vault settings, state and keychain entry.
  const baseline = process.env.COBALT_BETA_DIR
    ? JSON.parse(
        await readFile(
          join(process.env.COBALT_BETA_DIR, "manifest.json"),
          "utf8",
        ),
      )
    : manifest;
  if (
    baseline.id !== productId ||
    !/^\d+\.\d+\.\d+-beta\.[1-9]\d*$/.test(baseline.version)
  )
    throw Error("Expected a Cobalt Sync beta baseline");
  await writeFile(
    join(out, "manifest.json"),
    JSON.stringify(
      {
        ...manifest,
        version: baseline.version + ".preview.2",
        description:
          "Local upgrade preview. Prepares a private inventory while using your existing sync server.",
      },
      null,
      2,
    ) + "\n",
  );
} else if (current) {
  await writeFile(
    join(out, "manifest.json"),
    JSON.stringify(
      {
        ...manifest,
        id: productId + "-current",
        name: productName + " Snapshot Lab",
        description: "Isolated current-state test vault. Generated data only.",
      },
      null,
      2,
    ) + "\n",
  );
} else if (paired) {
  await writeFile(
    join(out, "manifest.json"),
    JSON.stringify(
      {
        ...manifest,
        version: manifest.version + ".snapshot.1",
        description:
          "Local snapshot test for a vault with a signed writer decision.",
      },
      null,
      2,
    ) + "\n",
  );
} else if (desktopRecovery) {
  await writeFile(
    join(out, "manifest.json"),
    JSON.stringify({ ...manifest, isDesktopOnly: true }, null, 2) + "\n",
  );
} else await copyFile("manifest.json", join(out, "manifest.json"));
await copyFile("plugin/styles.css", join(out, "styles.css"));
