import { lab, settle } from "./replicas.mjs";
import test from "node:test";
import assert from "node:assert/strict";

const header = "---\nstatus: draft\n---\n";
const field = "owner: Maya\n";
for (const [mode, base, left, right, expected] of [
  [
    "remove",
    header + "Title\nNext",
    "status: draft\nTitle\nNext",
    header + "Title\nWorld",
    "status: draft\nTitle\nWorld",
  ],
  [
    "add",
    "status: draft\nTitle\nNext",
    header + "Title\nNext",
    "status: draft\nTitle\nWorld",
    header + "Title\nWorld",
  ],
  [
    "move opener",
    header + "Next",
    "# Plan\n" + header + "Next",
    header + "World",
    "# Plan\n" + header + "World",
  ],
  [
    "move closer down",
    header + field + "Next",
    "---\nstatus: draft\n" + field + "---\nNext",
    header + "owner: Leo\nNext",
    "---\nstatus: draft\nowner: Leo\n---\nNext",
  ],
  [
    "move closer and edit a later paragraph",
    header + field + "Intro\n\nNext",
    "---\nstatus: draft\n" + field + "---\nIntro\n\nLater",
    header + "owner: Leo\nIntro\n\nNext",
    "---\nstatus: draft\nowner: Leo\n---\nIntro\n\nLater",
  ],
  [
    "independent edits inside a block list",
    "---\ntags:\n  - a\n  - b\n---\nNext",
    "---\ntags:\n  - x\n  - b\n---\nNext",
    "---\ntags:\n  - a\n  - y\n---\nNext",
    "---\ntags:\n  - x\n  - y\n---\nNext",
  ],
  [
    "opaque header keeps independent body edits",
    "---\n# comment\nold\n---\nA\nMiddle\nB",
    "---\n# comment\nfirst\n---\nMac\nMiddle\nB",
    "---\n# comment\nsecond\n---\nA\nMiddle\nWindows",
    /^---\n# comment\n(first\nsecond|second\nfirst)\n---\nMac\nMiddle\nWindows$/,
  ],
  [
    "block list with concurrent properties and body edits",
    "---\ntags:\n  - a\n  - b\n---\nA\nMiddle\nB",
    "---\ntags:\n  - a\n  - b\nx: 1\n---\nMac\nMiddle\nB",
    "---\ntags:\n  - a\n  - b\ny: 2\n---\nA\nMiddle\nWindows",
    /^---\ntags:\n  - a\n  - b\n(x: 1\ny: 2|y: 2\nx: 1)\n---\nMac\nMiddle\nWindows$/,
  ],
  [
    "move closer up",
    "---\nstatus: draft\n" + field + "---\nNext",
    header + field + "Next",
    "---\nstatus: draft\nowner: Leo\n---\nNext",
    header + "owner: Leo\nNext",
  ],
  [
    "independent fields",
    header + "Next",
    header.replace("draft", "done") + "Next",
    header.replace("status", field + "status") + "World",
    header.replace("draft", "done").replace("status", field + "status") +
      "World",
  ],
  [
    "both add header",
    "Next",
    header + "Next",
    "---\n" + field + "---\nNext",
    null,
  ],
]) {
  test("raw frontmatter " + mode, async (t) => {
    const group = lab(t),
      [a, b] = group.devices,
      path = "Plan.md";
    a.put(path, base);
    await a.push();
    await b.pull();
    a.put(path, left);
    await a.push();
    b.put(path, right);
    await b.push();
    await a.pull();
    await settle(group);
    if (expected instanceof RegExp) assert.match(a.get(path), expected);
    else if (expected) assert.equal(a.get(path), expected);
    else
      assert.match(
        a.get(path),
        /^---\n(status: draft\nowner: Maya|owner: Maya\nstatus: draft)\n---\nNext$/,
      );
  });
}

test("concurrent corrections converge and restart without further writes", async (t) => {
  const group = lab(t),
    [a, b] = group.devices,
    path = "Plan.md";
  a.put(path, "Start\nMeet at noon.\nEnd");
  await a.push();
  await b.pull();
  a.put(path, "Start\nMeet at nine.\nEnd");
  await a.push();
  b.put(path, "Start\nMeet at eleven.\nEnd");
  await b.push();
  for (const d of [a, b])
    for (const frame of group.serverFrames) d.files.accept(frame);
  await Promise.all([a.files.sync(), b.files.sync()]);
  await a.pull();
  await b.pull();
  await settle(group);
  assert.match(
    a.get(path),
    /^Start\nMeet at (nine\.\nMeet at eleven|eleven\.\nMeet at nine)\.\nEnd$/,
  );
});
