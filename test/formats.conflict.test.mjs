import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { existsSync, truncateSync } from "node:fs";
import { parse } from "yaml";
import { lab, settle, originals } from "./replicas.mjs";
import { digest, maxBytes } from "../shared/files.mjs";
import { read, scan } from "../shared/node-disk.mjs";
import { noteLimit } from "../shared/notes.mjs";
import { open } from "../shared/box.mjs";

// All examples are invented data. Keep format expectations independent of
// the production classifier and merge implementation.
async function compete(t, path, versions, live) {
  const group = lab(t);
  const {
    devices: [a, b, c],
    devices,
    serverFrames,
  } = group;
  a.put(path, versions[0]);
  await a.push();
  await b.pull();
  await c.pull();
  const file = a.files.disk.get(path).file;
  const branches = [];
  for (const [i, bytes] of versions.slice(1).entries()) {
    const start = serverFrames.length;
    devices[i].put(path, bytes);
    await devices[i].push(path);
    branches.push(serverFrames.slice(start));
  }
  // Preserve piece-before-manifest order within each device.
  for (const branch of branches.reverse()) {
    for (const frame of branch) c.files.accept(frame);
  }
  await settle(group);
  for (const x of devices) {
    const row = x.files.disk.get(path);
    assert.equal(row.file, file);
    assert.equal(
      x.files.history.collaborative(row),
      live,
      "wrong merge policy",
    );
    assert.equal(row.others?.length, versions.length - 2, "lost a competitor");
    originals(x, file, versions);
    assert.deepEqual(scan(x.dir), [path], "unrequested conflict copy");
  }
  return read(c.dir, path);
}

const field = "---\ntitle: Coast\nstatus: open\ntags: [water, salt]\n---\n";
const front = (s) => parse(s.split("---\n")[1], { uniqueKeys: true });
const query = "~~~dataview\nTABLE tide FROM #water\nSORT file.name ASC\n~~~\n";
const table = "| Item | Count |\n| --- | ---: |\n| Film | 2 |\n| Maps | 4 |\n";
const task = "- [ ] Mail #tasks 📅 2026-08-10 ^mail\n";
const template =
  "<% tp.date.now('YYYY-MM-DD') %>\n\n# Daily\n\n## Notes\nQuiet\n";
const diagram = "~~~mermaid\ngraph TD\n A[Boat] --> B[Pier]\n~~~\n";
const quote =
  "> [!note] Plan\n> North shore\n\n$$F = ma$$\n\nSee [[Chart#^rise|tides]] and ![[Bay.png|360]].\n";

for (const [name, base, changes] of [
  [
    "a Kanban documentation example outside the header",
    "# Guide\n~~~yaml\nkanban-plugin: board\n~~~\nDaily work\n",
    [
      ["Guide", "Intro"],
      ["Daily", "Weekly"],
    ],
  ],
  [
    "properties and prose",
    field + "Morning\n",
    [
      ["open", "done"],
      ["salt", "sea"],
      ["Morning", "Noon"],
    ],
  ],
  [
    "Dataview inline fields and query",
    "tide:: low\n" + query,
    [
      ["low", "high"],
      ["ASC", "DESC"],
      ["#water", "#coast"],
    ],
  ],
  [
    "Tasks completion, due date and block link",
    task + "See [[List#^mail]].\n",
    [
      ["[ ]", "[x]"],
      ["08-10", "08-14"],
      ["See", "Open"],
    ],
  ],
  [
    "table plugin cell rewrites",
    table,
    [
      ["Film", "Rolls"],
      ["4", "12"],
      ["Count", "Total"],
    ],
  ],
  [
    "template source and daily note",
    template,
    [
      ["YYYY", "YY"],
      ["Daily", "Weekly"],
      ["Quiet", "Windy"],
    ],
  ],
  [
    "diagram source and citation",
    diagram + "Source [@shore]\n",
    [
      ["Boat", "Ship"],
      ["Pier", "Dock"],
      ["@shore", "@port"],
    ],
  ],
  [
    "callout, equation and resized embed",
    quote,
    [
      ["North", "West"],
      ["ma", "mv"],
      ["360", "480"],
    ],
  ],
  [
    "RTL, emoji ZWJ, combining marks and CJK",
    "قمر 🌒\n航海\nCafe\u0301\n👩‍🔬\n",
    [
      ["🌒", "🌕"],
      ["航海", "旅行"],
      ["👩‍🔬", "👨‍🚀"],
    ],
  ],
  [
    "CRLF with a final blank line",
    "First\r\nTwo\r\nLast\r\n\r\n",
    [
      ["First", "One"],
      ["Two", "Second"],
      ["Last", "Third"],
    ],
  ],
  [
    "independent deletion and insertion",
    "Title\nRemove this line\nBody\n",
    [
      ["Remove this line\n", ""],
      ["Body", "Body\nNew paragraph"],
    ],
  ],
]) {
  test("preserve disjoint edits · " + name, async (t) => {
    const versions = [base, ...changes.map(([a, b]) => base.replace(a, b))];
    const expected = changes.reduce((s, [a, b]) => s.replace(a, b), base);
    const result = (await compete(t, "Notes/Étude 🐚.md", versions, true)).toString();
    assert.equal(result, expected);
    if (base.startsWith("---"))
      assert.deepEqual(front(result), {
        title: "Coast",
        status: "done",
        tags: ["water", "sea"],
      });
  });
}

