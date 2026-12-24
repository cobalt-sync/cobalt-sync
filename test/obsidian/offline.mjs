// Edits made on both sides while the phone has no connection.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { scenario, until } from "./pair.mjs";

await scenario(async (s) => {
  const { mac, phone, server, line, copies, settled, clean, make, both } = s;
  const offline = async () => {
    line.cut = true;
    line.drop();
    await delay(500);
  };
  const online = () => (line.cut = false);
  // The server keeps one version of each file, whatever happens.
  const lean = () => {
    const db = new DatabaseSync(join(server.dir, "vault.sqlite"), {
      readOnly: true,
    });
    const count = (sql) => db.prepare("select count(*) n from " + sql).get().n;
    assert.equal(count("objects where length(body) > 0"), count("current"));
    db.close();
  };
  const agree = (path, test) =>
    until(
      path + " merges",
      () => mac.get(path) === phone.get(path) && test(mac.get(path)),
      40000,
    );

  await make(
    "List.md",
    "# List\n\nmilk\neggs\nbread\n\nPay rent, call Ann, water plants.\n",
  );
  await both("List.md");
  await offline();
  await phone.type("bread", "\nbutter", 40);
  await phone.type("plants", " and garden", 40);
  await mac.swap("List.md", "eggs\n", "");
  await mac.swap("List.md", "Pay rent", "Paid rent");
  for (let n = 0; n < 25; n++) {
    await mac.swap("List.md", /^# List.*/, "# List " + n);
    await delay(200);
  }
  await delay(2500);
  assert.equal(phone.kept(), 1);
  lean();
  online();
  await agree(
    "List.md",
    (text) =>
      text ===
      "# List 24\n\nmilk\nbread\nbutter\n\nPaid rent, call Ann, water plants and garden.\n",
  );
  await clean();

  // The app is closed and opened again before the connection returns.
  await offline();
  await phone.close();
  await phone.open();
  await phone.show("List.md");
  await phone.type("butter", ", salted", 40);
  await delay(2500);
  await mac.swap("List.md", "milk", "oat milk");
  await delay(1500);
  online();
  await agree(
    "List.md",
    (text) => text.includes("oat milk") && text.includes("butter, salted"),
  );
  await clean();

  await make("Nest.md", "Meet Ann at the north pier tomorrow\n");
  await both("Nest.md");
  await offline();
  await phone.type("Ann", " early", 40);
  await mac.type("north pier", " cafe", 40);
  await delay(3500);
  online();
  await agree(
    "Nest.md",
    (text) => text === "Meet Ann early at the north pier cafe tomorrow\n",
  );
  await clean();

  // Other programs changed a closed note on both. No device kept the synced
  // text, so this may become two notes. Nothing may be lost.
  await make("Closed.md", "one\n\ntwo\n\nthree\n");
  await settled();
  await offline();
  await phone.swap("Closed.md", "one", "one phone");
  await mac.swap("Closed.md", "three", "three mac");
  await delay(1000);
  online();
  await until(
    "both changes to a closed note are kept",
    () =>
      [mac, phone].every((device) => {
        const text = device
          .list()
          .filter((path) => path.startsWith("Closed"))
          .map((path) => device.get(path))
          .join();
        return text.includes("one phone") && text.includes("three mac");
      }),
    40000,
  );
  await settled();

  // The same words on both: both versions stay.
  await offline();
  await phone.swap("List.md", "call Ann", "call Bob");
  await mac.swap("List.md", "call Ann", "call Eve");
  await delay(3000);
  online();
  await until(
    "both versions kept",
    () =>
      [mac, phone].every((device) => {
        const copy = copies().find((path) => path.startsWith("List"));
        return (
          device.get("List.md").includes("call Eve") &&
          device.get(copy ?? "")?.includes("call Bob")
        );
      }),
    40000,
  );
  await settled();
  lean();
  for (const device of [mac, phone]) assert.equal(device.kept(), 0);
});
