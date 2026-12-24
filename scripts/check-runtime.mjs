// Inspect both Node entry points, including imports that bundling could discard.
// Node loads the original files in Docker. No build-time tree shaking there.
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { deepStrictEqual, equal } from "node:assert/strict";

const { metafile } = await build({
  entryPoints: [
    "server/main.mjs",
    "server/reset-sign-in.mjs",
    "server/snapshot-backup-worker.mjs",
  ],
  platform: "node",
  format: "esm",
  packages: "external",
  outdir: "dist",
  write: false,
  bundle: true,
  metafile: true,
});
const modules = Object.keys(metafile.inputs).sort();
const dependencies = new Set();
for (const { imports } of Object.values(metafile.inputs)) {
  for (const { path, external } of imports) {
    if (!external || path.startsWith("node:")) continue;
    const count = path.startsWith("@") ? 2 : 1;
    dependencies.add(path.split("/").slice(0, count).join("/"));
  }
}
const pkg = JSON.parse(readFileSync("package.json", "utf8"));
deepStrictEqual(
  Object.keys(pkg.dependencies).sort(),
  [...dependencies].sort(),
  "Only packages imported by the snapshot server belong in dependencies",
);
const context = [
  "Dockerfile",
  "LICENSE",
  "package.json",
  "package-lock.json",
  "server/LICENSE",
  ...modules,
];
const ignore = ["**", ...context.map((path) => "!" + path)].join("\n") + "\n";
if (process.argv.includes("--print")) process.stdout.write(ignore);
else {
  equal(
    readFileSync(".dockerignore", "utf8").replaceAll("\r\n", "\n"),
    ignore,
    "Docker context changed. Review node scripts/check-runtime.mjs --print",
  );
  console.log(
    "Verified",
    modules.length,
    "runtime modules and",
    dependencies.size,
    "direct server dependencies.",
  );
}
