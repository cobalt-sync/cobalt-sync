// A Mac and a phone on one vault: two real Obsidian apps and a real server.
import assert from "node:assert/strict";
import {
  copyFileSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { deviceLink, receiveDevice } from "../../shared/snapshot-pair.mjs";
import { fresh, post } from "../dashboard-fixture.mjs";
import { launch, profile } from "./app.mjs";

const began = Date.now();
export const say = (...words) =>
  console.log(((Date.now() - began) / 1000).toFixed(1) + "s", ...words);

export async function until(why, test, ms = 20000) {
  const start = performance.now();
  let last;
  while (performance.now() - start < ms) {
    try {
      last = await test();
      if (last)
        return say("✔", why, Math.round(performance.now() - start) + "ms");
    } catch (error) {
      last = error.message;
    }
    await delay(40);
  }
  throw Error("Timeout: " + why + " " + last);
}

function walk(root, dir = "") {
  return readdirSync(join(root, dir))
    .filter((name) => dir || !name.startsWith("."))
    .flatMap((name) => {
      const path = dir ? dir + "/" + name : name;
      return statSync(join(root, path)).isDirectory()
        ? walk(root, path)
        : [path];
    })
    .sort();
}

// The phone reaches the server through this, so a scenario can cut its line.
async function proxy(port, line) {
  const server = net.createServer((phone) => {
    if (line.cut) return phone.destroy();
    const up = net.connect(port, "127.0.0.1");
    const pair = { frozen: false, end: () => (phone.destroy(), up.destroy()) };
    line.pairs.add(pair);
    const pass = (from, to) =>
      from.on("data", (bytes) => {
        const send = () => to.destroyed || to.write(bytes);
        if (pair.frozen) return;
        if (line.slow) setTimeout(send, line.slow);
        else send();
      });
    pass(phone, up);
    pass(up, phone);
    for (const socket of [phone, up]) {
      socket.on("error", () => {});
      socket.on("close", () => {
        line.pairs.delete(pair);
        if (!pair.frozen) pair.end();
      });
    }
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return server;
}

class Device {
  constructor(files, identity, phone) {
    Object.assign(this, { files, identity, phone });
  }
  install(build) {
    for (const file of ["main.js", "manifest.json", "styles.css"])
      copyFileSync(join(build, file), join(this.files.plugin, file));
  }
  async open() {
    this.app = await launch(this.files, this.phone);
    this.page = this.app.page;
    await this.page.evaluate(async (raw) => {
      const key =
        "cobalt-sync-device-" +
        app.appId.toLowerCase().replace(/[^a-z0-9]/g, "");
      if (app.secretStorage.getSecret(key)) return;
      app.secretStorage.setSecret(key, raw);
      await app.plugins.disablePlugin("cobalt-sync");
      await app.plugins.enablePlugin("cobalt-sync");
    }, JSON.stringify(this.identity));
  }
  async close() {
    await this.app.close();
    this.app = undefined;
  }
  kill() {
    this.app.kill();
    this.app = undefined;
  }
  // Files on disk ------------------------------------------------------------
  list() {
    return walk(this.files.root);
  }
  get(path) {
    const file = join(this.files.root, path);
    return existsSync(file) ? readFileSync(file, "utf8") : undefined;
  }
  /** Write behind Obsidian's back, like another program. */
  put(path, text) {
    writeFileSync(join(this.files.root, path), text);
  }
  /** Synced texts this device keeps for notes it changed. */
  kept() {
    return walk(this.files.plugin).filter((path) =>
      /\/notes\/[0-9a-f]{48}\.json$/.test("/" + path),
    ).length;
  }
  // Inside Obsidian ----------------------------------------------------------
  create(path, text) {
    return this.page.evaluate(
      async ([path, text]) => void (await app.vault.create(path, text)),
      [path, text],
    );
  }
  swap(path, from, to) {
    return this.page.evaluate(
      async ([path, from, to]) =>
        void (await app.vault.process(app.vault.getFileByPath(path), (text) =>
          text.replace(from, to),
        )),
      [path, from, to],
    );
  }
  rename(from, to) {
    return this.page.evaluate(
      ([from, to]) =>
        app.fileManager.renameFile(app.vault.getFileByPath(from), to),
      [from, to],
    );
  }
  delete(path) {
    return this.page.evaluate(async (path) => {
      app.vault.setConfig("promptDelete", false);
      await app.fileManager.promptForDeletion(
        app.vault.getAbstractFileByPath(path),
      );
    }, path);
  }
  show(path) {
    return this.page.evaluate(async (path) => {
      const leaf = app.workspace.getLeaf(false);
      await leaf.openFile(app.vault.getFileByPath(path), {
        state: { mode: "source" },
      });
      leaf.view.editor.focus();
    }, path);
  }
  text() {
    return this.page.evaluate(() =>
      app.workspace.getMostRecentLeaf().view.editor.getValue(),
    );
  }
  /** Type after the given words, or at the end of the note. */
  async type(after, words, pause = 60) {
    await this.page.evaluate((after) => {
      const { editor } = app.workspace.getMostRecentLeaf().view;
      const text = editor.getValue();
      const at = after ? text.indexOf(after) + after.length : text.length;
      editor.focus();
      editor.setCursor(editor.offsetToPos(at));
    }, after);
    await this.page.keyboard.type(words, { delay: pause });
  }
  state() {
    return this.page.evaluate(() => {
      const { session } = app.plugins.plugins["cobalt-sync"];
      const { label, review, sequence } = session;
      return { label, review, sequence };
    });
  }
  // Settings -----------------------------------------------------------------
  async settings() {
    await this.page.evaluate(() => {
      app.setting.open();
      app.setting.openTabById("cobalt-sync");
    });
    await delay(500);
  }
  words() {
    return this.page.evaluate(
      () => app.setting.activeTab.containerEl.innerText,
    );
  }
  async click(name) {
    await this.page.evaluate((name) => {
      const button = [...document.querySelectorAll("button")]
        .filter((button) => button.textContent === name)
        .at(-1);
      if (!button) throw Error("No button " + name);
      button.click();
    }, name);
    await delay(400);
  }
}

/** Run one scenario. `before` may put files in both vaults first. */
export async function scenario(run, { before, builds = [] } = {}) {
  setTimeout(() => {
    console.log("✖ Stopped after three minutes");
    process.exit(3);
  }, 180_000).unref();
  const undo = [];
  const later = (fn) => undo.push(fn);
  const devices = [];
  try {
    const server = await fresh({ after: later });
    const invitation = await server.ch.create();
    const receive = receiveDevice(
      deviceLink(invitation.link),
      (path, body) => post(server.origin, path, body),
      "iPhone",
    );
    const { waiting } = await receive();
    await invitation.poll();
    assert(await invitation.approve(waiting));
    const { config } = await receive();
    await invitation.poll();

    const port = Number(new URL(server.origin).port);
    const line = {
      cut: false,
      slow: 0,
      pairs: new Set(),
      drop() {
        for (const pair of [...line.pairs]) pair.end();
      },
    };
    const wire = await proxy(port, line);
    later(() => (line.drop(), wire.close()));
    const through = (url) => url.replace(":" + port, ":" + wire.address().port);

    const home = () => mkdtempSync(join(tmpdir(), "cobalt-obsidian-"));
    const { activation: _, ...first } = server.c;
    const mac = new Device(profile(home()), first, false);
    const phone = new Device(
      profile(home()),
      {
        ...config,
        server: through(config.server),
        relay: through(config.relay),
      },
      true,
    );
    devices.push(mac, phone);
    mac.install(builds[0] ?? "dist");
    phone.install(builds[1] ?? "dist");
    before?.({ mac, phone });
    await Promise.all([mac.open(), phone.open()]);

    const copies = () =>
      [...new Set(devices.flatMap((device) => device.list()))].filter((path) =>
        /conflict/i.test(path),
      );
    const same = () => {
      const files = mac.list();
      return (
        JSON.stringify(files) === JSON.stringify(phone.list()) &&
        files.every((path) => mac.get(path) === phone.get(path))
      );
    };
    // Obsidian saves an open note about two seconds after the last key.
    const settled = async (
      why = "both the same",
      quiet = 4500,
      alike = same,
    ) => {
      await delay(quiet);
      await until(
        why,
        async () => {
          const a = await mac.state(),
            b = await phone.state();
          return (
            a.label === "Up to date" &&
            b.label === "Up to date" &&
            a.sequence === b.sequence &&
            alike()
          );
        },
        60000,
      );
    };
    const make = async (path, text) => {
      await mac.create(path, text);
      await until(path + " on the phone", () => phone.get(path) === text);
    };
    const both = async (path) => {
      await Promise.all([mac.show(path), phone.show(path)]);
      await delay(1500);
    };
    const clean = async (why) => {
      await settled(why);
      assert.deepEqual(copies(), []);
    };
    await run({
      ...{ mac, phone, server, port, line, later },
      ...{ copies, settled, clean, make, both },
    });
    say("ALL OK");
  } catch (error) {
    process.exitCode = 1;
    console.error("✖", error);
    for (const { app, files, page } of devices)
      if (app)
        console.error(
          files.root,
          await page
            .evaluate(() => app.plugins.plugins["cobalt-sync"]?.session?.label)
            .catch((e) => e.message),
          walk(files.root).slice(0, 30),
        );
  } finally {
    for (const { app } of devices) await app?.close().catch(() => {});
    for (const fn of undo.reverse()) await fn();
    process.exit();
  }
}
