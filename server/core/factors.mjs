import { productName } from "../../shared/product.mjs";
import {
  generateRegistrationOptions,
  verifyRegistrationResponse,
  generateAuthenticationOptions,
  verifyAuthenticationResponse,
} from "@simplewebauthn/server";
import { sha1 } from "@noble/hashes/legacy.js";
import { hmac as hmacRaw } from "@noble/hashes/hmac.js";
import { randomBytes, same } from "../../shared/crypto.mjs";
import { VaultError } from "./vault.mjs";

// Second factors for the people who manage a vault: passkeys (Face ID,
// Touch ID, Windows Hello, phones, and hardware keys like YubiKey) and
// authenticator-app codes (TOTP, RFC 6238). Once any is set up, they guard
// dashboard sign-in and approve every new device. Portable.
//
// They protect who may manage and join. Notes stay protected by the vault
// key on devices, which these never touch.

const fail = (status, message) => {
  throw new VaultError(status, message);
};
const minute = 60_000;

// ---- Authenticator codes ---------------------------------------------------
const b32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32(bytes) {
  let bits = 0,
    value = 0,
    out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += b32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits) out += b32[(value << (5 - bits)) & 31];
  return out;
}
function unbase32(text) {
  let bits = 0,
    value = 0;
  const out = [];
  for (const c of text) {
    const i = b32.indexOf(c);
    if (i < 0) throw Error("Invalid base32");
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}
export function totpCode(secret, step) {
  const counter = new Uint8Array(8);
  new DataView(counter.buffer).setBigUint64(0, BigInt(step));
  const mac = hmacRaw(sha1, unbase32(secret), counter);
  const offset = mac[19] & 15;
  const n =
    ((mac[offset] & 127) << 24) |
    (mac[offset + 1] << 16) |
    (mac[offset + 2] << 8) |
    mac[offset + 3];
  return String(n % 1_000_000).padStart(6, "0");
}
/** @returns the matching time step, or 0. Accepts one step of clock drift. */
export function totpCheck(secret, code, after = 0, now = Date.now()) {
  if (typeof code !== "string" || !/^\d{6}$/.test(code)) return 0;
  const current = Math.floor(now / 30_000);
  for (const step of [current, current - 1, current + 1])
    // Each code works once: never accept a step at or before the last used.
    if (step > after && same(totpCode(secret, step), code)) return step;
  return 0;
}

// ---- Factors over records ----------------------------------------------------
export function factors({ records, rpName = productName }) {
  const credentials = () => records.list("passkey");
  const totp = () => records.get("meta", "totp");
  let codeQueue = Promise.resolve();
  const self = {
    async enabled() {
      return (
        Boolean((await totp())?.confirmed) || (await credentials()).length > 0
      );
    },
    async summary() {
      const t = await totp();
      return {
        totp: Boolean(t?.confirmed),
        passkeys: (await credentials()).map(({ id, name, created, used }) => ({
          id,
          name,
          created,
          used,
        })),
      };
    },

    // Authenticator app ------------------------------------------------------
    async totpStart(label) {
      const secret = base32(randomBytes(20));
      await records.put(
        "meta",
        "totp-pending",
        { secret },
        Date.now() + 10 * minute,
      );
      const uri =
        "otpauth://totp/" +
        encodeURIComponent(`${productName}:` + label) +
        "?secret=" +
        secret +
        `&issuer=${encodeURIComponent(productName)}&algorithm=SHA1&digits=6&period=30`;
      return { secret, uri };
    },
    async totpConfirm(code) {
      const pending = await records.get("meta", "totp-pending");
      if (!pending) fail(400, "Start again: the setup expired");
      const step = totpCheck(pending.secret, code);
      if (!step)
        fail(400, "That code didn’t match. Check the time on your phone.");
      await records.put("meta", "totp", {
        secret: pending.secret,
        confirmed: Date.now(),
        step,
      });
      await records.remove("meta", "totp-pending");
    },
    async totpRemove() {
      if (!(await credentials()).length)
        fail(
          409,
          "Add a sign-in passkey before turning off your authenticator app.",
        );
      await records.remove("meta", "totp");
    },
    /** Verify and use up a code. */
    totpUse(code) {
      const result = codeQueue.then(async () => {
        const t = await totp();
        if (!t?.confirmed) return false;
        const step = totpCheck(t.secret, code, t.step);
        if (!step) return false;
        await records.put("meta", "totp", { ...t, step });
        return true;
      });
      codeQueue = result.catch(() => {});
      return result;
    },

    // Passkeys and security keys ---------------------------------------------
    async registerOptions({ rpID, userName, first = false }) {
      const existing = await credentials();
      const options = await generateRegistrationOptions({
        rpName,
        rpID,
        userName,
        userDisplayName: userName,
        // One stable user per vault, so a new passkey replaces nothing.
        userID: new TextEncoder().encode("tandem-owner"),
        attestationType: "none",
        excludeCredentials: existing.map((c) => ({
          id: c.id,
          transports: c.transports,
        })),
        authenticatorSelection: {
          residentKey: "preferred",
          userVerification: first ? "required" : "preferred",
        },
      });
      await challenge(first ? "first-owner" : "register", options.challenge);
      return options;
    },
    async register({ response, origin, rpID, name, first = false }) {
      const expectedChallenge = await takeChallenge(
        first ? "first-owner" : "register",
        response,
      );
      const result = await verifyRegistrationResponse({
        response,
        expectedChallenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        requireUserVerification: first,
      }).catch(() => fail(400, "That passkey could not be verified"));
      if (!result.verified) fail(400, "That passkey could not be verified");
      const c = result.registrationInfo.credential;
      await records.put("passkey", c.id, {
        id: c.id,
        publicKey: Buffer.from(c.publicKey).toString("base64url"),
        counter: c.counter,
        transports: c.transports ?? [],
        name: String(name || "Passkey").slice(0, 40),
        created: Date.now(),
      });
    },
    async passkeyRename(id, name) {
      const stored = await records.get("passkey", String(id));
      if (!stored) fail(404, "This passkey is no longer registered.");
      await records.put("passkey", stored.id, { ...stored, name });
    },
    async passkeyRemove(id) {
      if (!(await totp())?.confirmed && (await credentials()).length === 1)
        fail(
          409,
          "Add another sign-in method before removing your last passkey.",
        );
      if (!(await records.take("passkey", String(id))))
        fail(404, "This passkey is no longer registered.");
    },
    async signInOptions({ rpID, purpose = "signin" }) {
      const existing = await credentials();
      if (!existing.length) fail(404, "No passkeys are set up");
      const options = await generateAuthenticationOptions({
        rpID,
        userVerification: purpose === "signin" ? "preferred" : "required",
        // Listing them lets non-discoverable hardware keys work too.
        allowCredentials: existing.map((c) => ({
          id: c.id,
          transports: c.transports,
        })),
      });
      await challenge(purpose, options.challenge);
      return options;
    },
    /** @returns true when a registered passkey signed this challenge. */
    async signIn({ response, origin, rpID, purpose = "signin" }) {
      const expectedChallenge = await takeChallenge(purpose, response);
      const stored =
        response?.id && (await records.get("passkey", String(response.id)));
      if (!stored) fail(403, "This passkey isn’t registered here");
      const result = await verifyAuthenticationResponse({
        response,
        expectedChallenge,
        expectedOrigin: origin,
        expectedRPID: rpID,
        credential: {
          id: stored.id,
          publicKey: Buffer.from(stored.publicKey, "base64url"),
          counter: stored.counter,
          transports: stored.transports,
        },
        requireUserVerification: purpose !== "signin",
      }).catch(() => fail(403, "That passkey could not be verified"));
      if (!result.verified) fail(403, "That passkey could not be verified");
      await records.put("passkey", stored.id, {
        ...stored,
        counter: result.authenticationInfo.newCounter,
        used: Date.now(),
      });
      return true;
    },
    reset: async () => {
      await records.remove("meta", "totp-pending");
      await records.remove("setup", "first-device");
      await records.remove("meta", "totp");
      for (const c of await credentials())
        await records.remove("passkey", c.id);
    },
  };
  // Challenges are single use and short lived.
  async function challenge(kind, value) {
    await records.put(
      "challenge",
      kind + ":" + value,
      { kind },
      Date.now() + 5 * minute,
    );
  }
  async function takeChallenge(kind, response) {
    let client;
    try {
      const data = Buffer.from(
        response.response.clientDataJSON,
        "base64url",
      ).toString("utf8");
      client = JSON.parse(data).challenge;
    } catch {
      fail(400, "Invalid passkey response");
    }
    if (
      typeof client !== "string" ||
      !(await records.take("challenge", kind + ":" + client))
    )
      fail(400, "This request expired. Try again.");
    return client;
  }
  return self;
}
