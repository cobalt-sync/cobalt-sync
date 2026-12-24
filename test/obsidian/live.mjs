// Two people in one open note: speed, clashes, undo, crashes, a lost line.
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { scenario, say, until } from "./pair.mjs";

// Note the time at which each new character appears in the editor.
const clock = (device) =>
  device.page.evaluate(() => {
    const { cm } = app.workspace.getMostRecentLeaf().view.editor;
    let had = cm.state.doc.length;
    window.seen = [];
    setInterval(() => {
      for (; had < cm.state.doc.length; had++) window.seen[had] = Date.now();
    }, 1);
  });

await scenario(async ({ mac, phone, line, clean, make, both }) => {
  const same = async () => (await mac.text()) === (await phone.text());

  await make("Live.md", "# Live\n\n");
  await both("Live.md");
  await clock(mac);
  await clock(phone);
  const { sequence } = await mac.state();
  const words =
    "The quick brown fox jumps over the lazy dog while the phone is watching. ";
  await mac.type(null, words, 70);
  await until("every character arrives", async () =>
    (await phone.text()).endsWith(words),
  );
  const [sent, got] = await Promise.all(
    [mac, phone].map((device) => device.page.evaluate(() => window.seen)),
  );
  const ms = sent
    .flatMap((time, i) => (time && got[i] ? [got[i] - time] : []))
    .sort((a, b) => a - b);
  say("delay in ms: median", ms[ms.length >> 1], "worst", ms.at(-1));
  assert(ms[ms.length >> 1] < 100);
  await clean();
  const saved = (await mac.state()).sequence - sequence;
  say("versions saved for", words.length, "characters:", saved);
  await phone.type(null, "phone reply");
  await until("the phone answers", async () =>
    (await mac.text()).endsWith("phone reply"),
  );
  await clean();

  await make("Same.md", "start middle end\n");
  await both("Same.md");
  const desk = " desktop words typed right here",
    hand = " phone words typed at once";
  await Promise.all([
    mac.type("start", desk, 75),
    phone.type("middle", hand, 85),
  ]);
  await until(
    "both type in one line",
    async () =>
      (await same()) &&
      (await mac.text()) === `start${desk} middle${hand} end\n`,
  );
  await clean();
  await mac.page.keyboard.press("ControlOrMeta+z");
  await delay(400);
  const undone = await mac.text();
  // One undo takes back the last piece typed, never the other person's.
  assert(undone.includes(hand) && !undone.includes(desk));
  assert("start middle end\n".length + hand.length <= undone.length);
  await until("undo only takes back your own words", same);
  await clean();

  await make("Close.md", "begin\n");
  await make("Else.md", "something else\n");
  await both("Close.md");
  const long = " this keeps going while the phone leaves the note early on";
  const typing = mac.type("begin", long, 80);
  await delay(1700);
  await phone.show("Else.md");
  await typing;
  await clean("the phone switched notes");
  assert.equal(mac.get("Else.md"), "something else\n");

  await make("Disk.md", "one\n\ntwo\n");
  await both("Disk.md");
  await mac.type("one", " live");
  await clean();
  mac.put("Disk.md", mac.get("Disk.md") + "FROM DISK\n");
  await until(
    "a change by another program arrives once",
    async () =>
      (await same()) && (await phone.text()).split("FROM DISK").length === 2,
  );
  await clean();
  await mac.type("two", " still live");
  await until("still live afterwards", async () =>
    (await phone.text()).includes("two still live"),
  );
  await mac.rename("Disk.md", "Moved.md");
  await mac.page.keyboard.type(" on", { delay: 60 });
  await clean("renamed while typing");
  assert.equal(
    phone.get("Moved.md"),
    "one live\n\ntwo still live on\nFROM DISK\n",
  );

  await make("Kill.md", "begin\n");
  await both("Kill.md");
  const going = mac.type("begin", " this keeps going after the crash", 80);
  await delay(1300);
  phone.kill();
  await going;
  await phone.open();
  await clean("the phone was killed while the Mac typed");

  await make("Author.md", "begin\n");
  await both("Author.md");
  await mac.type("begin", " typed then the Mac dies", 70);
  await until("the phone shows it", async () =>
    (await phone.text()).includes("Mac dies"),
  );
  mac.kill();
  assert(!mac.get("Author.md").includes("Mac dies"));
  await until("the phone saves what the Mac could not", () =>
    phone.get("Author.md").includes("Mac dies"),
  );
  await mac.open();
  await clean("the Mac returns");
  assert(mac.get("Author.md").includes("typed then the Mac dies"));

  await make("Drop.md", "# One\n\nalpha\n\n# Two\n\nomega\n");
  await both("Drop.md");
  for (const pair of line.pairs) pair.frozen = true;
  await Promise.all([
    mac.type("alpha", " while apart mac", 70),
    phone.type("omega", " while apart phone", 70),
  ]);
  await delay(3000);
  line.drop();
  await until(
    "both typed through a lost connection",
    async () =>
      (await same()) &&
      /alpha while apart mac[^]*omega while apart phone/.test(await mac.text()),
    40000,
  );
  await clean();

  // A slow line, two people typing and correcting for a while.
  line.slow = 90;
  await make("Slow.md", "# Plan\n\nfirst second third\n\n# Notes\n\n");
  await both("Slow.md");
  const mash = async (device, after, word) => {
    await device.type(after, "");
    for (let n = 0; n < 25; n++) {
      await device.page.keyboard.type(" " + word + n, { delay: 55 });
      if (n % 4 === 1) await device.page.keyboard.press("Backspace");
      if (n % 5 === 4) await device.page.keyboard.press("Enter");
      if (n % 7 === 3) await device.page.keyboard.press("ArrowLeft");
    }
  };
  await Promise.all([mash(mac, "first", "mac"), mash(phone, "second", "fone")]);
  await until("the same text on both", same);
  const text = await mac.text();
  await clean();
  assert.equal(await mac.text(), text);
  assert(text.startsWith("# Plan") && text.endsWith("# Notes\n\n"));
  for (const word of ["mac0", "mac24", "fone0", "fone24"])
    assert(text.includes(word), word + " is missing");
});
