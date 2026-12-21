// Run the released plugin unmodified on three generated desktop profiles.
// The generated vault IDs and beta server are private to this run.
import assert from "node:assert/strict";
import {
  copyFileSync,
  readFileSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { setup, note } from "../scripts/fixtures.mjs";
import { launch } from "../scripts/desktop.mjs";
import { startSyncServer } from "../server/sync-server.mjs";
import { randomBytes } from "../shared/crypto.mjs";
import {
  recoveryAuth,
  recoveryHash,
  signMember,
  vaultSecret,
} from "../shared/pairing.mjs";
import { fixture } from "./bench/current-fixture.mjs";

const build = process.env.COBALT_BRAT_BUILD;
assert(build, "Set COBALT_BRAT_BUILD to the verified release folder");
const manifest = JSON.parse(readFileSync(join(build, "manifest.json")));
assert.equal(manifest.id, "cobalt-sync");
const lab = setup(3),
  instances = [];
let server = await startSyncServer({ dir: lab.serverDir });
const clients = lab.prepare(server.port);
const root = randomBytes(32).toString("base64");
const report = { version: manifest.version, profiles: 3, checks: [] };
const status = () =>
  Promise.all(
    instances.map(({ page }) =>
      page.evaluate(() => {
        const t = app.plugins.plugins["cobalt-sync"];
        return {
          label: t?.label,
          files: t?.files?.disk?.size,
          peers: t?.upgrade?.peerStatus,
          local: t?.upgrade?.message,
          feed: t?.files?.history?.count,
          active: t?.members?.length,
          version: t?.manifest.version,
        };
      }),
    ),
  );
async function wait(what, condition) {
  const end = Date.now() + 45000;
  let rows;
  do {
    rows = await status();
    if (rows.every(condition)) {
      console.log("PASS", what);
      report.checks.push(what);
      return rows;
    }
    await delay(250);
  } while (Date.now() < end);
  throw Error(what + " failed " + JSON.stringify(rows));
}
async function buttonOn(page) {
  for (let retry = 0; retry < 100; retry++) {
    for (const win of page.context().pages()) {
      const button = win.getByRole("button", {
        name: "Check files",
        exact: true,
      });
      if (await button.isVisible().catch(() => false)) return win;
    }
    await delay(100);
  }
  throw Error("Check files button missing");
}
async function check() {
  const settings = await Promise.all(
    instances.map(async ({ page }) => {
      await page.evaluate(() => {
        const t = app.plugins.plugins["cobalt-sync"];
        t.setSharing(false);
        t.openSettings();
      });
      const win = await buttonOn(page);
      await win
        .getByRole("button", { name: "Check files", exact: true })
        .click();
      return win;
    }),
  );
  const rows = await wait(
    "Three checked devices match through encrypted presence",
    (r) => r.peers === "3 of 3 devices matched.",
  );
  const code = rows[0].local.split("Checkpoint ")[1];
  assert(code);
  for (const row of rows) assert.equal(row.local.split("Checkpoint ")[1], code);
  for (const [index, { page }] of instances.entries()) {
    await settings[index]
      .getByText("3 of 3 devices matched.", { exact: false })
      .waitFor({ state: "visible" });
    await page.evaluate(() => app.setting.close());
  }
  return code;
}
try {
  const configs = [];
  for (const [index, client] of clients.entries()) {
    const { device, space, privateKey, people, keys } = JSON.parse(
      readFileSync(client.config),
    );
    const secret = vaultSecret(space, root);
    const member = signMember(space, secret, {
      device,
      key: keys[device],
      ...people[device],
      label: ["Desktop", "Tablet", "Phone"][index],
      role: "owner",
    });
    const auth = recoveryAuth(space, root);
    if (!index) {
      const { code } = await server.vault.newSetupCode();
      await server.vault.claim({
        space,
        member,
        code,
        recovery: recoveryHash(auth),
      });
      writeFileSync(join(client.root, "Media/Photo.png"), fixture(18, 2).bytes);
    } else {
      await server.vault.recover({ auth, member });
      unlinkSync(join(client.root, note));
    }
    const plugin = join(client.root, ".obsidian/plugins/cobalt-sync");
    for (const name of ["main.js", "manifest.json", "styles.css"])
      copyFileSync(join(build, name), join(plugin, name));
    configs.push({
      device,
      space,
      secret,
      ownerRoot: root,
      privateKey,
      people,
      keys,
      server: "http://127.0.0.1:" + server.port,
      relay: "ws://127.0.0.1:" + server.port + "/v1",
      epoch: 0,
    });
  }
  const paired = process.argv.includes("--paired");
  const rehearsal = paired || process.argv.includes("--rehearse");
  if (rehearsal) {
    const port = server.port;
    await server.close();
    server = await startSyncServer({
      dir: lab.serverDir,
      port,
      rehearsal: { dir: lab.serverDir, owner: configs[0].device },
    });
  }
  for (const [index, client] of clients.entries()) {
    const instance = await launch(client, true, { emptyVault: true });
    instances.push(instance);
    await instance.page.evaluate(async (cfg) => {
      const suffix = app.appId.toLowerCase().replace(/[^a-z0-9]/g, "");
      const key = "cobalt-sync-device-" + suffix;
      if (app.secretStorage.getSecret(key))
        throw Error("Expected a new profile");
      app.secretStorage.setSecret(key, JSON.stringify(cfg));
    }, configs[index]);
    await instance.app.close();
    instances.pop();
    instances.push(
      await launch(client, true, {
        emptyVault: true,
        ...(index === 2 ? { phone: { width: 393, height: 852 } } : {}),
      }),
    );
    await wait(
      "Profile " + (index + 1) + " has the note, image and signed roster",
      (r) =>
        r.label === "Up to date" &&
        r.files === 2 &&
        r.active === 3 &&
        r.version === manifest.version,
    );
  }
  const before = await status();
  const first = await check();
  assert.deepEqual(
    (await status()).map((x) => x.feed),
    before.map((x) => x.feed),
  );
  await instances[1].page.evaluate(
    async (path) =>
      app.vault.modify(app.vault.getFileByPath(path), "A second revision"),
    note,
  );
  await wait(
    "An edit clears all three results and syncs",
    (r) => r.label === "Up to date" && !r.peers && r.feed > before[0].feed,
  );
  const second = await check();
  assert.notEqual(first, second);
  for (const client of clients)
    assert.equal(
      readFileSync(join(client.root, note), "utf8"),
      "A second revision",
    );
  report.checks.push("A new revision produces a different shared checkpoint");
  if (rehearsal) {
    const heads = (await status()).map((x) => x.feed);
    for (const { page } of instances) {
      await page.evaluate(() =>
        app.plugins.plugins["cobalt-sync"].openSettings(),
      );
      const win = await buttonOn(page);
      await win
        .getByRole("button", { name: "Run rehearsal", exact: true })
        .click();
    }
    const rows = await wait(
      "All devices verified the signed server copy",
      (r) =>
        r.local?.startsWith("Every device verified") &&
        r.label === "Up to date",
    );
    assert.deepEqual(
      rows.map((x) => x.feed),
      heads,
    );
    {
      await instances[0].page.evaluate(
        async (path) =>
          app.vault.modify(app.vault.getFileByPath(path), "After rehearsal"),
        note,
      );
      await wait(
        "An edit still reaches every beta client after rehearsal",
        (r) => r.feed > heads[0] && r.label === "Up to date",
      );
      for (const client of clients)
        assert.equal(
          readFileSync(join(client.root, note), "utf8"),
          "After rehearsal",
        );
    }
  }
  if (paired) {
    const { exercisePaired } = await import("./paired-obsidian.mjs");
    const { port } = server;
    while (instances.length) await instances.pop().app.close();
    await server.close();
    server = undefined;
    await exercisePaired(lab, clients, configs, port, report);
  }
  if (process.argv.includes("--out"))
    writeFileSync(
      process.argv[process.argv.indexOf("--out") + 1],
      JSON.stringify(report, null, 2) + "\n",
    );
} finally {
  for (const { app } of instances) await app.close();
  await server?.close();
  rmSync(lab.dir, { recursive: true, force: true });
}
