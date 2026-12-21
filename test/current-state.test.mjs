import test from "node:test";
import assert from "node:assert/strict";
import {
  Relay,
  download,
  exportSnapshot,
  files,
  firstSync,
  intent,
  propose,
} from "./model/current-state.mjs";
import { integrate, seed, type } from "./model/live-note.mjs";

function commit(relay, op) {
  assert.ok(relay.publish(propose(relay.head, op)));
}

function create(relay, path, text, author = "mac") {
  const op = intent(relay.head, author, "create", null, { path, text });
  commit(relay, op);
  return relay.head.data.receipts[author].token;
}

function join(root, previous) {
  const objects = exportSnapshot(root);
  if (previous && previous.id !== root.id) assert.ok(!objects.has(previous.id));
  let reads = 0,
    bytes = 0;
  const copy = download(
    root.id,
    (id) => {
      const text = objects.get(id);
      assert.ok(text, "a join requested an object outside the current tree");
      reads++;
      bytes += Buffer.byteLength(text);
      return text;
    },
    previous,
  );
  return { copy, reads, bytes };
}

function disk(root) {
  const rows = [...files(root).values()];
  const result = new Map(rows.map(({ path, text }) => [path, text]));
  assert.equal(result.size, rows.length);
  return result;
}

test("cold joins need only current objects, including after 30,000 edits", (t) => {
  const relay = new Relay(),
    expected = new Map();
  const initial = "# Daily\nTrain at noon\nDay 00000";
  const id = create(relay, "Daily.md", initial);
  const first = join(relay.head).copy;
  const offline = intent(
    first,
    "phone",
    "edit",
    id,
    initial.replace("noon", "ten"),
  );
  for (let n = 1; n < 1000; n++) {
    const path = "Notes/" + n + ".md",
      body = "# Entry " + n;
    create(relay, path, body);
    expected.set(path, body);
  }
  const samples = [];
  let newcomer;
  for (let i = 1; i <= 30000; i++) {
    const body = initial.replace("00000", String(i).padStart(5, "0"));
    commit(relay, intent(relay.head, "mac", "edit", id, body));
    if (i !== 2000 && i !== 30000) continue;
    expected.set("Daily.md", body);
    const { copy, reads, bytes } = join(relay.head);
    assert.deepEqual(disk(copy), expected);
    samples.push({ reads, bytes });
    t.diagnostic(
      i + " edits, " + reads + " objects, " + bytes + " model bytes",
    );
    if (newcomer) {
      const warm = join(relay.head, newcomer);
      assert.equal(warm.reads, 4);
      assert.deepEqual(disk(warm.copy), expected);
    }
    newcomer = copy;
  }
  assert.equal(samples[0].reads, samples[1].reads);
  assert.ok(Math.abs(samples[0].bytes - samples[1].bytes) <= 8);

  // The phone still has its own observed bytes. It can publish from the
  // downloaded tree alone, even though the relay no longer holds its base.
  assert.ok(relay.publish(propose(newcomer, offline)));
  expected.set("Daily.md", "# Daily\nTrain at ten\nDay 30000");
  assert.deepEqual(disk(join(relay.head).copy), expected);
});

test("two writers race a rename, a late save and a lost receipt", () => {
  const relay = new Relay();
  const id = create(relay, "Day.md", "Ferry at nine\nLunch at noon");
  const phone = join(relay.head).copy;
  const edit = intent(
    phone,
    "phone",
    "edit",
    id,
    "Ferry at ten\nLunch at noon",
  );
  const attempt = propose(phone, edit);
  commit(relay, intent(relay.head, "mac", "rename", id, "Archive/Day.md"));
  commit(
    relay,
    intent(relay.head, "mac", "edit", id, "Ferry at nine\nLunch at one"),
  );
  assert.equal(relay.publish(attempt), false);
  assert.ok(relay.publish(propose(join(relay.head).copy, edit)));
  create(relay, "Other.md", "newer save");
  const current = relay.head;
  commit(relay, edit);
  assert.equal(relay.head.id, current.id);
  assert.deepEqual(
    disk(join(relay.head).copy),
    new Map([
      ["Archive/Day.md", "Ferry at ten\nLunch at one"],
      ["Other.md", "newer save"],
    ]),
  );
  assert.throws(
    () => propose(current, { ...edit, value: "different" }),
    /counter/,
  );
});

