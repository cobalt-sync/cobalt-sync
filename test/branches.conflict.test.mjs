import test from "node:test";
import assert from "node:assert/strict";
import { renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { lab, settle, originals } from "./replicas.mjs";
import { read, scan } from "../shared/node-disk.mjs";
import { seal } from "../shared/box.mjs";
import { photoSize } from "../shared/profile.mjs";

test("two writers reconcile twice, rename a folder, then receive an old branch with a plugin rewrite, task, attachment and deletion", async (t) => {
  const group = lab(t);
  const { devices, serverFrames } = group;
  const [a, b, c] = devices;
  const root = "Expedition",
    dest = "Archive";
  const note = "Plan.md",
    asset = "Bay.png",
    plugin = "Routes.json",
    log = "Report.txt";
  const initial =
    "---\ntitle: Voyage\n---\n# Start\nFerry at noon\n- [ ] Load film 📅 2026-08-10\n![[Bay.png|320]]\nEnd.\n";
  const text = [initial];
  const images = [
    Buffer.alloc(23, 1),
    Buffer.alloc(8193, 2),
    Buffer.alloc(786433, 3),
  ];
  const json = ['{"route":"pending"}', '{"route":"north"}', '{"route":"west"}'];
  const path = (file, folder = root) => folder + "/" + file;
  for (const [file, v] of [
    [note, initial],
    [asset, images[0]],
    [plugin, json[0]],
    [log, "draft"],
  ])
    a.put(path(file), v);
  await a.push();
  await b.pull();
  await c.pull();
  const ids = new Map([...a.files.disk.values()].map((r) => [r.path, r.file]));
  const save = async (x, value, folder = root) => {
    text.push(value);
    x.put(path(note, folder), value);
    await x.push(path(note, folder));
  };
  // C keeps the original state throughout both A+B merges.
  await save(
    a,
    initial.replace("title:", "owner: Maya\ntitle:").replace("noon", "ten"),
  );
  await save(b, initial.replace("Start", "Departure"));
  await a.pull();
  await b.pull();
  const first = text[1].replace("Start", "Departure");
  assert.equal(a.get(path(note)), first);
  assert.equal(b.get(path(note)), first);
  a.put(path(asset), images[1]);
  a.put(path(plugin), json[1]);
  await a.push();
  await save(a, first.replace("ten", "eleven"));
  renameSync(join(a.dir, root), join(a.dir, dest));
  await a.files.sync({ moves: [[root, dest]] });
  await save(b, first.replace("320", "480").replace("End.", "Return via dock."));
  b.put(path(log), "published");
  await b.push();
  const second = first
    .replace("ten", "eleven")
    .replace("320", "480")
    .replace("End.", "Return via dock.");
  for (const x of [b, a]) {
    await x.pull();
    x.files = x.start();
    assert.equal(x.get(path(note, dest)), second);
  }
  await save(a, second.replace("Voyage", "Voyage revised"), dest);
  const late = serverFrames.length;
  await save(
    c,
    initial
      .replace("title:", "owner: Leo\nrating: 5\ntitle:")
      .replace("[ ]", "[x]"),
  );
  await save(c, text.at(-1).replace("Leo", "Ada").replace("08-10", "08-11"));
  c.put(path(asset), images[2]);
  c.put(path(plugin), json[2]);
  await c.push();
  const seen = c.files.disk.get(path(log)).body;
  unlinkSync(join(c.dir, path(log)));
  await c.push(path(log));
  await c.files.confirmDelete(path(log), seen);
  // B sees C's branch before A's most recent edit. A sees part, crashes,
  // replays the missing tail and retries everything from the beginning.
  for (const f of serverFrames.slice(late)) {
    b.files.accept(f);
    b.files.accept(f);
  }
  await b.files.sync();
  for (const f of serverFrames.slice(late, late + 3)) a.files.accept(f);
  a.files = a.start();
  await settle(group);
  for (const x of devices) {
    assert.deepEqual(
      scan(x.dir).sort(),
      [asset, note, plugin, log].map((f) => path(f, dest)).sort(),
    );
    const actual = x.get(path(note, dest));
    const [, header, body] = actual.split("---\n");
    const props = parse(header);
    assert(["Maya", "Ada"].includes(props.owner));
    assert.deepEqual(props, {
      title: "Voyage revised",
      rating: 5,
      owner: props.owner,
    });
    assert.equal(
      body,
      "# Departure\nFerry at eleven\n- [x] Load film 📅 2026-08-11\n![[Bay.png|480]]\nReturn via dock.\n",
    );
    assert(
      images.slice(1).some((img) => img.equals(read(x.dir, path(asset, dest)))),
    );
    assert(json.slice(1).includes(x.get(path(plugin, dest))));
    assert.equal(x.get(path(log, dest)), "published");
    for (const [file, versions] of [
      [note, text],
      [asset, images],
      [plugin, json],
      [log, ["draft", "published"]],
    ]) {
      assert.equal(
        x.files.disk.get(path(file, dest)).file,
        ids.get(path(file)),
      );
      originals(x, ids.get(path(file)), versions);
    }
  }
});

test("profile thumbnails are encrypted, scoped to the sender, and a stale write cannot undo removal", async (t) => {
  const group = lab(t);
  const {
    devices: [a, b, c],
    devices,
    serverFrames,
  } = group;
  const avatar = Buffer.alloc(photoSize * photoSize * 4, 67).toString("base64");
  const second = Buffer.alloc(photoSize * photoSize * 4, 240).toString(
    "base64",
  );
  for (const val of [
    "https://example.invalid/",
    avatar + "=",
    avatar.slice(1),
    avatar.slice(1) + "!",
    undefined,
    [],
  ])
    assert.throws(() => a.files.setPhoto(val));
  a.files.setPhoto(avatar);
  a.files.setPhoto(avatar);
  b.files.setPhoto(second);
  assert.equal(serverFrames.length, 2);
  assert(!JSON.stringify(serverFrames).includes(avatar.slice(0, 96)));
  a.files.setPhoto(null);
  c.files.accept(serverFrames[2]);
  c.files.accept(serverFrames[0]);
  assert.throws(() =>
    c.files.accept(
      seal(b.conf, "change", {
        type: "profile",
        sequence: 7,
        device: a.conf.device,
        pixels: second,
      }),
    ),
  );
  await settle(group);
  for (const x of devices) {
    const { history } = x.files;
    assert.equal(history.profiles.get(a.conf.device).pixels, null);
    assert.equal(history.profiles.get(b.conf.device).pixels, second);
    assert.equal(history.revisions.size, 0);
    assert.deepEqual(scan(x.dir), []);
  }
});
