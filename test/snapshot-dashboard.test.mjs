import { defer } from "./cleanup.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startPairedServer } from "../server/paired-host.mjs";
import { backupPaired } from "../server/paired-backup.mjs";
import { prepareVault } from "../shared/snapshot-setup.mjs";
import {
  openDevices,
  deviceLink,
  receiveDevice,
} from "../shared/snapshot-pair.mjs";
import { totpCode } from "../server/core/factors.mjs";
import { recoveryKey, socketUrl } from "../shared/pairing.mjs";
import { recover } from "../shared/join.mjs";
import { connectPaired } from "../shared/current-socket.mjs";
import { id } from "../shared/wire.mjs";
import { download } from "../shared/current-pages.mjs";
import { prepareBatch, signSuccessor } from "../shared/current-client.mjs";
import { commitment } from "../shared/current-wire.mjs";
import { fresh, temp, post } from "./dashboard-fixture.mjs";
test("clean install requires opt-in and an empty directory, a valid code and a signed owner", async (t) => {
  const dir = temp(t);
  await assert.rejects(startPairedServer({ dir }));
  const host = await startPairedServer({ dir, setup: true });
  defer(t, () => host.close());
  const url = "http://127.0.0.1:" + host.port;
  assert.match(await (await fetch(url + "/")).text(), /first device/);
  const code = readFileSync(join(dir, "setup-code.txt"), "utf8");
  const plan = prepareVault(url, code, "Test", "Mac");
  await assert.rejects(
    plan.create((o, p, q) => post(o, p, { ...q, code: "" })),
  );
  await assert.rejects(
    plan.create((o, p, q) =>
      post(o, p, { ...q, plan: { ...q.plan, token: id() } }),
    ),
  );
  assert(!existsSync(join(dir, "vault.sqlite")));
  const results = await Promise.allSettled([
    plan.create(post),
    plan.create(post),
  ]);
  assert.equal(results.filter((x) => x.status === "fulfilled").length, 1);
  assert(!existsSync(join(dir, "setup-code.txt")));
  await assert.rejects(plan.create(post));
  const other = temp(t);
  writeFileSync(join(other, "personal.md"), "keep");
  await assert.rejects(startPairedServer({ dir: other, setup: true }));
  assert(!existsSync(join(other, "setup-code.txt")));
});
test("dashboard is private, single use and bound to the owner origin", async (t) => {
  const { origin, browser, api, setup, c } = await fresh(t);
  const page = await fetch(origin + "/dashboard");
  assert.equal(page.status, 200);
  assert.match(
    page.headers.get("content-security-policy"),
    /frame-ancestors 'none'/,
  );
  const html = await page.text();
  assert(!html.includes(c.device) && !html.includes("Test owner"));
  assert.equal((await api("status")).status, 403);
  const { link } = await browser();
  assert.equal(
    (await api("open", { link }, "", { origin: "https://example.com" })).status,
    403,
  );
  assert.equal(
    (await api("open", { link }, "", { "X-Cobalt-Sync": "0" })).status,
    403,
  );
  const session = await api("open", { link });
  assert.equal(session.devices[0].self, true);
  assert(!JSON.stringify(session).includes(setup.kit.ownerRoot));
  assert.equal((await api("open", { link })).status, 403);
  assert.equal(
    (await api("remove", { device: c.device }, session.session)).status,
    403,
  );
  assert.equal((await api("logout", {}, session.session)).done, true);
  assert.equal((await api("status", {}, session.session)).status, 403);
});
test("removal drops online writers and pending approvals, survives backups and retains signed notes", async (t) => {
  const { origin, browser, api, dir, c, ch } = await fresh(t);
  const issue = await ch.create();
  const receive = receiveDevice(
    deviceLink(issue.link),
    (path, q) => post(origin, path, q),
    "Phone",
  );
  const { waiting } = await receive();
  await issue.poll();
  await issue.approve(waiting);
  const { config } = await receive();
  const d = {
    ...config,
    activation: config.recovered,
    keys: config.recovered.keys,
  };
  const phone = await openDevices(d);
  defer(t, () => phone.close());
  const stale = await browser(phone);
  const open = () => api("open", {});
  assert.equal((await open()).status, 403);
  const signed = await api("open", await browser());
  const { secret } = await api("totp-start", {}, signed.session);
  const step = Math.floor(Date.now() / 30000);
  const code = totpCode(secret, step - 1);
  const old = await phone.create();
  const scan = receiveDevice(
    deviceLink(old.link),
    (path, q) => post(origin, path, q),
    "Unused",
  );
  await scan();
  assert((await api("totp-confirm", { code }, signed.session)).done);
  await assert.rejects(scan());
  assert.equal((await api("status", {}, signed.session)).status, 403);
  assert.equal((await api("open", stale)).status, 403);
  const sign = await api("open", await browser());
  assert.equal(sign.verify, "dashboard");
  assert(!sign.devices);
  assert.equal((await api("verify", { code }, sign.session)).status, 403);
  const authed = await api(
    "verify",
    { code: totpCode(secret, step) },
    sign.session,
  );
  assert.equal(authed.devices.length, 2);
  const socket = await connectPaired(
    d,
    () => {},
    () => {},
  );
  const first = await socket.snapshot(id());
  const view = await download(d, "paired", first, socket.read);
  await socket.release(first.snapshot.lease);
  const write = prepareBatch(d, 1, view, [
    { slot: id(), value: { path: "saved.md", text: "survives" } },
  ]);
  write.head = signSuccessor(d, view, commitment(first.snapshot), write.packet);
  assert.equal(await socket.publish(write), 1);
  const pending = await browser(phone);
  assert.equal(
    (await api("remove", { device: c.device }, sign.session)).status,
    403,
  );
  assert((await api("remove", { device: d.device }, sign.session)).done);
  assert.equal((await api("open", pending)).status, 403);
  await assert.rejects(socket.snapshot(id()));
  await assert.rejects(openDevices(d));
  assert.equal((await ch.list()).members.length, 1);
  const unauth = await openDevices(c);
  await assert.rejects(unauth.create());
  unauth.close();
  const kit = await browser(ch, "kit");
  const check = await api("open", kit);
  assert.equal(check.verify, "kit");
  assert.equal(await ch.authorized(kit.wait), false);
  assert.equal(
    (await api("verify", { code: totpCode(secret, step + 1) }, check.session))
      .approved,
    true,
  );
  assert.equal(await ch.authorized(kit.wait), true);
  let refused;
  await assert.rejects(
    recover({
      server: origin,
      key: recoveryKey(c.ownerRoot),
      name: "Returned",
      http: async (path, q) => {
        const r = await post(origin, path, { ...q, origin });
        if (path === "/v1/recover") refused = r;
        return r;
      },
    }),
  );
  assert.equal(refused.status, 202);
  const copy = join(dir, "backup");
  assert.equal(backupPaired(dir, copy).files, 1);
  const host = await startPairedServer({ dir: copy });
  defer(t, () => host.close());
  const server = "http://127.0.0.1:" + host.port;
  const reload = (dev) => ({ ...dev, server, relay: socketUrl(server) });
  await assert.rejects(openDevices(reload(d)));
  const active = await connectPaired(
    reload(c),
    () => {},
    () => {},
  );
  const head = await active.snapshot(id());
  assert.equal(
    [
      ...(
        await download(reload(c), "paired", head, active.read)
      ).files.values(),
    ][0].text,
    "survives",
  );
  active.close();
  const control = await openDevices(reload(c));
  assert.equal((await control.authorize("kit")).approved, false);
  control.close();
});
