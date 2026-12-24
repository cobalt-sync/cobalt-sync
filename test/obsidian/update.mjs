// The Mac is updated, the phone still has an older build (OLD in run.sh).
import { setTimeout as delay } from "node:timers/promises";
import { scenario, say, until } from "./pair.mjs";

await scenario(
  async ({ mac, phone, settled, clean, make }) => {
    const version = (device) =>
      device.page.evaluate(() => app.plugins.manifests["cobalt-sync"].version);
    say("phone", await version(phone), "Mac", await version(mac));
    await make("From Mac.md", "one\n\ntwo\n");
    await phone.create("From phone.md", "one\n\ntwo\n");
    await until("old phone to new Mac", () => mac.get("From phone.md"));
    await mac.swap("From phone.md", "one", "one mac");
    await until("and back", () =>
      phone.get("From phone.md").includes("one mac"),
    );
    await phone.swap("From phone.md", "two", "two phone");
    await delay(2000);
    await settled("both builds agree");
    await phone.close();
    phone.install("dist");
    await phone.open();
    await clean("the phone is updated");
    await phone.swap("From Mac.md", "two", "two phone");
    await until("and still syncs", () =>
      mac.get("From Mac.md").includes("two phone"),
    );
    await clean();
  },
  { builds: ["dist", "/old"] },
);
