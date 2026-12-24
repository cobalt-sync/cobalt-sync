// Run after npm run build. Exercise the installed artifact with real browser
// workers, a synthetic device, no network and no Obsidian process.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { chromium } from "playwright";
import { clients } from "../scripts/fixtures.mjs";
import { socketUrl } from "../shared/pairing.mjs";

const source = readFileSync("dist/main.js", "utf8");
const {
  devices: [device, other],
} = clients(3);
delete device.seed;
device.server = "https://vault.example.test";
device.relay = socketUrl(device.server);

async function boot({ source, raw, mode }) {
  const calls = [];
  const cleanup = [];
  let ready, finish;
  const done = new Promise((resolve) => (finish = resolve));
  const unload = () =>
    cleanup
      .splice(0)
      .reverse()
      .forEach((fn) => fn());
  const once = (event) => calls.filter((x) => x === event).length;
  window.Worker = class extends Worker {
    constructor(url) {
      if (mode === "blocked") throw new DOMException("Denied", "SecurityError");
      super(url);
      this.addEventListener("message", (e) => calls.push("result " + e.data));
    }
    postMessage(input) {
      const c = JSON.parse(raw);
      if (
        Object.keys(input).sort().join() !== "device,keys,privateKey" ||
        input.privateKey !== c.privateKey ||
        input.device !== c.device ||
        JSON.stringify(input.keys) !== JSON.stringify(c.keys)
      )
        throw Error("Unexpected worker input");
      calls.push("worker");
      if (mode === "unload") {
        queueMicrotask(() => {
          unload();
          setTimeout(finish, 10);
        });
      } else super.postMessage(input);
    }
    terminate() {
      calls.push("terminated");
      super.terminate();
    }
  };
  const api = {
    Plugin: class {
      register(fn) {
        cleanup.push(fn);
      }
      addChild(child) {
        cleanup.push(() => child.off.splice(0).forEach((fn) => fn()));
        return child;
      }
      registerObsidianProtocolHandler() {}
      addCommand() {}
      addSettingTab() {}
      addStatusBarItem() {
        return {
          setText(label) {
            if (label !== "Cobalt · Starting") finish(label);
          },
          remove() {},
        };
      }
      async loadData() {
        calls.push("prefs");
        return { paused: mode === "paused", sharing: true, color: "blue" };
      }
      async saveData(d) {
        calls.push(
          d.paused && d.color === "blue" && !("sharing" in d)
            ? "cleaned"
            : "saved",
        );
      }
    },
    PluginSettingTab: class {
      containerEl = document.createElement("div");
    },
    Component: class {
      off = [];
      register(fn) {
        this.off.push(fn);
      }
    },
    Modal: class {},
    Platform: {},
    FileSystemAdapter: class {},
  };
  const out = { exports: {} };
  new Function("require", "module", "exports", source)(
    (n) => {
      // Obsidian hands plugins its own copy of the editor library.
      if (n.startsWith("@codemirror/")) return { Annotation: { define() {} } };
      if (n !== "obsidian") throw Error(n);
      return api;
    },
    out,
    out.exports,
  );
  const plugin = new out.exports.default();
  plugin.manifest = { dir: ".obsidian/plugins/cobalt-sync" };
  plugin.app = {
    workspace: {
      onLayoutReady(fn) {
        ready = fn;
      },
    },
    secretStorage: {
      getSecret(k) {
        calls.push("secret");
        return k.startsWith("cobalt-") ? raw : null;
      },
    },
    vault: {
      configDir: ".obsidian",
      adapter: {
        async exists() {
          calls.push("writer");
          return false;
        },
        async read() {
          calls.push("providers");
          return '["remotely-save"]';
        },
      },
    },
  };
  if (plugin.onload() !== undefined || calls.length)
    throw Error("Load waited on storage");
  if (ready() !== undefined || calls.length)
    throw Error("Layout waited on storage");
  const label = await Promise.race([
    done,
    new Promise((_, reject) =>
      setTimeout(() => reject(Error("Startup timeout")), 6000),
    ),
  ]);
  if (once("prefs") !== 1) throw Error("Repeated preferences read");
  unload();
  return { calls, label };
}

test("packaged startup defers storage, validates off-thread and stops before sync on failure", async (t) => {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  for (const mode of [
    "active",
    "invalid",
    "invalid-roster",
    "blocked",
    "blocked-invalid",
    "paused",
    "unload",
  ]) {
    const page = await browser.newPage({ offline: true });
    const c = structuredClone(device);
    if (mode === "invalid-roster") c.keys[other.device] = "bad key";
    else if (mode.includes("invalid")) c.privateKey = other.privateKey;
    const raw = JSON.stringify(c);
    const { calls, label } = await page.evaluate(boot, {
      source,
      raw,
      mode: mode.startsWith("blocked") ? "blocked" : mode,
    });
    await page.close();
    const start = ["secret", "secret", "prefs"];
    if (mode === "paused") {
      assert.deepEqual(calls, [...start, "cleaned"]);
      assert.match(label, /paused on this device/);
      continue;
    }
    start.push("saved");
    if (mode === "unload") {
      assert.deepEqual(calls, [...start, "worker", "terminated"]);
      continue;
    }
    const valid = !mode.includes("invalid");
    if (!mode.startsWith("blocked"))
      start.push("worker", "result " + valid, "terminated");
    if (valid) start.push("providers");
    assert.deepEqual(calls, start, mode);
    assert.match(label, valid ? /Sync held/ : /could not open/);
  }
});
