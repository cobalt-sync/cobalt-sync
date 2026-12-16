import test from "node:test";
import assert from "node:assert/strict";
import { lab, settle } from "./replicas.mjs";
import { engine } from "./beta-engine.mjs";
import * as Y from "yjs";
const rows = (prefix) =>
  Array.from(
    { length: 100 },
    (_, i) => "row " + i + ": W" + prefix + String(i).padStart(3, "0"),
  ).join("\n");

for (const [name, base, left, right, expected] of [
  ["word", "Meet at noon.", "Meet at nine.", "Meet at eleven."],

  ["whole line", "old line", "first choice", "second choice"],
  [
    "YAML value",
    "---\nstatus: open\n---",
    "---\nstatus: ready\n---",
    "---\nstatus: pending\n---",
  ],
  [
    "identical insertion",
    "Meet at noon.",
    "Meet at noon today.",
    "Meet at noon today.",
  ],
  ["100 tokens", rows(""), rows("done"), rows("next")],
  ["adjacent lines", "one\ntwo", "first\ntwo", "one\nsecond", "first\nsecond"],
  [
    "sections",
    "# A\none\n# B\ntwo",
    "# A\nfirst\n# B\ntwo",
    "# A\none\n# B\nsecond",
    "# A\nfirst\n# B\nsecond",
  ],
]) {
  test("queued saves: " + name, async (t) => {
    const group = lab(t);
    const [a, b, c] = group.devices;
    const path = "Plan.md";
    const versions = [];
    const save = async (x, body, tail) => {
      const bytes = (body + "\n" + tail + "\n").replaceAll("\r\n", "\r\n");
      versions.push(bytes);
      x.put(path, bytes);
      await x.push(path);
    };
    await save(a, base, "A\nB");
    await b.pull();
    await c.pull();
    const file = a.files.disk.get(path).file;
    const start = group.serverFrames.length;
    await save(a, base, "Mac\nB");
    await save(a, left, "Mac\nB");
    const split = group.serverFrames.length;
    await save(b, base, "A\nWindows");
    await save(b, right, "A\nWindows");
    for (const frame of [
      ...group.serverFrames.slice(split),
      ...group.serverFrames.slice(start, split),
    ])
      c.files.accept(frame);
    await a.pull();
    await settle(group);
    const actual = a.get(path);
    const alternatives = {
      word: [left + "\n" + right, right + "\n" + left],
      "whole line": [left + "\n" + right, right + "\n" + left],
      "YAML value": [left, right],
      "100 tokens": [left + "\n" + right, right + "\n" + left],
    };
    const choices = (alternatives[name] ?? [expected ?? left]).map((s) =>
      (s + "\nMac\nWindows\n").replaceAll("\r\n", "\r\n"),
    );
    assert(choices.includes(actual), actual.slice(0, 180));
    for (const x of group.devices) {
      const h = x.files.history;
      const stored = [...h.revisions.values()]
        .filter((r) => r.file === file)
        .map((r) => h.bytes(r.id).toString());
      assert(versions.every((v) => stored.includes(v)));
    }
  });
}
test("released beta.6 and slim exchange signed edits, repair and replay", async (t) => {
  const old = await engine(true),
    slim = await engine(false);
  const group = lab(t, [old.VaultSync, slim.VaultSync, old.VaultSync]);
  const [a, b] = group.devices,
    path = "Bridge.md";
  const save = async (d, text) => {
    d.put(path, text);
    await d.push(path);
  };
  await save(a, "A\nStart\nZ");
  await b.pull();
  await save(a, "old\nStart\nZ");
  await save(a, "old\nLeft\nZ");
  await save(b, "A\nStart\nnew");
  await save(b, "A\nRight\nnew");
  await b.pull();
  await a.pull();
  const merged = b.get(path);
  assert.match(merged, /^old\n(Left\nRight|Right\nLeft)\nnew$/);
  assert.equal(a.get(path), merged);
  await save(a, merged + "\nbeta6");
  await b.pull();
  await save(b, "slim\n" + b.get(path));
  await settle(group);
  assert.equal(a.get(path), "slim\n" + merged + "\nbeta6");
});

for (const [name, prefix] of [
  ["ordinary", ""],
  ["BOM", "\uFEFF"],
  ["large", "x".repeat(300000) + "\n"],
  ["mixed", "Intro\r\n"],
]) {
  test(name + " independent offline sections", async (t) => {
    const group = lab(t),
      [a, b] = group.devices,
      path = "Book.md";
    for (const [d, left, right] of [
      [a, "one", "two"],
      [a, "ONE", "two"],
      [b, "one", "TWO"],
    ]) {
      d.put(path, prefix + left + "\n# Section\n" + right);
      await d.push(path);
      if (left === "one" && right === "two") await b.pull();
    }
    await a.pull();
    await settle(group);
    assert.equal(
      a.get(path).replaceAll("\r\n", "\n"),
      (prefix + "ONE\n# Section\nTWO").replaceAll("\r\n", "\n"),
    );
  });
}
test("live editor plus direct rewrite retains the middle section", async (t) => {
  const group = lab(t),
    [a, b] = group.devices,
    path = "Live.md";
  const rows = Array.from({ length: 1200 }, (_, i) => "word" + i);
  const original = rows.join("\n");
  a.put(path, original);
  await a.push();
  await b.pull();
  const row = a.files.disk.get(path),
    doc = new Y.Doc();
  Y.applyUpdate(doc, a.files.history.note(row).state);
  const body = doc.getText("body");
  let update;
  doc.once("update", (u) => (update = u));
  body.insert(original.indexOf("word600"), "live ");
  a.files.edit(row, update, body.toString());
  a.put(path, body.toString());
  await a.push(path);
  doc.destroy();
  const rewrite = rows
    .map((v, i) => (i === 600 ? v : "changed" + i))
    .join("\n");
  b.put(path, rewrite);
  await b.push(path);
  await a.pull();
  await settle(group);
  assert.equal(a.get(path), rewrite.replace("word600", "live word600"));
});
test("binary conflict copy restores the losing signed bytes", async (t) => {
  const group = lab(t),
    [a, b] = group.devices,
    path = "Map.png";
  a.put(path, "base");
  await a.push();
  await b.pull();
  a.put(path, "left");
  await a.push();
  b.put(path, "right");
  await b.push();
  await settle(group);
  const copies = a.files.history.conflictCopies(a.files.disk.get(path).file);
  assert.equal(copies.size, 1);
  const restored = await a.files.restore([...copies][0]);
  assert.deepEqual([a.get(path), a.get(restored)].sort(), ["left", "right"]);
});
