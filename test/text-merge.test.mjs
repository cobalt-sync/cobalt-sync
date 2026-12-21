import test from "node:test";
import assert from "node:assert/strict";
import { mergeText } from "../shared/text-merge.mjs";

const merge = (base, local, incoming, path = "Note.md") =>
  mergeText(path, ...[base, local, incoming].map(Buffer.from))?.toString();
const both = (base, a, b, expected) => {
  assert.equal(merge(base, a, b), expected);
  assert.equal(merge(base, b, a), expected);
};

test("edits to different parts of a note combine", () => {
  both("a\n\nb\n\nc\n", "a1\n\nb\n\nc\n", "a\n\nb\n\nc1\n", "a1\n\nb\n\nc1\n");
  // Neighbouring tasks.
  both(
    "- [ ] one\n- [ ] two\n",
    "- [x] one\n- [ ] two\n",
    "- [ ] one\n- [x] two\n",
    "- [x] one\n- [x] two\n",
  );
  // A section removed while another is edited.
  both("a\nb\nc\nd\n", "a\nd\n", "a\nb\nc\nd1\n", "a\nd1\n");
  // Different sentences of one paragraph, and one task's box and date.
  both(
    "First point here. Second point there.",
    "First idea here. Second point there.",
    "First point here. Second point everywhere.",
    "First idea here. Second point everywhere.",
  );
  both(
    "- [ ] pay rent 2026-01-01",
    "- [x] pay rent 2026-01-01",
    "- [ ] pay rent 2026-02-01",
    "- [x] pay rent 2026-02-01",
  );
  both("| a | b |", "| a | b | c |", "| z | b |", "| z | b | c |");
});

test("additions in the same place are both kept whole", () => {
  assert.equal(merge("x\n", "x\n- l\n", "x\n- i\n"), "x\n- i\n- l\n");
  assert.equal(merge("x\n", "x\nl", "x\ni"), "x\ni\nl");
  assert.equal(merge("x\n", "x\n\nl\n", "x\n\ni\n"), "x\n\ni\n\nl\n");
  assert.equal(merge("", "l", "i"), "i\nl");
  assert.equal(
    merge("x\n", "x\n```\nl\n```\n", "x\n```js\ni\n```\n"),
    undefined,
  );
});

test("anything ambiguous is refused", () => {
  for (const [base, a, b] of [
    ["the cat sat", "the dog sat", "the cow sat"],
    ["the cat sat", "the dog sat", "the cat ran"],
    ["one two", "one", "one two three"],
    ["a\nb\nc", "a\nc", "a\nb1\nc"],
    // A full rewrite must not absorb a change to one of its old words.
    [
      "the cat sat on the mat today",
      "a dog ran to the park today",
      "the cat lay on the mat today",
    ],
    // One side is a different note.
    ["saved", "other\ntext", "new\nsaved"],
    ["x\n", "x\nbuy milk\n", "x\nbuy milk and eggs\n"],
    // Mixed list indentation, and markers with trailing spaces.
    [
      "---\nt:\n- a\n---\n",
      "---\nt:\n  - a\n---\n",
      "---\nt:\n- a\n- b\n---\n",
    ],
    [
      "--- \nt:\n- a\n---\n",
      "--- \nt:\n- a\n- b\n---\n",
      "--- \nt:\n- a\nd: 1\n---\n",
    ],
    [
      "---\na: 1\n--- \nx: 1\n---\n",
      "---\na: 2\n--- \nx: 1\n---\n",
      "---\na: 1\n--- \nx: 2\n---\n",
    ],
    // A property changed or removed while its list grows.
    ["---\nt:\n- a\n---\n", "---\nt: []\n---\n", "---\nt:\n- a\n- b\n---\n"],
    [
      "---\nb: 1\nt:\n- a\n---\n",
      "---\nb: 1\n---\n",
      "---\nb: 1\nt:\n- a\n- b\n---\n",
    ],
    [
      "---\na: |\n  x\n---\n",
      "---\na: |\n  x\n  y\n---\n",
      "---\na: |\n  x\n  z\n---\n",
    ],
    ["---\na: 1\n---\n", "---\na: 1\nb: 1\n---\n", "---\nb: 2\na: 1\n---\n"],
    ["text", "---\na: 1\n---\ntext", "---\na: 2\n---\ntext"],
  ]) {
    assert.equal(merge(base, a, b), undefined, a);
    assert.equal(merge(base, b, a), undefined, b);
  }
});

