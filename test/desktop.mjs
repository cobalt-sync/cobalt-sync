import { setup, note } from "../scripts/fixtures.mjs";
import { launch } from "../scripts/desktop.mjs";
import { startSyncServer } from "../server/sync-server.mjs";
import { container } from "./container.mjs";
import { pluginConflict } from "./plugin-conflict.mjs";
import { uploadPhoto, removePhoto, seesPhoto } from "./photo.mjs";
import { scan } from "../shared/node-disk.mjs";
import { join, resolve } from "node:path";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statSync,
  mkdtempSync,
} from "node:fs";
import { strict as assert } from "node:assert";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes } from "node:crypto";

const lab = setup(3);
console.log("Synthetic lab", lab.dir);
const options = {
  roster: lab.roster,
  dir: lab.serverDir,
};
const docker = process.argv.includes("--docker") ? container(lab) : null;
let server;
const apps = [];
const evidence = resolve("evidence");
mkdirSync(evidence, { recursive: true });
async function until(reason, fn, ms = 12000) {
  for (let t = Date.now(); Date.now() - t < ms;) {
    if (await fn()) {
      console.log("PASS", reason);
      return;
    }
    await delay(160);
  }
  throw Error("Timeout: " + reason);
}
const value = (p) =>
  p.evaluate(() => app.workspace.activeEditor.editor.getValue());
const state = (p) =>
  p.locator(".cobalt-sync-status").getAttribute("data-state");