test("two property writers adding the same key leave one valid value and keep unrelated keys and prose", async (t) => {
  const root = field + "Log\n";
  const versions = [
    root,
    root.replace("title:", "owner: Maya\nport: Seattle\ntitle:"),
    root.replace("---\nLog", "owner: Leo\n---\nLog"),
    root.replace("Log", "New log"),
  ];
  const result = (await compete(t, "Properties.md", versions, true)).toString();
  const { owner, ...rest } = front(result);
  assert(["Maya", "Leo"].includes(owner));
  assert.deepEqual(rest, { ...front(root), port: "Seattle" });
  assert(result.endsWith("---\nNew log\n"));
});

test("offline follow-up changes to a newly added property cannot leave orphan text", async (t) => {
  const group = lab(t);
  const {
    devices: [a, b, c],
    devices,
  } = group;
  const path = "Travel.md";
  const base = "---\ntitle: Log\n---\nSummary\n";
  a.put(path, base);
  await a.push();
  await b.pull();
  await c.pull();
  const versions = [base];
  for (const [x, names] of [
    [a, ["Maya", "Avery"]],
    [b, ["Leo", "Quinn"]],
    [c, ["Ada", "Taylor"]],
  ]) {
    for (const name of names) {
      const body = base.replace("title:", "owner: " + name + "\ntitle:");
      x.put(path, body);
      await x.push(path);
      versions.push(body);
    }
  }
  await settle(group);
  for (const x of devices) {
    const props = front(x.get(path));
    assert.deepEqual(Object.keys(props).sort(), ["owner", "title"]);
    assert(["Avery", "Quinn", "Taylor"].includes(props.owner));
    originals(x, x.files.disk.get(path).file, versions);
  }
});

test("filling the same empty property offline gives one complete value", async (t) => {
  const base = "---\nowner: \n---\n";
  const versions = [
    base,
    ...["Avery", "Quinn", "Taylor"].map((n) => base.replace(": ", ": " + n)),
  ];
  const actual = (await compete(t, "Blank property.md", versions, true)).toString();
  assert(versions.slice(1).includes(actual), actual);
});

test("three identical automated edits collapse to a single completion", async (t) => {
  const done = task
    .replace("[ ]", "[x]")
    .replace(" ^mail", " ✅ 2026-07-04 ^mail");
  assert.equal(
    (await compete(t, "Today.md", [task, done, done, done], true)).toString(),
    done,
  );
});

const canvas = (i) =>
  JSON.stringify({
    nodes: [
      {
        id: "note",
        type: "file",
        file: "Daily.md",
        x: i * 40,
        y: 80,
        width: 250,
        height: 150,
      },
      {
        id: "label",
        type: "text",
        text: ["Plan", "Sail", "Dock", "Return"][i],
        x: 500,
        y: 150,
        width: 100,
        height: 80,
      },
    ],
    edges: [
      {
        id: "edge",
        fromNode: "note",
        fromSide: "right",
        toNode: "label",
        toSide: "left",
      },
    ],
  });
const board = (i) =>
  "---\nkanban-plugin: board\n---\n\n## Planned\n\n- [ ] [[Trip " +
  i +
  "]]\n\n## Done\n\n%% kanban:settings\n" +
  "\x60\x60\x60json\n" +
  JSON.stringify({ laneWidth: 250 + i }) +
  "\n\x60\x60\x60\n%%\n";
const drawing = (i) =>
  "---\nexcalidraw-plugin: parsed\n---\n# Drawing\n\x60\x60\x60compressed-json\n" +
  Buffer.from("sample " + i).toString("base64") +
  "\n\x60\x60\x60\n";
const baseView = (i) =>
  "filters:\n  and:\n    - 'file.hasTag(\"trip\")'\nviews:\n  - type: table\n    name: Week " +
  i +
  "\n    order: [file.name, date]\n";
