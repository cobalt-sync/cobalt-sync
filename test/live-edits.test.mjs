import assert from "node:assert/strict";
import test from "node:test";
import * as Y from "yjs";
import { LiveEdits } from "../shared/live-edits.mjs";
import { lab } from "./replicas.mjs";

const path = "Journal.md";

async function setup(t) {
  const {
    devices: [a, b, c],
    serverFrames,
  } = lab(t);
  a.put(path, "original\r\n");
  await a.push();
  await b.pull();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  return { a, b, c, serverFrames };
}

function editor(t, client, live = false) {
  const files = client.files;
  let version = files.disk.get(path);
  const doc = new Y.Doc();
  t.after(() => doc.destroy());
  Y.applyUpdate(doc, files.history.note(version).state);
  const body = doc.getText("body");
  const errors = [];
  const batch = new LiveEdits(
    files,
    (next) => (version = next),
    () => errors.push("failed"),
  );
  doc.on("update", (u) => batch.add(version, u, body.toString(), live));
  const type = (value) => body.insert(body.length, value);
  return { batch, body, type, errors };
}

test("switching editors only schedules work when a note has unsaved revisions", async (t) => {
  const { a, serverFrames } = await setup(t);
  const files = a.files;
  files.checkEditorVersion(path);
  assert.equal(files.pending, false);

  const { batch, type } = editor(t, a);
  type("new");
  batch.flush();
  files.present = () => true;
  await files.sync({ busy: new Set([path]) });
  assert.equal(files.pending, false);
  assert.equal(a.get(path), "original\r\n");

  files.checkEditorVersion(path);
  assert.equal(files.pending, true);
  await files.sync();
  assert.equal(a.get(path), "original\r\nnew");
  files.checkEditorVersion(path);
  assert.equal(files.pending, false);
  assert.equal(serverFrames.length, 2);
});

for (const live of [false, true]) {
  test(`typing with ${live ? "a peer" : "no peer"} has a fixed deadline, including deletes and Unicode`, async (t) => {
    const { a, b, serverFrames } = await setup(t);
    const { batch, type, body, errors } = editor(t, a, live);
    const delay = live ? 300 : 2000;
    type("a");
    t.mock.timers.tick(delay - 1);
    type("b");
    body.delete(body.length - 1, 1);
    type("🥝");
    assert.equal(serverFrames.length, 1);
    t.mock.timers.tick(1);
    assert.equal(serverFrames.length, 2);
    assert.equal(batch.pending, undefined);
    type("c");
    batch.flush();
    t.mock.timers.tick(100);
    assert.equal(serverFrames.length, 3);
    await b.pull();
    assert.equal(b.get(path), "original\r\na🥝c");
    assert.deepEqual(errors, []);
    assert.deepEqual(a.files.store.list("drafts"), []);
  });
}

test("restart before the deadline recovers only the latest encrypted edit, exactly once", async (t) => {
  const { a, b, serverFrames } = await setup(t);
  const { type, batch } = editor(t, a);
  type("secret");
  type(" note");
  const store = a.files.store;
  const [name] = store.list("drafts");
  const key = "drafts/" + name;
  const draft = store.read(key);
  assert(!draft.includes("secret") && !draft.includes(path));
  clearTimeout(batch.timer); // Simulate an abrupt process exit.
  a.files = a.start();
  editor(t, a).batch.recover();
  await b.pull();
  assert.equal(b.get(path), "original\r\nsecret note");
  // Crash again after writing history but before deleting the draft.
  await store.write(key, draft);
  a.files = a.start();
  editor(t, a).batch.recover();
  await a.pull();
  assert.equal(serverFrames.length, 2);
  assert.deepEqual(store.list("drafts"), []);
  assert.equal(a.get(path), b.get(path));
});

test("restart during autosave does not import a local live edit a second time", async (t) => {
  const { a, b, serverFrames } = await setup(t);
  const left = editor(t, a);
  left.type("1");
  left.batch.flush();
  left.type("2");
  left.batch.flush();
  // Obsidian saved the editor before Cobalt checkpointed its file watcher.
  a.put(path, "original\r\n12");
  const right = editor(t, b);
  right.body.insert(0, "other ");
  right.batch.flush();
  a.files = a.start();
  // The remote branch arrives before the first scan of the saved bytes.
  for (const f of serverFrames) a.files.accept(f);
  await a.push();
  await b.pull();
  assert.equal(a.get(path), "other original\r\n12");
  assert.equal(b.get(path), a.get(path));
  assert.equal(serverFrames.length, 4);
  await a.push();
  assert.equal(serverFrames.length, 4);
});

