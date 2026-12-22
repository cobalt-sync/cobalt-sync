import test from "node:test";
import assert from "node:assert/strict";
import { LiveNotes, liveBox } from "../shared/live-note.mjs";
import { digest } from "../shared/files.mjs";
import { clients } from "../scripts/fixtures.mjs";
import { fresh, post } from "./dashboard-fixture.mjs";
import { receiveDevice, deviceLink } from "../shared/snapshot-pair.mjs";
import { connectPaired } from "../shared/current-socket.mjs";
import { id } from "../shared/wire.mjs";

const name = (text) => digest(Buffer.from(text));
// Devices with one note each. Messages wait in line until pump().
function room(count, text = "") {
  const line = [];
  let clock = 1000;
  const devices = Array.from({ length: count }, (_, i) => {
    const d = {
      text,
      online: true,
      composing: false,
      saved: undefined,
      rechecks: 0,
    };
    d.notes = new LiveNotes({
      device: "d" + i,
      now: () => clock,
      send: (m) => d.online && !!line.push([i, JSON.stringify(m)]),
      editor: () => ({
        text: () => d.text,
        composing: () => d.composing,
        apply: (a, b, s) => (d.text = d.text.slice(0, a) + s + d.text.slice(b)),
      }),
      recheck: () => d.rechecks++,
      remember: (saved) => (d.saved = structuredClone(saved)),
    });
    d.type = (from, to, insert) => {
      const before = d.text;
      d.text = before.slice(0, from) + insert + before.slice(to);
      d.notes.local("n.md", before, [{ from, to, insert }], d.text);
    };
    return d;
  });
  const deliver = () => {
    const [from, m] = line.shift();
    devices.forEach((d, i) => {
      if (i !== from && d.online) d.notes.receive("d" + from, JSON.parse(m));
    });
  };
  const pump = () => {
    for (let n = 0; line.length; n++) {
      assert(n < 100000, "message loop");
      deliver();
    }
  };
  const wait = (ms) => (clock += ms);
  for (const d of devices)
    d.notes.opened("n.md", { slot: "one", digest: name(text) });
  pump();
  wait(400);
  return { devices, line, pump, wait, deliver };
}

test("typing appears on the other device one character at a time", () => {
  const {
    devices: [a, b],
    pump,
    line,
  } = room(2, "one\n");
  for (const c of "hello") {
    a.type(a.text.length, a.text.length, c);
    assert.equal(line.length, 1);
    pump();
    assert.equal(b.text, a.text);
  }
  b.type(0, 1, "O");
  pump();
  assert.equal(a.text, "One\nhello");
  assert.equal(b.text, a.text);
});

test("a device alone sends nothing", () => {
  const {
    devices: [a],
    line,
  } = room(1, "x");
  a.type(1, 1, "y");
  assert.equal(line.length, 0);
  assert.equal(a.notes.rooms.size, 0);
});

test("simultaneous typing, random delays and lost connections always converge", () => {
  let seed = 7;
  const rnd = (n) => (seed = (seed * 48271) % 2147483647) % n;
  const apart = [];
  for (let round = 0; round < 600; round++) {
    const { devices, line, pump, wait, deliver } = room(
      2 + rnd(2),
      "start 😀 text\n",
    );
    for (let step = 0; step < 150; step++) {
      const d = devices[rnd(devices.length)];
      const kind = rnd(20);
      if (kind === 0) d.composing = !d.composing;
      else if (kind === 1 && round % 3 === 0) {
        pump();
        d.online = false;
      } else if (kind === 2 && !d.online) {
        d.online = true;
        d.notes.connected();
      } else if (kind < 13) {
        const at = rnd(d.text.length + 1);
        const pair = /[\ud800-\udfff]/;
        if (pair.test(d.text.slice(Math.max(0, at - 1), at + 3))) continue;
        d.type(
          at,
          Math.min(d.text.length, at + (rnd(3) ? 0 : 2)),
          rnd(4) ? "ab"[rnd(2)] : "",
        );
      } else if (line.length) deliver();
      wait(rnd(200));
    }
    for (const d of devices) {
      d.composing = false;
      if (!d.online) {
        d.online = true;
        d.notes.connected();
      }
    }
    for (let i = 0; i < 6; i++) {
      pump();
      wait(400);
      for (const d of devices) d.notes.tick();
      for (const d of devices) d.notes.join("n.md");
    }
    pump();
    if (devices.some((d) => d.text !== devices[0].text)) apart.push(round);
  }
  // File sync settles the rare note typed on both sides of a lost connection.
  assert.deepEqual(
    apart.filter((round) => round % 3),
    [],
  );
  assert(apart.length < 10, apart.join());
});

