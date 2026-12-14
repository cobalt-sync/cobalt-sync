import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join as path } from "node:path";
import WebSocket from "ws";
import { startSyncServer } from "../server/sync-server.mjs";
import { join, invite, preview, applyMembers } from "../shared/join.mjs";
import {
  parseLink,
  setupLink,
  newSetupCode,
  normalCode,
  signMember,
  memberTrusted,
  serverAllowed,
} from "../shared/pairing.mjs";
import {
  newRequest,
  acceptOffer,
  approveScan,
  matchCode,
} from "../shared/scan.mjs";
import { generateKeyPair, sha256Hex } from "../shared/crypto.mjs";
import { id, proof, signature } from "../shared/wire.mjs";
import { createRotation, advanceEpoch } from "../shared/rotation.mjs";
import { seal, open } from "../shared/box.mjs";

const quiet = { info() {}, error() {}, warn() {} };
async function server(t) {
  const dir = mkdtempSync(path(tmpdir(), "cobalt-sync-pair-"));
  const r = await startSyncServer({ dir, log: quiet });
  const base = "http://127.0.0.1:" + r.port;
  t.after(async () => {
    await (s.restarted ?? r).close();
    rmSync(dir, { recursive: true, force: true });
  });
  const http = async (route, body, headers = {}) => {
    const res = await fetch(base + route, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });
    return {
      status: res.status,
      json: await res.json().catch(() => null),
      res,
    };
  };
  const s = { r, base, http, dir };
  return s;
}
/** A signed-in device connection that records what the server sends. */
async function connect(base, c) {
  const ws = new WebSocket(base.replace("http", "ws") + "/v1");
  const seen = [];
  let ref = 0;
  const waiters = [];
  ws.on("message", (raw) => {
    const m = JSON.parse(raw.toString());
    if (m.type === "challenge")
      return ws.send(
        JSON.stringify({
          type: "login",
          space: c.space,
          device: c.device,
          sig: signature(c.privateKey, proof(c.space, m.nonce, c.device)),
        }),
      );
    seen.push(m);
    for (const w of [...waiters])
      if (w.test(m)) waiters.splice(waiters.indexOf(w), 1) && w.resolve(m);
  });
  const closed = new Promise((resolve) =>
    ws.on("close", (code) => resolve(code)),
  );
  const next = (test) =>
    new Promise((resolve) => {
      const found = seen.find(test);
      if (found) return resolve(found);
      waiters.push({ test, resolve });
    });
  await Promise.race([
    next((m) => m.type === "head"),
    closed.then((code) => {
      throw Error("Sign-in refused: " + code);
    }),
  ]);
  return {
    ws,
    seen,
    closed,
    next,
    request: (message) => {
      const r = ++ref;
      ws.send(JSON.stringify({ ...message, ref: r }));
      return next((m) => m.type === "reply" && m.ref === r);
    },
  };
}
async function setup(t) {
  const s = await server(t);
  const { code } = await s.r.vault.newSetupCode();
  const link = setupLink(s.base, code);
  const owner = await join(link, {
    name: "Maya Chen",
    label: "MacBook",
    http: s.http,
  });
  return Object.assign(s, { owner, code, link });
}

