import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";

// Use the independent fixture plugin in two real Obsidian processes. Require
// both branches to have been captured before reconnecting the paused client.
export async function pluginConflict({
  a,
  b,
  until,
  both,
  state,
  pause,
  vaultFile,
  equal,
}) {
  const note = "Coastal survey.md";
  const canvas = "Coastal survey.canvas";
  const local = ".obsidian/plugins/field-study/data.json";
  const source =
    "---\ncrew: Pending\n---\n\n- [ ] Count nests 📅 2026-08-10\n\n![[Media/Coast study.png|420]]\n";
  const expected = source.replace("Pending", "East").replace("[ ]", "[x]");
  const graph = JSON.stringify({
    nodes: [
      {
        id: "survey",
        type: "file",
        file: note,
        x: 0,
        y: 0,
        width: 200,
        height: 160,
      },
      {
        id: "site",
        type: "text",
        text: "Station initial",
        x: 440,
        y: 30,
        width: 200,
        height: 160,
      },
    ],
    edges: [
      {
        id: "track",
        fromNode: "survey",
        toNode: "site",
        fromSide: "right",
        toSide: "left",
      },
    ],
  });
  await a.evaluate(
    async ([note, source, canvas, graph]) => {
      await app.vault.create(note, source);
      await app.vault.create(canvas, graph);
    },
    [note, source, canvas, graph],
  );
  const indexed = (page) =>
    page.evaluate(
      ([note, canvas]) =>
        !!app.vault.getFileByPath(canvas) &&
        !!app.vault.getFileByPath(note) &&
        app.metadataCache.getFileCache(app.vault.getFileByPath(note))
          ?.frontmatter?.crew === "Pending",
      [note, canvas],
    );
  await until(
    "both Obsidian vaults indexed the survey and its Canvas",
    async () =>
      equal(1, note, source) &&
      equal(1, canvas, graph) &&
      (await indexed(a)) &&
      (await indexed(b)) &&
      (await both(a, b)),
  );
  await pause(b);
  const edit = (page, side) =>
    page.evaluate(
      (side) => app.plugins.plugins["field-study"].recordVisit(side),
      side,
    );
  await Promise.all([edit(a, "east"), edit(b, "west")]);
  const archived = (page) =>
    page.evaluate(
      ([note, canvas]) => {
        const { history, disk } = app.plugins.plugins["cobalt-sync"].files;
        return [note, canvas].map((path) => {
          const file = disk.get(path)?.file;
          return [...history.revisions.values()]
            .filter((r) => r.file === file && r.hash)
            .map((r) => history.bytes(r.id).toString())
            .sort();
        });
      },
      [note, canvas],
    );
  await until(
    "each plugin saved an independent note and graph revision before reconnect",
    async () =>
      (await state(b)).includes("queued") &&
      (await archived(a)).every((v) => v.length === 2) &&
      (await archived(b)).every((v) => v.length === 2),
  );
  const snapshots = [note, canvas].map((path) =>
    [0, 1].map((i) => readFileSync(vaultFile(i, path), "utf8")),
  );
  const [east, west] = snapshots[1];
  for (const [raw, side, x] of [
    [east, "east", 160],
    [west, "west", -160],
  ]) {
    const { nodes } = JSON.parse(raw);
    assert.equal(nodes[0].x, x);
    assert.equal(nodes[1].text, "Station " + side);
  }
  const history = [
    [source, ...snapshots[0]].sort(),
    [graph, east, west].sort(),
  ];
  await pause(b);
  await until(
    "Obsidian property and task merged, one intact Canvas won automatically",
    async () =>
      equal(0, note, expected) &&
      equal(1, note, expected) &&
      [east, west].some(
        (raw) => equal(0, canvas, raw) && equal(1, canvas, raw),
      ) &&
      (await both(a, b)),
  );
  for (const [i, page] of [a, b].entries()) {
    assert.deepEqual(await archived(page), history);
    assert.deepEqual(JSON.parse(readFileSync(vaultFile(i, local))), {
      station: "PRIVATE-SURVEY-LOCAL-" + (i ? "west" : "east"),
    });
  }
  return async (third) => {
    await until(
      "fresh profile received the exact merged plugin outputs",
      () =>
        equal(2, note, expected) &&
        equal(2, canvas, readFileSync(vaultFile(0, canvas))),
    );
    await until(
      "fresh profile indexed merged properties and resolved the plugin's image link",
      async () => {
        const info = await third.evaluate((path) => {
          const cache = app.metadataCache;
          const file = app.vault.getFileByPath(path);
          const meta = file && cache.getFileCache(file);
          return {
            file: !!file,
            image: !!app.vault.getFileByPath("Media/Coast study.png"),
            crew: meta?.frontmatter?.crew,
            embeds: meta?.embeds?.map((e) => [
              e.link,
              cache.getFirstLinkpathDest(e.link, path)?.path,
            ]),
          };
        }, note);
        return (
          info.file &&
          info.image &&
          info.crew === "East" &&
          info.embeds?.length === 1 &&
          info.embeds[0][1] === "Media/Coast study.png"
        );
      },
      20000,
    );
    assert.deepEqual(await archived(third), history);
    assert(!existsSync(vaultFile(2, local)));
    console.log(
      "PASS all three archives contain both exact plugin writes and settings stayed device-local",
    );
  };
}