test("properties and line endings survive", () => {
  both(
    "---\na: 1\nb: 1\n---\nx",
    "---\na: 2\nb: 1\n---\nx",
    "---\na: 1\nb: 2\n---\nx1",
    "---\na: 2\nb: 2\n---\nx1",
  );
  const note = (properties, body = "x") => `---\n${properties}---\n${body}`;
  // A tag on one device and a due date on the other, in either direction.
  const tags = "tags:\n  - a\n";
  both(
    note(tags),
    note(tags + "  - c\n"),
    note(tags + "due: 1\n"),
    note(tags + "  - c\ndue: 1\n"),
  );
  assert.equal(
    merge(note(tags), note(tags + "  - l\n"), note(tags + "  - i\n")),
    note(tags + "  - i\n  - l\n"),
  );
  // Properties added while the text or other properties change.
  both("x", note("a: 1\n"), "top\nx", note("a: 1\n", "top\nx"));
  assert.equal(
    merge("x", note("l: 1\n"), note("i: 1\n")),
    note("i: 1\nl: 1\n"),
  );
  both(note("a: 1\n"), "x", note("a: 1\n", "x\ny"), "x\ny");
  both(
    note("a: 1\nb: 1\n"),
    note("b: 1\n"),
    note("a: 1\nb: 2\n"),
    note("b: 2\n"),
  );
  assert.equal(
    merge("a\r\nb\r\n", "a1\r\nb\r\n", "a\r\nb1\r\n"),
    "a1\r\nb1\r\n",
  );
  assert.equal(merge("a\nb\n", "a1\nb\n", "a\r\nb1\r\n"), "a1\r\nb1\r\n");
  assert.equal(merge("a\r\nb\n", "a1\r\nb\n", "a\r\nb1\n"), undefined);
});

test("data files are never merged", () => {
  const args = ["a\nb", "a1\nb", "a\nb1"];
  for (const path of ["x.json", "x.canvas", "x.excalidraw.md", "x.png"])
    assert.equal(merge(...args, path), undefined);
  const board = args.map((s) => "---\nkanban-plugin: board\n---\n" + s);
  assert.equal(merge(...board), undefined);
  assert.equal(
    mergeText(
      "x.md",
      ...args.map((s) => Buffer.concat([Buffer.from(s), Buffer.from([255])])),
    ),
    undefined,
  );
});

// Every line comes whole from one of the versions, and appears once.
test("random edits never lose, repeat or invent a line", () => {
  let seed = 7,
    merged = 0;
  const rnd = (n) => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % n;
  };
  for (let run = 0; run < 20000; run++) {
    let next = 0;
    const base = Array.from({ length: rnd(9) }, () =>
      rnd(3) ? "b" + rnd(6) : "",
    );
    const edit = (who) => {
      const lines = base.slice();
      for (let i = 1 + rnd(3); i--;) {
        const at = rnd(lines.length + 1);
        const kind = rnd(3);
        if (kind === 0) lines.splice(at, 0, who + next++);
        else if (kind === 1) lines.splice(at, 1);
        else if (at < lines.length) lines[at] = who + next++;
      }
      return lines;
    };
    const [l, i] = [edit("l"), edit("i")];
    const [bt, lt, it] = [base, l, i].map((v) => v.join("\n"));
    const out = merge(bt, lt, it);
    if (out === undefined) continue;
    merged++;
    const lines = out.split("\n");
    for (const line of [...l, ...i])
      if (/^[li]/.test(line))
        assert.equal(lines.filter((v) => v === line).length, 1, line);
    for (const line of lines)
      assert.ok(
        !line || base.includes(line) || l.includes(line) || i.includes(line),
      );
  }
  assert.ok(merged > 5000, String(merged));
});

test("a large note merges quickly", () => {
  const base = Array.from({ length: 40000 }, (_, i) => "line " + i);
  const a = base.slice(),
    b = base.slice();
  for (let i = 0; i < 400; i++) {
    a[i * 100] += " a";
    b[i * 100 + 50] += " b";
  }
  const start = performance.now();
  const out = merge(...[base, a, b].map((v) => v.join("\n")));
  assert.equal(out.split("\n").filter((v) => / [ab]$/.test(v)).length, 800);
  assert.ok(performance.now() - start < 3000);
});
