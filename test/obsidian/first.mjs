// First sync of two vaults with notes, everyday use, settings, reconnecting.
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { openDevices } from "../../shared/snapshot-pair.mjs";
import { scenario, say, until } from "./pair.mjs";

const crlf = "one\r\ntwo\r\n";
const before = ({ mac, phone }) => {
  for (let n = 0; n < 150; n++) mac.put("Mac " + n + ".md", "mac " + n);
  for (let n = 0; n < 20; n++) phone.put("Phone " + n + ".md", "phone " + n);
  for (const device of [mac, phone]) {
    device.put("Equal.md", "equal");
    device.put("Differs.md", device === mac ? "from mac" : "from phone");
  }
  mac.put("Windows.md", crlf);
  mac.put("Bom.md", "\uFEFF" + crlf);
  mac.put("Archive.zip", "zip");
};

await scenario(
  async ({ mac, phone, server, later, copies, settled, both }) => {
    const files = (device) =>
      device.list().filter((path) => path !== "Archive.zip");
    const alike = () =>
      files(mac).join() === files(phone).join() &&
      files(mac).every((path) => mac.get(path) === phone.get(path));
    const agree = (why) => settled(why, 0, alike);
    const extra = () => copies().filter((path) => !path.startsWith("Differs"));

    await until(
      "both have everything",
      () =>
        [mac, phone].every(
          (device) =>
            device.list().filter((p) => /^(Mac|Phone) /.test(p)).length === 170,
        ),
      60000,
    );
    await agree("first sync settles");
    const kept = (start) => files(mac).filter((p) => p.startsWith(start));
    assert.deepEqual(
      kept("Differs")
        .map((p) => mac.get(p))
        .sort(),
      ["from mac", "from phone"],
    );
    assert.equal(kept("Equal").length, 1);

    // Notes written on Windows, open in the editor on the phone.
    for (const [path, mark] of [
      ["Windows.md", ""],
      ["Bom.md", "\uFEFF"],
    ]) {
      await phone.show(path);
      await delay(1200);
      const next = mark + crlf + "three\r\n";
      mac.put(path, next);
      await until(path + " arrives", () => phone.get(path) === next);
      assert.equal(mac.get(path), next);
      await until(path + " shows", async () =>
        (await phone.text()).includes("three"),
      );
      await phone.type(null, "typed", 30);
      await until(path + " typing arrives", () =>
        mac.get(path)?.includes("typed"),
      );
      await agree();
    }
    assert.deepEqual(extra(), []);

    await mac.page.evaluate(async () => {
      await app.vault.createFolder("Box");
      for (let i = 0; i < 8; i++)
        await app.vault.create("Box/" + i + ".md", "b" + i);
    });
    await until("a folder arrives", () => phone.get("Box/7.md"));
    await agree();
    await mac.delete("Box");
    await until(
      "deleting the folder arrives",
      () => !files(phone).some((path) => path.startsWith("Box/")),
    );
    await agree();

    // Settings: skipped files, pause without a restart, disconnect.
    await mac.settings();
    assert.match(await mac.words(), /1 file not synced[^]*Archive\.zip/);
    const toggle = () =>
      mac.page.evaluate(() =>
        app.setting.activeTab.containerEl
          .querySelector(".checkbox-container")
          .click(),
      );
    await toggle();
    await until("paused", async () => /paused/.test((await mac.state()).label));
    await phone.create("While paused.md", "p");
    await delay(3000);
    assert.equal(mac.get("While paused.md"), undefined);
    await toggle();
    await until("resumed", () => mac.get("While paused.md") === "p");
    await agree();
    assert.equal(
      await mac.page.evaluate(
        () =>
          document.querySelectorAll(".status-bar-item.plugin-cobalt-sync")
            .length,
      ),
      1,
    );
    await mac.page.evaluate(() => app.setting.close());
    await mac.create("Live.md", "start\n");
    await until("a new note arrives", () => phone.get("Live.md"));
    await both("Live.md");
    await mac.type(null, "hello", 30);
    await until(
      "live typing after a pause",
      async () => (await phone.text()).includes("hello"),
      3000,
    );
    await agree();

    await phone.settings();
    await phone.click("Disconnect");
    await phone.click("Disconnect");
    await until("disconnected", () =>
      phone.page.evaluate(
        () => app.plugins.plugins["cobalt-sync"].session === null,
      ),
    );
    assert.match(await phone.words(), /Scan QR code/);
    assert.deepEqual(
      readdirSync(phone.files.plugin).filter((n) => /writer|current/.test(n)),
      [],
    );
    assert.equal(phone.get("Mac 3.md"), "mac 3");

    // Connect it again with a pairing link and the matching code.
    await mac.create("While away.md", "w");
    phone.put("Own.md", "own");
    const channel = await openDevices(server.c);
    later(() => channel.close());
    const invitation = await channel.create();
    await phone.click("Paste link");
    await phone.page.evaluate((link) => {
      const input = [
        ...document.querySelectorAll(".modal input, .modal textarea"),
      ].at(-1);
      input.value = link;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }, invitation.link);
    await phone.click("Continue");
    await phone.click("Show pairing code");
    await until(
      "asks for approval",
      async () => (await invitation.poll()) === "confirm",
    );
    const shown = await phone.page.evaluate(
      () => [...document.querySelectorAll(".modal")].at(-1).innerText,
    );
    const code = shown.match(/\d[\d\s]{4,}\d/)?.[0];
    say("pairing code", code);
    assert(await invitation.approve(code));
    await until(
      "connected again",
      () => phone.get("While away.md") === "w" && mac.get("Own.md") === "own",
      30000,
    );
    await agree();
    assert.deepEqual(extra(), []);
    for (const device of [mac, phone])
      assert.deepEqual((await device.state()).review, []);
  },
  { before },
);
