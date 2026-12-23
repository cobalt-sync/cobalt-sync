import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { temp } from "./dashboard-fixture.mjs";
import { pair } from "./two-devices.mjs";
import { connectPaired } from "../shared/current-socket.mjs";
import { hash } from "../shared/current-wire.mjs";
import { id } from "../shared/wire.mjs";
import { backupPaired, inspectCopy } from "../server/paired-backup.mjs";

test("a device offline through hundreds of edits still merges, and only current files are stored", async (t) => {
  const { devices, count, dir } = await pair(t);
  const [mac, phone] = devices;
  mac.put("List.md", "# List\n\nmilk\neggs\nbread\n");
  mac.put("Other.md", "same");
  await mac.sync();
  await phone.sync();
  assert.equal(phone.text("List.md"), mac.text("List.md"));

  // The phone is offline from here, with an edit nobody has seen.
  await phone.type("List.md", "# List\n\nmilk\neggs\nbread\nbutter\n");
  for (let i = 0; i < 300; i++) {
    mac.put("List.md", `# List ${i}\n\nmilk\nbread\n`);
    await mac.sync();
  }
  assert.deepEqual(count(), { versions: 2, files: 2, gone: 0, log: 2 });

  await phone.sync();
  await mac.sync();
  const expected = "# List 299\n\nmilk\nbread\nbutter\n";
  assert.equal(phone.text("List.md"), expected);
  assert.equal(mac.text("List.md"), expected);
  assert.deepEqual([mac.copies, phone.copies], [[], []]);
  assert.equal(count().versions, 2);

  // Its backup is complete, and as small.
  const copy = join(temp(t), "copy");
  const report = backupPaired(dir, copy);
  assert.deepEqual([report.files, report.objects], [2, 2]);
  assert.deepEqual(inspectCopy(copy), report);
});

test("the same words changed on both devices keep both versions", async (t) => {
  const { devices, count } = await pair(t);
  const [mac, phone] = devices;
  mac.put("n.md", "call Ann today");
  await mac.sync();
  await phone.sync();
  await phone.type("n.md", "call Bob today");
  mac.put("n.md", "call Eve today");
  await mac.sync();
  await phone.sync();
  await mac.sync();
  assert.equal(mac.text("n.md"), "call Eve today");
  for (const d of devices)
    assert.deepEqual([...d.files.values()].map(String).sort(), [
      "call Bob today",
      "call Eve today",
    ]);
  assert.equal(count().versions, 2);
});

test("deletions reach a device that was away, and an unsent edit survives one", async (t) => {
  const { devices, count } = await pair(t);
  const [mac, phone] = devices;
  for (const n of [1, 2, 3]) mac.put(n + ".md", "note " + n);
  await mac.sync();
  await phone.sync();
  phone.put("2.md", "note 2 edited");
  await mac.remove("1.md");
  await mac.remove("2.md");
  await mac.sync();
  assert.deepEqual(count(), { versions: 1, files: 1, gone: 2, log: 2 });
  await phone.sync();
  await mac.sync();
  for (const d of devices)
    assert.deepEqual(
      Object.fromEntries([...d.files].map(([k, v]) => [k, v + ""])),
      {
        "2.md": "note 2 edited",
        "3.md": "note 3",
      },
    );
});

test("a download in progress keeps the version it is reading", async (t) => {
  const { devices, c, count } = await pair(t);
  const [mac] = devices;
  mac.put("n.md", "one");
  await mac.sync();
  const reader = await connectPaired(
    { ...c, activation: c.activation },
    () => {},
    () => {},
  );
  t.after(() => reader.close());
  const { snapshot } = await reader.snapshot(id());
  mac.put("n.md", "two");
  await mac.sync();
  assert.equal(count().versions, 2);
  const [[, , version]] = snapshot.rows;
  const page = await reader.read([["body", version]]);
  assert.equal(hash(page.subarray(4)), version);
  await reader.release(snapshot.lease);
  assert.equal(count().versions, 1);
});

test("a download slower than its hold can still finish", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const { devices, c } = await pair(t);
  const [mac] = devices;
  mac.put("n.md", "one");
  await mac.sync();
  const reader = await connectPaired(
    { ...c, activation: c.activation },
    () => {},
    () => {},
  );
  t.after(() => reader.close());
  const { snapshot } = await reader.snapshot(id());
  const [[, , version]] = snapshot.rows;
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(40000);
    mac.put("n.md", "later " + i);
    await mac.sync();
    const page = await reader.read([["body", version]]);
    assert.equal(hash(page.subarray(4)), version);
  }
  await reader.release(snapshot.lease);
});
