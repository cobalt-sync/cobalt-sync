// Replace the three plugin files in a disposable, normally enrolled profile.
// Keep the original beta keychain, pause preference, unsent upload and history.
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { setup } from "../scripts/fixtures.mjs";
import { launch } from "../scripts/desktop.mjs";
import { setupLink } from "../shared/pairing.mjs";
import { startSyncServer } from "../server/sync-server.mjs";
import { fixture } from "./bench/current-fixture.mjs";

if (!existsSync("dist/main.js"))
  execFileSync(process.execPath, ["scripts/build.mjs"]);
const baseline = process.env.COBALT_BETA_DIR || "dist";
const beta = JSON.parse(readFileSync(join(baseline, "manifest.json")));
const baselineCode = readFileSync(join(baseline, "main.js"), "utf8");
const hasPreview = baselineCode.includes("cobalt/upgrade/1/");
const preview = JSON.parse(readFileSync(".lab/upgrade-preview/manifest.json"));
assert.equal(preview.id, beta.id);
assert.equal(preview.version, beta.version + ".preview.2");
// Beta.14 may rehearse but cannot sign a writer change.
if (beta.version === "0.1.1-beta.14") {
  assert(baselineCode.includes("Run rehearsal"));
  assert(baselineCode.includes("migration-connect"));
} else assert(!baselineCode.includes("migration-connect"));
for (const marker of ["migration-ready", "Approve switch", "/activate"])
  assert(!baselineCode.includes(marker));
