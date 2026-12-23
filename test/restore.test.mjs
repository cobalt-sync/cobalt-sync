import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { temp } from "./dashboard-fixture.mjs";
import { pair } from "./two-devices.mjs";
import { backupPaired } from "../server/paired-backup.mjs";

const settle = async (...devices) => {
  for (let i = 0; i < 3; i++) for (const d of devices) await d.sync();
};
async function start(t, notes) {
  const all = await pair(t);
  const [mac, phone] = all.devices;
  for (const [path, text] of Object.entries(notes)) mac.put(path, text);
  await settle(mac, phone);
  const copy = join(temp(t), "copy");
  backupPaired(all.dir, copy);
  return { ...all, mac, phone, back: () => all.restore(copy), copy };
}

test("after a restore the devices put back everything newer than the backup", async (t) => {
  const { mac, phone, back } = await start(t, {
    "Edited.md": "old",
    "Moved.md": "moved",
    "Moved and edited.md": "old",
    "Same.md": "same",
  });
  await mac.type("Edited.md", "new");
  mac.put("Created.md", "created");
  await mac.rename("Moved.md", "Folder/Moved.md");
  await mac.rename("Moved and edited.md", "Folder/Both.md");
  await mac.type("Folder/Both.md", "new");
  await settle(mac, phone);
  const before = mac.all();
  assert.deepEqual(phone.all(), before);

  await back();
  await settle(mac, phone);
  assert.deepEqual(mac.all(), before);
  assert.deepEqual(phone.all(), before);
  assert.deepEqual([mac.copies, phone.copies], [[], []]);

  // Sync goes on as usual in both directions.
  await mac.type("Edited.md", "newer");
  await mac.sync();
  await phone.type("Same.md", "changed");
  await settle(phone, mac);
  assert.deepEqual(mac.all(), phone.all());
  assert.equal(mac.text("Edited.md"), "newer");
  assert.equal(mac.text("Same.md"), "changed");
});

test("a device that was behind cannot make the others lose newer notes", async (t) => {
  const { mac, phone, back } = await start(t, { "n.md": "old", "o.md": "o" });
  // The phone is away and never sees these.
  await mac.type("n.md", "newer");
  mac.put("Created.md", "created");
  await mac.sync();
  await back();
  // It returns first and moves the server past what the Mac last saw.
  for (let i = 0; i < 6; i++) {
    await phone.type("o.md", "phone " + i);
    await phone.sync();
  }
  await settle(mac, phone);
  const expected = {
    "Created.md": "created",
    "n.md": "newer",
    "o.md": "phone 5",
  };
  for (const d of [mac, phone]) {
    assert.deepEqual(d.all(), expected);
  }
});

test("edits after a restore and older unsynced text are both kept", async (t) => {
  const { mac, phone, back } = await start(t, { "n.md": "old" });
  await mac.type("n.md", "from the Mac");
  await mac.sync();
  await back();
  for (let i = 0; i < 3; i++) {
    await phone.type("n.md", "phone " + i);
    await phone.sync();
  }
  await settle(mac, phone);
  assert.deepEqual(mac.all(), phone.all());
  assert.equal(mac.text("n.md"), "phone 2");
  assert.deepEqual(Object.values(mac.all()).sort(), [
    "from the Mac",
    "phone 2",
  ]);
});

test("edits and renames that had not synced survive a restore", async (t) => {
  const { mac, phone, back } = await start(t, { "a.md": "a", "b.md": "b" });
  await mac.type("a.md", "a synced");
  await settle(mac, phone);
  await mac.type("a.md", "a unsent");
  await mac.rename("a.md", "A2.md");
  await mac.rename("b.md", "B2.md");
  mac.put("c.md", "c unsent");
  await back();
  await settle(mac, phone);
  const expected = {
    "A2.md": "a unsent",
    "B2.md": "b",
    "c.md": "c unsent",
    // The phone cannot know that the Mac's text already continues this one,
    // which the server lost, so it stays as a file of its own.
    "a.md": "a synced",
  };
  assert.deepEqual(mac.all(), expected);
  assert.deepEqual(phone.all(), expected);
});

test("a note that waits for review does not hide a restore", async (t) => {
  const { mac, phone, back } = await start(t, { "n.md": "old", "w.md": "w" });
  // It vanished outside Obsidian, so the Mac asks what to do about it.
  mac.files.delete("w.md");
  await mac.type("n.md", "from the Mac");
  assert.deepEqual((await mac.sync()).review, ["w.md"]);
  await back();
  for (let i = 0; i < 4; i++) {
    await phone.type("n.md", "phone " + i);
    await phone.sync();
  }
  await settle(mac, phone);
  for (const d of [mac, phone])
    assert(Object.values(d.all()).includes("from the Mac"));
});