const synced = (p) => state(p).then((s) => s === "Up to date");
const both = async (a, b) => (await synced(a)) && (await synced(b));
async function add(p, txt) {
  await p.evaluate((text) => {
    const e = app.workspace.activeEditor.editor;
    e.replaceRange(text, { line: 2, ch: e.getLine(2).length });
  }, txt);
}
async function select(p) {
  await p.evaluate(() => {
    const e = app.workspace.activeEditor.editor;
    e.focus();
    e.setSelection({ line: 4, ch: 12 }, { line: 4, ch: 22 });
  });
}
async function shot(p, file, selector) {
  const target = selector ? p.locator(selector).first() : p;
  await target.screenshot({
    path: join(evidence, file + ".png"),
    timeout: 6000,
  });
}
try {
  server = docker ? await docker.start() : await startSyncServer(options);
  const clients = lab.prepare(server.port, { fixtures: true });
  for (const client of clients.slice(0, 2)) apps.push(await launch(client));
  let [a, b] = apps.map((a) => a.page);
  await until("both editors attached and server online", () => both(a, b));
  await until(
    "page viewers",
    async () =>
      (await a.locator(".cobalt-sync-avatar").count()) > 0 &&
      (await b.locator(".cobalt-sync-avatar").count()) > 0,
  );
  await b.locator(".cm-content").last().click();
  await b.keyboard.press("Control+End");
  await b.keyboard.type("Light after rain.");
  await until("real keyboard typing crossed to Maya", async () =>
    (await value(a)).includes("Light after rain."),
  );
  await select(b);
  await until(
    "remote selection anchored to north pier",
    async () =>
      (await a
        .locator(".cobalt-sync-range")
        .first()
        .textContent({ timeout: 450 })
        .catch(() => "")) === "north pier",
  );
  await shot(a, "editor", ".workspace-leaf.mod-active .workspace-leaf-content");
  await a.evaluate(() => {
    app.setting.open();
  });
  await delay(350);
  await a.evaluate(() => {
    app.setting.openTabById("cobalt-sync");
  });
  await delay(1150);
  const settings =
    a
      .context()
      .pages()
      .find((p) => p !== a) || a;
  await settings.locator(".cobalt-sync-security").waitFor({ timeout: 4000 });
  await delay(350);
  await shot(settings, "settings");
  const photoMarkers = await uploadPhoto(settings, b, until);
  await settings.locator(".cobalt-sync-settings .checkbox-container").click();
  await until(
    "private cursor with viewer still present",
    async () =>
      !(await b.locator(".cobalt-sync-caret").count()) &&
      !!(await b.locator(".cobalt-sync-avatar").count()),
  );
  await settings.locator(".cobalt-sync-settings .checkbox-container").click();
  await settings
    .locator(".cobalt-sync-settings button")
    .filter({ hasText: "Pause" })
    .click();
  await a.evaluate(() => app.setting.close());
  await add(a, " Pack a raincoat.");
  await add(b, " Tickets are on the table.");
  await until(
    "local encrypted outbox persisted",
    async () =>
      (await state(a)).includes("queued") &&
      readdirSync(
        join(clients[0].root, ".obsidian/plugins/cobalt-sync/state/outbox"),
      ).length > 0,
  );
  assert(!(await value(b)).includes("Pack a raincoat."));
  await a.evaluate(() => app.commands.executeCommandById("cobalt-sync:pause"));
  await until("simultaneous offline edits converged", async () => {
    const text = await value(a);
    return (
      text === (await value(b)) &&
      text.includes("Pack a raincoat.") &&
      text.includes("Tickets are on the table.") &&
      (await both(a, b))
    );
  });
  const imageName = "Media/Coast study.png";
  await b.evaluate(() =>
    app.commands.executeCommandById("field-study:insert-study"),
  );
  await until("other plugin's embed arrived", async () =>
    (await value(a)).includes(imageName),
  );
  await until("image rendered automatically in the open remote note", () =>
    a.evaluate(() =>
      [...document.querySelectorAll(".markdown-source-view img")].some(
        (img) => img.complete && img.naturalWidth === 840,
      ),
    ),
  );
  assert.deepEqual(
    readFileSync(join(clients[0].root, imageName)),
    readFileSync(join(clients[1].root, imageName)),
  );
  await a.evaluate(() =>
    app.workspace.activeEditor.editor.setCursor({ line: 3, ch: 0 }),
  );
  await select(b);
  await delay(420);
  await shot(
    a,
    "image-embed",
    ".workspace-leaf.mod-active .workspace-leaf-content",
  );
  const media = "Lighthouse 849.pdf";
  const bytes = Buffer.concat([
    Buffer.from("%PDF-1.4\n% PRIVATE-ATTACHMENT-71242\n"),
    randomBytes(1024),
    Buffer.from("\n%%EOF"),
  ]);
  const local = join(clients[0].root, "Media", media),
    dest = join(clients[1].root, "Media", media);
  writeFileSync(local, bytes);
  await until(
    "encrypted attachment arrived byte-for-byte",
    () => existsSync(dest) && readFileSync(dest).equals(bytes),
  );
  await a.evaluate(() => app.commands.executeCommandById("cobalt-sync:pause"));
  await add(a, " Queued at exit.");
  const queued = Buffer.concat([
    Buffer.from("PRIVATE-OFFLINE-ATTACHMENT"),
    randomBytes(1100000),
  ]);
  const queuedName = "Media/Offline.pdf";
  writeFileSync(join(clients[0].root, queuedName), queued);
  await until(
    "offline attachment and manifest persisted in send order",
    async () =>
      (await a.evaluate(
        (name) => app.plugins.plugins["cobalt-sync"].files.disk.has(name),
        queuedName,
      )) &&
      readdirSync(
        join(clients[0].root, ".obsidian/plugins/cobalt-sync/state/outbox"),
      ).filter((name) => name.endsWith(".json")).length >= 4,
  );
  await until(
    "unsent edit saved before closing Obsidian",
    async () =>
      (await state(a)).includes("queued") &&
      readFileSync(join(clients[0].root, note), "utf8").includes(
        "Queued at exit.",
      ),
  );
  await apps[0].app.close();
  await add(b, " Changed while away.");
  await until("remaining peer saved while first client closed", () =>
    synced(b),
  );
  apps[0] = await launch(clients[0]);
  a = apps[0].page;
  await until("paused outbox survived reopening desktop", async () =>
    (await state(a)).includes("queued"),
  );
  await a.evaluate(() => app.commands.executeCommandById("cobalt-sync:pause"));
  await until("cold restart preserves both branches exactly once", async () => {
    const t = await value(a);
    return (
      t === (await value(b)) &&
      t.split("Queued at exit.").length === 2 &&
      t.split("Changed while away.").length === 2 &&
      (await both(a, b))
    );
  });
  await until("offline multipart outbox survives desktop restart", () => {
    const file = join(clients[1].root, queuedName);
    return existsSync(file) && readFileSync(file).equals(queued);
  });
  await until("profile photo survives device restart", () => seesPhoto(b));
  const port = server.port;
  await server.close();
  server = null;
  await until(
    "server outage detected on both clients",
    async () =>
      (await state(a)).includes("Offline") &&
      (await state(b)).includes("Offline"),
  );
  await add(a, " Restore after outage.");
  server = docker
    ? await docker.start()
    : await startSyncServer({ ...options, port });
  await until(
    "durable server restart and automatic reconnect",
    async () =>
      (await value(b)).includes("Restore after outage.") && (await both(a, b)),
    18000,
  );
  const text = await value(a);
  await until("both Markdown files match the editor", () =>
    clients
      .slice(0, 2)
      .every(
        (c) =>
          readFileSync(join(c.root, note), "utf8").replaceAll("\r\n", "\n") ===
          text,
      ),
  );
  assert.equal((text.match(/Restore after outage\./g) || []).length, 1);

  // Test file-level merges with two independent Obsidian file managers.
  const vaultFile = (i, path) => join(clients[i].root, path);
  const equal = (i, path, data) =>
    existsSync(vaultFile(i, path)) &&
    readFileSync(vaultFile(i, path)).equals(Buffer.from(data));
  const old = "Routes/Island/Itinerary.md";
  const moved = "Crossings/Island/Itinerary.md";
  const canvas = "Routes/Map.canvas";
  const large = "Crossings/Island/Water depths.pdf";
  const guide = "Crossings/Island/Log.base";
  const pause = (p) =>
    p.evaluate(() => app.commands.executeCommandById("cobalt-sync:pause"));
  const history = (p) =>
    p.evaluate(() => app.commands.executeCommandById("cobalt-sync:history"));
  const remove = (p, path) =>
    p.evaluate(async (name) => {
      const file = app.vault.getFileByPath(name);
      await app.vault.delete(file);
    }, path);
  await a.evaluate(
    async ([name, canvas]) => {
      await app.vault.createFolder("Routes/Island");
      await app.vault.create(name, "Leave at nine");
      await app.vault.create(canvas, '{"nodes":[],"edges":[]}');
    },
    [old, canvas],
  );
  await until(
    "nested Markdown and Canvas appear in the peer index",
    async () =>
      equal(1, old, "Leave at nine") &&
      (await b.evaluate(
        (args) => args.every((name) => !!app.vault.getFileByPath(name)),
        [old, canvas],
      )) &&
      (await both(a, b)),
  );
  await pause(b);
  await b.evaluate(
    async (name) =>
      app.vault.modify(
        app.vault.getFileByPath(name),
        "PRIVATE-TRIP-821 Ferry at ten",
      ),
    old,
  );
  await until("offline file edit is durable", async () =>
    (await state(b)).includes("queued"),
  );
  await a.evaluate(async () =>
    app.vault.rename(app.vault.getFolderByPath("Routes"), "Crossings"),
  );
  await until(
    "folder move captured locally",
    async () =>
      (await a.evaluate(
        (name) => app.plugins.plugins["cobalt-sync"].files.disk.has(name),
        moved,
      )) && (await synced(a)),
  );
  await pause(b);
  await until(
    "renamed tree and disconnected edit converge in both vaults",
    async () =>
      [0, 1].every(
        (i) =>
          equal(i, moved, "PRIVATE-TRIP-821 Ferry at ten") &&
          equal(i, "Crossings/Map.canvas", '{"nodes":[],"edges":[]}') &&
          !existsSync(vaultFile(i, old)),
      ) && (await both(a, b)),
    18000,
  );
  const largeBytes = Buffer.concat([
    Buffer.from("%PDF-1.4\n% PRIVATE-SURVEY-X6138\n"),
    randomBytes(5 * 1024 * 1024),
    Buffer.from("\n%%EOF"),
  ]);
  writeFileSync(vaultFile(0, large), largeBytes);
  writeFileSync(vaultFile(0, guide), "views: []");
  await until(
    "multi-frame PDF and plugin data reach peer without partial files",
    async () => {
      if (existsSync(vaultFile(1, large))) assert(equal(1, large, largeBytes));
      return (
        equal(1, large, largeBytes) &&
        equal(1, guide, "views: []") &&
        (await both(a, b))
      );
    },
    30000,
  );
  const review = a.locator(".cobalt-sync-history");
  await pause(b);
  await b.evaluate(
    async (name) =>
      app.vault.modify(app.vault.getFileByPath(name), "Ferry at eleven"),
    moved,
  );
  await until("second offline branch queued", async () =>
    (await state(b)).includes("queued"),
  );
  await remove(a, moved);
  await until(
    "local deletion awaits review and is absent from peer feed",
    async () =>
      (await state(a)).includes("Review") && equal(1, moved, "Ferry at eleven"),
  );
  await history(a);
  await review.getByRole("button", { name: "Delete everywhere" }).click();
  await shot(a, "history", ".cobalt-sync-history");
  await review.getByRole("button", { name: "Confirm delete" }).click();
  await a.keyboard.press("Escape");
  await until("deletion published after confirmation", () => synced(a));
  await pause(b);
  await until(
    "unseen edit survives concurrent deletion",
    async () =>
      equal(0, moved, "Ferry at eleven") &&
      equal(1, moved, "Ferry at eleven") &&
      (await both(a, b)),
  );
  // A single file deleted through Obsidian needs no second confirmation.
  await a.evaluate((path) => {
    const file = app.vault.getFileByPath(path);
    window.deletingGuide = app.fileManager.promptForDeletion(file);
  }, guide);
  await a.locator(".modal").getByRole("button", { name: "Delete", exact: true }).click();
  assert.equal(await a.evaluate(() => window.deletingGuide), true);
  await until(
    "Obsidian deletion replicated without a second confirmation",
    async () => !existsSync(vaultFile(1, guide)) && (await both(a, b)),
  );
  await history(b);
  const historyB = b.locator(".cobalt-sync-history");
  await historyB.getByRole("searchbox").fill("Log.base");
  await historyB.getByRole("button", { name: "Restore", exact: true }).click();
  await b.keyboard.press("Escape");
  await until(
    "restore from history on the other device",
    async () =>
      equal(0, guide, "views: []") &&
      equal(1, guide, "views: []") &&
      (await both(a, b)),
  );
  await pause(b);
  for (const [page, body] of [
    [b, "Leo’s plan"],
    [a, "Maya’s plan"],
  ]) {
    await page.evaluate(
      async ([path, value]) =>
        app.vault.modify(app.vault.getFileByPath(path), value),
      [moved, body],
    );
  }
  await until(
    "competing saved versions available on each client",
    async () =>
      (await state(b)).includes("queued") &&
      (await synced(a)) &&
      (await a.evaluate((path) => {
        const sync = app.plugins.plugins["cobalt-sync"].files;
        return (
          sync.history.bytes(sync.disk.get(path).body).toString() ===
          "Maya’s plan"
        );
      }, moved)),
  );
  await pause(b);
  await until(
    "two complete rewrites stay coherent without a picker",
    async () => {
      const body = readFileSync(vaultFile(0, moved), "utf8");
      return (
        ["Leo’s plan", "Maya’s plan"].includes(body) &&
        equal(1, moved, body) &&
        (await both(a, b))
      );
    },
  );
  await history(a);
  await review.getByRole("searchbox").fill("Itinerary");
  await review.getByText("Maya’s plan", { exact: true }).first().waitFor();
  await review.getByText("Leo’s plan", { exact: true }).first().waitFor();
  assert.equal(
    await review.getByRole("button", { name: "Use version" }).count(),
    0,
  );
  await shot(a, "versions", ".cobalt-sync-history");
  await a.keyboard.press("Escape");
  const common =
    "## Journey\n\nFerry at nine.\n\nLunch at noon.\n\nBack by five.";
  const partial =
    "## Journey\n\nFerry at ten.\n\nLunch at one.\n\nBack by five.";
  await a.evaluate(
    ([name, text]) => app.vault.modify(app.vault.getFileByPath(name), text),
    [moved, common],
  );
  await until(
    "saved edit after automatic merge",
    async () => equal(1, moved, common) && (await both(a, b)),
  );
  const openNote = (page, path) =>
    page.evaluate(async (name) => {
      await app.workspace
        .getLeaf(false)
        .openFile(app.vault.getFileByPath(name));
    }, path);
  await openNote(a, moved);
  await until(
    "another page does not show the original note's viewers",
    async () =>
      (await value(a)) === common &&
      (await a.locator(".cobalt-sync-rail").count()) === 0,
  );
  await openNote(b, moved);
  await until(
    "ordinary nested note has its own live room",
    async () =>
      (await value(b)) === common &&
      (await a.locator(".cobalt-sync-avatar").count()) > 0 &&
      (await b.locator(".cobalt-sync-avatar").count()) > 0,
  );
  await pause(b);
  await a.evaluate(() =>
    app.workspace.activeEditor.editor.replaceRange(
      "ten",
      { line: 2, ch: 9 },
      { line: 2, ch: 13 },
    ),
  );
  await b.evaluate(() =>
    app.workspace.activeEditor.editor.replaceRange(
      "one",
      { line: 4, ch: 9 },
      { line: 4, ch: 13 },
    ),
  );
  await until(
    "two editors type while disconnected",
    async () =>
      (await state(b)).includes("queued") &&
      (await value(a)).includes("at ten") &&
      (await value(b)).includes("at one"),
  );
  await pause(b);
  await until(
    "a normal open note joins both offline edits without prompting",
    async () =>
      (await value(a)) === partial &&
      (await value(b)) === partial &&
      (await both(a, b)),
  );
  await b.locator(".cm-content").last().click();
  await b.keyboard.press("Control+End");
  await b.keyboard.type(" Bring maps.");
  const merged = partial + " Bring maps.";
  await until(
    "real keyboard updates and autosaves agree after reconnect",
    async () =>
      (await value(a)) === merged &&
      (await value(b)) === merged &&
      equal(0, moved, merged) &&
      equal(1, moved, merged) &&
      (await both(a, b)),
  );
  await b.evaluate(() =>
    app.workspace.activeEditor.editor.setSelection(
      { line: 2, ch: 0 },
      { line: 2, ch: 12 },
    ),
  );
  await until(
    "shared selection on a non-seeded note",
    async () =>
      (await a
        .locator(".cobalt-sync-range")
        .first()
        .textContent({ timeout: 500 })
        .catch(() => "")) === "Ferry at ten",
  );
  await shot(
    a,
    "merged-note",
    ".workspace-leaf.mod-active .workspace-leaf-content",
  );
  await a.evaluate(() => app.workspace.leftSplit.collapse());
  await delay(320);
  const pane = a.locator(".cobalt-sync-timeline");
  await a
    .locator(".workspace-leaf.mod-active .cobalt-sync-history-toggle")
    .first()
    .click({ timeout: 4000 });
  await pane.locator(".cobalt-sync-history-file").filter({ hasText: "Itinerary" }).waitFor();
  await pane.locator(".cobalt-sync-history-entry").first().click();
  await pane.locator(".cobalt-sync-history-preview ins").first().waitFor();
  assert(
    (await pane.locator(".cobalt-sync-history-preview").innerText()).includes("Bring maps."),
  );
  await a.mouse.move(475, 420);
  await delay(450);
  await shot(a, "file-history");
  await pane.getByRole("button", { name: "Version", exact: true }).click();
  assert.equal(await pane.locator(".cobalt-sync-history-preview").textContent(), merged);
  assert.equal(await pane.locator(".cobalt-sync-history-preview ins").count(), 0);
  console.log(
    "PASS file header opens the right sidebar with an inline diff and exact preview",
  );
  await pane.locator(".cobalt-sync-history-entry").nth(1).click();
  await pane.getByRole("button", { name: "Version", exact: true }).click();
  const priorText = await pane.locator(".cobalt-sync-history-preview").textContent();
  assert.notEqual(priorText, merged);
  await pane.getByRole("button", { name: "Save a copy" }).click();
  await until(
    "sidebar restores a prior note to a new path and leaves both originals alone",
    async () =>
      equal(0, "Crossings/Island/Itinerary (restored).md", priorText) &&
      equal(1, "Crossings/Island/Itinerary (restored).md", priorText) &&
      equal(0, moved, merged) &&
      equal(1, moved, merged),
  );
  await openNote(a, imageName);
  await pane
    .locator(".cobalt-sync-history-file")
    .filter({ hasText: "Coast study.png" })
    .waitFor();
  await pane.locator(".cobalt-sync-history-entry").first().click();
  await until(
    "file history follows an attachment and previews its archived image",
    () =>
      pane
        .locator("img")
        .evaluate((img) => img.complete && img.naturalWidth === 840),
  );
  await openNote(a, note);
  await openNote(b, note);
  await until(
    "switching back preserves the original document",
    async () =>
      (await value(a)) === text &&
      (await value(b)) === text &&
      (await both(a, b)),
  );
  await pane.locator(".cobalt-sync-history-file").filter({ hasText: "Field notes" }).waitFor();
  await pane.locator(".cobalt-sync-history-entry").first().click();
  await pane.getByRole("button", { name: "Version", exact: true }).click();
  assert.equal(await pane.locator(".cobalt-sync-history-preview").textContent(), text);
  await a.evaluate(() =>
    app.commands.executeCommandById("cobalt-sync:file-history"),
  );
  assert.equal(await pane.count(), 1);
  console.log(
    "PASS same sidebar follows the seeded document and replays its encrypted edits",
  );
  const verifySurvey = await pluginConflict({
    a,
    b,
    until,
    both,
    state,
    pause,
    vaultFile,
    equal,
  });
  assert(!existsSync(vaultFile(2, moved)));
  apps.push(await launch(clients[2]));
  const third = apps[2].page;
  await until(
    "fresh profile rebuilt notes, attachments, restored data and live document from server",
    async () =>
      equal(2, moved, merged) &&
      !existsSync(vaultFile(2, old)) &&
      equal(2, guide, "views: []") &&
      equal(2, large, largeBytes) &&
      equal(2, imageName, readFileSync(vaultFile(0, imageName))) &&
      equal(2, "Media/" + media, bytes) &&
      equal(2, "Crossings/Map.canvas", '{"nodes":[],"edges":[]}') &&
      (await value(third)) === text &&
      (await synced(third)),
    30000,
  );

  // Filesystem equality alone missed a burst that dropped desktop index
  // notifications. Verify the actual vault index on all three devices.
  const expectedPaths = scan(clients[0].root).sort();
  for (const [i, page] of [a, b, third].entries()) {
    await until(
      "profile " + (i + 1) + " indexed every restored file",
      async () => {
        const paths = await page.evaluate(() =>
          app.vault
            .getFiles()
            .map((f) => f.path)
            .sort(),
        );
        return JSON.stringify(paths) === JSON.stringify(expectedPaths);
      },
    );
  }
  await verifySurvey(third);
  await removePhoto(a, b, third, until);
  // Every server file, including stored file pieces under blobs/.
  const files = readdirSync(lab.serverDir, { recursive: true })
    .map((name) => join(lab.serverDir, name))
    .filter((path) => statSync(path).isFile())
    .map((path) => readFileSync(path));
  if (docker) files.push(docker.dump());
  else
    assert(
      files.length > 2,
      "expected the database plus stored file pieces in the server folder",
    );
  // The PNGs alone are far larger than one inline frame.
  assert(
    files.reduce((n, f) => n + f.length, 0) > 64 * 1024,
    "expected stored server data to inspect",
  );
  for (const disk of files) {
    for (const data of [
      note,
      media,
      "Coast study.png",
      readFileSync(join(clients[0].root, imageName)).subarray(16, 120),
      "Maya Chen",
      "Leo Park",
      "north pier",
      "Restore after outage.",
      "PRIVATE-ATTACHMENT-71242",
      "PRIVATE-TRIP-821",
      "Bring maps.",
      "Lunch at one.",
      "PRIVATE-OFFLINE-ATTACHMENT",
      queued.subarray(80, 160),
      "PRIVATE-SURVEY-X6138",
      ...photoMarkers,
      "Coastal survey.md",
      "Coastal survey.canvas",
      "PRIVATE-SURVEY-LOCAL-",
      "Station east",
      "Station west",
      "Itinerary.md",
      "Water depths.pdf",
      "Crossings/Island",
      largeBytes.subarray(240, 440),
      bytes.subarray(80, 160),
      bytes.toString("base64").slice(0, 80),
      JSON.parse(readFileSync(clients[0].config)).secret,
    ]) {
      assert(!disk.includes(data), "Found plaintext marker in server storage");
    }
  }
  console.log("PASS no fixture plaintext markers or key in server files");
  // Simulate an enabled-provider signal without installing or starting any sync plugin.
  const config = join(clients[0].root, ".obsidian", "community-plugins.json");
  const original = readFileSync(config);
  try {
    writeFileSync(
      config,
      JSON.stringify([...JSON.parse(original), "obsidian-livesync"]),
    );
    await until(
      "a newly enabled provider holds sync without changing other plugins",
      async () => (await state(a)).includes("Self-hosted LiveSync"),
    );
    assert(JSON.parse(readFileSync(config)).includes("obsidian-livesync"));
  } finally {
    writeFileSync(config, original);
  }
  if (!docker) {
    // Point the same provisioned test device at an empty process on its
    // loopback port. Keep the real test database intact.
    await Promise.all(apps.map((x) => x.app.close()));
    apps.length = 0;
    await server.close();
    server = await startSyncServer({
      ...options,
      dir: mkdtempSync(join(lab.dir, "empty-server-")),
      port,
    });
    apps.push(await launch(clients[2]));
    await until(
      "a restarted device holds an unexpectedly empty server",
      async () =>
        (await state(apps[0].page)).includes("history moved backwards"),
    );
    assert(equal(2, moved, merged) && equal(2, large, largeBytes));
  }
} catch (e) {
  await apps[0]?.page
    .screenshot({ path: join(lab.dir, "failure.png") })
    .catch(() => {});
  for (const { page } of apps)
    console.error(
      await page
        .evaluate(() => {
          const p = app.plugins.plugins["cobalt-sync"];
          return [
            document.querySelector(".cobalt-sync-status")?.textContent,
            p?.files && [
              [...p.files.held],
              [...p.files.missing],
              p.books
                ?.current(app.workspace.activeEditor?.file?.path)
                ?.text.toString(),
              [...p.files.disk.keys()],
            ],
            p?.room?.views.size,
            p?.room?.ready.size,
            p?.channel?.online,
            p?.room?.peers.size,
            app.workspace.activeEditor?.editor?.getValue()?.slice(-120),
            p?.room?.text.toString().slice(-120),
          ];
        })
        .catch(() => null),
    );
  throw e;
} finally {
  await Promise.allSettled(apps.map((a) => a.app.close()));
  if (docker) docker.remove();
  else await server?.close();
}
