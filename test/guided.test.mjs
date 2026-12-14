import test from "node:test";
import assert from "node:assert/strict";
import { totpCode } from "../server/core/factors.mjs";
import { config } from "../server/config.mjs";
import { fixture, env } from "./setup-proxy.mjs";
import { join, recover } from "../shared/join.mjs";
import { recoveryKey, setupLink, serverAddress } from "../shared/pairing.mjs";

test("Tailscale setup requires explicit identity, proxy and HTTPS configuration", () => {
  assert.equal(config(env).setupLog, false);
  assert.equal(config({ TRUST_PROXY: "1" }).tailscaleSetup, undefined);
  for (const bad of [
    { TRUST_PROXY: "0" },
    { PUBLIC_URL: "http://localhost" },
    { TAILSCALE_SETUP_OWNER_SHA256: "" },
    { TAILSCALE_SETUP_OWNER_SHA256: "login" },
    { TAILSCALE_SETUP_PROXY_IP: "*" },
  ])
    assert.throws(() => config({ ...env, ...bad }), /Tailscale setup/);
});
test("first setup checks the transport peer even if forwarded addresses match", async (t) => {
  const { send } = await fixture(t, "127.0.0.2");
  assert.equal(
    (
      await send(
        "/v1/setup/options",
        { enroll: true },
        { "x-forwarded-for": "127.0.0.2" },
      )
    ).status,
    403,
  );
});
test("owner setup rejects untrusted requests and pre-upgrade codes", async (t) => {
  const { send, legacy } = await fixture(t);
  const welcome = await send("/");
  assert.match(welcome.text, /Set up Cobalt Sync/);
  assert.doesNotMatch(welcome.text, /server log|obsidian:\/\//);
  for (const headers of [
    { "tailscale-user-login": "" },
    { "tailscale-user-login": "other@example.test" },
    { "tailscale-user-login": "other,owner@example.test" },
    { host: "other.example.test" },
    { "x-forwarded-proto": "http" },
  ]) {
    assert.equal((await send("/", undefined, headers)).status, 403);
    assert.equal((await send("/v1/claim", {}, headers)).status, 403);
    assert.equal((await send("/v1/setup/finish", {}, headers)).status, 403);
  }
  const options = (headers) =>
    send("/v1/setup/options", { enroll: true }, headers);
  for (const headers of [
    { origin: "https://other.example.test" },
    { "x-cobalt-sync": "" },
  ])
    assert.equal((await options(headers)).status, 403);
  const { json } = await options();
  assert.equal(json.rp.id, "setup.example.test");
  assert.equal(json.authenticatorSelection.userVerification, "required");
  assert.equal(
    (await send("/v1/setup/finish", { enroll: true, response: {} })).status,
    400,
  );
  assert.equal((await send("/setup", { code: legacy.code })).status, 403);
  await assert.rejects(
    join(setupLink(env.PUBLIC_URL, legacy.code), {
      name: "Test",
      label: "Desktop",
      http: send,
    }),
    /new link/,
  );
  assert.equal((await send("/v1/admin")).status, 403);
});

test("authenticator enrollment requires the pinned owner and same-origin approval", async (t) => {
  const { send } = await fixture(t);
  for (const headers of [
    { "tailscale-user-login": "other@example.test" },
    { origin: "https://other.example.test" },
    { "x-cobalt-sync": "" },
  ]) {
    assert.equal(
      (await send("/v1/setup/totp/start", { enroll: true }, headers)).status,
      403,
    );
  }
});

async function setupAuthenticator(send) {
  const {
    json: { secret },
  } = await send("/v1/setup/totp/start", { enroll: true });
  const step = Math.floor(Date.now() / 30000);
  const code = (offset) => totpCode(secret, step + offset);
  const finish = (enroll, code) => send("/v1/setup/finish", { enroll, code });
  const prior = await finish(true, code(-1));
  assert.equal(prior.status, 200);
  return { code, finish, prior };
}

test("a trusted device opens the dashboard and the recovery key restores without a passkey", async (t) => {
  const { send, loginLink, restart } = await fixture(t);
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  assert.equal((await send("/v1/setup/without-passkey", {})).status, 403);
  const { code, finish, prior } = await setupAuthenticator(send);
  assert.equal((await finish(false, code(-1))).status, 403);
  const fresh = await finish(false, code(0));
  assert.equal(fresh.status, 200);
  assert.equal(fresh.headers["set-cookie"], undefined);
  assert.equal((await send("/v1/admin")).status, 403);
  const claim = (link, http = send) =>
    join(link, { name: "Alex", label: "Laptop", http });
  await assert.rejects(claim(prior.json.link), /new link/);
  await assert.rejects(
    claim(fresh.json.link, (p, b) =>
      send(p, b, { "tailscale-user-login": "other@example.test" }),
    ),
    /Tailscale/,
  );
  const owner = await claim(fresh.json.link);
  await restart();
  assert.equal((await finish(false, code(1))).status, 409);
  assert.equal((await send("/v1/admin")).status, 401);
  assert.deepEqual((await send("/v1/auth")).json, {
    claimed: true,
    passkeys: false,
    totp: true,
  });
  const restored = await recover({
    server: env.PUBLIC_URL,
    key: recoveryKey(owner.ownerRoot),
    name: "Alex",
    label: "Phone",
    http: send,
  });
  assert.ok(
    restored.secret === owner.secret && restored.device !== owner.device,
  );
  for (const device of [owner.device, restored.device]) {
    const token = await loginLink(device);
    assert.equal((await send("/v1/session", { token })).status, 401);
    if (device === restored.device) now += 30_000;
    const session = await send("/v1/session", {
      token,
      code: code(device === restored.device ? 2 : 1),
    });
    assert.equal(session.status, 200);
    const cookie = session.headers["set-cookie"][0].split(";")[0];
    assert.equal(
      (await send("/v1/admin", undefined, { cookie })).json.owner,
      true,
    );
    assert.equal((await send("/v1/session", { token })).status, 403);
    assert.equal(
      (await send("/v1/admin/remove", { device: restored.device }, { cookie }))
        .status,
      403,
    );
  }
});

test("manual server entry accepts a hostname or dashboard, never a secret, invalid link or arbitrary URL", () => {
  for (const entry of [
    "notes.example.com:8788",
    "https://Notes.Example.com:8788/dashboard/",
    " https://notes.example.com:8788/ ",
  ])
    assert.equal(serverAddress(entry), "https://notes.example.com:8788");
  assert.equal(serverAddress("http://localhost:8787"), "http://localhost:8787");
  for (const entry of [
    "",
    "not a server",
    "user:secret@notes.example.com",
    "http://public.example.com",
    "https://bad.test/path",
    "https://notes.example.com/dashboard#token",
    "notes.example.com?token=abc",
    "javascript:alert(1)",
    "obsidian://cobalt-sync?setup=oops",
    "https://a.test:65536",
  ])
    assert.equal(serverAddress(entry), "");
});

test("requesting an introduction is scoped to this origin and a fresh passkey proof", async (t) => {
  const { send } = await fixture(t);
  const { prior: setup } = await setupAuthenticator(send);
  await join(setup.json.link, { name: "Alex", label: "Mac", http: send });
  const verify = (headers, extra = {}) =>
    send("/v1/auth/passkey/verify", { purpose: "connect", ...extra }, headers);
  assert.equal(
    (await verify({ origin: "https://other.example.test" })).status,
    403,
  );
  assert.equal((await verify({ "x-cobalt-sync": "" })).status, 403);
  assert.equal((await verify({}, { invite: "other" })).status, 400);
  assert.equal((await send("/v1/admin")).status, 401);
});