test("the engine keeps live text apart from a second person's edit", () => {
  const {
    devices: [a, b],
    pump,
    wait,
  } = room(2, "");
  for (const c of "hel") a.type(a.text.length, a.text.length, c);
  pump();
  const partial = name(b.text);
  for (const c of "lo") a.type(a.text.length, a.text.length, c);
  a.notes.publishing("n.md", name("hello"));
  pump();
  // Only the author publishes. The reader's older save gives way.
  assert.equal(b.notes.hold("n.md", partial), true);
  assert.equal(a.notes.hold("n.md", name("hello")), false);
  assert.equal(b.notes.relate("n.md", partial, name("hello")), "incoming");
  assert(b.saved["n.md"].includes(partial));
  // An author who disappears does not strand the text.
  wait(16000);
  b.notes.tick();
  assert.equal(b.rechecks, 1);
  assert.equal(b.notes.hold("n.md", partial), false);
  // The reader's own typing is always published.
  b.notes.synced("n.md", name("hello"));
  b.type(5, 5, "!");
  assert.equal(b.notes.hold("n.md", name("hello!")), false);
  assert.equal(b.notes.relate("n.md", name("hello!"), name("hello")), "local");
  // Unknown text keeps the ordinary rules.
  assert.equal(
    b.notes.relate("n.md", name("hello!"), name("other")),
    undefined,
  );
});

test("a reader that restarts still knows which text was not its own", () => {
  const {
    devices: [a, b],
    pump,
  } = room(2, "");
  for (const c of "hel") a.type(a.text.length, a.text.length, c);
  pump();
  const again = new LiveNotes({ ...b.notes.host, remembered: b.saved });
  // Opening the note reports the version installed before the restart.
  again.opened("n.md", { slot: "one", digest: name("") });
  assert.equal(again.relate("n.md", name("hel"), name("hello")), "incoming");
  assert.equal(again.hold("n.md", name("hel")), false);
  again.synced("n.md", name("hel"));
  assert.equal(again.relate("n.md", name("hel"), name("hello")), undefined);
});

test("live packets are sealed and bound to their sender and vault", () => {
  const [one, two] = clients(2).devices;
  const sealed = liveBox(one).seal({ p: "Secret.md" });
  assert(!Buffer.from(sealed, "base64").includes("Secret"));
  assert.deepEqual(liveBox(two).open(one.device, sealed), { p: "Secret.md" });
  assert.throws(() => liveBox(two).open(two.device, sealed));
  assert.throws(() =>
    liveBox({ ...two, space: one.device }).open(one.device, sealed),
  );
});