test("links: only well-formed Cobalt Sync links on safe addresses are accepted", () => {
  const code = newSetupCode();
  assert.match(code, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
  assert.equal(
    normalCode(code.toLowerCase().replaceAll("-", " ")),
    code.replaceAll("-", ""),
  );
  const link = setupLink("https://notes.example.com", code);
  assert(link.startsWith("obsidian://cobalt-sync?"));
  assert.equal(parseLink(link.replace("cobalt-sync", "tandem")), null);
  assert.equal(
    parseLink(link.replace("cobalt-sync", "cobalt-sync-invalid")),
    null,
  );
  assert.deepEqual(parseLink(link), {
    kind: "setup",
    server: "https://notes.example.com",
    code: code.replaceAll("-", ""),
  });
  assert.equal(parseLink("https://evil.example/?setup=x"), null);
  assert.equal(
    parseLink(
      setupLink("https://notes.example.com", code).replace("setup=", "setup=0"),
    ),
    null,
  );
  assert(serverAllowed("http://192.168.1.4:8787"));
  assert(!serverAllowed("http://notes.example.com"));
  assert(!serverAllowed("https://user:pw@notes.example.com"));
  assert(!serverAllowed("https://notes.example.com/path"));
});

test("setup: the first device becomes owner, once; the server never sees the vault key", async (t) => {
  const s = await setup(t);
  assert.equal(s.r.vault.space, s.owner.space);
  assert.equal(s.r.vault.member(s.owner.device).role, "owner");
  // The same code, and any other code, no longer work.
  await assert.rejects(
    join(s.link, { name: "Eve", label: "x", http: s.http }),
    /already set up/,
  );
  await assert.rejects(s.r.vault.newSetupCode(), /already set up/);
  // Nothing on the server's disk contains the vault key.
  const files = readdirSync(s.dir, { recursive: true }).map((f) =>
    path(s.dir, f),
  );
  const key = Buffer.from(s.owner.secret, "base64");
  for (const f of files) {
    try {
      const bytes = readFileSync(f);
      assert(!bytes.includes(key) && !bytes.includes(s.owner.secret), f);
    } catch (error) {
      if (error.code !== "EISDIR") throw error;
    }
  }
});

test("setup codes: wrong or expired codes are refused", async (t) => {
  const s = await server(t);
  const wrong = setupLink(s.base, newSetupCode());
  await assert.rejects(
    join(wrong, { name: "Eve", label: "x", http: s.http }),
    /wrong or has expired/,
  );
  const { code } = await s.r.vault.newSetupCode(-1);
  await assert.rejects(
    join(setupLink(s.base, code), { name: "Eve", label: "x", http: s.http }),
    /wrong or has expired/,
  );
  assert.equal(s.r.vault.claimed, false);
});

async function approveDevice(s, made, code) {
  const link = parseLink(made.link);
  const first = await preview(link, s.http, code);
  const { scan } = await s.r.vault.pairing(s.owner.device, link.id);
  assert.equal(first.waiting, matchCode(link, scan));
  const packet = approveScan(s.owner, made, scan);
  await s.r.vault.pairing(s.owner.device, link.id, packet);
  return link;
}

test("invites: a new device joins with the same vault key and its own device key", async (t) => {
  const s = await setup(t);
  const maya = await connect(s.base, s.owner);
  await withTotp(s);
  const made = invite(s.owner, { kind: "device" });
  assert.deepEqual(
    await maya.request({ type: "invite", invite: made.record }),
    {
      type: "reply",
      ref: 1,
      ok: true,
    },
  );
  const link = await approveDevice(s, made);
  const look = await preview(link, s.http);
  assert.equal(look.grant.from, "Maya Chen");
  const phone = await join(link, { label: "iPhone", http: s.http });
  assert.equal(phone.secret, s.owner.secret);
  assert.notEqual(phone.privateKey, s.owner.privateKey);
  assert.equal(phone.people[phone.device].name, "Maya Chen");
  // Every connected device learns the new member, and trusts it.
  const roster = await maya.next(
    (m) =>
      m.type === "members" && m.members.some((x) => x.device === phone.device),
  );
  const applied = applyMembers(s.owner, roster.members);
  assert.equal(applied.untrusted, 0);
  assert.equal(s.owner.keys[phone.device], phone.keys[phone.device]);
  // The invite was single use.
  await assert.rejects(
    join(made.link, { label: "Again", http: s.http }),
    /used or expired/,
  );
  // And the new device can sync.
  const p = await connect(s.base, phone);
  p.ws.send(
    JSON.stringify({
      type: "push",
      frame: seal(phone, "change", { hello: 1 }),
    }),
  );
  await p.next((m) => m.type === "receipt");
  maya.ws.close();
  p.ws.close();
});

test("invites: the link secret never reaches the server; wrong proofs learn nothing", async (t) => {
  const s = await setup(t);
  const made = invite(s.owner, { kind: "person", name: "Leo Park" });
  await s.r.vault.invite(s.owner.device, made.record);
  const secret = made.link.split("invite=")[1].split(".")[1];
  const stored =
    JSON.stringify(await s.r.vault.invites()) + JSON.stringify(made.record);
  assert(!stored.includes(decodeURIComponent(secret)));
  const r = await s.http("/v1/invite", {
    id: made.record.id,
    auth: "0".repeat(64),
  });
  assert.equal(r.status, 404);
  assert.equal(r.json.bundle, undefined);
});

test("members: the server cannot add a device that other devices trust", async (t) => {
  const s = await setup(t);
  const fake = generateKeyPair();
  const forged = signMember(
    s.owner.space,
    Buffer.alloc(32).toString("base64"),
    {
      device: id(),
      key: fake.publicKey,
      name: "Server",
      label: "Injected",
      role: "owner",
      tone: "jade",
    },
  );
  assert.equal(memberTrusted(s.owner.space, s.owner.secret, forged), false);
  const applied = applyMembers(s.owner, [...s.r.vault.roster(), forged]);
  assert.equal(applied.untrusted, 1);
  assert.equal(s.owner.keys[forged.device], undefined);
});

test("removal: a removed device is disconnected and cannot sign in again", async (t) => {
  const s = await setup(t);
  const maya = await connect(s.base, s.owner);
  const secret = await withTotp(s);
  const made = invite(s.owner, { kind: "device" });
  assert((await maya.request({ type: "invite", invite: made.record })).ok);
  const phone = await join(await approveDevice(s, made), {
    label: "iPhone",
    http: s.http,
  });
  const p = await connect(s.base, phone);
  const remove = async (device, epoch) => {
    const { token } = await maya.request({
      type: "ownerCheck",
      action: "remove",
      target: device,
      epoch,
    });
    const check = await s.http(
      "/v1/owner/verify",
      { token, code: totpCode(secret, now30() + epoch) },
      ownerHeaders,
    );
    assert.equal(check.status, 200);
    return maya.request({ type: "remove", device, verification: token });
  };
  assert((await remove(phone.device, 0)).ok);
  assert.equal(await p.closed, 4003);
  await assert.rejects(connect(s.base, phone), /Sign-in refused: 1008/);
  const rotation = createRotation(s.owner, s.r.vault.roster(), phone.device);
  assert((await maya.request({ type: "rotate", rotation })).ok);
  // The last owner cannot remove themselves by accident.
  const last = await remove(s.owner.device, 1);
  assert.equal(last.ok, false);
  assert.match(last.error, /last owner/);
  maya.ws.close();
});

test("dashboard: one-time sign-in link, HttpOnly cookie, actions need same-origin header", async (t) => {
  const s = await setup(t);
  const maya = await connect(s.base, s.owner);
  const { token } = await maya.request({ type: "dashboard" });
  const signIn = await s.http("/v1/session", { token });
  assert.equal(signIn.status, 200);
  const cookie = signIn.res.headers.get("set-cookie");
  assert.match(cookie, /HttpOnly; SameSite=Strict/);
  assert.equal(
    (await s.http("/v1/session", { token })).status,
    403,
    "link is single use",
  );
  const jar = cookie.split(";")[0];
  const admin = await fetch(s.base + "/v1/admin", {
    headers: { cookie: jar },
  }).then((r) => r.json());
  assert.equal(admin.members.length, 1);
  assert.equal(admin.owner, true);
  const noHeader = await s.http(
    "/v1/admin/revoke",
    { id: id() },
    { cookie: jar },
  );
  assert.equal(noHeader.status, 403);
  const withHeader = await s.http(
    "/v1/admin/revoke",
    { id: id() },
    { cookie: jar, "x-cobalt-sync": "1" },
  );
  assert.equal(withHeader.status, 200);
  assert.equal((await fetch(s.base + "/v1/admin")).status, 401);
  maya.ws.close();
});

test("pages: setup page shows a QR only for a valid code, with a strict CSP", async (t) => {
  const s = await server(t);
  const home = await fetch(s.base + "/");
  assert.match(
    home.headers.get("content-security-policy"),
    /script-src 'self'/,
  );
  assert.match(await home.text(), /Set up this server/);
  const bad = await fetch(s.base + "/setup", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "code=AAAA-AAAA-AAAA-AAAA",
  });
  assert.equal(bad.status, 403);
  const { code } = await s.r.vault.newSetupCode();
  const good = await fetch(s.base + "/setup", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "code=" + code,
  });
  const page = await good.text();
  assert.match(page, /<svg/);
  assert.match(page, /obsidian:\/\/cobalt-sync\?server=/);
  // Viewing the page does not use up the code.
  assert.equal(await s.r.vault.checkSetupCode(code), true);
});

test("unauthenticated attempts are rate limited", async (t) => {
  const s = await server(t);
  let limited = 0;
  for (let i = 0; i < 40; i++)
    if ((await s.http("/v1/invite", { id: id(), auth: "x" })).status === 429)
      limited++;
  assert(limited >= 5);
  assert.notEqual(
    (await s.http("/v1/session", { token: "expired" })).status,
    429,
  );
});

// ---- Sign-in security and recovery -------------------------------------------
import { totpCode, totpCheck, base32 } from "../server/core/factors.mjs";
import { recover } from "../shared/join.mjs";
import { recoveryKey, parseRecoveryKey } from "../shared/pairing.mjs";

const now30 = () => Math.floor(Date.now() / 30_000);
test("printed key checksum is stable and PQ2 logins use their own domain", () => {
  const key = Buffer.alloc(32).toString("base64");
  const kit =
    "0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0009-R20";
  assert.equal(recoveryKey(key), kit);
  assert.equal(parseRecoveryKey(kit), key);
  assert.equal(
    proof("s", "n", "d").toString(),
    '["cobalt/pq2/login","s","n","d"]',
  );
});

test("authenticator apps receive the full encoded Cobalt Sync issuer", async (t) => {
  const s = await setup(t);
  const { uri } = await s.r.vault.factors.totpStart("localhost");
  assert(!uri.includes(" "));
  assert.equal(new URL(uri).searchParams.get("issuer"), "Cobalt Sync");
});

async function withTotp(s) {
  const f = s.r.vault.factors;
  const { secret } = await f.totpStart("test");
  // Confirm with the previous step so the current one stays usable.
  await f.totpConfirm(totpCode(secret, now30() - 1));
  return secret;
}

