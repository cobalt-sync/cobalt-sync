// Generate a disposable Xcode project containing only the test app and fixtures.
// Usage from the project root: node test/ios-current/prepare.mjs
import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  copyFileSync,
  writeFileSync,
} from "node:fs";
import { resolve, join } from "node:path";
import { networkInterfaces } from "node:os";
import { createLab } from "../current-lab.mjs";
import { currentRelay } from "../lab-relay.mjs";
import { clients } from "../../scripts/fixtures.mjs";
import { fixture } from "../bench/current-fixture.mjs";
import { id } from "../../shared/wire.mjs";

const root = resolve("test/ios-current");
mkdirSync(".lab", { recursive: true, mode: 0o700 });
const dir = mkdtempSync(resolve(".lab/phone-"));
const bundle = "dev.cobalt.snapshotlab.t" + id().slice(0, 12);
const {
  devices: [owner, reader],
  roster,
} = clients(2);
const count = process.argv.includes("--xl")
  ? 10000
  : process.argv.includes("--large")
    ? 5000
    : 1000;
const lan = process.argv.includes("--lan");
const staged = process.argv.indexOf("--payload");
const compare = process.argv.includes("--samples-only")
  ? "samples"
  : process.argv.includes("--compare");
const rolling = process.argv.includes("--budgeted")
  ? "budgeted"
  : process.argv.includes("--rolling");
if (rolling && (compare || staged < 0))
  throw Error("Use --rolling or --budgeted with a full --payload only");
if (compare && staged < 0)
  throw Error("Comparison needs --payload from --stage-vault");
let network;
if (lan && staged >= 0)
  throw Error("Choose either the network or the index test");
if (lan) {
  const host = networkInterfaces().en0?.find(
    (x) => x.family === "IPv4" && !x.internal,
  )?.address;
  if (!host || !/^(10\.|192\.168\.|172\.(1[6-9]|2[0-9]|3[01])\.)/.test(host))
    throw Error("No private Wi-Fi interface");
  const lab = createLab(":memory:", owner, [reader], count);
  const relay = await currentRelay(roster, lab.remote, 0, host);
  network = {
    host,
    port: relay.port,
    count,
    path: fixture(0, 0).path,
    text: fixture(0, 0).text,
  };
  let ended = false;
  async function close() {
    if (ended) return;
    ended = true;
    await relay.close();
    console.log(
      "LAN_RESULT",
      JSON.stringify({
        uploaded:
          lab.view.files.get(lab.slots[0]).text === "Edited offline on phone",
        bodies: lab.stats.bodies,
      }),
    );
    lab.db.close();
  }
  setTimeout(close, 240000).unref();
  process.on("SIGINT", close);
  process.on("SIGTERM", close);
}
if (staged >= 0) {
  const src = resolve(process.argv[staged + 1]);
  if (!src.startsWith(resolve(".lab/decade-")) || !src.endsWith("/payload"))
    throw Error("Expected generated index fixtures");
  cpSync(src, join(dir, "payload"), { recursive: true });
}
const files = Array.from({ length: lan || staged >= 0 ? 0 : count }, (_, i) => {
  const file = fixture(i, 0);
  return file.bytes
    ? { path: file.path, bytes: file.bytes.toString("base64") }
    : file;
});
const result = await build({
  entryPoints: [join(root, "client.mjs")],
  alias: { obsidian: join(root, "obsidian.mjs") },
  external: ["fs", "path"],
  inject: ["plugin/buffer-shim.ts"],
  platform: "browser",
  target: "es2022",
  bundle: true,
  write: false,
});
for (const file of ["Host.swift", "PhoneTests.swift"])
  copyFileSync(join(root, file), join(dir, file));
writeFileSync(
  join(dir, "lab.html"),
  `<!doctype html><meta name="viewport" content="width=device-width"><title>Cobalt Sync</title>
<style>body{font:17px system-ui;margin:5rem 1.5rem;color-scheme:light dark}</style><h2>Cobalt Sync</h2><p>Checking ${staged >= 0 ? "the generated decade fixtures" : count.toLocaleString("en-US") + " generated files"} in a temporary folder.</p>
<script>window.onerror=(message)=>webkit.messageHandlers.disk.postMessage({op:"failure",path:"",value:String(message)});
window.fixture=${JSON.stringify({ owner: lan || staged >= 0 ? undefined : owner, client: { ...reader, inviter: owner.device }, files, network, staged: staged >= 0, compare, rolling }).replaceAll("<", "\\u003c")};
</script><script>${result.outputFiles[0].text.replaceAll("</script", "<\\/script")}</script>`,
  { mode: 0o600 },
);
writeFileSync(
  join(dir, "project.yml"),
  `name: SnapshotLab
options:
  deploymentTarget:
    iOS: '17.0'
settings:
  GENERATE_INFOPLIST_FILE: YES
  SWIFT_VERSION: 5.0
  TARGETED_DEVICE_FAMILY: '1'
targets:
  SnapshotLab:
    type: application
    platform: iOS
    sources: [Host.swift]
    settings:
      PRODUCT_BUNDLE_IDENTIFIER: ${bundle}
      INFOPLIST_KEY_CFBundleDisplayName: Cobalt Lab
      ${lan ? "INFOPLIST_KEY_NSLocalNetworkUsageDescription: Test encrypted sync with your Mac using only generated files." : ""}
      INFOPLIST_KEY_UILaunchScreen_Generation: YES
  PhoneTests:
    type: bundle.unit-test
    platform: iOS
    sources:
      - PhoneTests.swift
      - lab.html
      ${staged >= 0 ? "- path: payload\n        type: folder" : ""}
    settings:
      PRODUCT_BUNDLE_IDENTIFIER: ${bundle}.tests
    dependencies:
      - target: SnapshotLab
schemes:
  SnapshotLab:
    build:
      targets:
        SnapshotLab: all
    test:
      targets: [PhoneTests]
`,
);
execFileSync("xcodegen", ["generate"], { cwd: dir });
console.log(dir);