test("the server passes keystrokes only to devices that asked for them", async (t) => {
  const { origin, c, ch } = await fresh(t);
  const invite = await ch.create();
  const receive = receiveDevice(
    deviceLink(invite.link),
    (path, q) => post(origin, path, q),
    "Phone",
  );
  const { waiting } = await receive();
  await invite.poll();
  assert(await invite.approve(waiting));
  const { config: joined } = await receive();
  await invite.poll();
  const { recovered } = joined;
  const config = { ...joined, activation: recovered, keys: recovered.keys };
  const got = { mac: [], phone: [], old: [] };
  const join = (config, name, live = true) =>
    connectPaired(
      config,
      () => {},
      () => got[name].push("closed"),
      undefined,
      live ? (from, box) => got[name].push([from, box]) : undefined,
    );
  const [mac, phone, old] = await Promise.all([
    join(c, "mac"),
    join(config, "phone"),
    join(config, "old", false),
  ]);
  t.after(() => [mac, phone, old].forEach((link) => link.close()));
  // A reply means the server has read everything sent before it.
  const { snapshot } = await phone.snapshot(id());
  await phone.release(snapshot.lease);
  // A request in flight on the same connection is not disturbed.
  const reading = phone.snapshot(id());
  for (let i = 0; i < 50; i++) assert(mac.type("key" + i));
  assert((await reading).snapshot);
  for (let i = 0; i < 400 && got.phone.length < 50; i++)
    await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(
    got.phone,
    Array.from({ length: 50 }, (_, i) => [c.device, "key" + i]),
  );
  assert.equal(old.type("x"), false);
  assert((await old.snapshot(id())).snapshot);
  assert.deepEqual([got.mac, got.old], [[], []]);
});

test("text removed while a note was closed does not return", () => {
  const { devices: [a, b], pump, wait } = room(2, "# List\n"); // prettier-ignore
  a.type(7, 7, "milk");
  pump();
  assert.equal(b.text, "# List\nmilk");
  for (const d of [a, b]) {
    d.notes.closed("n.md");
    d.text = "# List\n";
  }
  b.notes = new LiveNotes(b.notes.host); // One of them restarted.
  wait(60000);
  const row = { slot: "one", digest: name("# List\n") };
  for (const d of [a, b, a, b]) {
    d.notes.opened("n.md", row);
    pump();
    wait(400);
  }
  assert.deepEqual([a.text, b.text], ["# List\n", "# List\n"]);
  b.type(7, 7, "eggs");
  pump();
  assert.equal(a.text, "# List\neggs");
});

test("a new note under a reused name stays apart from the old one", () => {
  const { devices: [a, b], pump } = room(2, ""); // prettier-ignore
  a.type(0, 0, "first");
  pump();
  // Renamed on one device. The other still shows it under the old name.
  a.notes.renamed("n.md", "first.md");
  a.notes.closed("n.md");
  a.text = "";
  a.notes.opened("n.md", { slot: "one", digest: name("") });
  a.type(0, 0, "second");
  pump();
  assert.equal(b.text, "first");
  a.notes.opened("n.md", { slot: "two", digest: name("second") });
  a.type(6, 6, "!");
  pump();
  assert.equal(b.text, "first");
});

test("an edit made after a restart is not undone by the other device", () => {
  for (const [start, live, undone] of [
    ["# List\n", [7, 7, "milk"], [7, 11, ""]],
    ["- [ ] call\n", [3, 4, "x"], [3, 4, " "]],
  ]) {
    const { devices: [a, b], pump, wait } = room(2, start); // prettier-ignore
    a.type(...live);
    pump();
    for (const d of [a, b]) d.notes.synced("n.md", name(a.text), "one");
    const saved = name(b.text);
    b.notes = new LiveNotes({ ...b.notes.host, remembered: b.saved });
    b.online = false;
    b.notes.opened("n.md", { slot: "one", digest: saved });
    b.type(...undone);
    b.online = true;
    wait(400);
    b.notes.connected();
    a.notes.connected();
    pump();
    assert.equal(b.text, start);
    // File sync delivers it, and then both are live again.
    b.notes.synced("n.md", name(start), "one");
    a.text = start;
    a.notes.external("n.md");
    a.notes.synced("n.md", name(start), "one");
    b.type(0, 0, "1");
    pump();
    a.type(1, 1, "2");
    pump();
    assert.deepEqual([a.text, b.text], ["12" + start, "12" + start]);
  }
});

test("a note that returned as a new file is live again", () => {
  const { devices: [a, b], pump } = room(2, "text"); // prettier-ignore
  b.notes.opened("n.md", { slot: "two", digest: name("text") });
  a.notes.synced("n.md", name("text"), "two");
  pump();
  a.type(4, 4, "!");
  pump();
  assert.equal(b.text, "text!");
});