test("five authors can publish from one snapshot without clobbering other files", () => {
  const relay = new Relay();
  const ids = Array.from({ length: 5 }, (_, i) =>
    create(relay, i + ".md", "start"),
  );
  const before = relay.head;
  const attempts = ids.map((id, i) =>
    propose(before, intent(before, "writer" + i, "edit", id, "edit " + i)),
  );
  for (const attempt of attempts.reverse()) assert.ok(relay.publish(attempt));
  const after = disk(join(relay.head, before).copy);
  for (let i = 0; i < ids.length; i++)
    assert.equal(after.get(i + ".md"), "edit " + i);
  assert.deepEqual([...disk(before).values()], Array(5).fill("start"));
});

test("five edits to different lines of one note survive version conflicts", () => {
  const relay = new Relay();
  const lines = Array.from({ length: 5 }, (_, i) => "Line " + i);
  const id = create(relay, "Shared.md", lines.join("\n"));
  const before = relay.head;
  const writes = lines.map((line, i) => {
    const local = lines.with(i, line + " edited").join("\n");
    const edit = intent(before, "writer" + i, "edit", id, local);
    return { edit, attempt: propose(before, edit) };
  });
  let rejected = 0;
  for (const { edit, attempt } of writes) {
    if (!relay.publish(attempt)) {
      rejected++;
      commit(relay, edit);
    }
  }
  assert.equal(rejected, 4);
  assert.deepEqual(
    disk(join(relay.head).copy),
    new Map([["Shared.md", lines.map((line) => line + " edited").join("\n")]]),
  );
});

test("two simultaneous path claims retry without blocking an unrelated edit", () => {
  const relay = new Relay();
  const id = create(relay, "Home.md", "notes");
  const before = relay.head;
  const edit = propose(before, intent(before, "mac", "edit", id, "done"));
  const add = (author, path) =>
    intent(before, author, "create", null, { path, text: author });
  const left = add("phone", "Trip.md"),
    right = add("tablet", "TRIP.md");
  commit(relay, left);
  assert.equal(relay.publish(propose(before, right)), false);
  assert.ok(relay.publish(edit));
  commit(relay, right);
  assert.deepEqual([...disk(relay.head).values()].sort(), [
    "done",
    "phone",
    "tablet",
  ]);
  assert.equal(disk(relay.head).get("Trip.md"), "phone");
});

for (const [path, start, local, remote] of [
  ["Time.md", "noon", "one", "two"],
  ["Photo.png", "image 0", "image 1", "image 2"],
  ["Map.canvas", "a\nb", "x\nb", "a\ny"],
  [
    "Project.md",
    "---\na: 1\nb: 1\n---",
    "---\na: 2\nb: 1\n---",
    "---\na: 1\nb: 2\n---",
  ],
]) {
  test(
    "ambiguous changes produce one intact sibling even after retry · " + path,
    () => {
      const relay = new Relay();
      const id = create(relay, path, start);
      const late = intent(relay.head, "phone", "edit", id, local);
      commit(relay, intent(relay.head, "mac", "edit", id, remote));
      commit(relay, late);
      commit(relay, late);
      const result = disk(join(relay.head).copy);
      assert.equal(result.get(path), remote);
      assert.equal(result.size, 2);
      assert.ok([...result.values()].includes(local));
    },
  );
}

test("delete checks the observed identity and both versions, even after an undo", () => {
  const relay = new Relay();
  const old = create(relay, "Day.md", "start");
  const remove = intent(relay.head, "tablet", "delete", old);
  const edit = intent(relay.head, "phone", "edit", old, "offline edit");
  commit(relay, intent(relay.head, "mac", "edit", old, "updated"));
  commit(relay, intent(relay.head, "mac", "edit", old, "start"));
  assert.throws(() => propose(relay.head, remove), /stale delete/);
  commit(relay, intent(relay.head, "mac", "delete", old));
  const fresh = create(relay, "Day.md", "new identity");
  assert.notEqual(fresh, old);
  commit(relay, remove);
  commit(relay, edit);
  const rows = files(join(relay.head).copy);
  assert.equal(rows.has(old), false);
  assert.equal(rows.get(fresh).text, "new identity");
  assert.equal(rows.size, 2);
  assert.ok([...rows.values()].some((row) => row.text === "offline edit"));
});

