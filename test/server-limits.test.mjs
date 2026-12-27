// What the server does when something is wrong, too large or too slow.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { WebSocket as Client } from "ws";
import { defer } from "./cleanup.mjs";
import { fresh, post, temp } from "./dashboard-fixture.mjs";
import { invite } from "./plugin-device.mjs";
import { startPairedServer } from "../server/paired-host.mjs";
import { dashboardAccess } from "../server/snapshot-access.mjs";
import { totpCode } from "../server/core/factors.mjs";
import { classify, mountOf, parseMounts } from "../server/filesystem.mjs";
import {
  connectPaired,
  requestChannel,
  RemovedDevice,
  slowest,
} from "../shared/current-socket.mjs";
import { openDownload } from "../shared/current-pages.mjs";
import { recover } from "../shared/join.mjs";
import { recoveryKey } from "../shared/pairing.mjs";
import { openDevices } from "../shared/snapshot-pair.mjs";
import { id } from "../shared/wire.mjs";
import { generateKeyPair } from "../shared/crypto.mjs";
import { clients } from "./fixtures.mjs";

const nothing = () => {};

test("more than 32 devices can be added and every one of them connects", async (t) => {
  const s = await fresh(t);
  let last;
  for (let n = 0; n < 36; n++) {
    // Each opened dialog has its own channel.
    const ch = await openDevices(s.c);
    last = await invite({ ...s, ch }, "Device " + n);
    ch.close();
  }
  for (const c of [
    s.c,
    { ...last, activation: last.recovered, keys: last.recovered.keys },
  ]) {
    const link = await connectPaired(c, nothing, nothing);
    const first = await link.snapshot(id());
    await openDownload(c)(first, link.read);
    link.close();
  }
});

test("before signing in, a client cannot make the server hold a large message", async (t) => {
  const s = await fresh(t);
  const socket = new Client(s.origin.replace("http", "ws") + "/v1/current");
  const closed = new Promise((r) => socket.on("close", r));
  socket.on("error", nothing);
  await new Promise((r) => socket.on("message", r));
  const before = process.memoryUsage().arrayBuffers;
  // One unfinished message, so that nothing but its size gives it away.
  for (let n = 0; n < 200 && socket.readyState === 1; n++) {
    socket.send(Buffer.alloc(16384), { fin: false });
    await delay(2);
  }
  await closed;
  // A key that is not on the list does not get in, even with a valid signature.
  const { privateKey } = generateKeyPair();
  await assert.rejects(connectPaired({ ...s.c, privateKey }, nothing, nothing));
  assert(process.memoryUsage().arrayBuffers - before < 4 * 1024 * 1024);
  // A normal device still gets in.
  (await connectPaired(s.c, nothing, nothing)).close();
});

// A socket under the test's control, already signed in.
async function channel(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const c = clients(1).devices[0];
  const socket = {
    sent: [],
    send(x) {
      this.sent.push(x);
    },
    close() {
      this.closed = true;
    },
  };
  const say = (x) =>
    socket.onmessage({ data: typeof x === "string" ? x : JSON.stringify(x) });
  const opening = requestChannel(socket, c, nothing, nothing);
  say({ nonce: id() });
  await Promise.resolve();
  while (!socket.sent.length) await Promise.resolve();
  say({ ready: true });
  return { socket, say, link: await opening };
}
test("a large file on a slow connection has time to arrive, a dead one is given up", async (t) => {
  const { socket, say, link } = await channel(t);
  const size = 64 * 1024 * 1024;
  const slow = link.request({ items: [], sized: true }, 5 * 60000);
  say({ size });
  t.mock.timers.tick((size / slowest) * 1000);
  assert(!socket.closed);
  socket.onmessage({ data: new Uint8Array([1, 2]).buffer });
  assert.deepEqual([...(await slow)], [1, 2]);
  const dead = link.request({ items: [] });
  t.mock.timers.tick(31000);
  await assert.rejects(dead, /closed/);
});
test("a removed device is told apart from a lost connection", async (t) => {
  const { socket, link } = await channel(t);
  const asked = link.request({ challenge: id() });
  socket.onclose({ code: 4003 });
  await assert.rejects(asked, RemovedDevice);
});