const opaque = [
  [
    "Graph.canvas",
    canvas,
    (bytes) => {
      const { nodes, edges } = JSON.parse(bytes);
      const ids = new Set(nodes.map((n) => n.id));
      assert.equal(ids.size, 2);
      assert.equal(edges.length, 1);
      for (const edge of edges)
        assert(ids.has(edge.fromNode) && ids.has(edge.toNode));
    },
  ],
  [
    "Overview.base",
    baseView,
    (bytes) => assert.equal(parse(bytes.toString()).views[0].type, "table"),
  ],
  [
    "Export.json",
    (i) =>
      JSON.stringify({
        schema: 2,
        points: [{ lat: 44 + i, long: -123, tag: "shore" }],
        cursor: i,
      }),
    (bytes) => assert.equal(JSON.parse(bytes).schema, 2),
  ],
  [
    "Weather.csv",
    (i) => 'city,reading,comment\r\n"Seattle, WA",' + i + ',"two\nlines"\r\n',
  ],
  ["Appendix.txt", (i) => "Résumé " + i + "\n"],
  ["Boards/Week.md", board],
  ["Sketch.md", drawing],
  [
    "Sketch.excalidraw.md",
    (i) =>
      "# Drawing\n" +
      JSON.stringify({ type: "excalidraw", elements: [{ x: i }] }),
  ],
  [
    "Generated.md",
    (i) => "\x60\x60\x60compressed-json\nDATA" + i + "\n\x60\x60\x60",
  ],
  ["BOM.md", (i) => "\uFEFFone\n" + i],
  ["With-null.md", (i) => "one\0two" + i],
  ["CR.md", (i) => "one\rtwo" + i],
  ["Mixed.md", (i) => "one\r\ntwo\n" + i],
  ["Invalid.md", (i) => Buffer.from([255, 254, 0x41, i])],
  ["Oversize.md", (i) => Buffer.alloc(noteLimit + 1, 65 + i)],
];
for (const [path, make, validate] of opaque) {
  test("whole-file conflict · " + path, async (t) => {
    const versions = [0, 1, 2, 3].map(make);
    const bytes = await compete(t, path, versions, false);
    assert(
      versions.slice(1).some((v) => bytes.equals(Buffer.from(v))),
      "combined or stale file",
    );
    validate?.(bytes);
  });
}

// Opaque payloads intentionally include non-UTF8 and zero bytes. These
// exercise transport/framing, not codecs. Desktop tests decode a real PNG.
for (const [
  i,
  ext,
] of "png jpg jpeg gif webp avif pdf mp3 m4a ogg wav webm mp4 mov"
  .split(" ")
  .entries()) {
  const size = [
    8191, 8192, 8193, 786431, 786432, 786433, 1572865, 0, 1, 255, 4096, 8128,
    8193, 23,
  ][i];
  test("binary competitor · " + ext + " · " + size + " bytes", async (t) => {
    const versions = [
      Buffer.of(1, 2, 3),
      Buffer.alloc(size, 0xdd),
      Buffer.alloc(size + 1, 0xfa),
    ];
    const result = await compete(t, "Assets/Clip." + ext, versions, false);
    assert(versions.slice(1).some((v) => v.equals(result)));
  });
}
test("Markdown exactly at the collaboration boundary still merges", async (t) => {
  const base = "a " + "x".repeat(noteLimit - 4) + " z";
  assert.equal(
    (await compete(
      t,
      "Limit.md",
      [base, base.replace("a", "b"), base.replace("z", "y")],
      true,
    )).toString(),
    base.replace("a", "b").replace("z", "y"),
  );
});

test("an oversized save is held locally while a plugin's supported output travels and private settings stay local", async (t) => {
  const {
    devices: [a, b],
    serverFrames,
  } = lab(t);
  const blocked = [
    ".obsidian/plugins/tasks/data.json",
    ".obsidian/plugins/test/main.js",
    ".trash/Deleted.md",
    "Cache/.local.json",
    "Export.svg",
    "Theme.css",
    "Tools.js",
    "Plugin.sqlite",
  ];
  for (const path of blocked) a.put(path, "PRIVATE-PLUGIN-SETTINGS");
  const huge = "Oversize.mp4";
  a.put(huge, "");
  truncateSync(join(a.dir, huge), maxBytes + 1);
  a.put("Exports/Trips.json", '{"items":[]}');
  await a.push();
  await b.pull();
  assert.deepEqual([...a.files.held], [huge]);
  assert.deepEqual(scan(b.dir), ["Exports/Trips.json"]);
  for (const path of [...blocked, huge]) assert(!existsSync(join(b.dir, path)));
  assert.equal(serverFrames.length, 1);
  const [op] = open(b.conf, serverFrames[0]).ops;
  assert.equal(op.path, "Exports/Trips.json");
  assert.equal(
    digest(read(b.dir, op.path)),
    digest(Buffer.from('{"items":[]}')),
  );
  a.put(huge, "fixed");
  await a.push(huge);
  await b.pull();
  assert.equal(a.files.held.size, 0);
  assert.equal(b.get(huge), "fixed");
});
