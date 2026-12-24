// Exercise the emitted plugin without opening a personal Obsidian vault.
import { defer } from "./cleanup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { temp } from "./dashboard-fixture.mjs";
import { startPairedServer } from "../server/paired-host.mjs";
import { readRecoveryText } from "../shared/recovery.mjs";
import { totpCode } from "../server/core/factors.mjs";
const out = { exports: {} };
const timers = {
  setTimeout: (fn, ms) => setTimeout(fn, ms < 5000 ? 50 : ms),
  clearTimeout,
};
const clipboard = {
  text: "",
  async writeText(text) {
    this.text = text;
  },
};
let svg,
  requests = 0;
class Element {
  children = [];
  isConnected = true;
  constructor(type, options = {}) {
    this.type = type;
    this.href = options.href;
    this.text = options.text ?? "";
    this.cls = options.cls ?? "";
  }
  empty() {
    this.children = [];
    this.text = "";
  }
  setText(text) {
    this.text = text;
  }
  createEl(tag, opts) {
    return this.appendChild(new Element(tag, opts));
  }
  createDiv(opts) {
    return this.createEl("div", opts);
  }
  appendChild(child) {
    this.children.push(child);
    return child;
  }
  nodes() {
    return [this, ...this.children.flatMap((x) => x.nodes())];
  }
  find(text) {
    return this.nodes().find((x) => x.text === text);
  }
  querySelector(cls) {
    return this.nodes().find((x) => x.cls === cls.slice(1));
  }
  addClass() {}
  createSpan(opts) {
    return this.createEl("span", opts);
  }
  prepend() {}
  remove() {}
  ownerDocument = {
    addEventListener() {},
    removeEventListener() {},
    body: { classList: { contains: () => true } },
  };
  win = {
    addEventListener() {},
    removeEventListener() {},
    navigator: {
      clipboard,
      mediaDevices: {
        getUserMedia: async () => ({
          getTracks: () => [],
          getVideoTracks: () => [{}],
        }),
      },
    },
    setTimeout: () => 0,
    clearTimeout() {},
  };
  play() {
    return Promise.resolve();
  }
  click() {
    assert(!this.disabled);
    return this.onclick();
  }
  focus() {}
  select() {}
}
class Component {
  off = [];
  register(fn) {
    this.off.push(fn);
  }
  registerEvent() {}
  addChild(child) {
    return child;
  }
  removeChild(child) {
    child.off.splice(0).forEach((fn) => fn());
  }
}
class Plugin extends Component {
  manifest = { dir: ".obsidian/plugins/cobalt-sync" };
  folder = ".obsidian/plugins/cobalt-sync/writer";
  app = {
    workspace: { onLayoutReady: (ready) => ready() },
    vault: {
      getFiles: () => [{ path: "A.md", stat: { size: 1 } }],
      configDir: ".obsidian",
      adapter: {
        read: async (path) =>
          path.endsWith("/writer.json") ? this.writer : "[]",
        exists: async () => !!this.writer,
        list: async () => ({ files: [], folders: [this.folder] }),
        rmdir: async (path) => {
          assert.equal(path, this.folder);
          this.writer = this.folder = null;
        },
      },
    },
    secretStorage: {
      getSecret: (id) => (id.startsWith("cobalt-") ? this.stored : null),
      setSecret: (id, value) => {
        this.stored = value;
      },
    },
    loadLocalStorage: () => null,
    saveLocalStorage() {},
  };
  registerObsidianProtocolHandler(id, fn) {
    this.protocol = fn;
  }
  addCommand() {}
  addSettingTab(tab) {
    this.tab = tab;
  }
  addStatusBarItem() {
    return new Element();
  }
  async loadData() {
    return { paused: false };
  }
  async saveData() {}
}
class Modal {
  contentEl = new Element();
  titleEl = new Element();
  modalEl = new Element();
  constructor(app) {
    this.app = app;
  }
  open() {
    this.app.modal = this;
    return this.onOpen();
  }
  close() {
    this.onClose();
    this.app.modal = null;
  }
}
class Setting {
  constructor(el) {
    this.el = el.createDiv();
  }
  setName(name) {
    this.el.setText(name);
    return this;
  }
  setDesc(d) {
    this.el.desc = d;
    return this;
  }
  setHeading() {
    return this;
  }
  addButton(f) {
    this.button = this.el.createEl("button");
    f(this);
    return this;
  }
  addToggle(f) {
    f(this);
    return this;
  }
  setButtonText(text) {
    this.button.setText(text);
    return this;
  }
  setDisabled() {
    return this;
  }
  setWarning() {
    return this;
  }
  setCta() {
    return this;
  }
  onClick(fn) {
    this.button.onclick = fn;
    return this;
  }
  setValue() {
    return this;
  }
  onChange() {
    return this;
  }
}
class Parser {
  parseFromString(s) {
    svg = s;
    return { documentElement: new Element("svg") };
  }
}
const obsidian = {
  setIcon() {},
  Component,
  Plugin,
  Notice: class {},
  PluginSettingTab: class {
    containerEl = new Element();
  },
  Modal,
  Setting,
  Platform: { isIosApp: true },
  FileSystemAdapter: class {},
  requestUrl: async ({ url, body, method }) => {
    assert.equal(new URL(url).hostname, "127.0.0.1");
    requests++;
    const response = await fetch(url, { body, method });
    return { json: await response.json(), status: response.status };
  },
};
new Function(
  "module",
  "exports",
  "require",
  "window",
  "navigator",
  "DOMParser",
  readFileSync("dist/main.js", "utf8"),
)(
  out,
  out.exports,
  (n) => {
    if (n.startsWith("@codemirror/")) return { Annotation: { define() {} } };
    assert.equal(n, "obsidian");
    return obsidian;
  },
  timers,
  { clipboard },
  Parser,
);
async function until(fn) {
  for (let i = 0; i < 200; i++) {
    const result = fn();
    if (result) return result;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw Error("Timed out waiting for " + fn.toString());
}
test("an invite received during load waits for a confirmed empty device", async () => {
  for (const state of ["new", "existing", "unreadable"]) {
    const p = new out.exports.default();
    let ready, resolveProbe;
    const probe = new Promise((resolve) => (resolveProbe = resolve));
    let probes = 0;
    p.app.workspace.onLayoutReady = (fn) => {
      ready = fn;
    };
    p.app.vault.adapter.exists = async () => {
      probes++;
      await probe;
      if (state === "unreadable") throw Error("Cannot read folder");
      return state === "existing";
    };
    assert.equal(p.onload(), undefined);
    p.tab.display();
    p.protocol({
      server: "https://vault.example.test",
      invite: "a".repeat(48) + "." + "A".repeat(43),
      pair: "b".repeat(64),
      until: String(Date.now() + 60_000),
    });
    assert.equal(probes, 0);
    assert.equal(ready(), undefined);
    assert.equal(probes, 0);
    await until(() => probes);
    assert(p.tab.containerEl.find("Checking this device…"));
    assert(!p.app.modal);
    resolveProbe();
    await until(() => !p.tab.containerEl.find("Checking this device…"));
    if (state === "new") {
      assert(p.app.modal.contentEl.find("Show pairing code"));
      p.app.modal.close();
    } else {
      assert(!p.app.modal);
      assert(!p.tab.containerEl.find("Scan QR code"));
      assert.match(
        p.label,
        state === "existing" ? /keys are missing/ : /could not open/,
      );
    }
  }
});
test("packaged settings create the first device, open the dashboard, export a kit and verify a restore", async (t) => {
  const dir = temp(t);
  const server = await startPairedServer({ dir, setup: true });
  defer(t, () => server.close());
  const origin = "http://127.0.0.1:" + server.port;
  const p = new out.exports.default();
  await p.onload();
  p.tab.display();
  const el = p.tab.containerEl;
  await until(() => el.find("Scan QR code"));
  const modal = () => p.app.modal?.contentEl;
  assert(
    !el.find("Open dashboard") &&
      el.find("Scan QR code") &&
      el.find("Paste link") &&
      el.find("Use recovery kit"),
  );
  el.find("Set up a new server").click();
  const [address, code] = modal()
    .nodes()
    .filter((a) => a.type === "input");
  address.value = origin;
  code.value = readFileSync(join(dir, "setup-code.txt"), "utf8").trim();
  await modal().find("Continue").click();
  assert(modal().querySelector(".cobalt-sync-connect-warning"));
  await modal().find("Copy kit").click();
  const text = clipboard.text;
  assert.equal(readRecoveryText(text).server, origin);
  await modal().find("I’ve saved it. Start syncing").click();
  await until(() => el.nodes().some((a) => a.text.includes("This device")));
  assert(
    !el.find("Set up a new server") &&
      el.find("Open dashboard") &&
      el.find("Add a device"),
  );
  el.find("View recovery kit").click();
  await until(() => modal().find("Copy kit"));
  clipboard.text = "";
  await modal().find("Copy kit").click();
  assert.equal(text, clipboard.text);
  p.app.modal.close();
  el.find("Open dashboard").click();
  const url = new URL(
    (await until(() => modal().find("Open in browser"))).href,
  );
  assert.equal(url.origin, origin);
  assert.equal(url.pathname, "/dashboard");
  assert(!url.search);
  p.app.modal.close();
  async function api(action, fields = {}) {
    const r = await fetch(origin + "/v1/dashboard", {
      method: "POST",
      headers: {
        origin,
        "X-Cobalt-Sync": "1",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ action, ...fields }),
    });
    assert.equal(r.status, 200);
    return r.json();
  }
  const { session, devices } = await api("open", { link: url.hash.slice(1) });
  assert.equal(devices.length, 1);
  const { secret } = await api("totp-start", { session });
  const step = Math.floor(Date.now() / 30000);
  await api("totp-confirm", { session, code: totpCode(secret, step - 1) });
  const other = new out.exports.default();
  await other.onload();
  other.tab.display();
  await until(() => other.tab.containerEl.find("Use recovery kit"));
  other.tab.containerEl.find("Use recovery kit").click();
  const dialog = () => other.app.modal?.contentEl;
  const picker = dialog()
    .nodes()
    .find((a) => a.type === "input");
  picker.files = [{ size: text.length, text: async () => text }];
  await picker.onchange();
  dialog().find("Start syncing").click();
  const verify = await until(() => dialog()?.find("Verify in browser"));
  const auth = await api("open", { link: new URL(verify.href).hash.slice(1) });
  assert.equal(auth.verify, "recover");
  await dialog().find("Continue").click();
  assert(!other.stored);
  await api("verify", { session: auth.session, code: totpCode(secret, step) });
  await dialog().find("Continue").click();
  await until(() => other.stored && other.tab.containerEl.find("Add a device"));
  assert.notEqual(JSON.parse(p.stored).device, JSON.parse(other.stored).device);
  el.find("Add a device").click();
  const prompt = await until(() => modal()?.find("Verify in browser"));
  const check = await api("open", { link: new URL(prompt.href).hash.slice(1) });
  assert.equal(check.verify, "pair");
  await api("verify", {
    session: check.session,
    code: totpCode(secret, step + 1),
  });
  await modal().find("Continue").click();
  await until(() => modal()?.find("Copy link"));
  p.app.modal.close();
  // Disconnecting forgets the keys and offers the first screen again.
  el.find("Disconnect").click();
  assert.match(p.app.modal.contentEl.nodes()[1].text, /Your notes stay/);
  await modal().find("Disconnect").click();
  await until(() => el.find("Use recovery kit"));
  assert(!p.stored && !p.writer && !p.app.modal);
});
