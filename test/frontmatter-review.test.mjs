import test from "node:test";
import assert from "node:assert/strict";
import * as Y from "yjs";
import { lab } from "./replicas.mjs";

import { scan } from "../shared/node-disk.mjs";

const field = "status: draft\n",
  header = "---\n" + field + "---\n";
const cases = [
  [
    "unwrap",
    header + "Hello\nNext",
    [
      [header.length - 4, 4, ""],
      [0, 4, ""],
    ],
    field + "Hello\nWorld",
  ],
  [
    "wrap",
    field + "Hello\nNext",
    [
      [0, 0, "---\n"],
      [4 + field.length, 0, "---\n"],
    ],
    header + "Hello\nWorld",
  ],
  [
    "prepend",
    header + "Next",
    [[0, 0, "# Plan\n"]],
    "# Plan\n" + header + "World",
  ],
  ["same gap", "Meet .", [[5, 0, "today"]], "Meet todaytomorrow."],
];
for (const eol of ["\n", "\r\n"])
  for (const [mode, initial, ops, expected] of cases)
    test([eol.length === 1 ? "LF" : "CRLF", mode].join(" "), async (t) => {
      const {
        devices: [a, b],
      } = lab(t);
      const path = "Plan.md",
        encode = (s) => s.replaceAll("\n", eol);
      const originals = [encode(initial)];
      a.put(path, encode(initial));
      await a.push();
      await b.pull();
      async function edit(d, at, length, value) {
        const row = d.files.disk.get(path),
          doc = new Y.Doc();
        Y.applyUpdate(doc, d.files.history.note(row).state);
        doc.clientID = d === a ? 100 : 200;
        const body = doc.getText("body");
        let patch;
        doc.once("update", (u) => (patch = u));
        doc.transact(() => {
          if (length) body.delete(at, length);
          if (value) body.insert(at, value);
        });
        d.files.edit(row, patch, body.toString());
        const saved = encode(body.toString());
        originals.push(saved);
        d.put(path, saved);
        await d.push(path);
        doc.destroy();
      }
      for (const op of ops) await edit(a, ...op);
      if (mode === "same gap") await edit(b, 5, 0, "tomorrow");
      else await edit(b, initial.indexOf("Next"), 4, "World");
      for (let i = 0; i < 3; i++) {
        await a.pull();
        await b.pull();
      }
      for (const d of [a, b]) {
        d.files = d.start();
        await d.pull();
        await d.push();
        await d.pull();
        const h = d.files.history;
        const history = [...h.revisions.values()]
          .filter((r) => r.hash)
          .map((r) => h.bytes(r.id).toString());
        assert(
          originals.every((v) => history.includes(v)),
          "missing original",
        );
        assert.deepEqual(scan(d.dir), [path]);
      }
      assert.equal(a.get(path), b.get(path));
      assert.equal(a.get(path), encode(expected));
    });
