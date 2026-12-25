// The phone's sync button in the note header, and the status in settings.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { say, scenario, until } from "./pair.mjs";

await scenario(async ({ phone, line, make, both, settled }) => {
  const { page } = phone;
  const look = () =>
    page.evaluate(() => {
      const { view } = app.workspace.getMostRecentLeaf();
      const all = [...document.querySelectorAll(".cobalt-sync-button")];
      const [el] = all;
      if (!el) return { count: 0 };
      const { x, y, width, height } = el.getBoundingClientRect();
      const at = document.elementFromPoint(x + width / 2, y + height / 2);
      return {
        count: all.length,
        kind: el.dataset.kind,
        label: el.getAttribute("aria-label"),
        svg: el.firstChild?.classList.value,
        here: view.containerEl.contains(el),
        onTop: el.contains(at),
        // Since 1.16 an iPhone shows only the buttons in this list.
        native: view.headerButtons?.buttons.some((b) => b.el === el),
      };
    });
  const shows = async (why, kind, icon) => {
    await until(why, async () => (await look()).kind === kind);
    const now = await look();
    assert.equal(now.count, 1, why);
    assert(now.here && now.onTop, why);
    assert(now.svg.split(" ").includes("lucide-" + icon), now.svg);
    assert.notEqual(now.native, false, "an iPhone shows it");
    say(JSON.stringify(now));
  };
  const reload = () =>
    page.evaluate(async () => {
      await app.plugins.disablePlugin("cobalt-sync");
      if (document.querySelector(".cobalt-sync-button"))
        throw Error("The button outlived the plugin");
      await app.plugins.enablePlugin("cobalt-sync");
    });
  const cut = () => ((line.cut = true), line.drop());

  await make("A.md", "a\n");
  await make("B.md", "b\n");
  await both("A.md");
  await settled("first sync", 2000);
  await shows("in a note", "ok", "cloud-check");
  await phone.show("B.md");
  await shows("in the next note", "ok", "cloud-check");
  await reload();
  await shows("after a plugin update", "ok", "cloud-check");
  await page.evaluate(() =>
    app.workspace.getMostRecentLeaf().setViewState({ type: "empty" }),
  );
  await delay(300);
  await shows("in an empty tab", "ok", "cloud-check");
  await page.evaluate(() =>
    app.workspace.getLeaf("tab").openFile(app.vault.getFileByPath("A.md")),
  );
  await delay(300);
  await shows("in a second tab", "ok", "cloud-check");
  await page.evaluate(() =>
    document.querySelector(".cobalt-sync-button").click(),
  );
  await until("a tap says how it is", () =>
    page.evaluate(() =>
      document.querySelector(".notice")?.innerText.includes("Up to date"),
    ),
  );
  await page.evaluate(() => document.querySelector(".notice").click());
  await until("the notice closes", () =>
    page.evaluate(() => !document.querySelector(".notice")),
  );
  cut();
  await shows("offline", "off", "cloud-off");
  await reload();
  await shows("updated while offline", "off", "cloud-off");
  await phone.settings();
  assert.match(await phone.words(), /Offline · trying again/);
  line.cut = false;
  await until(
    "open settings follow",
    async () => /Status\s+Up to date/.test(await phone.words()),
    40000,
  );
  // A name Windows cannot use stays here. The next status change lists it.
  await phone.create("CON.md", "x\n");
  cut();
  await until("and back", async () => /Offline/.test(await phone.words()));
  await until("a file that cannot sync is listed", async () =>
    /1 file not synced\s+CON\.md/.test(await phone.words()),
  );
  line.cut = false;
  await page.evaluate(() => app.setting.close());
  await until("online", async () => (await look()).kind === "ok", 40000);
  await shows("after closing settings", "ok", "cloud-check");
});
