// The editor binding against CodeMirror's real transactions. Obsidian itself
// is replaced by the few calls the binding uses.
import test from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import * as state from "@codemirror/state";
import { clients } from "../scripts/fixtures.mjs";
import { liveBox } from "../shared/live-note.mjs";
import { digest } from "../shared/files.mjs";

const { outputFiles } = await build({
  entryPoints: ["plugin/live-editor.ts"],
  bundle: true,
  write: false,
  platform: "node",
  format: "cjs",
  external: ["obsidian", "@codemirror/*", "node:*"],
});

class MarkdownView {}
function device(c, text) {
  const { EditorState } = state;
  const timers = [];
  const events = {};
  const on = (name, fn) => (events[name] = fn);
  const file = { path: "n.md", stat: { mtime: 1, size: text.length } };
  const view = Object.assign(new MarkdownView(), { file, data: text });
  view.getMode = () => "source";
  let plugin;
  const cm = {
    state: EditorState.create({ doc: text }),
    composing: false,
    dispatch(spec) {
      const tr = this.state.update(spec);
      const startState = this.state;
      this.state = tr.state;
      const { changes, docChanged } = tr;
      plugin.update({ view: cm, startState, state: tr.state, transactions: [tr], changes, docChanged }); // prettier-ignore
    },
  };
  view.editor = { cm };
  const api = {
    "@codemirror/state": state,
    "@codemirror/view": { ViewPlugin: { define: (create) => create } },
    obsidian: { MarkdownView },
  };
  const window = {
    setTimeout: (fn, ms) => timers.push(setTimeout(fn, ms)) && timers.at(-1),
    clearTimeout,
    setInterval: () => 0,
  };
  const module = { exports: {} };
  new Function("require", "module", "exports", "window", outputFiles[0].text)(
    (name) => api[name] ?? process.getBuiltinModule(name.replace("node:", "")),
    module,
    module.exports,
    window,
  );
  const off = [];
  const host = {
    app: {
      workspace: {
        on,
        iterateAllLeaves: (fn) => fn({ view }),
        updateOptions() {},
      },
      vault: { on, read: async () => text },
    },
    register: (fn) => off.push(fn),
    registerEvent() {},
    registerInterval() {},
    registerEditorExtension: ([create]) => (plugin = create(cm)),
  };
  const store = { has: () => false, write: async () => {} };
  const live = new module.exports.LiveEditor(
    host,
    host,
    c,
    store,
    async () => ({ slot: "one", digest: digest(Buffer.from(text)) }),
    () => {},
  );
  return {
    live,
    cm,
    view,
    text: () => cm.state.doc.toString(),
    stop: () => {
      off.forEach((fn) => fn());
      timers.forEach(clearTimeout);
    },
  };
}

test("typing is sent live, a version loaded from disk never is", async (t) => {
  const [one, two] = clients(2).devices;
  const a = device(one, "start\n");
  const b = device(two, "start\n");
  t.after(() => [a, b].forEach((d) => d.stop()));
  const sent = [];
  const wire = (from, to) => (box) => {
    const message = liveBox(from).open(from.device, box);
    sent.push(message.t);
    queueMicrotask(() => to.live.receive(from.device, box));
    return true;
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));
  await settle();
  a.live.connect(wire(one, b));
  b.live.connect(wire(two, a));
  await settle();
  const edit = (d, insert, userEvent, from = d.text().length) =>
    d.cm.dispatch({ changes: { from, insert }, userEvent });
  edit(a, "x", "input.type");
  await settle();
  assert.equal(b.text(), "start\nx");
  edit(b, "- ", undefined, 0); // An editor command carries no event name.
  await settle();
  assert.equal(a.text(), "- start\nx");
  // Both computers install the same version, written on a third device.
  sent.length = 0;
  for (const d of [a, b]) {
    d.live.notes.wrote("n.md", digest(Buffer.from("- start\nx\nPHONE")));
    edit(d, "\nPHONE", "set");
  }
  await settle();
  assert.equal(a.text(), "- start\nx\nPHONE");
  assert.equal(b.text(), a.text());
  assert(!sent.includes("edit"));
  // Typing continues from the installed version.
  edit(b, "!", "input.type");
  await settle();
  assert.equal(a.text(), "- start\nx\nPHONE!");
  // Another note loaded into the same editor stays out of this one.
  a.view.file = { path: "other.md" };
  a.cm.dispatch({ changes: { from: 0, to: a.text().length, insert: "other" } });
  await settle();
  assert.equal(b.text(), "- start\nx\nPHONE!");
});
