import assert from "node:assert/strict";
import test from "node:test";
import { build } from "esbuild";
import { lab } from "./replicas.mjs";

// Run the real editor extension and CodeMirror transactions without a DOM.
const bundle = await build({
  stdin: {
    resolveDir: process.cwd(),
    contents: `
      export { Notebooks } from "./plugin/notebooks";
      export { EditorState } from "@codemirror/state";
      export { editorInfoField } from "obsidian";
    `,
  },
  bundle: true,
  platform: "node",
  format: "esm",
  write: false,
  plugins: [
    {
      name: "editor",
      setup(b) {
        b.onResolve({ filter: /^yjs$/ }, () => ({
          path: import.meta.resolve("yjs"),
          external: true,
        }));
        b.onResolve({ filter: /^obsidian$/ }, () => ({
          path: "obsidian",
          namespace: "shim",
        }));
        b.onLoad({ filter: /.*/, namespace: "shim" }, () => ({
          resolveDir: process.cwd(),
          contents: `
          import { StateField } from "@codemirror/state";
          export const editorInfoField = StateField.define({
            create: () => null, update: info => info
          });
        `,
        }));
      },
    },
  ],
});
const { Notebooks, EditorState, editorInfoField } = await import(
  "data:text/javascript;base64," +
    Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);
globalThis.window = globalThis;
test.after(() => delete globalThis.window);

const path = "Offline.md";
const busy = new Set([path]);
const original = "First section\n\nLast section";

function open(t, device, doc = device.get(path)) {
  const noop = () => {};
  const books = new Notebooks(device.files, undefined, noop, noop, assert.fail);
  const view = {
    state: EditorState.create({
      doc,
      selection: { anchor: doc.length },
      extensions: [editorInfoField.init(() => ({ file: { path } }))],
    }),
    dispatch(spec) {
      const tr = view.state.update(spec);
      view.state = tr.state;
      plugin.update({
        startState: tr.startState,
        state: tr.state,
        transactions: [tr],
        changes: tr.changes,
        docChanged: tr.docChanged,
      });
    },
  };
  const plugin = books.extension().create(view);
  t.after(() => {
    plugin.destroy();
    books.close();
  });
  return {
    books,
    text: () => view.state.doc.toString(),
    cursor: () => view.state.selection.main.head,
    type(insert) {
      const from = view.state.doc.length;
      view.dispatch({
        changes: { from, insert },
        selection: { anchor: from + insert.length },
      });
    },
  };
}

async function deliver(device, frames) {
  for (const frame of frames) device.files.accept(frame);
  await device.files.sync({ busy });
  assert.deepEqual([...device.files.problems], []);
}

test("offline phone creation, reconnect, then Enter and typing on desktop reach the still-open phone", async (t) => {
  const {
    devices: [phone, pc],
    serverFrames,
  } = lab(t);
  phone.put(path, "");
  await phone.files.sync({ paths: [path], busy, project: false });
  const mobile = open(t, phone, original);
  mobile.books.tick();
  assert.equal(mobile.books.current(path).mounted, false);
  phone.put(path, original);
  await phone.files.sync({ paths: [path], busy, project: false });
  assert.equal(pc.get(path), undefined);
  await pc.pull();
  assert.equal(pc.get(path), original);
  const desktop = open(t, pc);
  desktop.books.tick();
  desktop.type("\n");
  desktop.type("from Windows");
  desktop.books.edits.flush();
  await deliver(pc, serverFrames);
  await deliver(phone, serverFrames);
  assert.equal(mobile.text(), original + "\nfrom Windows");
  assert.equal(mobile.text(), desktop.text());
  assert.equal(phone.get(path), original); // Obsidian owns autosave.
});

test("external file save merges into an open editor with pending local typing", async (t) => {
  const {
    devices: [phone, pc],
    serverFrames,
  } = lab(t);
  phone.put(path, original);
  await phone.push();
  await pc.pull();
  const mobile = open(t, phone);
  mobile.books.tick();
  mobile.type(" local");
  assert(mobile.books.edits.pending);
  pc.put(path, "Updated " + original);
  await pc.push();
  await deliver(phone, serverFrames);
  assert.equal(mobile.text(), "Updated " + original + " local");
  assert.equal(mobile.cursor(), mobile.text().length);
  assert.equal(phone.get(path), original);
});