test("authenticator codes: RFC 6238 vector, clock drift, and no reuse", () => {
  const secret = base32(Buffer.from("12345678901234567890"));
  assert.equal(secret, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  assert.equal(totpCode(secret, 1), "287082"); // T=59s
  assert.equal(totpCode(secret, 37037036), "081804"); // T=1111111109s
  const at = 1111111109 * 1000;
  assert.equal(totpCheck(secret, "081804", 0, at), 37037036);
  assert.equal(totpCheck(secret, "081804", 37037036, at), 0, "same code twice");
  assert.equal(totpCheck(secret, "000000", 0, at), 0);
  assert.equal(totpCheck(secret, "08180", 0, at), 0);
});

test("a QR code survives a fast device clock without extending the server deadline", async (t) => {
  const s = await setup(t);
  const serverTime = Date.now();
  let now = serverTime + 40_000;
  t.mock.method(Date, "now", () => now);
  const original = invite(s.owner, { kind: "device" });
  const fixed = invite(s.owner, { kind: "device", serverTime });
  const later = invite(s.owner, { kind: "device", serverTime: now + 40_000 });
  assert.equal(later.expires, now + 300_000);
  assert.equal(fixed.expires, serverTime + 300_000);
  assert.equal(parseLink(fixed.link).until, fixed.record.expires);
  now = serverTime;
  await assert.rejects(
    s.r.vault.invite(s.owner.device, original.record),
    /fresh device/,
  );
  await s.r.vault.invite(s.owner.device, fixed.record);
  const link = await approveDevice(s, fixed);
  const phone = await join(link, { label: "Phone", http: s.http });
  assert.equal(phone.secret, s.owner.secret);
  assert.notEqual(phone.privateKey, s.owner.privateKey);
});

test("personal pairing requires the issuing device’s exact signed grant even with sign-in security on", async (t) => {
  const s = await setup(t);
  await withTotp(s);
  const v = s.r.vault;
  const made = invite(s.owner, { kind: "device" });
  await v.invite(s.owner.device, made.record);
  const link = parseLink(made.link);
  const first = await preview(link, s.http);
  assert.match(first.waiting, /^\d{4} \d{4}$/);
  assert.equal(first.grant, undefined);
  await assert.rejects(v.approveInvite(link.id), /Enter the code/);
  await assert.rejects(
    join(link, { label: "Mac", http: s.http }),
    /matching code/,
  );
  await assert.rejects(preview(made.link, s.http), /already in use/);
  const { scan } = await v.pairing(s.owner.device, link.id);
  assert.equal(matchCode(link, scan), first.waiting);
  const packet = approveScan(s.owner, made, scan);
  await assert.rejects(
    v.pairing(s.owner.device, link.id, { ...packet, sig: "invalid" }),
    /does not match/,
  );
  assert.equal(v.roster().length, 1);
  await v.pairing(s.owner.device, link.id, packet);
  const mac = await join(link, { label: "Mac", http: s.http });
  assert.equal(mac.secret, s.owner.secret);
  assert.notEqual(mac.privateKey, s.owner.privateKey);
  await assert.rejects(preview(link, s.http), /used or expired/);
});

test("person invites still need the configured factor and cannot be presented as device pairs", async (t) => {
  const s = await setup(t);
  const secret = await withTotp(s);
  const made = invite(s.owner, { kind: "person", name: "Sam" });
  const device = invite(s.owner, { kind: "device" });
  await assert.rejects(
    s.r.vault.invite(s.owner.device, {
      ...made.record,
      pair: device.record.pair,
      expires: device.expires,
    }),
    /fresh device/,
  );
  await s.r.vault.invite(s.owner.device, made.record);
  await assert.rejects(preview(made.link, s.http), (e) => e.approval === true);
  await assert.rejects(preview(made.link, s.http, "12345"), /didn’t match/);
  const other = await join(made.link, {
    http: s.http,
    code: totpCode(secret, now30()),
  });
  assert.equal(other.secret, s.owner.secret);
  assert.equal(other.ownerRoot, undefined);
});

test("approval: five wrong codes end the invite", async (t) => {
  const s = await setup(t);
  const made = invite(s.owner, { kind: "person" });
  await s.r.vault.invite(s.owner.device, made.record);
  await withTotp(s);
  for (let i = 0; i < 4; i++)
    await assert.rejects(
      join(made.link, { label: "x", http: s.http, code: "000000" }),
      /didn’t match/,
    );
  await assert.rejects(
    join(made.link, { label: "x", http: s.http, code: "000000" }),
    /Too many/,
  );
  await assert.rejects(
    join(made.link, { label: "x", http: s.http }),
    /used or expired/,
  );
});

test("dashboard: with an authenticator on, a link from Obsidian also needs a code", async (t) => {
  const s = await setup(t);
  const secret = await withTotp(s);
  const maya = await connect(s.base, s.owner);
  const { token } = await maya.request({ type: "dashboard" });
  assert.equal((await s.http("/v1/session", { token })).status, 401);
  assert.equal(
    (await s.http("/v1/session", { token, code: "000000" })).status,
    403,
  );
  const ok = await s.http("/v1/session", {
    token,
    code: totpCode(secret, now30()),
  });
  assert.equal(ok.status, 200);
  // The server operator (`cobalt-sync login`) is not asked: a shell there is control.
  const operator = await s.r.vault.loginLink("operator");
  assert.equal((await s.http("/v1/session", { token: operator })).status, 200);
  maya.ws.close();
});

test("recovery: the printed key restores a vault when every device is lost", async (t) => {
  const s = await setup(t);
  const key = recoveryKey(s.owner.ownerRoot);
  assert.equal(parseRecoveryKey(key.toLowerCase()), s.owner.ownerRoot);
  assert.equal(
    parseRecoveryKey(key.replace(/.$/, (c) => (c === "0" ? "1" : "0"))),
    "",
  );
  const wrong = recoveryKey(Buffer.alloc(32, 7).toString("base64"));
  await assert.rejects(
    recover({
      server: s.base,
      key: wrong,
      name: "Eve",
      label: "x",
      http: s.http,
    }),
    /doesn’t match/,
  );
  const back = await recover({
    server: s.base,
    key,
    name: "Maya Chen",
    label: "New Mac",
    http: s.http,
  });
  assert.equal(back.space, s.owner.space);
  assert.equal(back.secret, s.owner.secret);
  assert.equal(s.r.vault.member(back.device).role, "owner");
  // Other devices trust the restored device: it holds the real vault key.
  assert.equal(applyMembers(s.owner, s.r.vault.roster()).untrusted, 0);
});
async function addDevice(s, label, kind = "device") {
  const invitation = invite(s.owner, { kind, name: label });
  await s.r.vault.invite(s.owner.device, invitation.record);
  return join(
    kind === "device" ? await approveDevice(s, invitation) : invitation.link,
    { label, http: s.http },
  );
}

test("rotation: a signed owner update excludes the target, survives restart and restores old and new history", async (t) => {
  const s = await setup(t),
    { owner, http, base } = s,
    v = s.r.vault;
  const phone = await addDevice(s, "Phone"),
    offline = await addDevice(s, "Laptop");
  const old = seal(phone, "change", { note: "before" });
  const queued = seal(offline, "change", { note: "queued" });
  const oldKit = recoveryKey(owner.ownerRoot);
  const stale = invite(owner, { kind: "device" });
  await v.invite(owner.device, stale.record);
  const p = await connect(base, phone);
  await v.remove(owner.device, phone.device);
  assert.equal(await p.closed, 4003);
  assert.equal(v.key(phone.device), undefined);
  await assert.rejects(preview(stale.link, http));
  await assert.rejects(
    recover({ server: base, key: oldKit, name: "Lost", http }),
  );
  const update = createRotation(owner, v.roster(), phone.device);
  assert.equal(update.boxes[phone.device], undefined);
  assert(!JSON.stringify(update).includes(owner.secret));
  await assert.rejects(v.rotate(offline.device, update));
  await assert.rejects(v.rotate(owner.device, { ...update, history: "fake" }));
  assert.throws(() =>
    advanceEpoch(offline, [{ ...update, by: phone.device }], update.after),
  );
  await v.rotate(owner.device, update);
  const roster = v.roster();
  Object.assign(owner, advanceEpoch(owner, [update], roster));
  applyMembers(owner, roster);
  assert.deepEqual(open(owner, old), { note: "before" });
  const fresh = seal(owner, "change", { note: "after" });
  assert.equal(fresh.epoch, 1);
  assert(!JSON.stringify(update).includes(owner.secret));
  phone.keys = owner.keys;
  assert.throws(() => open(phone, fresh));
  assert.throws(() => open({ ...phone, epoch: 1 }, fresh)); // relabelling an old key cannot open the ciphertext
  assert.throws(() => advanceEpoch(phone, [update], roster));
  assert.throws(() => open(owner, { ...fresh, epoch: 2 }));
  await assert.rejects(
    recover({ server: base, key: oldKit, name: "Lost", http }),
  );
  const back = await recover({
    server: base,
    key: recoveryKey(owner.ownerRoot),
    name: "Maya",
    http,
  });
  applyMembers(back, v.roster());
  assert.deepEqual(open(back, old), { note: "before" });
  assert.deepEqual(open(back, fresh), { note: "after" });
  const joined = await addDevice(s, "After");
  applyMembers(joined, v.roster());
  assert.deepEqual(open(joined, old), { note: "before" });
  const next = createRotation(owner, v.roster(), joined.device);
  await v.remove(owner.device, joined.device);
  await v.rotate(owner.device, next);
  const latest = advanceEpoch(owner, [update, next], v.roster());
  const final = seal(latest, "change", { note: "latest" });
  await s.r.close();
  const restarted = await startSyncServer({ dir: s.dir, log: quiet });
  s.restarted = restarted;
  const o = await connect("http://127.0.0.1:" + restarted.port, offline);
  const msg = o.seen.find((m) => m.type === "members");
  const caught = advanceEpoch(offline, msg.rotations, msg.members);
  applyMembers(caught, msg.members);
  assert.deepEqual(open(caught, old), { note: "before" });
  assert.deepEqual(open(caught, fresh), { note: "after" });
  assert.deepEqual(open(caught, final), { note: "latest" });
  assert.deepEqual(open(caught, queued), { note: "queued" });
  assert.throws(() => advanceEpoch(caught, [update], roster));
  o.ws.send(JSON.stringify({ type: "push", frame: queued }));
  assert.equal(await o.closed, 4010);
});

test("the dashboard cannot replace sign-in methods with a session cookie alone", async (t) => {
  const s = await setup(t),
    v = s.r.vault;
  const token = await v.loginLink(s.owner.device);
  const session = await s.http("/v1/session", { token });
  const headers = {
    cookie: session.res.headers.get("set-cookie").split(";")[0],
    "x-cobalt-sync": "1",
  };
  const key = await withTotp(s);
  const post = (action, data = {}) =>
    s.http("/v1/admin/" + action, data, headers);
  const pending = await v.factors.totpStart("replacement");
  const code = totpCode(pending.secret, now30());
  assert.equal((await post("totp/confirm", { code })).status, 403);
  assert.equal((await post("passkey/add")).status, 403);
  assert.equal((await post("passkey/remove")).status, 403);
  assert.equal((await post("passkey/rename")).status, 403);
  assert.equal((await post("recovery-passkey/remove")).status, 403);
  assert.equal((await post("recovery-passkey/rename")).status, 403);
  assert.equal((await post("totp/remove")).status, 403);
  assert.equal(
    (await post("totp/remove", { proof: { code: totpCode(key, now30()) } }))
      .status,
    409,
  );
  assert.equal(await v.factors.enabled(), true);
});

test("dashboard removal requires fresh one-use proof and blocks the last owner", async (t) => {
  const s = await setup(t),
    v = s.r.vault;
  const other = await addDevice(s, "Other");
  const token = await v.loginLink(s.owner.device);
  const session = await s.http("/v1/session", { token });
  const headers = {
    cookie: session.res.headers.get("set-cookie").split(";")[0],
    "x-cobalt-sync": "1",
  };
  const remove = (device, code) =>
    s.http("/v1/admin/remove", { device, code }, headers);
  assert.equal((await remove(other.device)).status, 403);
  const key = await withTotp(s);
  assert.equal((await remove(other.device)).status, 403);
  const code = totpCode(key, now30());
  assert.equal((await remove(other.device, code)).status, 200);
  assert.equal(v.key(other.device), undefined);
  assert.equal((await remove(s.owner.device, code)).status, 403);
  await v.rotate(
    s.owner.device,
    createRotation(s.owner, v.roster(), other.device),
  );
  await assert.rejects(v.remove(s.owner.device, s.owner.device), /last owner/);
});

test("pending removal survives a server restart and blocks stale writes and enrollment", async (t) => {
  const s = await setup(t);
  const peer = await addDevice(s, "Lost");
  const remaining = await addDevice(s, "Laptop");
  const token = await s.r.vault.loginLink(peer.device);
  const old = seal(remaining, "change", { offline: true });
  await s.r.vault.remove(s.owner.device, peer.device);
  await s.r.close();
  const r = (s.restarted = await startSyncServer({ dir: s.dir, log: quiet }));
  const base = "http://127.0.0.1:" + r.port;
  await assert.rejects(connect(base, peer), /1008/);
  await assert.rejects(r.vault.startSession(token), /expired/);
  await assert.rejects(
    r.vault.invite(s.owner.device, invite(s.owner, { kind: "device" }).record),
    /finish updating/,
  );
  const laptop = await connect(base, remaining);
  const pending = laptop.seen.find((x) => x.type === "members");
  assert.equal(pending.pending, peer.device);
  laptop.ws.send(JSON.stringify({ type: "push", frame: old }));
  assert.equal(await laptop.closed, 4010);
  const msg = createRotation(remaining, pending.members, pending.pending);
  const other = createRotation(s.owner, pending.members, pending.pending);
  const results = await Promise.allSettled([
    r.vault.rotate(remaining.device, msg),
    r.vault.rotate(s.owner.device, other),
  ]);
  assert.deepEqual(
    results.map((x) => x.status),
    ["fulfilled", "rejected"],
  );
  assert.equal(r.vault.epoch, 1);
  assert.equal(r.vault.pending, undefined);
  assert.equal(r.vault.key(peer.device), undefined);
});

test("QR theft, recipient substitution, duplicate approval and replay cannot unlock a device grant", async (t) => {
  const s = await setup(t),
    v = s.r.vault;
  const made = invite(s.owner, { kind: "device" });
  const link = parseLink(made.link);
  assert(made.expires <= Date.now() + 300000);
  assert.equal(made.record.unlock, undefined);
  assert.notDeepEqual(link.secret, made.unlock);
  await v.invite(s.owner.device, made.record);
  const copy = parseLink(made.link);
  const first = await preview(link, s.http);
  const { scan } = await v.pairing(s.owner.device, link.id);
  assert.equal(first.waiting, matchCode(link, scan));
  assert.throws(() =>
    approveScan(s.owner, made, { ...scan, key: generateKeyPair().publicKey }),
  );
  await assert.rejects(preview(copy, s.http), /already in use/);
  await assert.rejects(v.pairing(id(), link.id));
  const packet = approveScan(s.owner, made, scan);
  await assert.rejects(
    v.pairing(s.owner.device, link.id, { ...packet, box: packet.box.slice(4) }),
  );
  await v.pairing(s.owner.device, link.id, packet);
  await assert.rejects(v.pairing(s.owner.device, link.id, packet));
  const forgedHttp = async () => ({
    status: 200,
    json: {
      space: s.owner.space,
      bundle: made.record.bundle,
      packet,
      ownerKey: s.owner.keys[s.owner.device],
    },
  });
  await assert.rejects(preview(copy, forgedHttp), /does not match/);
  await assert.rejects(
    preview({ ...copy, until: Date.now() - 1 }, forgedHttp),
    /expired/,
  );
  const phone = await join(link, { http: s.http, label: "phone" });
  assert.equal(phone.secret, s.owner.secret);
  await assert.rejects(preview(link, s.http), /used or expired/);
});

test("PQ2 rejects classical keys, malformed ML-KEM keys and noncanonical signatures", async () => {
  const pq = await import("../shared/crypto.mjs");
  const pair = generateKeyPair(),
    other = generateKeyPair();
  assert(pq.validKeyPair(pair.privateKey, pair.publicKey));
  assert(!pq.validKeyPair(pair.privateKey, other.publicKey));
  assert(!pq.validPublicKey("-----BEGIN PUBLIC KEY-----\\nold"));
  const [prefix, b64] = pair.publicKey.split(":");
  const raw = Buffer.from(b64, "base64");
  assert.equal(raw.length, 2592 + 1568);
  raw.fill(255, 2592, 2595);
  assert(!pq.validPublicKey(prefix + ":" + raw.toString("base64")));
  const msg = Buffer.from("signed");
  const sig = pq.sign(pair.privateKey, msg);
  assert.equal(sig.length, 4627);
  assert(pq.verify(pair.publicKey, msg, sig));
  assert(!pq.verify(pair.publicKey, msg, sig.subarray(0, 64)));
  sig[0] ^= 1;
  assert(!pq.verify(pair.publicKey, msg, sig));
  const { shared, cipherText } = pq.encapsulate(pair.publicKey);
  assert.equal(cipherText.length, 1568);
  assert.deepEqual(pq.decapsulate(pair.privateKey, cipherText), shared);
  assert.notDeepEqual(pq.decapsulate(other.privateKey, cipherText), shared);
  cipherText[0] ^= 1;
  assert.notDeepEqual(pq.decapsulate(pair.privateKey, cipherText), shared);
});

test("a member cannot approve an extra device with its own credentials", async (t) => {
  const s = await setup(t);
  const member = await addDevice(s, "Member", "person");
  await withTotp(s);
  const c = await connect(s.base, member);
  t.after(() => c.ws.close());
  const made = invite(member, { kind: "device", role: "member" });
  const reply = await c.request({ type: "invite", invite: made.record });
  assert.equal(reply.ok, false);
  assert.match(reply.error, /vault owner/);
  assert.equal(
    (
      await c.request({
        type: "ownerCheck",
        action: "pairing",
        target: made.record.id,
        epoch: 0,
      })
    ).ok,
    false,
  );
  const result = await c.request({
    type: "pairing",
    id: made.record.id,
    packet: {},
  });
  assert.equal(result.ok, false);
  assert.match(result.error, /owner device/);
  assert.equal((await s.r.vault.invites()).length, 0);
});

test("members can read and rotate forward but never receive an owner recovery root", async (t) => {
  const s = await setup(t),
    v = s.r.vault,
    owner = s.owner;
  const m = await addDevice(s, "Member", "person"),
    lost = await addDevice(s, "Phone");
  assert.equal(m.ownerRoot, undefined);
  assert.equal(m.secret, owner.secret);
  const attempt = () =>
    recover({
      server: s.base,
      key: recoveryKey(m.secret),
      name: "Member",
      http: s.http,
    });
  await assert.rejects(attempt(), /doesn’t match/);
  const r = createRotation(owner, v.roster(), lost.device);
  await v.remove(owner.device, lost.device);
  await v.rotate(owner.device, r);
  Object.assign(owner, advanceEpoch(owner, [r], v.roster()));
  Object.assign(m, advanceEpoch(m, [r], v.roster()));
  assert.equal(m.ownerRoot, undefined);
  assert.equal(m.secret, owner.secret);
  await assert.rejects(attempt(), /doesn’t match/);
});

import {
  readRecoveryText,
  recoveryText,
  passkeyLookup,
  protectRoot,
  unlockRoot,
} from "../shared/recovery.mjs";
import { supported } from "../shared/files.mjs";

test("text kit imports locally, rejects corrupt or mismatched kits and keeps the generated filename out of sync", async (t) => {
  const s = await setup(t);
  const kit = recoveryText(s.owner);
  const parsed = readRecoveryText("\uFEFF" + kit.replaceAll("\n", "\r\n"));
  assert.equal(parsed.key, recoveryKey(s.owner.ownerRoot));
  assert.equal(readRecoveryText(parsed.key.toLowerCase()).key, parsed.key);
  assert(!supported("Private/cobalt-sync-recovery-1234abcd-0 (2).txt"));
  assert(supported("Private/notes.txt"));
  assert.throws(() =>
    readRecoveryText(kit + "Server: https://other.example.com"),
  );
  assert.throws(() =>
    readRecoveryText(kit.replace("Recovery key: ", "Recovery key: Z")),
  );
  assert.throws(() => readRecoveryText("A".repeat(5000)));
  await assert.rejects(
    recover({
      ...parsed,
      name: "User",
      source: parsed,
      server: "https://elsewhere.test",
      http: () => assert.fail(),
    }),
    /another server/,
  );
  await assert.rejects(
    recover({
      ...parsed,
      name: "User",
      source: { ...parsed, space: id() },
      http: s.http,
    }),
    /latest recovery/,
  );
  const back = await recover({
    ...parsed,
    name: "User",
    source: parsed,
    http: async (path, body) => {
      assert(
        !JSON.stringify(body).includes(parsed.key) &&
          !JSON.stringify(body).includes(s.owner.ownerRoot),
      );
      return s.http(path, body);
    },
  });
  assert.equal(back.secret, s.owner.secret);
});

async function dashboardCode(s) {
  const token = await s.r.vault.loginLink(s.owner.device);
  const login = await s.http("/v1/session", { token });
  const cookie = login.res.headers.get("set-cookie").split(";")[0];
  const path = "/v1/admin/add-device";
  assert.equal((await s.http(path, {})).status, 401);
  assert.equal((await s.http(path, {}, { cookie })).status, 403);
  const result = await s.http(path, {}, { cookie, "x-cobalt-sync": "1" });
  assert.equal(result.status, 200);
  const { link, qr } = result.json;
  assert.match(qr, /<svg/);
  assert(
    !link.includes(s.owner.ownerRoot) &&
      !link.includes(recoveryKey(s.owner.ownerRoot)),
  );
  assert.equal(parseLink(link + "&setup=x"), null);
  return parseLink(link);
}

test("dashboard QR alone cannot join, expires, and only one successful restore can consume it", async (t) => {
  const s = await setup(t);
  const source = await dashboardCode(s);
  const options = {
    server: s.base,
    key: recoveryKey(s.owner.ownerRoot),
    http: s.http,
    source,
    name: "Second",
  };
  assert.equal(source.kind, "restore");
  assert(source.until <= Date.now() + 300000 && source.until > Date.now());
  await assert.rejects(join(source, { http: s.http }), /Restore/);
  await assert.rejects(
    recover({
      ...options,
      key: recoveryKey(Buffer.alloc(32, 3).toString("base64")),
    }),
    /doesn’t match/,
  );
  await assert.rejects(
    recover({ ...options, source: { ...source, until: Date.now() - 1 } }),
    /expired/,
  );
  assert.equal((await s.http("/v1/vault", { ticket: id() })).status, 410);
  const both = await Promise.allSettled([recover(options), recover(options)]);
  assert.equal(both.filter((x) => x.status === "fulfilled").length, 1);
  assert.equal(
    (await s.http("/v1/vault", { ticket: source.ticket })).status,
    410,
  );
  assert.equal(s.r.vault.roster().length, 2);
});

test("only enrolled recovery credentials unlock this vault on this server and rotation invalidates old wraps and QR codes", async (t) => {
  const s = await setup(t);
  const maya = await connect(s.base, s.owner);
  const secret = Buffer.alloc(32, 25),
    credential = Buffer.from(id()).toString("base64url");
  const record = protectRoot(s.owner, credential, secret);
  assert(!JSON.stringify(record).includes(s.owner.ownerRoot));
  const add = (record) => s.r.vault.recoveryPasskey(s.owner.device, 0, record);
  await assert.rejects(add({ ...record, box: "bad" }), /current recovery kit/);
  const lookup = passkeyLookup(s.owner, credential, secret);
  const find = (lookup) => s.http("/v1/vault", { lookup });
  assert.equal(
    (await s.http("/v1/vault", { passkey: true })).json.directRecovery,
    true,
  );
  for (const invalid of ["", null, [], "A".repeat(64), "a".repeat(63)]) {
    await assert.rejects(add({ ...record, lookup: invalid }));
    assert.equal((await find(invalid)).status, 400);
  }
  for (const name of ["", " ", null, {}, "a".repeat(41), "a\nb", "a\u202eb"])
    await assert.rejects(add({ ...record, lookup, name }), /name/);
  assert.equal(
    (await add({ ...record, lookup, name: "  Blue YubiKey  " })).directRecovery,
    true,
  );
  assert.deepEqual((await maya.request({ type: "keyNames" })).recovery, [
    "Blue YubiKey",
  ]);
  await assert.rejects(
    add({
      ...record,
      credential: Buffer.from(id()).toString("base64url"),
      lookup,
    }),
    /already enrolled/,
  );
  const found = await find(lookup);
  assert.equal(found.status, 200);
  assert.deepEqual(found.json, {
    space: s.owner.space,
    epoch: 0,
    wraps: [record],
  });
  assert.equal(
    (await find(passkeyLookup(s.owner, credential, Buffer.alloc(32)))).status,
    404,
  );
  assert.equal(
    (
      await find(
        passkeyLookup(s.owner, Buffer.from(id()).toString("base64url"), secret),
      )
    ).status,
    404,
  );
  assert.equal((await s.http("/v1/recover", { auth: lookup })).status, 403);
  assert.equal(s.r.vault.roster().length, 1);
  await assert.rejects(add(record));
  assert.equal((await s.http("/v1/vault", {})).json.wraps, undefined);
  const source = await dashboardCode(s);
  const info = (await s.http("/v1/vault", { ticket: source.ticket })).json;
  assert.deepEqual(info.wraps, [record]);
  assert.equal(
    (await s.http("/v1/vault", { ticket: source.ticket, lookup })).status,
    400,
  );
  assert.throws(() => unlockRoot(source, record, Buffer.alloc(32, 6)));
  for (const field of [
    { space: id() },
    { server: "https://other.example.com" },
    { epoch: 1 },
  ]) {
    assert.throws(() => unlockRoot({ ...source, ...field }, record, secret));
    assert.notEqual(
      passkeyLookup({ ...source, ...field }, credential, secret),
      lookup,
    );
  }
  const key = unlockRoot(source, info.wraps[0], secret);
  const back = await recover({
    server: s.base,
    source,
    key,
    http: s.http,
    name: "Test",
  });
  assert.equal(back.secret, s.owner.secret);
  const stale = await dashboardCode(s);
  await s.r.vault.remove(s.owner.device, back.device);
  assert.equal(
    (await s.http("/v1/vault", { ticket: stale.ticket })).status,
    409,
  );
  assert.equal((await find(lookup)).status, 409);
  const rotation = createRotation(s.owner, s.r.vault.roster(), back.device);
  await s.r.vault.rotate(s.owner.device, rotation);
  assert.equal(
    (await s.http("/v1/vault", { ticket: stale.ticket })).status,
    410,
  );
  await assert.rejects(add(record), /current recovery kit/);
  assert.equal((await find(lookup)).status, 404);
  const next = await dashboardCode(s);
  assert.deepEqual(
    (await s.http("/v1/vault", { ticket: next.ticket })).json.wraps,
    [],
  );
  maya.ws.close();
});

test("an older recovery passkey still works through a ticket but cannot be discovered", async (t) => {
  const s = await setup(t);
  const secret = Buffer.alloc(32, 42);
  const credential = Buffer.from(id()).toString("base64url");
  const record = protectRoot(s.owner, credential, secret);
  const saved = await s.r.vault.recoveryPasskey(s.owner.device, 0, record);
  assert.equal(saved.directRecovery, false);
  assert.match(
    (await s.r.vault.keyNames(s.owner.device)).recovery[0],
    /^Recovery passkey [a-f0-9]{6}$/,
  );
  const lookup = passkeyLookup(s.owner, credential, secret);
  assert.equal((await s.http("/v1/vault", { lookup })).status, 404);
  const { ticket } = await dashboardCode(s);
  assert.deepEqual((await s.http("/v1/vault", { ticket })).json.wraps, [
    record,
  ]);
});

test("passkey lookup limits leave ticket and kit recovery available", async (t) => {
  const s = await setup(t);
  for (let i = 0; i < 12; i++)
    assert.equal(
      (await s.http("/v1/vault", { lookup: "0".repeat(64) })).status,
      404,
    );
  assert.equal(
    (await s.http("/v1/vault", { lookup: "0".repeat(64) })).status,
    429,
  );
  const { ticket } = await dashboardCode(s);
  assert.equal((await s.http("/v1/vault", { ticket })).status, 200);
  const restored = await recover({
    server: s.base,
    key: recoveryKey(s.owner.ownerRoot),
    http: s.http,
    name: "Pat",
  });
  assert.equal(restored.secret, s.owner.secret);
});

test("owners can identify and remove one recovery passkey without exposing or changing the other", async (t) => {
  const s = await setup(t),
    v = s.r.vault;
  const other = await addDevice(s, "Guest", "person");
  const guest = await connect(s.base, other);
  assert.equal((await guest.request({ type: "keyNames" })).ok, false);
  guest.ws.close();
  const records = [1, 2].map((n) =>
    protectRoot(
      s.owner,
      Buffer.from(id()).toString("base64url"),
      Buffer.alloc(32, n),
    ),
  );
  const lookups = records.map((r, i) =>
    passkeyLookup(s.owner, r.credential, Buffer.alloc(32, i + 1)),
  );
  for (const [i, r] of records.entries()) {
    const entry = { ...r, lookup: lookups[i] };
    await assert.rejects(
      v.recoveryPasskey(other.device, 0, entry),
      /Only an owner/,
    );
    await v.recoveryPasskey(s.owner.device, 0, entry);
    assert.deepEqual((await v.recoveryInfo(undefined, lookups[i])).wraps, [r]);
  }
  const session = await s.http("/v1/session", {
    token: await v.loginLink(s.owner.device),
  });
  const headers = {
    cookie: session.res.headers.get("set-cookie").split(";")[0],
    "x-cobalt-sync": "1",
  };
  const summary = await (await fetch(s.base + "/v1/admin", { headers })).json();
  const keys = summary.security.recovery;
  assert.equal(keys.length, 2);
  for (const r of records)
    assert(!JSON.stringify(summary).includes(r.credential));
  const remove = (proof) =>
    s.http(
      "/v1/admin/recovery-passkey/remove",
      { id: keys[0].id, proof },
      headers,
    );
  assert.equal((await remove()).status, 403);
  const key = await withTotp(s);
  assert.equal((await remove({ code: totpCode(key, now30()) })).status, 200);
  await assert.rejects(v.recoveryInfo(undefined, lookups[0]), /No matching/);
  assert.deepEqual((await v.recoveryInfo(undefined, lookups[1])).wraps, [
    records[1],
  ]);
  const ticket = await v.recoveryTicket();
  assert.deepEqual(
    (await s.http("/v1/vault", { ticket: ticket.ticket })).json.wraps,
    [records[1]],
  );
});

test("dashboard handoff requires a matching device, an active owner and a single signed approval", async (t) => {
  const s = await setup(t),
    v = s.r.vault;
  const guest = await addDevice(s, "Guest", "person");
  const { ticket } = await v.recoveryTicket();
  const a = newRequest(generateKeyPair);
  const begin = { ticket, ...a.request, label: "Mac" };
  const poll = { ticket, id: a.request.id };
  await v.deviceRequest(begin);
  assert.equal(v.membership().request, a.request.id);
  await assert.rejects(v.requester(guest.device, a.request.id));
  const { request } = await v.requester(s.owner.device, a.request.id);
  const made = invite(s.owner, { kind: "device", request });
  await assert.rejects(v.invite(guest.device, made.record, made.offer));
  await v.invite(s.owner.device, made.record, made.offer);
  assert.equal(v.membership().request, undefined);
  await assert.rejects(v.deviceRequest(begin));
  const { offer } = await v.deviceRequest(poll);
  const other = await v.recoveryTicket();
  await assert.rejects(
    v.deviceRequest({
      ticket: other.ticket,
      ...newRequest(generateKeyPair).request,
    }),
    /Another device/,
  );
  assert.throws(
    () =>
      acceptOffer({ ...a }, s.base, { ...offer, cipher: offer.cipher + "!" }),
    /Invalid pairing offer/,
  );
  const link = acceptOffer(a, s.base, offer);
  assert.throws(() => acceptOffer(a, s.base, offer));
  await assert.rejects(preview(made.link, s.http), /different device/);
  const { waiting } = await preview(link, s.http);
  const { scan } = await v.pairing(s.owner.device, made.record.id);
  assert.equal(matchCode(parseLink(made.link), scan), waiting);
  assert.throws(() => approveScan(s.owner, made, { ...scan, device: id() }));
  await assert.rejects(join(link, { http: s.http }), /Approve/);
  const approved = approveScan(s.owner, made, scan);
  await v.pairing(s.owner.device, made.record.id, approved);
  const c = await join(link, { http: s.http });
  assert.equal(c.secret, s.owner.secret);
  assert.equal(c.device, a.me.device);
  await assert.rejects(v.deviceRequest(poll));
  await assert.rejects(join(link, { http: s.http }));
});
test("canceling after the owner responds invalidates even a signed handoff", async (t) => {
  const s = await setup(t),
    v = s.r.vault;
  const { ticket } = await v.recoveryTicket();
  const state = newRequest(generateKeyPair);
  const poll = { ticket, id: state.request.id };
  await v.deviceRequest({ ticket, ...state.request });
  const { request } = await v.requester(s.owner.device, poll.id);
  const made = invite(s.owner, { kind: "device", request });
  await v.invite(s.owner.device, made.record, made.offer);
  const link = acceptOffer(state, s.base, (await v.deviceRequest(poll)).offer);
  await preview(link, s.http);
  const { scan } = await v.pairing(s.owner.device, made.record.id);
  await v.pairing(
    s.owner.device,
    made.record.id,
    approveScan(s.owner, made, scan),
  );
  await v.deviceRequest({ ...poll, cancel: true });
  await assert.rejects(join(link, { http: s.http }));
  assert.equal(v.membership().request, undefined);
});
test("dismissed requests, stale tickets and mismatched approval keys grant no access", async (t) => {
  const s = await setup(t),
    v = s.r.vault;
  const { ticket } = await v.recoveryTicket();
  const { request } = newRequest(generateKeyPair);
  await v.deviceRequest({ ticket, ...request });
  await assert.rejects(v.deviceRequest({ ticket: id(), id: request.id }));
  await v.deviceRequest({ ticket, id: request.id, cancel: true });
  assert.equal(v.membership().request, undefined);
  await assert.rejects(v.requester(s.owner.device, request.id));
  await assert.rejects(v.deviceRequest({ ticket, ...request }));
});

test("recovery proofs have a separate limit from dashboard code checks", async (t) => {
  const s = await setup(t);
  const source = await dashboardCode(s);
  for (let n = 0; n < 8; n++)
    assert.equal((await s.http("/v1/recover", {})).status, 403);
  assert.equal((await s.http("/v1/recover", {})).status, 429);
  assert.equal(
    (await s.http("/v1/vault", { ticket: source.ticket })).status,
    200,
  );
});
test("recovery tickets expire on the server even if a client's clock is behind", async (t) => {
  const s = await setup(t);
  const source = await dashboardCode(s);
  t.mock.method(Date, "now", () => source.until + 1);
  assert.equal(
    (await s.http("/v1/vault", { ticket: source.ticket })).status,
    410,
  );
});

test("first setup expires after five minutes and displaying the QR never extends it", async (t) => {
  const s = await server(t);
  const start = Date.now();
  t.mock.method(Date, "now", () => start);
  const { code, expires } = await s.r.vault.newSetupCode();
  assert.equal(expires, start + 300000);
  Date.now.mock.mockImplementation(() => expires - 1000);
  const page = await fetch(s.base + "/setup", {
    method: "POST",
    body: new URLSearchParams({ code }),
  });
  assert((await page.text()).includes('data-at="' + expires + '"'));
  Date.now.mock.mockImplementation(() => expires + 1);
  assert.equal(await s.r.vault.checkSetupCode(code), false);
  await assert.rejects(
    join(setupLink(s.base, code), { name: "Owner", http: s.http }),
    /expired/,
  );
});
test("personal pairing expires before or after positive approval, including requests already in flight", async (t) => {
  const s = await setup(t),
    v = s.r.vault;
  const pending = invite(s.owner, { kind: "device" }),
    approved = invite(s.owner, { kind: "device" });
  await assert.rejects(
    v.invite(s.owner.device, {
      ...pending.record,
      expires: Date.now() + 3600000,
    }),
    /fresh/,
  );
  await v.invite(s.owner.device, pending.record);
  await v.invite(s.owner.device, approved.record);
  const link = parseLink(pending.link);
  await preview(link, s.http);
  const { scan } = await v.pairing(s.owner.device, link.id);
  const packet = approveScan(s.owner, pending, scan);
  const confirmed = await approveDevice(s, approved);
  let submission;
  await assert.rejects(
    join(confirmed, {
      label: "Paused",
      http: async (path, body) => {
        if (path === "/v1/join") {
          submission = body;
          throw Error("pause before submission");
        }
        return s.http(path, body);
      },
    }),
    /pause before submission/,
  );
  t.mock.method(
    Date,
    "now",
    () => Math.max(pending.expires, approved.expires) + 1,
  );
  assert.throws(() => approveScan(s.owner, pending, scan), /fresh|new/);
  await assert.rejects(v.pairing(s.owner.device, link.id, packet), /expired/);
  await assert.rejects(v.approveInvite(link.id), /expired/);
  assert.equal((await s.http("/v1/join", submission)).status, 404);
  assert.equal(v.roster().length, 1);
});

const ownerHeaders = { "x-cobalt-sync": "1" };
test("owner lock: one authenticator proof authorizes exactly one kit reveal on the requesting device", async (t) => {
  const s = await setup(t);
  const phone = await addDevice(s, "Phone");
  const client = await connect(s.base, s.owner);
  const other = await connect(s.base, phone);
  t.after(() => {
    client.ws.close();
    other.ws.close();
  });
  const begin = { type: "ownerCheck", action: "kit", target: "", epoch: 0 };
  const kit = { type: "kit", epoch: 0 };
  assert.equal((await client.request(begin)).ok, false);
  assert.equal((await client.request(kit)).ok, false);
  const secret = await withTotp(s);
  const { token } = await client.request(begin);
  assert(token);
  const attempt = { ...kit, verification: token };
  assert.equal((await client.request(attempt)).ok, false);
  const verify = (code) =>
    s.http("/v1/owner/verify", { token, code }, ownerHeaders);
  assert.equal((await verify("bad")).status, 403);
  const ok = await verify(totpCode(secret, now30()));
  assert.equal(ok.status, 200);
  assert.equal(ok.res.headers.get("set-cookie"), null);
  assert.equal((await verify(totpCode(secret, now30()))).status, 409);
  assert.equal((await other.request(attempt)).ok, false);
  assert.equal(
    (
      await client.request({
        type: "remove",
        device: phone.device,
        verification: token,
      })
    ).ok,
    false,
  );
  assert.equal((await client.request(attempt)).reveal, true);
  assert.equal((await client.request(attempt)).ok, false);
  assert.equal((await client.request(kit)).ok, false);
  const cancelled = await client.request(begin);
  await client.request({
    type: "ownerCheck",
    token: cancelled.token,
    cancel: true,
  });
  assert.equal(
    (await s.http("/v1/owner/info", { token: cancelled.token }, ownerHeaders))
      .status,
    403,
  );
});

test("owner verification binds the name to the recovery passkey", async (t) => {
  const s = await setup(t);
  const c = await connect(s.base, s.owner);
  t.after(() => c.ws.close());
  const secret = await withTotp(s);
  const record = {
    ...protectRoot(
      s.owner,
      Buffer.from(id()).toString("base64url"),
      Buffer.alloc(32, 8),
    ),
    name: "Office key",
  };
  const { token } = await c.request({
    type: "ownerCheck",
    action: "recoveryPasskey",
    epoch: 0,
    target: sha256Hex(JSON.stringify(record)),
  });
  const verified = await s.http(
    "/v1/owner/verify",
    { token, code: totpCode(secret, now30()) },
    ownerHeaders,
  );
  assert.equal(verified.status, 200);
  const add = {
    type: "recoveryPasskey",
    epoch: 0,
    verification: token,
    record,
  };
  assert.equal(
    (await c.request({ ...add, record: { ...record, name: "Spare" } })).ok,
    false,
  );
  assert.equal((await c.request(add)).ok, true);
  assert.deepEqual((await c.request({ type: "keyNames" })).recovery, [
    "Office key",
  ]);
});

test("an unlocked owner cannot enroll a first sign-in method or approve a device without one", async (t) => {
  const s = await setup(t);
  const v = s.r.vault;
  const c = await connect(s.base, s.owner);
  t.after(() => c.ws.close());
  const session = async (device) => {
    const token = await v.loginLink(device);
    const auth = await s.http("/v1/session", { token });
    const cookie = auth.res.headers.get("set-cookie").split(";")[0];
    return (path, body = {}) =>
      s.http("/v1/admin/" + path, body, { cookie, ...ownerHeaders });
  };
  const dashboard = await session(s.owner.device);
  for (const path of [
    "passkey/options",
    "passkey/add",
    "totp/start",
    "totp/confirm",
  ])
    assert.equal((await dashboard(path)).status, 403);

  const made = invite(s.owner, { kind: "device" });
  const inviteMessage = { type: "invite", invite: made.record };
  assert.equal((await c.request(inviteMessage)).ok, false);
  const begin = {
    type: "ownerCheck",
    action: "pairing",
    target: made.record.id,
    epoch: 0,
  };
  const blocked = await c.request(begin);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error, /sign-in passkey/);
  assert.equal(blocked.token, undefined);

  const operator = await session("operator");
  const { secret } = (await operator("totp/start")).json;
  const confirm = { code: totpCode(secret, now30() - 1) };
  assert.equal((await dashboard("totp/confirm", confirm)).status, 403);
  assert.equal((await operator("totp/confirm", confirm)).status, 200);
  assert((await c.request(inviteMessage)).ok);
  const link = parseLink(made.link);
  await preview(link, s.http);
  const { scan } = await c.request({ type: "pairing", id: link.id });
  const approve = {
    type: "pairing",
    id: link.id,
    packet: approveScan(s.owner, made, scan),
  };
  assert.equal((await c.request(approve)).ok, false);
  const { token } = await c.request(begin);
  assert.equal(
    (
      await s.http(
        "/v1/owner/verify",
        { token, code: totpCode(secret, now30()) },
        ownerHeaders,
      )
    ).status,
    200,
  );
  await v.factors.reset();
  assert.equal(
    (await c.request({ ...approve, verification: token })).ok,
    false,
  );
  assert.equal((await c.request(approve)).ok, false);
  assert((await preview(link, s.http)).waiting);
  assert.equal(v.roster().length, 1);
});

