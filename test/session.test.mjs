import {
  statSync,
  mkdirSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { fresh, temp } from "./dashboard-fixture.mjs";
import { defer } from "./cleanup.mjs";
import { startPairedServer } from "../server/paired-host.mjs";
import { totpCode } from "../server/core/factors.mjs";
import { bundle, invite, open, owner, same } from "./plugin-device.mjs";

// The session reports every retry there.
console.warn = () => {};

for (const mobile of [false, true])
  test(
    "the plugin session delivers edits, renames, deletions and a large file, and reconnects · mobile=" +
      mobile,
    async (t) => {
      const s = await fresh(t),
        lib = await bundle(),
        lib2 = await bundle();
      const mac = await open(t, lib, owner(s));
      await mac.idle();
      mac.save("Notes/A.md", "a");
      mac.save("B.md", "b");
      mac.save("Gone.md", "x");
      mac.save("Media/Big.pdf", Buffer.alloc(20 * 1024 * 1024 + 7, 65));
      await mac.until("uploaded", () => mac.session.published >= 4);
      await mac.idle();
      const phone = await open(t, lib2, await invite(s), { mobile });
      await phone.until("download", () => phone.text("Gone.md") === "x");
      await phone.idle();
      assert.deepEqual(phone.all(), mac.all());
      phone.save("B.md", "b from phone");
      await mac.until("edit", () => mac.text("B.md") === "b from phone");
      await phone.remove("Gone.md");
      await mac.until("deletion", () => mac.text("Gone.md") === undefined);
      assert.equal(mac.text(".trash/Gone.md"), "x");
      mac.rename("Notes/A.md", "Moved/A2.md");
      await phone.until(
        "rename",
        () => phone.text("Moved/A2.md") === "a" && !phone.text("Notes/A.md"),
      );
      // Server stops, both edit, server returns on the same port.
      await mac.idle();
      await phone.idle();
      const port = Number(new URL(s.origin).port);
      await s.host.close();
      s.host.close = async () => {};
      mac.save("offline-mac.md", "m");
      phone.save("offline-phone.md", "p");
      const again = await startPairedServer({ dir: s.dir, port });
      defer(t, () => again.close());
      await mac.until("reconnect", () => mac.text("offline-phone.md") === "p");
      await phone.until(
        "reconnect",
        () => phone.text("offline-mac.md") === "m",
      );
      await mac.idle();
      await phone.idle();
      assert.deepEqual(phone.all(), mac.all());
      assert.deepEqual([mac.session.review, phone.session.review], [[], []]);
      // Restart from the saved local state.
      const count = mac.session.sequence;
      mac.close();
      const back = await open(t, lib, owner(s), { vault: mac.home });
      await back.idle();
      assert.equal(back.session.sequence, count);
      assert.equal(back.session.writes, 0);
    },
  );

test("a deleted folder is deleted everywhere, a vanished file waits for the owner", async (t) => {
  const s = await fresh(t);
  const mac = await open(t, await bundle(), owner(s));
  await mac.idle();
  for (let i = 0; i < 12; i++) mac.save(`Folder/Sub/${i}.md`, "n" + i);
  mac.save("Folder/Pic.png", "png");
  mac.save("One.md", "1");
  mac.save("Two.md", "2");
  mac.save("Folderish.md", "stays");
  await mac.until("up", () => mac.session.published >= 16);
  await mac.idle();
  const phone = await open(t, await bundle(), await invite(s), {
    mobile: true,
  });
  await phone.until("down", () => Object.keys(phone.all()).length === 16);
  await same(mac, phone);
  await mac.remove("Folder");
  await phone.until("folder gone", () => Object.keys(phone.all()).length === 3);
  await same(mac, phone);
  assert.equal(phone.text(".trash/Folder/Sub/3.md"), "n3");
  // Deleted in a file manager: the other device keeps it until someone decides.
  mac.vanish("One.md");
  mac.vanish("Two.md");
  mac.close();
  const back = await open(t, await bundle(), owner(s), { vault: mac.home });
  await back.until("review", () => back.session.review.length === 2);
  assert.deepEqual((await back.session.missing()).sort(), ["One.md", "Two.md"]);
  assert.equal(phone.text("One.md"), "1");
  back.session.settleMissing(["One.md", "Two.md"], true);
  await back.until(
    "put back",
    () => back.text("One.md") === "1" && back.text("Two.md") === "2",
  );
  await same(back, phone);
  back.vanish("One.md");
  back.close();
  const last = await open(t, await bundle(), owner(s), { vault: mac.home });
  await last.until("review", () => last.session.review.length === 1);
  // Another file vanishes while the question is still on screen.
  last.vanish("Two.md");
  last.session.settleMissing(["One.md"], false);
  await phone.until(
    "deleted everywhere",
    () => phone.text("One.md") === undefined,
  );
  await last.until(
    "the other one waits",
    () => last.session.review.length === 1,
  );
  assert.deepEqual(await last.session.missing(), ["Two.md"]);
  assert.equal(phone.text("Two.md"), "2");
  assert.equal(phone.text(".trash/One.md"), "1");
});

test("a file that cannot sync is named and does not hold up the others", async (t) => {
  const s = await fresh(t),
    home = temp(t);
  writeFileSync(home + "/Huge.pdf", "");
  truncateSync(home + "/Huge.pdf", 64 * 1024 * 1024 + 1);
  writeFileSync(home + "/Repo.bundle", "x");
  writeFileSync(home + "/Locked.md", "secret");
  writeFileSync(home + "/Fine.md", "fine");
  let locked = true;
  const mac = await open(t, await bundle(), owner(s), {
    mobile: true,
    vault: home,
    faults: { unreadable: (p) => locked && p === "Locked.md" },
  });
  const phone = await open(t, await bundle(), await invite(s), {
    mobile: true,
  });
  await phone.until("the good file", () => phone.text("Fine.md") === "fine");
  await mac.idle();
  const skipped = new Map(
    mac.session.unsynced().map(({ path, reason }) => [path, reason]),
  );
  assert.deepEqual([...skipped.keys()].sort(), [
    "Huge.pdf",
    "Locked.md",
    "Repo.bundle",
  ]);
  assert.match(skipped.get("Huge.pdf"), /larger than/);
  assert.match(skipped.get("Repo.bundle"), /supported/);
  assert.match(skipped.get("Locked.md"), /couldn.t be read/);
  mac.save("Next.md", "next");
  await phone.until("later edits", () => phone.text("Next.md") === "next");
  locked = false;
  mac.save("Locked.md", "open now");
  await phone.until(
    "readable again",
    () => phone.text("Locked.md") === "open now",
  );
  await mac.idle();
  assert(!mac.session.unsynced().some(({ path }) => path === "Locked.md"));
});

test("an open note with Windows line endings or a byte order mark receives edits", async (t) => {
  const s = await fresh(t);
  const mac = await open(t, await bundle(), owner(s));
  await mac.idle();
  const notes = {
    "crlf.md": "one\r\ntwo\r\n",
    "bom.md": "\uFEFFone\ntwo\n",
    "mixed.md": "\uFEFFone\r\ntwo\nthree\r\n",
  };
  for (const [p, text] of Object.entries(notes)) mac.save(p, text);
  await mac.until("up", () => mac.session.published >= 3);
  await mac.idle();
  const pc = await open(t, await bundle(), await invite(s));
  await pc.until("down", () => pc.text("mixed.md"));
  await same(mac, pc);
  for (const [p, text] of Object.entries(notes)) pc.show(p, text);
  for (const [p, text] of Object.entries(notes)) mac.save(p, text + "edited\n");
  for (const [p, text] of Object.entries(notes))
    await pc.until(p, () => pc.text(p) === text + "edited\n");
  // Typing that is not saved yet is still protected.
  mac.save("plain.md", "a\n");
  await pc.until("plain", () => pc.text("plain.md") === "a\n");
  await pc.idle();
  pc.show("plain.md", "a\nunsaved");
  mac.save("plain.md", "a\nfrom the Mac\n");
  await delay(1200);
  assert.equal(pc.text("plain.md"), "a\n");
});

test("a removed device says so and stops", async (t) => {
  const s = await fresh(t);
  const mac = await open(t, await bundle(), owner(s));
  await mac.idle();
  mac.save("A.md", "a");
  await mac.until("up", () => mac.session.published);
  await mac.idle();
  const cfg = await invite(s),
    lib = await bundle();
  const phone = await open(t, lib, cfg, { mobile: true });
  await phone.until("down", () => phone.text("A.md"));
  await phone.idle();
  const first = await s.api("open", await s.browser());
  const { secret } = await s.api("totp-start", {}, first.session);
  const step = Math.floor(Date.now() / 30000);
  await s.api(
    "totp-confirm",
    { code: totpCode(secret, step - 1) },
    first.session,
  );
  const { session } = await s.api("open", await s.browser());
  await s.api("verify", { code: totpCode(secret, step) }, session);
  assert((await s.api("remove", { device: cfg.device }, session)).done);
  await phone.until(
    "told",
    () => phone.session.label === "This device was removed",
  );
  assert.equal(phone.text("A.md"), "a");
  // Nothing of the old session may write after it finished.
  await phone.session.finish();
  mac.save("A.md", "a2");
  await mac.idle();
  await delay(300);
  assert.equal(phone.text("A.md"), "a");
});