test("an outdated note that waits for review does not replace a newer one", async (t) => {
  const all = await pair(t);
  const [mac, phone] = all.devices;
  mac.put("a.md", "old");
  await settle(mac, phone);
  await phone.rename("a.md", "b.md");
  await phone.type("b.md", "from the phone");
  await phone.sync();
  mac.put("b.md", "from the Mac");
  assert((await mac.sync()).review.length);
  const copy = join(temp(t), "copy");
  backupPaired(all.dir, copy);
  mac.put("c.md", "c");
  await mac.sync();
  await all.restore(copy);
  await settle(mac, phone);
  assert(Object.values(phone.all()).includes("from the phone"));
  assert(Object.values(mac.all()).includes("from the Mac"));
});

test("an outdated note renamed on both devices does not replace a newer one", async (t) => {
  const all = await pair(t);
  const [mac, phone] = all.devices;
  mac.put("a.md", "old");
  await settle(mac, phone);
  await phone.rename("a.md", "p.md");
  await phone.type("p.md", "from the phone");
  await phone.sync();
  await mac.rename("a.md", "m.md");
  mac.put("p.md", "from the Mac");
  assert((await mac.sync()).review.length);
  const copy = join(temp(t), "copy");
  backupPaired(all.dir, copy);
  mac.put("c.md", "c");
  await mac.sync();
  await all.restore(copy);
  await settle(mac, phone);
  assert(Object.values(phone.all()).includes("from the phone"));
  assert(Object.values(mac.all()).includes("from the Mac"));
});

test("a restore during a large upload keeps the edits it had not reached", async (t) => {
  const all = await pair(t);
  const [mac, phone] = all.devices;
  const names = Array.from({ length: 150 }, (_, i) => i + ".md");
  for (const n of names) mac.put("A/" + n, "old " + n);
  await settle(mac, phone);
  for (const n of names) await phone.type("A/" + n, "phone " + n);
  await phone.sync();
  for (const n of names) await mac.rename("A/" + n, "B/" + n);
  const copy = join(temp(t), "copy");
  backupPaired(all.dir, copy);
  assert((await mac.replica.sync()).more);
  await all.restore(copy);
  await settle(mac, phone);
  for (const d of [mac, phone]) {
    const texts = new Set(Object.values(d.all()));
    assert.deepEqual(
      names.filter((n) => !texts.has("phone " + n)),
      [],
    );
  }
});

test("a stop at any point while putting notes back loses nothing", async (t) => {
  const { mac, phone, back } = await start(t, { "a.md": "a", "b.md": "b" });
  await mac.type("a.md", "a new");
  await mac.rename("b.md", "B2.md");
  mac.put("c.md", "c");
  await settle(mac, phone);
  const before = mac.all();
  await back();
  for (let n = 1; n < 30; n++) {
    mac.failAt(n);
    try {
      await mac.sync();
      break;
    } catch (error) {
      assert.match(error.message, /Stopped/);
    }
    assert.deepEqual(mac.all(), before);
    mac.failAt(0);
    await mac.restart();
  }
  mac.failAt(0);
  await settle(mac, phone);
  assert.deepEqual(mac.all(), before);
  assert.deepEqual(phone.all(), before);
});

test("a note deleted after the backup comes back", async (t) => {
  const { mac, phone, back } = await start(t, { "a.md": "a", "b.md": "b" });
  await mac.remove("a.md");
  await settle(mac, phone);
  assert.deepEqual(phone.all(), { "b.md": "b" });
  await back();
  await settle(mac, phone);
  for (const d of [mac, phone])
    assert.deepEqual(d.all(), { "a.md": "a", "b.md": "b" });
});

test("a plain copy of the database keeps both texts", async (t) => {
  const { mac, phone, back, copy } = await start(t, { "n.md": "old" });
  const db = new DatabaseSync(join(copy, "vault.sqlite"));
  db.exec("DROP TABLE IF EXISTS restored");
  db.close();
  await mac.type("n.md", "new");
  mac.put("Created.md", "created");
  await settle(mac, phone);
  await back();
  await settle(mac, phone);
  assert.deepEqual(mac.all(), phone.all());
  assert.deepEqual(Object.values(mac.all()).sort(), ["created", "new", "old"]);
});

test("many notes changed since the backup go back in several uploads, across a stop", async (t) => {
  const names = Array.from({ length: 150 }, (_, i) => i + ".md");
  const { mac, phone, back } = await start(
    t,
    Object.fromEntries(names.map((n) => [n, "old " + n])),
  );
  for (const n of names) await mac.type(n, "new " + n);
  await settle(mac, phone);
  const before = mac.all();
  await back();
  // One upload gets through, and then the app is closed.
  await mac.replica.sync();
  await mac.restart();
  await settle(mac, phone);
  assert.deepEqual(mac.all(), before);
  assert.deepEqual(phone.all(), before);
  assert.deepEqual([mac.copies, phone.copies], [[], []]);
});

test("the same backup can be restored twice", async (t) => {
  const { mac, phone, back } = await start(t, { "n.md": "old" });
  for (const text of ["one", "two"]) {
    await mac.type("n.md", text);
    await settle(mac, phone);
    await back();
    await settle(phone, mac);
    assert.deepEqual(
      [mac.all(), phone.all()],
      [{ "n.md": text }, { "n.md": text }],
    );
  }
});
