// The full Cobalt Sync plugin inside Obsidian's own phone emulation, syncing
// through the real server with a normal desktop client.
//
// The phone profile runs the mobile code path end to end: no Node modules,
// portable crypto, state kept inside the vault config folder through
// Obsidian's async adapter, and vault writes through the Vault API.
// This is not iOS. WebKit, iOS networking and touch input still need a device.
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import {
  readFileSync,
  readdirSync,
  statSync,
  existsSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { randomBytes } from "node:crypto";
import { launch } from "../scripts/desktop.mjs";
import { setup, initial, note } from "../scripts/fixtures.mjs";
import { startSyncServer } from "../server/sync-server.mjs";

const lab = setup(2);
console.log("Synthetic lab", lab.dir);
const evidence = resolve("evidence");
mkdirSync(evidence, { recursive: true });
const phone = { width: 393, height: 852 };
const apps = [];
let server;

async function until(reason, fn, ms = 15000) {
  let last;
  for (let t = Date.now(); Date.now() - t < ms;) {
    try {
      if ((last = await fn())) {
        console.log("PASS", reason);
        return last;
      }
    } catch (e) {
      last = e.message;
    }
    await delay(200);
  }
  throw Error("Timeout: " + reason + " · " + JSON.stringify(last));
}
const label = (p) => p.evaluate(() => app.plugins.plugins["cobalt-sync"]?.label);
const current = async (p) => (await label(p)) === "Up to date";
const value = (p) =>
  p.evaluate(() => app.workspace.activeEditor?.editor?.getValue());
const type = (p, line, text) =>
  p.evaluate(
    ([line, text]) => {
      const e = app.workspace.activeEditor.editor;
      e.replaceRange(text, { line, ch: e.getLine(line).length });
    },
    [line, text],
  );
const fileText = (client, path) => {
  try {
    return readFileSync(join(client.root, path), "utf8");
  } catch {
    return undefined;
  }
};
function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

// Provision the synthetic phone with a fixture: device.json beside the plugin.
function provision(client) {
  const dest = join(client.root, ".obsidian/plugins/cobalt-sync/device.json");
  if (!existsSync(dest))
    writeFileSync(dest, readFileSync(client.config), { mode: 0o600 });
}
async function openPhone(client) {
  provision(client);
  const instance = await launch(client, true, { phone });
  apps.push(instance);
  const p = instance.page;
  const info = await until("phone layout running the full plugin", () =>
    p.evaluate(() => {
      const t = app.plugins.plugins["cobalt-sync"];
      return (
        app.isMobile &&
        document.body.classList.contains("is-phone") &&
        t?.store &&
        t.channel && {
          width: innerWidth,
          home: t.store.home,
          nodeStore: "path" in t.store,
        }
      );
    }),
  );
  assert.equal(info.width, phone.width);
  assert(info.home.startsWith(".obsidian/plugins/cobalt-sync/"), info.home);
  assert.equal(info.nodeStore, false);
  return { instance, page: p };
}

try {
  server = await startSyncServer({
    roster: lab.roster,
    dir: lab.serverDir,
  });
  const [desk, mobile] = lab.prepare(server.port, { fixtures: true });
  const deskApp = await launch(desk);
  apps.push(deskApp);
  const a = deskApp.page;
  let { instance: phoneApp, page: b } = await openPhone(mobile);
  console.log("PASS mobile storage lives in the vault config folder");

  await until(
    "desktop and phone both up to date",
    async () => (await current(a)) && (await current(b)),
  );

  // Sync chip: quiet icon when everything is current.
  const chip = () =>
    b.evaluate(() => {
      const c = document.querySelector(
        ".workspace-leaf.mod-active .cobalt-sync-chip",
      );
      return (
        c && {
          kind: c.dataset.kind,
          labelled: c.classList.contains("is-labelled"),
          text: c.textContent,
        }
      );
    });
  // Obsidian animates its mobile menu with JS. Wait for the last action
  // to reach the viewport before capturing the whole sheet.
  const sheet = async (name) => {
    await b.waitForSelector(".menu .cobalt-sync-sheet-head");
    await b.waitForFunction(() => {
      const last = document
        .querySelector(".cobalt-sync-sheet-head")
        ?.closest(".menu")
        ?.querySelectorAll(".menu-item");
      const rect = last?.[last.length - 1]?.getBoundingClientRect();
      return rect && rect.height > 0 && rect.bottom <= innerHeight - 12;
    });
    await b.locator(".menu .cobalt-sync-sheet-head").hover({ trial: true });
    await b.screenshot({ path: join(evidence, "chip-sheet-" + name + ".png") });
  };
  const header = (name) =>
    b
      .locator(".workspace-leaf.mod-active .view-header")
      .first()
      .screenshot({ path: join(evidence, "chip-" + name + ".png") });
  await until("quiet chip when up to date", async () => {
    const c = await chip();
    return c?.kind === "ok" && !c.labelled;
  });
  await header("synced");

  // Live typing in both directions on the shared note.
  await type(a, 2, " Pack a map.");
  await until("desktop typing reached the phone editor", async () =>
    (await value(b))?.includes("Pack a map."),
  );
  await until("incoming edit settles", async () => (await chip())?.kind === "ok");
  await b.evaluate(() => {
    const chip = document.querySelector(".workspace-leaf.mod-active .cobalt-sync-chip");
    window.kinds = [];
    window.observer = new MutationObserver(() => window.kinds.push(chip.dataset.kind));
    window.observer.observe(chip, { attributes: true, attributeFilter: ["data-kind"] });
  });
  for (const c of " Bring tea.") {
    await type(b, 4, c);
    await delay(110);
  }
  await until("sync icon settles after typing", async () => (await chip())?.kind === "ok");
  assert.deepEqual(await b.evaluate(() => {
    window.observer.disconnect();
    return window.kinds;
  }), ["busy", "ok"]);
  await until("phone typing reached the desktop editor", async () =>
    (await value(a))?.includes("Bring tea."),
  );
  const merged = initial
    .replace("spare roll.", "spare roll. Pack a map.")
    .replace("tide turns.", "tide turns. Bring tea.");
  await until(
    "both editors and both files agree",
    async () =>
      (await value(a)) === merged &&
      (await value(b)) === merged &&
      fileText(desk, note) === merged &&
      fileText(mobile, note) === merged,
  );

  // Presence: the phone's selection shows on desktop.
  await b.evaluate(() => {
    const e = app.workspace.activeEditor.editor;
    e.focus();
    e.setSelection({ line: 4, ch: 12 }, { line: 4, ch: 22 });
  });
  await until("phone selection appears on desktop", () =>
    a.evaluate(() =>
      [...document.querySelectorAll(".cm-content [class*='cobalt-sync']")].some(
        (el) => el.textContent.includes("north pier"),
      ),
    ),
  );
  await b.screenshot({ path: join(evidence, "mobile-phone.png") });
  await a.screenshot({ path: join(evidence, "mobile-desktop.png") });

  // Files: a nested note and a binary attachment from desktop to phone.
  const png = randomBytes(40000);
  await a.evaluate(
    async ([bytes]) => {
      await app.vault.createFolder("Trips").catch(() => {});
      await app.vault.create("Trips/Plan.md", "# Plan\n\nTrain at noon.\n");
      await app.vault.createBinary(
        "Media/Harbor.png",
        Uint8Array.from(bytes).buffer,
      );
    },
    [Array.from(png)],
  );
  await until("desktop note and attachment arrive on the phone", () => {
    const got = existsSync(join(mobile.root, "Media/Harbor.png"))
      ? readFileSync(join(mobile.root, "Media/Harbor.png"))
      : null;
    return (
      fileText(mobile, "Trips/Plan.md") === "# Plan\n\nTrain at noon.\n" &&
      got?.equals(png)
    );
  });
  await until("phone indexed the new files", () =>
    b.evaluate(
      () =>
        !!app.vault.getFileByPath("Trips/Plan.md") &&
        !!app.vault.getFileByPath("Media/Harbor.png"),
    ),
  );

  // Phone-created note reaches desktop.
  await b.evaluate(async () => {
    await app.vault.createFolder("Phone").catch(() => {});
    await app.vault.create("Phone/Groceries.md", "- figs\n- bread\n");
  });
  await until(
    "phone-created note reaches desktop disk",
    () => fileText(desk, "Phone/Groceries.md") === "- figs\n- bread\n",
  );

  // Opening and closing live notes can send presence, but isn't a file transfer.
  await until(
    "both indicators settle before browsing",
    async () =>
      (await chip())?.kind === "ok" &&
      (await a.locator(".cobalt-sync-status").getAttribute("data-state")) ===
        "Up to date",
  );
  for (const page of [a, b]) {
    const result = await page.evaluate(async (original) => {
      const plugin = app.plugins.plugins["cobalt-sync"];
      const count = plugin.files.history.count;
      const states = [];
      for (const path of ["Trips/Plan.md", "Phone/Groceries.md", original]) {
        await app.workspace
          .getLeaf(false)
          .openFile(app.vault.getFileByPath(path));
        // Allow the previous editor to detach while the new one binds.
        await new Promise((resolve) => setTimeout(resolve, 600));
        states.push(
          app.isMobile
            ? document.querySelector(".workspace-leaf.mod-active .cobalt-sync-chip")
                ?.dataset.kind
            : document.querySelector(".cobalt-sync-status")?.dataset.state,
        );
      }
      return { states, changes: plugin.files.history.count - count };
    }, note);
    assert.deepEqual(result, {
      states: Array(3).fill(page === a ? "Up to date" : "ok"),
      changes: 0,
    });
  }
  console.log("PASS browsing notes keeps desktop and phone indicators quiet");

  // Offline on the phone: both sides edit, then reconnect.
  await b.evaluate(() => app.plugins.plugins["cobalt-sync"].toggle());
  await until("phone paused", async () =>
    (await label(b))?.startsWith("Paused"),
  );
  await until("chip says Paused", async () => {
    const c = await chip();
    return c?.kind === "paused" && c.labelled && c.text === "Paused";
  });
  await header("paused");
  await b.click(".workspace-leaf.mod-active .cobalt-sync-chip");
  await sheet("paused");
  await b.keyboard.press("Escape");
  await b.evaluate(() => document.querySelector(".menu")?.remove());
  await type(b, 2, " Charge the phone.");
  await type(a, 4, " Check the tide table.");
  await delay(800);
  await b.evaluate(() => app.plugins.plugins["cobalt-sync"].toggle());
  const both = merged
    .replace("Pack a map.", "Pack a map. Charge the phone.")
    .replace("Bring tea.", "Bring tea. Check the tide table.");
  await until(
    "offline phone edit and desktop edit merge without a prompt",
    async () =>
      (await value(a)) === both &&
      (await value(b)) === both &&
      fileText(desk, note) === both &&
      fileText(mobile, note) === both,
  );
  await until(
    "both up to date after reconnect",
    async () => (await current(a)) && (await current(b)),
  );

  await until(
    "chip settles back to a quiet icon",
    async () => {
      const c = await chip();
      return c?.kind === "ok" && !c.labelled;
    },
    8000,
  );
  await b.click(".workspace-leaf.mod-active .cobalt-sync-chip");
  await sheet("synced");
  await b.keyboard.press("Escape");
  await b.evaluate(() => document.querySelector(".menu")?.remove());

  // Edit a closed file on the phone through the Vault API.
  await b.evaluate(async () => {
    const f = app.vault.getFileByPath("Phone/Groceries.md");
    await app.vault.modify(f, "- figs\n- bread\n- olives\n");
  });
  await until(
    "phone file edit reaches desktop",
    () =>
      fileText(desk, "Phone/Groceries.md") === "- figs\n- bread\n- olives\n",
  );

  // A file vanishing on the phone is held for review, never auto-deleted.
  await b.evaluate(async () => {
    await app.vault.delete(app.vault.getFileByPath("Trips/Plan.md"));
  });
  await until("chip asks for review", async () => {
    const c = await chip();
    return c?.kind === "issue" && c.labelled && c.text === "Review";
  });
  await header("review");
  await b.click(".workspace-leaf.mod-active .cobalt-sync-chip");
  await sheet("review");
  await b.keyboard.press("Escape");
  await b.evaluate(() => document.querySelector(".menu")?.remove());
  assert.equal(fileText(desk, "Trips/Plan.md"), "# Plan\n\nTrain at noon.\n");
  console.log("PASS missing phone file did not delete the desktop copy");
  await b.evaluate(async () => {
    const t = app.plugins.plugins["cobalt-sync"];
    const body = t.files.disk.get("Trips/Plan.md").body;
    await t.files.undoMissing("Trips/Plan.md", body);
  });
  await until("restored file clears the review chip", async () => {
    const c = await chip();
    return (
      fileText(mobile, "Trips/Plan.md") === "# Plan\n\nTrain at noon.\n" &&
      c?.kind === "ok"
    );
  });

  await b.evaluate(() => {
    const file = app.vault.getFileByPath("Phone/Groceries.md");
    window.deletingNote = app.fileManager.promptForDeletion(file);
  });
  await b.locator(".modal").getByRole("button", { name: "Delete", exact: true }).click();
  assert.equal(await b.evaluate(() => window.deletingNote), true);
  await until(
    "a single phone deletion syncs without another confirmation",
    async () =>
      !existsSync(join(desk.root, "Phone/Groceries.md")) &&
      !existsSync(join(mobile.root, "Phone/Groceries.md")) &&
      (await current(a)) &&
      (await current(b)),
  );

  // Exercise the real plugin adapter above the old per-file ceiling.
  const animation = "Media/Animation.gif";
  const large = randomBytes(10 * 1024 * 1024 + 69);
  writeFileSync(join(desk.root, animation), large);
  await until(
    "large attachment reaches the phone intact",
    async () =>
      existsSync(join(mobile.root, animation)) &&
      (await current(a)) &&
      (await current(b)) &&
      readFileSync(join(mobile.root, animation)).equals(large),
    60000,
  );

  // Cold restart of the phone. Mobile state must reload from the vault.
  await until(
    "phone queue drained before closing",
    async () =>
      (await current(b)) &&
      b.evaluate(() => app.plugins.plugins["cobalt-sync"].channel.pending === 0),
  );
  await b.evaluate(() => app.plugins.plugins["cobalt-sync"].store.settled());
  await phoneApp.app.close();
  apps.splice(apps.indexOf(phoneApp), 1);
  await type(a, 2, " Leave by seven.");
  ({ instance: phoneApp, page: b } = await openPhone(mobile));
  const after = both.replace(
    "Charge the phone.",
    "Charge the phone. Leave by seven.",
  );
  await until("restarted phone catches up from saved state", async () => {
    const ok =
      (await current(b)) &&
      (await value(b)) === after &&
      fileText(mobile, note) === after;
    if (ok) return true;
    throw Error(
      JSON.stringify({
        label: await label(b),
        editor: (await value(b)) === after ? "ok" : await value(b),
        file: fileText(mobile, note) === after ? "ok" : fileText(mobile, note),
        desktop: await value(a),
      }),
    );
  }, 60000);
  assert(readFileSync(join(mobile.root, animation)).equals(large));
  const count = await b.evaluate(
    () => app.plugins.plugins["cobalt-sync"].files.history.count,
  );
  const desktopCount = await a.evaluate(
    () => app.plugins.plugins["cobalt-sync"].files.history.count,
  );
  assert.equal(count, desktopCount, "phone archive differs after restart");
  console.log("PASS phone archive matches desktop after restart", count);

  // Nothing readable in the phone's stored state.
  const state = join(mobile.root, ".obsidian/plugins/cobalt-sync/state");
  const files = walk(state);
  assert(files.length > 5, "expected encrypted state files");
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    for (const marker of ["north pier", "Groceries", "olives", "Harbor"])
      assert(!text.includes(marker), file + " leaks " + marker);
  }
  console.log("PASS phone state is ciphertext only", files.length, "files");
  await b.screenshot({ path: join(evidence, "mobile-phone-restart.png") });
  console.log("MOBILE EMULATION SUITE PASSED");
} catch (e) {
  console.error("FAIL", e.message);
  for (const [i, { page }] of apps.entries())
    await page
      ?.screenshot({ path: join(evidence, "mobile-failure-" + i + ".png") })
      .catch(() => {});
  process.exitCode = 1;
} finally {
  for (const x of apps) await x.app.close().catch(() => {});
  server?.close();
}
