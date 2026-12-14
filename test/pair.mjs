// Same script on both machines. Each computes the expected files itself.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, join } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { launch } from "../scripts/desktop.mjs";
import { initial, note } from "../scripts/fixtures.mjs";
import { digest } from "../shared/files.mjs";
import { scan } from "../shared/node-disk.mjs";
import { paired } from "./pair-link.mjs";

const journal = "Journal.md";
const text = (a, b) => `# Journal\n\nNorth ${a}\n\nSouth ${b}\n`;
function batch(side, round) {
  const entries = [];
  const dir = `Trips/${side}/Day ${round}`;
  for (let i = 0; i < 32; i++)
    entries.push([
      `${dir}/Log ${i}.md`,
      Buffer.from(`# ${side} · ${round} · ${i}\n\n[[Journal]] 🧭\n`),
    ]);
  const bytes = Buffer.alloc(2 * 768 * 1024 + (round % 3) - 1, side + round);
  entries.push([dir + "/Chart.pdf", bytes]);
  return entries;
}

async function exercise({ device, side, exchange, rounds }) {
  const expected = new Map([[note, digest(Buffer.from(initial))]]);
  const { root } = device;
  let instance;
  const status = () =>
    instance.page.evaluate(() => {
      const p = app.plugins.plugins["cobalt-sync"];
      return {
        label: p.label,
        queued: p.channel.pending,
        count: p.files.history.count,
        held: p.files.held.size,
        missing: p.files.missing.size,
        tracked: p.files.disk.size,
        failed: !!p.channel.error,
      };
    });
  const until = async (what, check) => {
    const end = Date.now() + 90_000;
    let last;
    do {
      last = await status();
      if (last.failed) break;
      if (await check(last)) return last;
      await delay(150);
    } while (Date.now() < end);
    throw Error(side + " failed at " + what + " " + JSON.stringify(last));
  };
  const current = (s) =>
    s.label === "Up to date" && !s.held && !s.missing && !s.queued;
  const saved = (value) => {
    try {
      return readFileSync(join(root, journal), "utf8") === value;
    } catch (e) {
      if (e.code !== "ENOENT") throw e;
      return false;
    }
  };
  const checkpoint = () =>
    instance.page.evaluate(() =>
      app.plugins.plugins["cobalt-sync"].store.checkpoint(),
    );
  const toggle = () =>
    instance.page.evaluate(() => app.plugins.plugins["cobalt-sync"].toggle());
  async function verify(stage) {
    const state = await until(
      stage,
      (s) => current(s) && s.tracked === expected.size - 1,
    );
    await checkpoint();
    const paths = scan(root).sort();
    assert.deepEqual(paths, [...expected.keys()].sort(), stage + " paths");
    for (const path of paths)
      assert.equal(
        digest(readFileSync(join(root, path))),
        expected.get(path),
        stage + " " + path,
      );
    await instance.page.waitForFunction(
      (count) => app.vault.getFiles().length === count,
      paths.length,
      { timeout: 15000 },
    );
    const indexed = await instance.page.evaluate(() =>
      app.vault
        .getFiles()
        .map((f) => f.path)
        .sort(),
    );
    assert.deepEqual(indexed, paths, stage + " Obsidian index");
    assert.equal(
      await exchange(stage, state.count),
      state.count,
      "History length mismatch",
    );
    return state.count;
  }
  try {
    instance = await launch(device);
    await until("online", current);
    await exchange("connected");
    if (side === "A")
      await instance.page.evaluate(
        async ([path, content]) => {
          await app.vault.create(path, content);
        },
        [journal, text(0, 0)],
      );
    await until(
      "shared journal",
      (s) => current(s) && s.tracked === 1 && saved(text(0, 0)),
    );
    let lastCount;
    for (let round = 1; round <= rounds; round++) {
      const page = instance.page;
      await page.waitForFunction(
        (path) => !!app.vault.getFileByPath(path),
        journal,
      );
      await page.evaluate(async (path) => {
        await app.workspace
          .getLeaf(false)
          .openFile(app.vault.getFileByPath(path));
      }, journal);
      await page.waitForFunction(
        (path) =>
          app.plugins.plugins["cobalt-sync"].books.current(path)?.mounted,
        journal,
      );
      await toggle();
      await until("paused", (s) => s.label.startsWith("Paused"));
      await exchange("offline " + round);
      await page.evaluate(
        ({ line, round }) => {
          const editor = app.workspace.activeEditor.editor;
          const prior = editor.getLine(line);
          editor.replaceRange(
            String(round),
            { line, ch: prior.lastIndexOf(" ") + 1 },
            { line, ch: prior.length },
          );
        },
        { line: side === "A" ? 2 : 4, round },
      );
      expected.set(journal, digest(Buffer.from(text(round, round))));
      for (const writer of ["A", "B"]) {
        for (const [path, bytes] of batch(writer, round)) {
          if (writer === side) {
            mkdirSync(dirname(join(root, path)), { recursive: true });
            writeFileSync(join(root, path), bytes, { flag: "wx" });
          }
          expected.set(path, digest(bytes));
        }
      }
      const local =
        side === "A" ? text(round, round - 1) : text(round - 1, round);
      const queued = await until(
        "offline writes",
        (s) =>
          s.queued > 0 &&
          s.tracked === 1 + (2 * round - 1) * 33 &&
          saved(local),
      );
      await checkpoint();
      if ((round % 2 === 1) === (side === "A")) {
        await instance.app.close();
        instance = await launch(device);
        await until(
          "durable queue",
          (s) => s.label.startsWith("Paused") && s.queued === queued.queued,
        );
      }
      await exchange("resume " + round);
      const start = performance.now();
      await toggle();
      await until(
        "merge",
        (s) =>
          current(s) &&
          s.tracked === expected.size - 1 &&
          saved(text(round, round)),
      );
      lastCount = await verify("round " + round);
      console.log(
        side,
        "round",
        round,
        "files",
        expected.size - 1,
        "frames",
        lastCount,
        "resume through verification (ms)",
        Math.round(performance.now() - start),
      );
    }
    await instance.app.close();
    instance = await launch(device);
    const before = await verify("cold restart");
    assert.equal(before, lastCount, "A cold restart changed history");
    await instance.page.evaluate(() =>
      app.plugins.plugins["cobalt-sync"].rescan(),
    );
    await until("rescan completed", current);
    await delay(1500);
    const after = await verify("rescan");
    assert.equal(after, before, "A clean rescan published changes");
    console.log(
      "PASS",
      side,
      "cold restart, disk hashes, index and quiet rescan",
    );
  } finally {
    await instance?.app.close();
  }
}

await paired(exercise, process.argv.slice(2));
