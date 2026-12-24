// How long a phone-sized launch shows the spinner, and what it reads.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { scenario, say, until } from "./pair.mjs";

const MB = 1e6;
const sizes = [54.3, 30.7, 13.5, 7.8, 3.3, 3.2].map((n) => Math.round(n * MB));
const watch = () => {
  const log = (window.launchLog = { marks: [], reads: 0, bytes: 0, stats: 0 });
  const mark = (name) => log.marks.push([Math.round(performance.now()), name]);
  const Socket = window.WebSocket;
  window.WebSocket = class extends Socket {
    constructor(...a) {
      super(...a);
      mark("socket start");
      this.addEventListener("open", () => mark("socket open"));
    }
  };
  log.freeze = 0;
  new PerformanceObserver((list) => {
    for (const { duration } of list.getEntries())
      log.freeze = Math.max(log.freeze, Math.round(duration));
  }).observe({ entryTypes: ["longtask"] });
  let label, ready, wrapped;
  const timer = setInterval(() => {
    const a = window.app;
    if (a?.vault?.adapter && !wrapped) {
      wrapped = true;
      const { adapter } = a.vault;
      for (const name of ["readBinary", "stat"]) {
        const old = adapter[name];
        adapter[name] = async function (path, ...rest) {
          const out = await old.call(this, path, ...rest);
          if (!path.startsWith(".")) {
            if (name === "stat") log.stats++;
            else (log.reads++, (log.bytes += out.byteLength));
          }
          return out;
        };
      }
    }
    if (a?.workspace?.layoutReady && !ready) mark((ready = "layout ready"));
    const next = a?.plugins?.plugins?.["cobalt-sync"]?.session?.label;
    if (next && next !== label) mark((label = next));
  }, 5);
  setTimeout(() => clearInterval(timer), 60000);
};
await scenario(
  async ({ mac, phone, line, settled }) => {
    await settled("first sync", 3000);
    await phone.page.addInitScript(watch);
    const cdp = await phone.page.context().newCDPSession(phone.page);
    for (const [slow, cpu] of [
      [0, 1],
      [0, 1],
      [25, 4],
      [25, 4],
    ]) {
      line.slow = slow;
      await cdp.send("Emulation.setCPUThrottlingRate", { rate: cpu });
      await phone.page.reload();
      await until(
        "launched",
        () =>
          phone.page.evaluate(
            () => window.launchLog?.marks.at(-1)?.[1] === "Up to date",
          ),
        60000,
      );
      await delay(3000);
      const { marks, ...io } = await phone.page.evaluate(
        () => window.launchLog,
      );
      const zero = marks.find(([, n]) => n === "layout ready")?.[0] ?? 0;
      assert.equal(io.reads, 0, "a launch without changes reads no files");
      say(
        `delay ${slow}ms each way, cpu /${cpu}`,
        JSON.stringify(marks.map(([t, n]) => [t - zero, n])),
        JSON.stringify(io),
      );
    }
    // A note changed by another program while Obsidian was closed.
    await phone.close();
    phone.put("note 7.md", "changed outside\n".repeat(20));
    line.slow = 0;
    await phone.open();
    await until("outside change reaches the Mac", () =>
      mac.get("note 7.md").startsWith("changed outside"),
    );
    await settled("same again", 2000);
  },
  {
    before({ mac, phone }) {
      const files = [
        ...sizes.map((n, i) => [`big ${i}.pdf`, randomBytes(n)]),
        ...Array.from({ length: 120 }, (_, i) => [
          `note ${i}.md`,
          Buffer.from(`note ${i}\n`.repeat(i % 5 ? 200 : 12000)),
        ]),
      ];
      for (const d of [mac, phone])
        for (const [name, bytes] of files)
          writeFileSync(join(d.files.root, name), bytes);
    },
  },
);