test("an intermediate autosave after restart preserves the later editor batch", async (t) => {
  const { a, b, serverFrames } = await setup(t);
  const left = editor(t, a);
  left.type("first");
  left.batch.flush();
  a.put(path, "original\r\nfirst");
  left.type(" second");
  left.batch.flush();
  a.files = a.start();
  await a.push();
  await b.pull();
  assert.equal(a.get(path), "original\r\nfirst second");
  assert.equal(b.get(path), a.get(path));
  assert.equal(serverFrames.length, 3);
});

test("a new external save after restart is still captured", async (t) => {
  const { a, b, serverFrames } = await setup(t);
  const left = editor(t, a);
  left.type("suffix");
  left.batch.flush();
  a.put(path, "prefix original\r\n");
  a.files = a.start();
  await a.push();
  await b.pull();
  assert.equal(a.get(path), "prefix original\r\nsuffix");
  assert.equal(b.get(path), a.get(path));
  assert.equal(serverFrames.length, 3);
});

test("another device and modified ciphertext cannot promote a local draft", async (t) => {
  const { a, b, serverFrames } = await setup(t);
  editor(t, a).type("test");
  const key = "drafts/" + a.files.store.list("drafts")[0];
  const draft = a.files.store.read(key);
  await b.files.store.write(key, draft);
  assert.throws(() => editor(t, b).batch.recover());
  const bytes = Buffer.from(JSON.parse(draft), "base64");
  bytes[16] ^= 1;
  await a.files.store.write(key, JSON.stringify(bytes.toString("base64")));
  assert.throws(() => editor(t, a).batch.recover());
  assert.equal(serverFrames.length, 1);
});

test("offline batches on concurrent branches survive an intervening remote change", async (t) => {
  const { a, b, serverFrames } = await setup(t);
  const left = editor(t, a, true),
    right = editor(t, b, true);
  left.type("one");
  right.body.insert(0, "two ");
  right.batch.flush();
  a.files.accept(serverFrames.at(-1));
  left.type("!");
  left.batch.flush();
  await Promise.all([a.pull(), b.pull()]);
  assert.equal(a.get(path), "two original\r\none!");
  assert.equal(a.get(path), b.get(path));
});

test("a large paste flushes at once and an outbox failure retains a recoverable draft", async (t) => {
  const { a, b, serverFrames } = await setup(t);
  const { type, batch, errors } = editor(t, a);
  type("a".repeat(65536));
  assert.equal(serverFrames.length, 2);
  await Promise.resolve();
  const send = a.files.send;
  a.files.send = () => {
    throw Error("queued write failed");
  };
  type("!");
  batch.flush();
  assert.deepEqual(errors, ["failed"]);
  assert.equal(a.files.store.list("drafts").length, 1);
  a.files.send = send;
  batch.recover();
  await b.pull();
  assert.equal(b.get(path), "original\r\n" + "a".repeat(65536) + "!");
});

test("measure signed WebSocket push traffic for 40 edits at 25 ms intervals", async (t) => {
  const { a, b, c, serverFrames } = await setup(t);
  await c.pull();
  const solo = editor(t, a),
    live = editor(t, b, true);
  const baseline = editor(t, c);
  const bytes = (frames) =>
    frames.reduce(
      (sum, frame) =>
        sum + Buffer.byteLength(JSON.stringify({ type: "push", frame })),
      0,
    );
  const counts = [],
    sizes = [];
  for (const session of [baseline, solo, live]) {
    const start = serverFrames.length;
    for (let i = 0; i < 40; i++) {
      session.type("x");
      if (session === baseline) session.batch.flush();
      t.mock.timers.tick(25);
    }
    session.batch.flush();
    const frames = serverFrames.slice(start);
    counts.push(frames.length);
    sizes.push(bytes(frames));
    assert.deepEqual(session.errors, []);
  }
  assert.deepEqual(counts, [40, 1, 4]);
  assert(sizes[1] < sizes[0] * 0.05 && sizes[2] < sizes[0] * 0.15);
  t.diagnostic("Unbatched, solo, shared push bytes: " + sizes.join(", "));
});
