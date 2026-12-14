import test from "node:test";
import assert from "node:assert/strict";
import { config } from "../server/config.mjs";
import { fixture, env } from "./setup-proxy.mjs";
import { join } from "../shared/join.mjs";
import { setupLink } from "../shared/pairing.mjs";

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
