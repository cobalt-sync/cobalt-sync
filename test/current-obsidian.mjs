// Two generated profiles only. The actual Obsidian app runs desktop and phone
// layouts. No real vault path, credentials or relay can be supplied.
import assert from "node:assert/strict";
import {
  readFileSync,
  writeFileSync,
  existsSync,
  rmSync,
  readdirSync,
} from "node:fs";
import { basename, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { setup } from "../scripts/fixtures.mjs";
import { launch } from "../scripts/desktop.mjs";
import { currentRelay } from "../server/current-relay.mjs";
import { createLab } from "./current-lab.mjs";
import { fixture } from "./bench/current-fixture.mjs";
const users = setup(3);
const profiles = users.prepare(1, { current: true });
const [desktop, phone] = profiles;
const [a, b, owner] = profiles.map((x) => JSON.parse(readFileSync(x.config)));
const count = 1000;
const lab = createLab(
  join(users.serverDir, "current.sqlite"),
  owner,
  [a, b],
  count,
);
const apps = new Set();
const report = {
  files: count,
  images: count / 10,
  priorEdits: 200,
  profiles: [],
  checks: [],
};
const pluginDir = (client) =>
  join(client.root, ".obsidian/plugins/cobalt-sync-current");
const read = (client, path) => readFileSync(join(client.root, path));
const note = fixture(0, 0).path;
const changed = "# From the desktop editor\n";
const text = (client, path) => read(client, path).toString();
let relay;
async function until(reason, test, ms = 30000) {
  let last;
  for (let start = Date.now(); Date.now() - start < ms;) {
    try {
      if ((last = await test())) {
        console.log("PASS", reason);
        report.checks.push(reason);
        return;
      }
    } catch (e) {
      last = e.message;
    }
    await delay(150);
  }
  throw Error("Timeout " + reason + " " + String(last));
}
const status = (p) =>
  p.evaluate(() => {
    const t = app.plugins.plugins["cobalt-sync-current"];
    return (
      t && {
        label: t.label,
        sequence: t.sequence,
        writes: t.writes,
        nativeDisk: t.nativeDisk,
        mobile: app.isMobile,
        review: t.review.length,
        remaining: t.remaining,
      }
    );
  });
async function synced(p) {
  const s = await status(p);
  return s?.label === "Up to date" && s.sequence === lab.view.sequence;
}
async function open(client, mobile = false, restart = false) {
  const before = lab.stats.objects,
    bodiesBefore = lab.stats.bodies;
  const instance = await launch(client, true, {
    emptyVault: true,
    ...(mobile ? { phone: { width: 393, height: 852 } } : {}),
  });
  apps.add(instance);
  const p = instance.page;
  p.on("console", (m) => {
    if (m.text().startsWith("Snapshot lab")) console.log(m.text());
  });
  if (restart) {
    // The old listener has closed. No connection or sync work can finish
    // before this local note opens and the editor accepts a draft.
    const opened = await p.evaluate(async (path) => {
      const leaf = app.workspace.getLeaf(false);
      await leaf.openFile(app.vault.getFileByPath(path));
      const editor = leaf.view.editor;
      const initial = editor.getValue();
      editor.setValue(initial + "Typing offline");
      const draft = editor.getValue();
      editor.setValue(initial);
      await leaf.view.save();
      return { initial, draft };
    }, note);
    assert.deepEqual(opened, {
      initial: changed,
      draft: changed + "Typing offline",
    });
    assert.notEqual((await status(p))?.label, "Up to date");
    report.checks.push(
      "Opened and edited a local note while the relay was offline",
    );
    relay = await currentRelay(users.roster, lab.remote, relay.port);
  }
  try {
    await until(
      (mobile ? "Phone layout" : "Desktop") +
        (restart ? " reopens" : " joins") +
        " current snapshot",
      () => synced(p),
      45000,
    );
  } catch (e) {
    console.error(await status(p));
    throw e;
  }
  const s = await status(p);
  assert.equal(!!s.mobile, mobile);
  assert.equal(s.nativeDisk, !mobile);
  const response = {
    layout: mobile ? "phone" : "desktop",
    restart,
    ...s,
    bodiesAndProofs: lab.stats.objects - before,
    bodies: lab.stats.bodies - bodiesBefore,
  };
  report.profiles.push(response);
  console.log(response);
  assert.equal(response.bodies, restart ? 1 : count);
  for (const file of lab.view.files.values())
    assert.ok(
      read(client, file.path).equals(file.bytes ?? Buffer.from(file.text)),
      "Incorrect file " + file.path,
    );
  assert.ok(!existsSync(join(client.root, ".obsidian/plugins/cobalt-sync")));
  await until(
    "Obsidian indexes all " + lab.view.files.size + " files",
    async () =>
      (await p.evaluate(() => app.vault.getFiles().length)) ===
      lab.view.files.size,
  );
  return instance;
}
try {
  for (let i = 1; i <= report.priorEdits; i++)
    lab.write([{ slot: lab.slots[0], value: fixture(0, i) }]);
  relay = await currentRelay(users.roster, lab.remote);
  for (const [i, client] of [desktop, phone].entries()) {
    const c = {
      ...lab.config(i),
      port: relay.port,
      labVault: basename(client.root),
      labMobile: client === phone,
    };
    writeFileSync(join(pluginDir(client), "fixture.json"), JSON.stringify(c), {
      flag: "wx",
      mode: 0o600,
    });
  }
  const desk = await open(desktop);
  let mobile = await open(phone, true);
  const pa = desk.page;
  let pb = mobile.page;
  assert.equal(report.profiles[0].bodiesAndProofs, count);
  await pa.evaluate(
    async ([path, value]) => {
      const leaf = app.workspace.getLeaf(false);
      await leaf.openFile(app.vault.getFileByPath(path));
      leaf.view.editor.setValue(value);
      await leaf.view.save();
    },
    [note, changed],
  );
  await until(
    "Desktop editor reaches the phone vault",
    async () => text(phone, note) === changed && (await synced(pb)),
  );
  await pb.evaluate(async () => {
    await app.vault.createFolder("Phone");
    await app.vault.create("Phone/New.md", "Created on phone\n");
    await app.vault.createBinary(
      "Phone/New.png",
      Uint8Array.from([137, 80, 78, 71, 0, 255, 7, 30]).buffer,
    );
  });
  await until(
    "Phone note and binary reach desktop",
    async () =>
      text(desktop, "Phone/New.md") === "Created on phone\n" &&
      read(desktop, "Phone/New.png").equals(read(phone, "Phone/New.png")) &&
      (await synced(pa)) &&
      (await synced(pb)),
  );
  await mobile.app.close();
  apps.delete(mobile);
  await pa.evaluate(async () =>
    app.vault.modify(
      app.vault.getFileByPath("Phone/New.md"),
      "Changed offline on desktop\n",
    ),
  );
  await until(
    "Desktop change committed while phone closed",
    async () =>
      [...lab.view.files.values()].some(
        (f) => f.text === "Changed offline on desktop\n",
      ) && (await synced(pa)),
  );
  await relay.close();
  mobile = await open(phone, true, true);
  pb = mobile.page;
  assert.equal(text(phone, "Phone/New.md"), "Changed offline on desktop\n");
  assert.equal(report.profiles.at(-1).writes, 1);
  relay.disconnect();
  const photo = fixture(18, 414);
  lab.write([{ slot: lab.slots[18], value: photo }]);
  await until(
    "Both profiles reconnect and apply one PNG replacement",
    async () =>
      read(desktop, photo.path).equals(photo.bytes) &&
      read(phone, photo.path).equals(photo.bytes) &&
      (await synced(pa)) &&
      (await synced(pb)),
  );
  // Block a later group of reads. If the save waits behind the entire
  // audit it cannot reach the other profile before the gate is released.
  const during = fixture(4, 0).path;
  const duringText = "Written while checking other files\n";
  await pb.evaluate(
    async ([path, value]) => {
      const id = "cobalt-sync-current";
      await app.plugins.disablePlugin(id);
      const adapter = app.vault.adapter;
      const read = adapter.readBinary;
      let release,
        checked = 0;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      window.releaseAudit = () => {
        adapter.readBinary = read;
        release();
      };
      adapter.readBinary = async function (name) {
        const result = await read.call(this, name);
        if (app.plugins.plugins[id]?.label === "Checking local files") {
          const n = ++checked;
          if (n === 64)
            await app.vault.modify(app.vault.getFileByPath(path), value);
          if (n >= 160) await gate;
        }
        return result;
      };
      await app.plugins.enablePlugin(id);
    },
    [during, duringText],
  );
  try {
    await until(
      "A phone edit reaches desktop while local checks are still running",
      async () =>
        text(desktop, during) === duringText &&
        (await status(pb))?.label === "Checking local files",
    );
  } finally {
    await pb.evaluate(() => window.releaseAudit());
  }
  await until(
    "The interrupted check finishes and both clients agree",
    async () =>
      (await synced(pb)) &&
      (await synced(pa)) &&
      text(phone, during) === duringText,
  );
  // Stop between quiet slices, after the encrypted head was committed.
  // A fresh plugin instance must reconstruct the remaining work from disk.
  async function reloadDuringSweep() {
    await pb.evaluate(async () => {
      const id = "cobalt-sync-current";
      await app.plugins.disablePlugin(id);
      const adapter = app.vault.adapter;
      const read = adapter.readBinary;
      const checked = [];
      adapter.readBinary = function (name) {
        if (app.plugins.plugins[id]?.label === "Checking local files")
          checked.push(name);
        return read.call(this, name);
      };
      window.collectReads = () => {
        adapter.readBinary = read;
        return checked;
      };
      await app.plugins.enablePlugin(id);
    });
    let left;
    await until("Plugin reports partial verification", async () => {
      const state = await status(pb);
      left = state?.remaining;
      return state?.label === "Checking local files" && left > 0;
    });
    return { left, checked: await pb.evaluate(() => window.collectReads()) };
  }
  const { left: before, checked: first } = await reloadDuringSweep();
  const { left: after, checked: second } = await reloadDuringSweep();
  for (const slice of [first, second])
    assert.ok(slice.length > 0 && slice.length <= 300);
  assert.equal(before, lab.view.files.size - first.length);
  assert.equal(after, before - second.length);
  const distinct = new Set([...first, ...second]).size;
  assert.equal(
    distinct,
    first.length + second.length,
    "Plugin repeated a completed file",
  );
  report.resume = { before, after, distinct };
  await until("The resumed sweep completes", () => synced(pb));
  await pb.evaluate(async () =>
    app.vault.delete(app.vault.getFileByPath("Phone/New.md")),
  );
  await until(
    "Missing local file held for review",
    async () => (await status(pb))?.review === 1,
  );
  assert.equal(text(desktop, "Phone/New.md"), "Changed offline on desktop\n");
  for (const client of [desktop, phone]) {
    const home = join(pluginDir(client), "projection");
    const records = [
      "projection.json",
      ...readdirSync(join(home, "index")).map((name) => "index/" + name),
    ];
    assert.ok(records.length > 2);
    for (const record of records) {
      const journal = readFileSync(join(home, record), "utf8");
      for (const marker of [
        note,
        changed,
        duringText,
        "Phone/New.md",
        owner.secret,
      ])
        assert.ok(!journal.includes(marker));
    }
  }
  report.diskMatches = true;
  report.reviewPreserved = true;
  report.encryptedJournal = true;
  console.log("OBSIDIAN_RESULT", JSON.stringify(report));
  if (process.argv.includes("--out"))
    writeFileSync(
      process.argv[process.argv.indexOf("--out") + 1],
      JSON.stringify(report, null, 2) + "\n",
    );
} finally {
  for (const instance of apps) await instance.app.close().catch(() => {});
  await relay?.close();
  lab.db.close();
  rmSync(users.dir, { recursive: true, force: true });
}
