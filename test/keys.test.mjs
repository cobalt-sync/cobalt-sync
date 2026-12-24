// Links, codes and keys that people scan, type or keep.
import test from "node:test";
import assert from "node:assert/strict";
import { clients } from "./fixtures.mjs";
import {
  base32,
  factors,
  totpCheck,
  totpCode,
} from "../server/core/factors.mjs";
import { open, seal } from "../shared/box.mjs";
import { openLocal, sealLocal } from "../shared/local.mjs";
import {
  encrypt,
  generateKeyPair,
  hkdf,
  randomBytes,
} from "../shared/crypto.mjs";
import { supported } from "../shared/files.mjs";
import { invite, preview } from "../shared/join.mjs";
import {
  newSetupCode,
  normalCode,
  parseLink,
  parseRecoveryKey,
  recoveryKey,
  serverAllowed,
  setupLink,
  vaultSecret,
} from "../shared/pairing.mjs";
import { readRecoveryText, recoveryText } from "../shared/recovery.mjs";
import { approveScan, matchCode } from "../shared/scan.mjs";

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

test("a stolen QR code, a swapped recipient, a second approval and a replay cannot unlock a vault", async () => {
  const [issuer] = clients(1).devices;
  const owner = {
    ...issuer,
    server: "https://notes.example.com",
    ownerRoot: Buffer.alloc(32, 5).toString("base64"),
  };
  owner.secret = vaultSecret(owner.space, owner.ownerRoot);
  const made = invite(owner, { kind: "device" });
  const link = parseLink(made.link);
  assert(made.expires <= Date.now() + 300000);
  assert.equal(made.record.unlock, undefined);
  assert.notDeepEqual(link.secret, made.unlock);
  let scan, packet;
  // What the server answers. It keeps the first device that asked.
  const http = async (path, body) => {
    assert.equal(path, "/v1/invite");
    scan ??= body.request;
    return {
      status: 200,
      json: packet
        ? {
            space: owner.space,
            bundle: made.record.bundle,
            packet,
            ownerKey: owner.keys[owner.device],
          }
        : { waiting: true },
    };
  };
  const copy = parseLink(made.link);
  assert.equal((await preview(link, http)).waiting, matchCode(link, scan));
  assert.throws(() =>
    approveScan(owner, made, { ...scan, key: generateKeyPair().publicKey }),
  );
  // Someone else with a photo of the code shows other digits, and the
  // approval meant for the first device does not open anything for them.
  assert.notEqual((await preview(copy, http)).waiting, matchCode(link, scan));
  packet = approveScan(owner, made, scan);
  await assert.rejects(preview(copy, http), /does not match/);
  await assert.rejects(
    preview({ ...copy, until: Date.now() - 1 }, http),
    /expired/,
  );
  const real = packet;
  packet = { ...real, box: "A".repeat(8) + real.box.slice(8) };
  await assert.rejects(preview(link, http), /does not match/);
  packet = real;
  assert.equal((await preview(link, http)).grant.secret, owner.secret);
});

test("the printed key never changes", () => {
  const key = Buffer.alloc(32).toString("base64");
  const kit =
    "0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0000-0009-R20";
  assert.equal(recoveryKey(key), kit);
  assert.equal(parseRecoveryKey(kit), key);
});

test("the recovery kit reads back, and damaged or edited kits are refused", () => {
  const kit = recoveryText({
    server: "https://notes.example.com",
    space: "a".repeat(48),
    ownerRoot: Buffer.alloc(32, 7).toString("base64"),
  });
  const parsed = readRecoveryText("\uFEFF" + kit.replaceAll("\n", "\r\n"));
  assert.equal(parsed.server, "https://notes.example.com");
  assert.equal(parsed.space, "a".repeat(48));
  assert.equal(
    parseRecoveryKey(parsed.key),
    Buffer.alloc(32, 7).toString("base64"),
  );
  assert.equal(readRecoveryText(parsed.key.toLowerCase()).key, parsed.key);
  assert(!supported("Private/cobalt-sync-recovery-1234abcd-0 (2).txt"));
  assert(supported("Private/notes.txt"));
  for (const bad of [
    kit + "Server: https://other.example.com",
    kit.replace("Recovery key: ", "Recovery key: Z"),
    "A".repeat(5000),
  ])
    assert.throws(() => readRecoveryText(bad));
});

test("records written before the vault key was replaced still open", () => {
  const [a] = clients(1).devices;
  const before = seal(a, "change", { note: "old" });
  const secret = randomBytes(32).toString("base64");
  const info = Buffer.from(
    JSON.stringify(["cobalt/pq2/epoch", a.space, 1, "history"]),
  );
  const iv = randomBytes(12);
  const key = hkdf(Buffer.from(secret, "base64"), iv, info, 32);
  const history = Buffer.concat([
    iv,
    encrypt(key, iv, info, Buffer.from(JSON.stringify([a.secret]))),
  ]).toString("base64");
  const now = { ...a, secret, history, epoch: 1 };
  assert.deepEqual(open(now, before), { note: "old" });
  assert.deepEqual(open(now, seal(now, "change", 1)), 1);
  assert.throws(() =>
    open({ ...now, history: "AAAA" + history.slice(4) }, before),
  );
});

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

test("authenticator apps show the full name", async () => {
  const { uri } = await factors({ records: { put() {} } }).totpStart("test");
  assert(!uri.includes(" "));
  assert.equal(new URL(uri).searchParams.get("issuer"), "Cobalt Sync");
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

test("this device's own records open in today's and in the first format", () => {
  const [a, b] = clients(2).devices;
  const saved = sealLocal(a, "marks", { n: 1 });
  assert.deepEqual(openLocal(a, "marks", saved), { n: 1 });
  assert.throws(() => openLocal(a, "other", saved));
  assert.throws(() => openLocal(b, "marks", saved));
  const first = JSON.stringify(seal(a, "change", { n: 2 }));
  assert.deepEqual(openLocal(a, "marks", first), { n: 2 });
  assert.throws(() => openLocal(b, "marks", first), /Invalid local state/);
});

test("the last way to sign in cannot be removed", async () => {
  const data = new Map();
  const records = {
    get: (type, key) => data.get(type + "/" + key),
    put: (type, key, value) => void data.set(type + "/" + key, value),
    remove: (type, key) => data.delete(type + "/" + key),
    take: (type, key) => data.delete(type + "/" + key),
    list: (type) =>
      [...data].filter(([k]) => k.startsWith(type + "/")).map(([, v]) => v),
  };
  const f = factors({ records });
  const { secret } = await f.totpStart("test");
  await f.totpConfirm(totpCode(secret, Math.floor(Date.now() / 30000)));
  await assert.rejects(f.totpRemove(), /Add a sign-in passkey/);
  records.put("passkey", "one", { id: "one" });
  await f.totpRemove();
  await assert.rejects(f.passkeyRemove("one"), /Add another sign-in method/);
  records.put("passkey", "two", { id: "two" });
  await f.passkeyRemove("one");
  assert.deepEqual(
    (await f.summary()).passkeys.map((p) => p.id),
    ["two"],
  );
});
