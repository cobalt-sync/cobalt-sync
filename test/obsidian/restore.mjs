// An older backup is put back on the server. The devices know newer notes.
import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { backupPaired } from "../../server/paired-backup.mjs";
import { startPairedServer } from "../../server/paired-host.mjs";
import { scenario, until } from "./pair.mjs";

await scenario(async (s) => {
  const { mac, phone, server, port, later, settled, clean, make, both } = s;
  const { dir } = server;
  const store = mkdtempSync(join(tmpdir(), "cobalt-backup-"));
  const backup = (name) => backupPaired(dir, join(store, name));
  let host = server.host;
  const { close } = host;
  // The first server is closed here, not again at the end.
  host.close = async () => {};
  let stop = () => close.call(host);
  later(() => stop());
  const restore = async (name) => {
    await stop();
    for (const end of ["", "-wal", "-shm"])
      rmSync(join(dir, "vault.sqlite" + end), { force: true });
    copyFileSync(join(store, name, "vault.sqlite"), join(dir, "vault.sqlite"));
    await delay(1500);
    host = await startPairedServer({ dir, port });
    stop = () => host.close();
  };

  await make("Edited.md", "old text\n");
  await make("Move.md", "move me\n");
  await make("Same.md", "same\n");
  await make("Gone.md", "deleted later\n");
  await settled();
  backup("one");
  await both("Edited.md");
  await mac.type("old text", " plus newer words", 40);
  await delay(2500);
  await mac.page.evaluate(() =>
    app.vault.createFolder("Folder").then(() => {}),
  );
  await mac.rename("Move.md", "Folder/Moved.md");
  await mac.create("Created.md", "created after the backup\n");
  await mac.delete("Gone.md");
  await until(
    "newer changes are everywhere",
    () =>
      phone.get("Created.md") &&
      phone.get("Folder/Moved.md") &&
      !phone.get("Gone.md") &&
      phone.get("Edited.md").includes("newer words"),
  );
  await settled();
  const newer = mac.list().map((path) => [path, mac.get(path)]);
  await restore("one");
  await until(
    "newer notes are back, and so is the deleted one",
    () =>
      [mac, phone].every(
        (device) =>
          device.get("Gone.md") &&
          newer.every(([path, text]) => device.get(path) === text),
      ),
    60000,
  );
  await clean();
  assert.equal(mac.get("Move.md"), undefined);
  await both("Edited.md");
  await phone.type("newer words", " phone", 40);
  await until("typing still syncs", () =>
    mac.get("Edited.md").includes("newer words phone"),
  );
  await settled();

  // Again, with the phone closed while the Mac moves on.
  backup("two");
  await phone.type("newer words phone", " and more", 40);
  await phone.create("Phone.md", "from the phone\n");
  await until(
    "on the Mac",
    () => mac.get("Phone.md") && mac.get("Edited.md").includes("and more"),
  );
  await settled();
  await phone.close();
  await restore("two");
  await until(
    "the Mac syncs again",
    async () => (await mac.state()).label === "Up to date",
  );
  await delay(3000);
  for (let n = 0; n < 4; n++) {
    await mac.swap("Same.md", /^same.*/, "same " + n);
    await delay(1500);
  }
  await phone.open();
  await clean("the phone returns");
  assert.equal(phone.get("Same.md"), "same 3\n");
  assert.equal(phone.get("Phone.md"), "from the phone\n");
  assert(phone.get("Edited.md").includes("newer words phone and more"));
});