test("wrong recovery codes wait longer each time and never lock the owner out", async () => {
  let time = 1_700_000_000_000;
  let policy = { version: 1, removed: [], passkeys: [], totp: null };
  const db = {
    securityState: () => policy,
    saveSecurity: (p) => (policy = p),
    overview: () => ({}),
  };
  const device = id(),
    origin = "https://vault.example.test";
  const access = dashboardAccess(
    db,
    () => [{ device, role: "owner", name: "a", label: "b" }],
    nothing,
    () => 0,
    () => time,
  );
  const ask = (action, q) => access.dashboard(origin, { action, ...q });
  const first = await ask("open", {
    link: access.issue(device, "dashboard", origin).link,
  });
  const { secret } = await ask("totp-start", { session: first.session });
  const code = (shift = 0) =>
    totpCode(secret, Math.floor(Date.now() / 30000) + shift);
  await ask("totp-confirm", { session: first.session, code: code(-1) });
  const recover = async () =>
    (
      await ask("open", {
        link: access.issue(device, "recover", origin, "key").link,
      })
    ).session;
  let session = await recover();
  for (let n = 0; n < 5; n++)
    await assert.rejects(
      ask("verify", { session, code: "000000" }),
      /Check the code/,
    );
  await assert.rejects(
    ask("verify", { session, code: code() }),
    /Too many wrong codes/,
  );
  // The owner is not affected.
  const mine = await ask("open", {
    link: access.issue(device, "dashboard", origin).link,
  });
  assert(
    (await ask("verify", { session: mine.session, code: code() })).devices,
  );
  // Each further wrong code doubles the wait.
  time += 61_000;
  session = await recover();
  await assert.rejects(
    ask("verify", { session, code: "000000" }),
    /Check the code/,
  );
  time += 61_000;
  session = await recover();
  await assert.rejects(
    ask("verify", { session, code: "000000" }),
    /Too many wrong codes/,
  );
  time += 61_000;
  session = await recover();
  assert((await ask("verify", { session, code: code(1) })).approved);
});

test("sign-in methods can be cleared on the server, removed devices stay removed", async (t) => {
  const s = await fresh(t);
  const phone = await invite(s);
  const first = await s.api("open", await s.browser());
  const { secret } = await s.api("totp-start", {}, first.session);
  const step = Math.floor(Date.now() / 30000);
  await s.api(
    "totp-confirm",
    { code: totpCode(secret, step - 1) },
    first.session,
  );
  const { session } = await s.api("open", await s.browser());
  await s.api("verify", { code: totpCode(secret, step) }, session);
  assert((await s.api("remove", { device: phone.device }, session)).done);
  const port = Number(new URL(s.origin).port);
  let host = s.host;
  const reset = async (...options) => {
    execFileSync(process.execPath, ["server/reset-sign-in.mjs", ...options], {
      env: { ...process.env, DATA_DIR: s.dir },
      stdio: "ignore",
    });
    await host.close();
    host.close = async () => {};
    host = await startPairedServer({ dir: s.dir, port });
    const started = host;
    defer(t, () => started.close());
  };
  const refuse = async () => {
    const removed = {
      ...phone,
      activation: phone.recovered,
      keys: phone.recovered.keys,
    };
    // Right after a restart a connection can fail to open. Try again then.
    for (let tries = 0; ; tries++) {
      const result = await connectPaired(removed, nothing, nothing).catch(
        (error) => error,
      );
      assert(result instanceof Error, "A removed device connected");
      if (result instanceof RemovedDevice) return;
      assert(tries < 3, result.message);
    }
  };
  let answer;
  const useKit = () =>
    recover({
      server: s.origin,
      key: recoveryKey(s.c.ownerRoot),
      name: "Returned",
      http: async (path, q) =>
        (answer = await post(s.origin, path, { ...q, origin: s.origin })),
    });
  await reset();
  await refuse();
  // The removed device knows the recovery key. Without a second factor it
  // could come back with it.
  await assert.rejects(useKit());
  assert.equal(answer.status, 403);
  assert.match(answer.json.error, /Add a sign-in method/);
  // An owner without any device left opens it on the server, for one use.
  await reset("--allow-kit");
  await refuse();
  await useKit();
  await assert.rejects(useKit());
  assert.equal(answer.status, 403);
  const ch = await openDevices(s.c);
  defer(t, () => ch.close());
  const open = await s.api("open", await s.browser(ch));
  assert(open.devices && !open.totp);
});

test("setup continues after a crash and names a file that is in the way", async (t) => {
  const dir = temp(t);
  const left = join(dir, "creating-" + id() + ".sqlite");
  writeFileSync(left, "unfinished");
  mkdirSync(join(dir, "lost+found"));
  const host = await startPairedServer({ dir, setup: true });
  await host.close();
  assert(!existsSync(left));
  if (process.platform !== "win32")
    assert.equal(statSync(join(dir, "setup-code.txt")).mode & 0o777, 0o600);
  writeFileSync(join(dir, "photo.jpg"), "x");
  await assert.rejects(startPairedServer({ dir, setup: true }), /photo\.jpg/);
});

test("network filesystems are refused for the database, union mounts warned", () => {
  const mounts = parseMounts(
    [
      "22 1 0:21 / / rw - overlay overlay rw",
      "40 22 0:40 / /data rw - nfs4 nas:/cobalt-sync rw",
      "41 22 0:41 / /mnt/user rw - fuse.shfs shfs rw",
      "42 22 8:1 / /mnt/cache rw - btrfs /dev/sdb1 rw",
      "43 22 0:43 / /mnt/with\\040space rw - cifs //nas/x rw",
    ].join("\n"),
  );
  const at = (p) => classify(mountOf(p, mounts).type).level;
  assert.equal(at("/data"), "refuse");
  assert.equal(at("/data/sub"), "refuse");
  assert.equal(at("/database"), "ok");
  assert.equal(at("/mnt/user/appdata/cobalt-sync"), "warn");
  assert.equal(at("/mnt/cache/appdata/cobalt-sync"), "ok");
  assert.equal(at("/mnt/with space/x"), "refuse");
});