const report = { beta: beta.version, preview: preview.version, checks: [] };
const lab = setup(1);
let server = await startSyncServer({ dir: lab.serverDir });
let running, page;
const [client] = lab.prepare(server.port);
const plugin = join(client.root, ".obsidian/plugins/cobalt-sync");
const head = join(plugin, "upgrade-preview/inventory.json");
async function open(phone = false) {
  const instance = await launch(client, true, {
    emptyVault: true,
    ...(phone ? { phone: { width: 393, height: 852 } } : {}),
  });
  running = instance.app;
  page = instance.page;
}
function install(build) {
  for (const file of ["main.js", "styles.css", "manifest.json"])
    copyFileSync(join(build, file), join(plugin, file));
}
async function replace(build, phone = false) {
  await running.close();
  install(build);
  await open(phone);
}
async function state() {
  return page.evaluate(() => {
    const t = app.plugins.plugins["cobalt-sync"];
    return (
      t?.channel && {
        device: t.c.device,
        space: t.c.space,
        feed: t.files.history.count,
        label: t.label,
        queued: t.channel.pending,
        paused: t.channel.paused,
        sharing: t.books.sharing,
        files: t.files.disk.size,
        preview: t.upgrade?.message,
        rehearsal: t.channel.rehearsal,
        version: t.manifest.version,
      }
    );
  });
}
async function until(reason, predicate) {
  let last;
  for (let start = Date.now(); Date.now() - start < 30000;) {
    last = await state();
    if (last && predicate(last)) {
      console.log("PASS", reason);
      report.checks.push(reason);
      return last;
    }
    await delay(120);
  }
  throw Error(
    "Timeout " + reason + " · " + last?.label + " · " + last?.preview,
  );
}
const current = (s) => s.label === "Up to date";
async function check() {
  await page.evaluate(() => app.plugins.plugins["cobalt-sync"].openSettings());
  let button;
  for (let i = 0; i < 100 && !button; i++) {
    for (const p of page.context().pages()) {
      const b = p.getByRole("button", { name: "Check files", exact: true });
      if (await b.count().catch(() => 0)) button = b;
    }
    if (!button) await delay(100);
  }
  assert.ok(button, "Missing upgrade preview control");
  await button.click();
  const result = await until(
    "Local verification matches all synced files",
    (s) => s.preview?.startsWith("Local files matched"),
  );
  const code = result.preview.match(
    /Checkpoint ([A-F0-9]{4}(?:-[A-F0-9]{4}){3})$/,
  )?.[1];
  assert.ok(code, "A full check should show a comparison code");
  await page.evaluate(() => app.setting.close());
  return code;
}
try {
  const image = fixture(18, 2);
  const imagePath = join(client.root, "Media/Example.png");
  writeFileSync(imagePath, image.bytes);
  install(baseline);
  await open();
  const { code } = await server.vault.newSetupCode();
  await page.evaluate(
    (link) => app.plugins.plugins["cobalt-sync"].openLink(link),
    setupLink("http://127.0.0.1:" + server.port, code),
  );
  const modal = page.locator(".modal.cobalt-sync-connect");
  await modal.locator("input[placeholder='Your name']").fill("Maya Chen");
  await modal.locator("button.mod-cta").click();
  await until(
    "Beta connects to the original loopback server",
    (s) => current(s) && s.files === 2,
  );
  await page.locator(".modal.cobalt-sync-kit button.mod-cta").click();
  await page.evaluate(async () => {
    const t = app.plugins.plugins["cobalt-sync"];
    t.setSharing(false);
    await t.toggle();
    await app.vault.create("Pending.md", "Written before the upgrade");
  });
  const paused = await until(
    "Paused beta has an unsent note",
    (s) => s.paused && s.queued > 0,
  );
  await page.evaluate(() =>
    app.plugins.plugins["cobalt-sync"].store.checkpoint(),
  );
  assert.ok(!existsSync(head));
  await replace(".lab/upgrade-preview");
  const upgraded = await until(
    "Preview retains the pause setting and pending upload",
    (s) =>
      s.version === preview.version && s.paused && s.queued === paused.queued,
  );
  assert.equal(upgraded.device, paused.device);
  assert.equal(upgraded.space, paused.space);
  assert.equal(upgraded.sharing, false);
  assert.ok(!existsSync(head));
  await page.evaluate(() => app.plugins.plugins["cobalt-sync"].toggle());
  const saved = await until(
    "Pending upload confirmed before background indexing",
    (s) =>
      current(s) &&
      !s.queued &&
      s.files === 3 &&
      s.preview?.startsWith("Index saved"),
  );
  assert.equal(saved.feed, paused.feed);
  assert.equal(
    readFileSync(join(client.root, "Pending.md"), "utf8"),
    "Written before the upgrade",
  );
  assert.deepEqual(readFileSync(imagePath), image.bytes);
  const checkpoint = await check();
  const cached = readFileSync(head);
  await replace(".lab/upgrade-preview", true);
  const resumed = await until(
    "Phone layout reopens the same index and account",
    (s) => current(s) && s.preview?.startsWith("Index saved"),
  );
  assert.equal(resumed.device, paused.device);
  assert.equal(resumed.feed, saved.feed);
  assert.deepEqual(readFileSync(head), cached);
  assert.equal(await check(), checkpoint);
  await page.evaluate(async () => {
    const adapter = app.vault.adapter;
    const write = adapter.write;
    window.restoreIndexWrites = () => {
      adapter.write = write;
    };
    adapter.write = function (path, ...args) {
      if (path.includes("/upgrade-preview/"))
        throw Error("Simulated cache write failure");
      return write.call(this, path, ...args);
    };
    const f = app.vault.getFileByPath("Pending.md");
    await app.vault.modify(f, "Written after the upgrade");
  });
  const edited = await until(
    "A preview storage failure leaves the ordinary edit synced",
    (s) =>
      current(s) && s.feed > saved.feed && s.preview?.includes("Check storage"),
  );
  assert.deepEqual(readFileSync(head), cached);
  await page.evaluate(() => window.restoreIndexWrites());
  assert.notEqual(await check(), checkpoint);
  assert.notDeepEqual(readFileSync(head), cached);
  // Install an operator-enabled server on the same address. The plugin
  // discovers the rehearsal only on the authenticated beta connection.
  const port = server.port;
  await running.close();
  running = undefined;
  await server.close();
  server = await startSyncServer({
    dir: lab.serverDir,
    port,
    rehearsal: { dir: lab.serverDir, owner: edited.device },
  });
  await open();
  await until(
    "Paired beta server advertises an isolated rehearsal",
    (s) => current(s) && s.rehearsal,
  );
  await check();
  await page.evaluate(() => app.plugins.plugins["cobalt-sync"].openSettings());
  await page
    .getByRole("button", { name: "Run rehearsal", exact: true })
    .click();
  await until(
    "Verified an encrypted server copy while beta stayed active",
    (s) =>
      current(s) &&
      s.feed === edited.feed &&
      s.preview?.startsWith("Every device verified"),
  );
  await page.evaluate(() => app.setting.close());
  const finalIndex = readFileSync(head);
  await replace(baseline);
  const reverted = await until(
    "Beta reopens after rollback without enrollment",
    (s) => s.version === beta.version && current(s) && s.files === 3,
  );
  assert.equal(reverted.device, paused.device);
  assert.equal(reverted.space, paused.space);
  assert.equal(reverted.feed, edited.feed);
  if (hasPreview) {
    await until("Original beta reuses the preview index", (s) =>
      s.preview?.startsWith("Index saved"),
    );
  } else assert.equal(reverted.preview, undefined);
  assert.deepEqual(readFileSync(head), finalIndex);
  assert.equal(
    readFileSync(join(client.root, "Pending.md"), "utf8"),
    "Written after the upgrade",
  );
  assert.deepEqual(readFileSync(imagePath), image.bytes);
  assert.equal(server.vault.roster().length, 1);
  report.files = reverted.files;
  report.enrolledDevices = 1;
  report.imageBytes = image.bytes.length;
  report.pendingRecovered = paused.queued;
  report.environment =
    "Desktop Obsidian and its phone layout, one generated profile and a local beta server";
  if (process.argv.includes("--out"))
    writeFileSync(
      process.argv[process.argv.indexOf("--out") + 1],
      JSON.stringify(report, null, 2) + "\n",
    );
} finally {
  await running?.close();
  await server.close();
  rmSync(lab.dir, { recursive: true, force: true });
}