test("owner lock: raw device commands cannot bypass a configured factor", async (t) => {
  const s = await setup(t),
    v = s.r.vault;
  const phone = await addDevice(s, "Phone");
  const c = await connect(s.base, s.owner);
  t.after(() => c.ws.close());
  await withTotp(s);
  const made = invite(s.owner, { kind: "device" });
  assert.equal(
    (await c.request({ type: "invite", invite: made.record })).ok,
    true,
  );
  const link = parseLink(made.link);
  await preview(link, s.http);
  const { scan } = await c.request({ type: "pairing", id: made.record.id });
  const packet = approveScan(s.owner, made, scan);
  const record = protectRoot(
    s.owner,
    Buffer.from(id()).toString("base64url"),
    Buffer.alloc(32, 17),
  );
  for (const message of [
    { type: "kit", epoch: 0 },
    { type: "pairing", id: made.record.id, packet },
    { type: "invite", invite: invite(s.owner, { kind: "person" }).record },
    { type: "remove", device: phone.device },
    { type: "recoveryPasskey", record, epoch: 0 },
    { type: "replaceKit", rotation: createRotation(s.owner, v.roster(), null) },
  ]) {
    const reply = await c.request(message);
    assert.equal(reply.ok, false);
    assert.match(reply.error, /Verification/);
  }
  await v.factors.reset();
  for (const action of [
    "kit",
    "invite",
    "remove",
    "replaceKit",
    "pairing",
    "recoveryPasskey",
  ]) {
    const denied = await c.request({
      type: "ownerCheck",
      action,
      target: "",
      epoch: 0,
    });
    assert.equal(denied.ok, false);
    assert.match(denied.error, /sign-in passkey/);
  }
  assert.equal(v.epoch, 0);
  assert(v.key(phone.device));
  assert.equal((await v.securitySummary()).recovery.length, 0);
  assert((await preview(link, s.http)).waiting);
});

