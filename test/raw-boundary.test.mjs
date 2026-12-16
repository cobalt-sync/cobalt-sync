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
    if (expected) assert.equal(a.get(path), expected);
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
