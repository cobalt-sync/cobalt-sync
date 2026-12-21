// Called only on throwaway profiles provisioned in compare-obsidian. All
// decisions are made by the test plugin in the normal Obsidian renderer.
import assert from "node:assert/strict";
import { join } from "node:path";
import {
  readdirSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { launch } from "../scripts/desktop.mjs";
import { note } from "../scripts/fixtures.mjs";
import { startTransitionServer } from "../server/transition-host.mjs";
import { NodeStore } from "../shared/node-store.mjs";
import { readWriter } from "../shared/paired-state.mjs";

export async function exercisePaired(lab, clients, configs, port, report) {
  const plugin = (i) => join(clients[i].root, ".obsidian/plugins/cobalt-sync");
  const routing = (i) => new NodeStore(join(plugin(i), "writer"));
  const instances = [];
  const pass = (text) => {
    console.log("PASS", text);
    report.checks.push(text);
  };
  const open = async (i) =>
    launch(clients[i], true, {
      emptyVault: true,
      ...(i === 2 ? { phone: { width: 393, height: 852 } } : {}),
    });
  const install = (i, build) => {
    for (const name of ["main.js", "manifest.json", "styles.css"])
      copyFileSync(join(".lab", build, name), join(plugin(i), name));
  };
  const attempts = readdirSync(lab.serverDir).filter((x) =>
    /^rehearsal-[a-f0-9]{48}$/.test(x),
  );
  assert.equal(attempts.length, 1);
  const token = attempts[0].slice("rehearsal-".length);
  const transition = { owner: configs[0].device, token };
  const beta = await startTransitionServer({
    dir: lab.serverDir,
    port,
    transition,
  });
  try {
    for (const i of clients.keys()) {
      install(i, "upgrade-preview");
      const instance = await open(i);
      instances.push(instance);
      await instance.page.waitForFunction(
        () => app.plugins.plugins["cobalt-sync"]?.upgrade?.canSwitch === true,
      );
      await instance.page.evaluate((fail) => {
        const p = app.plugins.plugins["cobalt-sync"];
        if (fail) {
          const a = app.vault.adapter;
          const write = a.write.bind(a);
          let n = 0;
          a.write = async (path, ...args) => {
            if (path.endsWith("/writer/writer.json.tmp") && ++n === 2)
              throw Error("Simulated lost local decision");
            return write(path, ...args);
          };
        }
        p.openSettings();
      }, i === 2);
    }
    for (const { page } of instances) {
      let clicked = false;
      for (const win of page.context().pages()) {
        const button = win.getByRole("button", {
          name: "Approve switch",
          exact: true,
        });
        if (await button.isVisible().catch(() => false)) {
          await button.click();
          clicked = true;
          break;
        }
      }
      assert(clicked, "Switch control not visible");
    }
    const end = Date.now() + 45000;
    let messages;
    do {
      messages = await Promise.all(
        instances.map(({ page }) =>
          page.evaluate(
            () => app.plugins.plugins["cobalt-sync"].upgrade.message,
          ),
        ),
      );
      if (
        messages.every((text, i) =>
          text.startsWith(i === 2 ? "Switch pending" : "Snapshot verified"),
        )
      )
        break;
      await delay(200);
    } while (Date.now() < end);
    assert.deepEqual(
      configs.map((c, i) => readWriter(c, routing(i))?.phase),
      ["active", "active", "pending"],
      JSON.stringify(messages),
    );
    await delay(3200);
    assert.equal(
      (await fetch("http://127.0.0.1:" + port + "/health")).status,
      204,
    );
    pass(
      "Three in-app approvals switched the writer despite losing the third device's final local save",
    );
  } catch (e) {
    await beta.close();
    throw e;
  } finally {
    while (instances.length) await instances.pop().app.close();
  }
  install(1, "paired");
  const status = async () =>
    Promise.all(
      instances.map(({ page }) =>
        page.evaluate(() => {
          const p = app.plugins.plugins["cobalt-sync"];
          return {
            label: p?.label,
            legacy: !!p?.channel,
            upgrade: !!p?.upgrade,
          };
        }),
      ),
    );
  async function wait(text, predicate = () => true) {
    const end = Date.now() + 30000;
    let rows;
    do {
      rows = await status();
      if (
        rows.every(
          (r) => r.label === "Up to date" && !r.legacy && !r.upgrade,
        ) &&
        predicate()
      ) {
        pass(text);
        return;
      }
      await delay(180);
    } while (Date.now() < end);
    throw Error(text + " failed " + JSON.stringify(rows));
  }
  const matches = (path, bytes) =>
    clients.every((c) => {
      const dest = join(c.root, path);
      return existsSync(dest) && readFileSync(dest).equals(Buffer.from(bytes));
    });
  const image = readFileSync(join(clients[0].root, "Media/Photo.png"));
  let host = beta;
  try {
    for (const i of clients.keys()) instances.push(await open(i));
    await wait(
      "Three transitioned profiles recovered their state and original files",
      () =>
        matches(note, "After rehearsal") && matches("Media/Photo.png", image),
    );
    assert.equal(readWriter(configs[2], routing(2)).phase, "active");
    for (const i of clients.keys()) {
      const text = "Snapshot revision " + i;
      await instances[i].page.evaluate(
        async ([path, text]) => {
          await app.vault.modify(app.vault.getFileByPath(path), text);
        },
        [note, text],
      );
      await wait(
        "A note edit from profile " + (i + 1) + " reached all three profiles",
        () => matches(note, text),
      );
    }
    const binary = "Media/Added.png";
    await instances[2].page.evaluate(async (path) => {
      const bytes = await app.vault.readBinary(
        app.vault.getFileByPath("Media/Photo.png"),
      );
      await app.vault.createBinary(path, bytes);
    }, binary);
    await wait("A new image from the phone layout arrived byte for byte", () =>
      matches(binary, image),
    );
    await instances.pop().app.close();
    await host.close();
    host = await startTransitionServer({
      dir: lab.serverDir,
      port,
      transition,
    });
    const text = "While the third profile was offline";
    await instances[0].page.evaluate(
      async ([path, text]) => {
        await app.vault.modify(app.vault.getFileByPath(path), text);
      },
      [note, text],
    );
    instances.push(await open(2));
    await wait(
      "The restarted server and offline profile caught up",
      () => matches(note, text) && matches(binary, image),
    );
    const moved = "Media/Renamed.png";
    const gone = (path) =>
      clients.every((c) => !existsSync(join(c.root, path)));
    await instances[0].page.evaluate(
      async ([prev, next]) =>
        app.vault.rename(app.vault.getFileByPath(prev), next),
      [binary, moved],
    );
    await wait(
      "Renaming an image moved it on every device",
      () => gone(binary) && matches(moved, image),
    );
    const page = instances[1].page;
    await page.waitForFunction(
      (path) => !!app.vault.getFileByPath(path),
      moved,
    );
    await page.evaluate((path) => {
      window.confirmRemoval = app.fileManager.promptForDeletion(
        app.vault.getFileByPath(path),
      );
    }, moved);
    await page
      .locator(".modal")
      .getByRole("button", { name: "Delete", exact: true })
      .click();
    assert.equal(await page.evaluate(() => window.confirmRemoval), true);
    await wait("A confirmed deletion reached every device", () => gone(moved));
    await instances.pop().app.close();
    const path = join(plugin(2), "writer/writer.json");
    const original = readFileSync(path);
    writeFileSync(path, "{}");
    instances.push(await open(2));
    await instances[2].page.waitForFunction(
      () =>
        app.plugins.plugins["cobalt-sync"]?.label ===
        "Sync paused · could not verify snapshot",
    );
    assert(matches(note, text));
    await instances.pop().app.close();
    writeFileSync(path, original);
    instances.push(await open(2));
    await wait(
      "Damaged writer state blocked sync until the signed state was restored",
      () => matches(note, text),
    );
  } finally {
    for (const { app } of instances) await app.close();
    await host.close();
  }
}