test("replacing a compromised kit keeps devices and history, revokes old recovery and binds the exact rotation", async (t) => {
  const s = await setup(t),
    v = s.r.vault;
  const phone = await addDevice(s, "Phone");
  const old = seal(phone, "change", { note: "before" });
  const oldKey = recoveryKey(s.owner.ownerRoot);
  const c = await connect(s.base, s.owner);
  t.after(() => c.ws.close());
  const secret = await withTotp(s);
  const rotation = createRotation(s.owner, v.roster(), null);
  const target = sha256Hex(JSON.stringify(rotation));
  const { token } = await c.request({
    type: "ownerCheck",
    action: "replaceKit",
    epoch: 0,
    target,
  });
  assert.equal(
    (
      await s.http(
        "/v1/owner/verify",
        { token, code: totpCode(secret, now30()) },
        ownerHeaders,
      )
    ).status,
    200,
  );
  const replace = { type: "replaceKit", verification: token, rotation };
  assert.equal(
    (
      await c.request({
        ...replace,
        rotation: createRotation(s.owner, v.roster(), phone.device),
      })
    ).ok,
    false,
  );
  assert.equal((await c.request(replace)).ok, true);
  assert.equal(v.epoch, 1);
  const updated = advanceEpoch(s.owner, [rotation], v.roster());
  const caughtUp = advanceEpoch(phone, [rotation], v.roster());
  assert.equal(updated.secret, caughtUp.secret);
  assert.deepEqual(open(caughtUp, old), { note: "before" });
  await assert.rejects(
    recover({ server: s.base, key: oldKey, name: "Lost", http: s.http }),
  );
  const restored = await recover({
    server: s.base,
    key: recoveryKey(updated.ownerRoot),
    name: "Maya",
    http: s.http,
  });
  applyMembers(restored, v.roster());
  assert.deepEqual(open(restored, old), { note: "before" });
  assert.deepEqual(open(restored, seal(updated, "change", { note: "after" })), {
    note: "after",
  });
});

test("owner lock: expired requests and five bad proofs require starting over", async (t) => {
  const s = await setup(t),
    c = await connect(s.base, s.owner);
  t.after(() => c.ws.close());
  await withTotp(s);
  const begin = { type: "ownerCheck", action: "kit", epoch: 0, target: "" };
  const { token } = await c.request(begin);
  for (let i = 0; i < 5; i++) {
    assert.equal(
      (await s.http("/v1/owner/verify", { token, code: "bad" }, ownerHeaders))
        .status,
      403,
    );
  }
  assert.equal((await c.request({ type: "ownerCheck", token })).ok, false);
  const second = await c.request(begin);
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 121000);
  assert.equal(
    (await c.request({ type: "ownerCheck", token: second.token })).ok,
    false,
  );
  assert.equal(
    (await s.http("/v1/owner/info", { token: second.token }, ownerHeaders))
      .status,
    403,
  );
});
