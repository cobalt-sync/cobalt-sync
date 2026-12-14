// Actual Obsidian desktop mobile emulation. A controller passes saved Yjs
// transactions between views. This deliberately isolates the editor from
// the desktop server, local key store and disk reconciliation.
import { build } from "esbuild";
import assert from "node:assert/strict";
import { basename, join, resolve } from "node:path";
import { mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { launch } from "../scripts/desktop.mjs";
import { setup, initial, note } from "../scripts/fixtures.mjs";

const id = "phone-editor-fixture";
const lab = setup(2);
const clients = lab.prepare(8787);
const apps = [];
console.log("Synthetic phone profiles", lab.dir);
async function start(client, phone) {
  const obs = join(client.root, ".obsidian");
  const folder = join(obs, "plugins", id);
  mkdirSync(folder);
  const { seed } = JSON.parse(readFileSync(client.config, "utf8"));
  await build({
    entryPoints: ["test/phone-plugin.ts"],
    bundle: true,
    platform: "browser",
    format: "cjs",
    target: "es2022",
    external: ["obsidian", "@codemirror/*"],
    outfile: join(folder, "main.js"),
    define: {
      TEST_SEED: JSON.stringify(seed),
      TEST_NOTE: JSON.stringify(note),
      TEST_VAULT: JSON.stringify(basename(client.root)),
    },
  });
  copyFileSync("plugin/styles.css", join(folder, "styles.css"));
  writeFileSync(
    join(folder, "manifest.json"),
    JSON.stringify({
      id,
      name: "Phone editor fixture",
      version: "0.1.0",
      minAppVersion: "1.13.0",
      author: "Test fixture",
      description: "Synthetic editor test only",
      isDesktopOnly: false,
    }),
  );
  writeFileSync(join(obs, "community-plugins.json"), JSON.stringify([id]));
  const instance = await launch(client, true, { phone });
  apps.push(instance);
  const page = instance.page;
  await page.waitForFunction(
    (id) => app.plugins.plugins[id]?.room?.mounted,
    id,
    { timeout: 8000 },
  );
  assert.deepEqual(
    await page.evaluate(() => [
      app.isMobile,
      innerWidth,
      innerHeight,
      app.workspace.activeEditor.editor.getValue(),
    ]),
    [true, phone.width, phone.height, initial],
  );
  console.log("PASS emulated Obsidian phone editor", phone.width, phone.height);
  return page;
}
const insert = (page, line, text) =>
  page.evaluate(
    ([line, text]) => {
      const editor = app.workspace.activeEditor.editor;
      editor.replaceRange(text, { line, ch: editor.getLine(line).length });
    },
    [line, text],
  );
const drain = (page) =>
  page.evaluate((id) => {
    const test = app.plugins.plugins[id];
    if (test.failure) throw Error(test.failure);
    return test.updates.splice(0);
  }, id);
const apply = (page, updates) =>
  page.evaluate(
    ([id, updates]) => {
      const test = app.plugins.plugins[id];
      for (const update of updates) test.room.apply(Uint8Array.from(update));
      if (test.failure) throw Error(test.failure);
    },
    [id, updates],
  );
const saved = async (page, client, expected) => {
  await page.waitForFunction(
    (expected) => app.workspace.activeEditor.editor.getValue() === expected,
    expected,
    { timeout: 6000 },
  );
  const path = join(client.root, note);
  for (let i = 0; i < 50; i++) {
    if (readFileSync(path, "utf8") === expected) return;
    await delay(120);
  }
  assert.equal(readFileSync(path, "utf8"), expected);
};
try {
  const a = await start(clients[0], { width: 393, height: 852 });
  const b = await start(clients[1], { width: 375, height: 812 });
  await insert(a, 2, " Pack a map.");
  await insert(b, 4, " Bring tea.");
  const [left, right] = await Promise.all([drain(a), drain(b)]);
  assert(left.length && right.length);
  await apply(a, [...right, ...right]);
  await apply(b, [...left, ...left]);
  const merged = initial
    .replace("spare roll.", "spare roll. Pack a map.")
    .replace("tide turns.", "tide turns. Bring tea.");
  await Promise.all([
    saved(a, clients[0], merged),
    saved(b, clients[1], merged),
  ]);
  assert.deepEqual(await drain(a), []);
  assert.deepEqual(await drain(b), []);
  console.log(
    "PASS concurrent edits, duplicate delivery, autosave and no echoed edits",
  );
  const presence = await b.evaluate((id) => {
    const test = app.plugins.plugins[id];
    const e = app.workspace.activeEditor.editor;
    e.focus();
    e.setSelection({ line: 4, ch: 12 }, { line: 4, ch: 22 });
    test.room.announce();
    return test.presence;
  }, id);
  await a.evaluate(
    ([id, p]) => {
      app.plugins.plugins[id].room.see(
        "leo",
        { name: "Leo Park", tone: "jade" },
        p,
      );
    },
    [id, presence],
  );
  await a.locator(".cobalt-sync-range").first().waitFor({ timeout: 3500 });
  assert.equal(
    await a.locator(".cobalt-sync-range").first().textContent(),
    "north pier",
  );
  assert.equal(
    await a.locator(".cobalt-sync-caret").first().getAttribute("title"),
    "Leo Park",
  );
  mkdirSync(resolve("evidence"), { recursive: true });
  await a.screenshot({ path: resolve("evidence/phone-editor.png") });
  console.log("PASS selection and collaborator label in the narrow editor");
} finally {
  await Promise.allSettled(apps.map(({ app }) => app.close()));
}
