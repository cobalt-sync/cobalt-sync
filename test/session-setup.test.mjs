import { mkdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { fresh, temp } from "./dashboard-fixture.mjs";
import { bundle, invite, open, owner, same } from "./plugin-device.mjs";

// The session reports every retry there.
console.warn = () => {};

for (const change of ["none", "edit", "rename", "delete"])
  test(
    "a new phone closed halfway through its first download finishes later · " +
      change,
    async (t) => {
      const s = await fresh(t),
        lib = await bundle(),
        lib2 = await bundle();
      const mac = await open(t, lib, owner(s));
      await mac.idle();
      for (let i = 0; i < 60; i++)
        mac.save(`N${i}.md`, "note " + i + "\n\nmiddle\n\nend\n");
      await mac.until("up", () => mac.session.published >= 60);
      await mac.idle();
      const cfg = await invite(s);
      let stopped;
      const done = new Promise((r) => (stopped = r));
      const one = await open(t, lib2, cfg, {
        mobile: true,
        faults: { stopAt: 40, stopped },
      });
      await done;
      await delay(300);
      one.close();
      const have = Object.keys(one.all());
      assert(have.length > 5 && have.length < 60, String(have.length));
      const p = have.sort(
        (x, y) =>
          statSync(one.home + "/" + x).birthtimeMs -
          statSync(one.home + "/" + y).birthtimeMs,
      )[2];
      if (change === "edit")
        mac.save(p, mac.text(p).replace("end", "end changed on the Mac"));
      if (change === "rename") mac.rename(p, "Folder/Renamed.md");
      if (change === "delete") await mac.remove(p);
      const seq = mac.session.sequence;
      if (change !== "none")
        await mac.until("change sent", () => mac.session.sequence > seq);
      await mac.idle();
      const expected = mac.all();
      const two = await open(t, lib2, cfg, { mobile: true, vault: one.home });
      await delay(400);
      await two.idle();
      await delay(500);
      await two.idle();
      await mac.idle();
      assert.deepEqual(two.session.review, []);
      assert.deepEqual(two.all(), expected);
      assert.deepEqual(mac.all(), expected);
    },
  );

test("a device that already has notes joins: everything ends up on both, nothing is held", async (t) => {
  const s = await fresh(t);
  const macHome = temp(t),
    phoneHome = temp(t);
  // The first device has a large vault before its first sync.
  mkdirSync(macHome + "/Old");
  for (let i = 0; i < 1500; i++)
    writeFileSync(`${macHome}/Old/${i}.md`, "note " + i);
  writeFileSync(macHome + "/Same.md", "same");
  writeFileSync(macHome + "/Different.md", "from the Mac\n");
  const mac = await open(t, await bundle(), owner(s), {
    vault: macHome,
    mobile: true,
  });
  await mac.until("import", () => mac.session.published >= 1502, 40000);
  await mac.idle();
  assert(mac.reads < 6 * 1502, "reads: " + mac.reads);
  for (let i = 0; i < 40; i++)
    writeFileSync(`${phoneHome}/Mine ${i}.md`, "mine " + i);
  writeFileSync(phoneHome + "/Same.md", "same");
  writeFileSync(phoneHome + "/Different.md", "from the phone\n");
  const cfg = await invite(s),
    lib = await bundle();
  const phone = await open(t, lib, cfg, { mobile: true, vault: phoneHome });
  await phone.until("download", () => phone.text("Old/1499.md"), 40000);
  await mac.until("upload", () => mac.text("Mine 39.md"));
  await same(mac, phone);
  assert.deepEqual([mac.session.review, phone.session.review], [[], []]);
  const all = Object.entries(mac.all());
  assert.equal(all.length, 1502 + 40 + 1);
  const copies = all.filter(([p]) => p.startsWith("Different"));
  assert.deepEqual(copies.map(([, text]) => text).sort(), [
    "from the Mac\n",
    "from the phone\n",
  ]);
  // The plugin folder is deleted and the same device starts over.
  phone.close();
  rmSync(phoneHome + "/.obsidian/plugins/cobalt-sync", { recursive: true });
  const again = await open(t, lib, cfg, { mobile: true, vault: phoneHome });
  await again.idle();
  again.save("After.md", "still accepted");
  await mac.until(
    "upload after a reinstall",
    () => mac.text("After.md") === "still accepted",
  );
  await same(mac, again);
  assert.equal(Object.keys(mac.all()).length, all.length + 1);
});

test("a first download goes on after a lost connection, and sends edits made meanwhile", async (t) => {
  const s = await fresh(t),
    home = temp(t);
  for (let i = 0; i < 60; i++)
    writeFileSync(`${home}/N${i}.pdf`, String(i).padEnd(300_000, "x"));
  const mac = await open(t, await bundle(), owner(s), { vault: home });
  await mac.until("up", () => mac.session.published >= 60);
  await mac.idle();
  const phone = await open(t, await bundle(), await invite(s), {
    mobile: true,
  });
  const count = () => Object.keys(phone.all()).length;
  // The phone goes to the background twice.
  for (const some of [5, 25]) {
    await phone.until("some files", () => count() >= some);
    phone.session.link?.close();
  }
  await phone.until("all files", () => count() === 60, 12000);
  await same(mac, phone);
  // The file that came last is edited, just before the connection drops again.
  const born = (p) => statSync(phone.at(p)).birthtimeMs;
  const [last, other] = Object.keys(phone.all()).sort(
    (a, b) => born(b) - born(a),
  );
  phone.save(last, "edited on the phone");
  // It can also be done before anyone notices it started.
  await phone.until(
    "syncing",
    () => phone.session.busy || mac.text(last) === "edited on the phone",
  );
  phone.session.link?.close();
  await mac.until(
    "the edit",
    () => mac.text(last) === "edited on the phone",
    12000,
  );
  await same(mac, phone);
  // Changed by another app, so only a full check can find it.
  phone.silent(other, "changed outside Obsidian");
  phone.session.settleMissing([], true);
  await mac.until(
    "the outside change",
    () => mac.text(other) === "changed outside Obsidian",
    12000,
  );
});

test("a first download makes progress even if no connection lasts long", async (t) => {
  const s = await fresh(t),
    homes = [temp(t), temp(t)];
  // Different on both devices, so none of them can be written right away.
  for (let i = 0; i < 14; i++)
    homes.forEach((home, k) =>
      writeFileSync(`${home}/N${i}.pdf`, Buffer.alloc(900_000, i * 2 + k)),
    );
  const mac = await open(t, await bundle(), owner(s), { vault: homes[0] });
  await mac.until("up", () => mac.session.published >= 14);
  await mac.idle();
  let links = 0;
  const connect =
    (real) =>
    async (...args) => {
      const link = await real(...args);
      let pages = 0;
      links++;
      return {
        ...link,
        read: (items) => {
          if (++pages > 5) link.close();
          return link.read(items);
        },
      };
    };
  const phone = await open(t, await bundle(), await invite(s), {
    mobile: true,
    vault: homes[1],
    faults: { connect },
  });
  await phone.until(
    "all files",
    () => Object.keys(phone.all()).length === 28,
    40000,
  );
  assert(links <= 5, links + " connections");
  await same(mac, phone);
});