test("folded names survive a write race and a stale move or delete needs review", () => {
  const relay = new Relay();
  const id = create(relay, "Old.md", "left");
  const move = intent(relay.head, "phone", "rename", id, "New.md");
  const remove = intent(relay.head, "tablet", "delete", id);
  create(relay, "NEW.md", "right");
  commit(relay, move);
  assert.throws(() => propose(relay.head, remove), /stale delete/);
  assert.throws(
    () => propose(relay.head, { ...move, author: "other" }),
    /stale move/,
  );
  const result = disk(join(relay.head).copy);
  assert.equal(result.get("NEW.md"), "right");
  assert.equal(result.size, 2);
  assert.match(files(relay.head).get(id).path, /^New \(conflict /);
});

test("a pinned download is consistent during a save and fails on a missing or modified body", () => {
  const relay = new Relay();
  const id = create(relay, "Plan.md", "verified");
  const pin = relay.head.id;
  const objects = exportSnapshot(relay.head);
  const body = [...objects.keys()].at(-1);
  commit(relay, intent(relay.head, "mac", "edit", id, "updated"));
  assert.equal(
    disk(download(pin, (key) => objects.get(key))).get("Plan.md"),
    "verified",
  );
  for (const value of [undefined, '["corrupt",{}]']) {
    objects.set(body, value);
    assert.throws(() => download(pin, (key) => objects.get(key)), /corrupt/);
  }
});

test("first sync into an old folder has no implicit uploads, deletes or overwrites", () => {
  const relay = new Relay();
  const id = create(relay, "Old.md", "saved");
  commit(relay, intent(relay.head, "mac", "rename", id, "New.md"));
  create(relay, "Same.md", "match");
  create(relay, "Project.md", "published");
  const root = join(relay.head).copy;
  const local = new Map([
    ["Old.md", "saved"],
    ["Same.md", "match"],
    ["Project.md", "draft"],
    ["Deleted.md", "maybe stale"],
  ]);
  assert.deepEqual(firstSync(root, local), {
    review: ["Old.md", "Project.md", "Deleted.md"],
    matches: ["Same.md"],
    downloads: ["New.md"],
  });
  assert.equal(local.get("Project.md"), "draft");
  assert.equal(disk(root).get("Project.md"), "published");
});

test("same-generation live edits merge from current state and a duplicate has no effect", () => {
  const base = seed("Day\nTrip");
  const first = type(base, (body) => body.insert(0, "# "));
  const second = type(base, (body) => body.insert(body.length, " plan"));
  const mac = integrate(integrate(base, first), second);
  const phone = integrate(integrate(base, second), first);
  assert.equal(mac.text, "# Day\nTrip plan");
  assert.equal(phone.text, mac.text);
  assert.equal(integrate(mac, first).text, mac.text);
  assert.equal(integrate(seed(base.text), second), undefined);
});

test("a live note stays bounded and an edit older than compaction survives", () => {
  const relay = new Relay();
  let current = seed("Trip\nDay 0000");
  const id = create(relay, "Trip.md", current.text);
  const offline = type(current, (body) => body.insert(0, "# "));
  const pending = intent(relay.head, "phone", "edit", id, offline.local);
  for (let n = 1; n <= 1500; n++) {
    const next = String(n).padStart(4, "0");
    const edit = type(current, (body) => {
      body.delete(body.length - 4, 4);
      body.insert(body.length, next);
    });
    current = integrate(current, edit);
    assert.equal(current.text, "Trip\nDay " + next);
    assert.ok(
      current.state.byteLength <= 4096 + 4 * Buffer.byteLength(current.text),
    );
  }
  assert.notEqual(current.generation, offline.generation);
  assert.equal(integrate(current, offline), undefined);
  commit(relay, intent(relay.head, "mac", "edit", id, current.text));
  commit(relay, pending);
  assert.equal(disk(join(relay.head).copy).get("Trip.md"), "# Trip\nDay 1500");
});
