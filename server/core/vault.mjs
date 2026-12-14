import {
  randomBytes,
  sha256Hex,
  validPublicKey,
} from "../../shared/crypto.mjs";
import { validResponse, enrollment } from "../../shared/scan.mjs";
import { validId, validSignature } from "../../shared/wire.mjs";
import {
  codeHash,
  normalCode,
  newSetupCode,
  memberShape,
  publicMember,
  authHash,
  recoveryHash,
  roles,
} from "../../shared/pairing.mjs";
import { validWrap } from "../../shared/recovery.mjs";
import { id as newId } from "../../shared/wire.mjs";
import { verifyRotation } from "../../shared/rotation.mjs";
import { factors as makeFactors } from "./factors.mjs";

// Who belongs to this vault, and how new devices get in. Portable: runs in
// the Node server and, later, in one Cloudflare Durable Object per vault.
//
// The server never holds the vault key. It stores member public keys and
// MACed roster entries it cannot forge, encrypted invites it cannot open,
// and hashes of one-time codes.
export class VaultError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const fail = (status, message) => {
  throw new VaultError(status, message);
};
const token = () => randomBytes(32).toString("base64url");
const tokenHash = (kind, t) => sha256Hex("tandem/1/" + kind + "|", String(t));
const minute = 60_000;
export const setupMinutes = 5;

/**
 * @param {object} o
 * @param {object} o.records storage.records
 * @param {{space:string, keys:Record<string,string>}} [o.roster] fixed lab roster
 */
export async function openVault({ records, roster, guided = false }) {
  const fixed = Boolean(roster);
  const factors = makeFactors({ records });
  let space = roster?.space ?? (await records.get("meta", "space"))?.space;
  // Members are few and change rarely: keep them in memory.
  const members = new Map();
  if (fixed)
    for (const [device, key] of Object.entries(roster.keys))
      members.set(device, { device, key, role: "owner" });
  else for (const m of await records.list("member")) members.set(m.device, m);
  // One durable record commits the signed roster, key envelopes, recovery
  // verifier and upload barrier together. Original rows also track last seen.
  const epochs = fixed ? undefined : await records.get("meta", "epochs");
  let chain = epochs?.chain ?? [];
  let pending = epochs?.pending;
  function applyLatest() {
    for (const m of chain.at(-1)?.after ?? []) {
      const prior = members.get(m.device);
      members.set(m.device, { ...prior, ...m });
    }
  }
  applyLatest();
  for (const m of members.values())
    if (!validPublicKey(m.key))
      throw Error(
        "Incompatible device keys. Keep this storage with its original build. Start PQ2 with fresh storage.",
      );
  function current(invite) {
    return (
      invite &&
      !pending &&
      (invite.epoch ?? 0) === chain.length &&
      (invite.expires === undefined || invite.expires > Date.now())
    );
  }
  function unlocked() {
    if (pending)
      fail(
        409,
        "Open Obsidian on a remaining owner device to finish updating the vault key.",
      );
  }
  // The portable core has one writer per vault. Serialize membership and
  // appends so an in-flight join or old write cannot cross the cutoff.
  let tail = Promise.resolve();
  function serialize(run) {
    const result = tail.then(run);
    tail = result.catch(() => {});
    return result;
  }
  let changed = () => {};
  const dynamic = () => {
    if (fixed) fail(409, "This server uses a fixed lab roster");
  };
  const active = (device) => {
    const m = members.get(device);
    return m && device !== pending && !m.removed ? m : undefined;
  };
  async function save(m) {
    await records.put("member", m.device, m);
    members.set(m.device, m);
    changed();
  }
  // The server operator and passkey holders manage the vault as owners.
  const owner = (device) =>
    device === "operator" ||
    device === "passkey" ||
    active(device)?.role === "owner";

  async function newSession(device, strong) {
    const t = token();
    const expires = Date.now() + 12 * 60 * minute;
    await records.put(
      "session",
      tokenHash("session", t),
      { device, strong },
      expires,
    );
    return { token: t, expires };
  }

  const ticketKey = (value) => tokenHash("restore", value);
  async function checkTicket(ticket) {
    unlocked();
    const record =
      validId(ticket) && (await records.get("restore", ticketKey(ticket)));
    if (!current(record) || record.until <= Date.now())
      fail(
        410,
        "This code expired or was used. Create a new code on the dashboard.",
      );
  }
  async function recoveryKeys() {
    const saved = await records.get("meta", "recoveryKeys");
    return current(saved) ? saved.keys : [];
  }
  const vault = {
    fixed,
    serialize,
    get epoch() {
      return chain.length;
    },
    get pending() {
      return pending;
    },
    membership() {
      return {
        type: "members",
        members: vault.roster(),
        rotations: chain,
        pending,
      };
    },
    history() {
      return { epoch: chain.length, history: chain.at(-1)?.history };
    },
    factors,
    get space() {
      return space;
    },
    get claimed() {
      return Boolean(space);
    },
    onChange(run) {
      changed = run;
    },
    /** Public key of a device allowed to sign in now. */
    key: (device) => active(device)?.key,
    member: (device) => active(device),
    /** Roster sent to devices, removed members included for old history. */
    roster: () => (fixed ? undefined : [...members.values()].map(publicMember)),

    // ---- First device ----------------------------------------------------
    async newSetupCode(minutes = setupMinutes) {
      dynamic();
      if (space) fail(409, "This server is already set up");
      if (guided) fail(403, "Finish setup in your browser");
      const code = newSetupCode();
      const expires = Date.now() + Math.min(minutes, setupMinutes) * minute;
      await records.put("setup", codeHash(code), { expires }, expires);
      return { code, expires };
    },
    // Called under serialize after the pinned owner chooses a setup method.
    // Replace any previous QR. Legacy log codes live in a separate namespace.
    async firstDeviceCode({ passkeyRequired = true } = {}) {
      dynamic();
      if (!guided || space || passkeyRequired !== (await factors.enabled()))
        fail(409, "Setup unavailable");
      const code = newSetupCode();
      const expires = Date.now() + setupMinutes * minute;
      await records.put(
        "setup",
        "first-device",
        { hash: codeHash(code), expires, passkeyRequired },
        expires,
      );
      return { code, expires };
    },
    async setupExpiry(code) {
      if (space || !normalCode(code)) return;
      const saved = await records.get("setup", codeHash(code));
      return saved?.expires > Date.now() ? saved.expires : undefined;
    },
    async checkSetupCode(code) {
      return Boolean(await vault.setupExpiry(code));
    },
    async claim({ code, space: claimed, member, recovery }) {
      dynamic();
      if (!normalCode(code) || !validId(claimed) || !memberShape(member))
        fail(400, "Invalid setup request");
      if (typeof recovery !== "string" || !/^[0-9a-f]{64}$/.test(recovery))
        fail(400, "Invalid setup request");
      if (member.role !== "owner") fail(400, "The first device is the owner");
      if (space) fail(409, "This server is already set up");
      if (guided) {
        const current = await records.get("setup", "first-device");
        if (
          !current ||
          current.expires <= Date.now() ||
          current.hash !== codeHash(code) ||
          // A QR created before passkey enrollment cannot bypass it.
          (current.passkeyRequired ?? true) !== (await factors.enabled())
        )
          fail(403, "Open the server in your browser for a new link");
        await records.remove("setup", "first-device");
      } else if (!(await records.take("setup", codeHash(code))))
        fail(403, "This setup code is wrong or has expired");
      // Two valid codes at once: only the first claim wins.
      if (
        !(await records.add("meta", "space", {
          space: claimed,
          created: Date.now(),
        }))
      )
        fail(409, "This server is already set up");
      space = claimed;
      await records.put("meta", "recovery", { hash: recovery });
      await save({ ...publicMember(member), added: Date.now() });
    },

    // ---- Recovery: every device lost, recovery key in hand ----------------
    async recoveryTicket() {
      dynamic();
      unlocked();
      if (!space) fail(409, "Set up this server first.");
      const ticket = newId(),
        until = Date.now() + 5 * minute,
        epoch = chain.length;
      await records.put("restore", ticketKey(ticket), { epoch, until }, until);
      return { ticket, space, epoch, until };
    },
    async recoveryInfo(ticket) {
      dynamic();
      if (ticket !== undefined) await checkTicket(ticket);
      return {
        space,
        epoch: chain.length,
        ...(ticket !== undefined ? { wraps: await recoveryKeys() } : {}),
      };
    },
    async recoveryPasskey(by, epoch, record) {
      dynamic();
      unlocked();
      if (active(by)?.role !== "owner")
        fail(403, "Only an owner device can add a recovery passkey.");
      if (epoch !== chain.length || !validWrap(record))
        fail(400, "Check the current recovery kit and try again.");
      const keys = await recoveryKeys();
      if (
        keys.length >= 12 ||
        keys.some((k) => k.credential === record.credential)
      )
        fail(
          409,
          "This passkey is already enrolled or the vault has 12 recovery passkeys.",
        );
      await records.put("meta", "recoveryKeys", {
        epoch,
        keys: [...keys, { credential: record.credential, box: record.box }],
      });
      return { count: keys.length + 1 };
    },
    async recover({ auth, member, ticket }) {
      dynamic();
      unlocked();
      if (ticket !== undefined) await checkTicket(ticket);
      const stored = chain.length
        ? { hash: chain.at(-1).recovery }
        : space && (await records.get("meta", "recovery"));
      if (
        !stored ||
        typeof auth !== "string" ||
        recoveryHash(auth) !== stored.hash
      )
        fail(403, "That recovery key doesn’t match this server’s vault");
      if (!memberShape(member) || member.role !== "owner")
        fail(400, "Invalid device");
      if (members.has(member.device)) fail(409, "Device exists");
      if (ticket !== undefined)
        await records.remove("restore", ticketKey(ticket));
      await save({
        ...publicMember(member),
        added: Date.now(),
        by: "recovery",
      });
      return vault.history();
    },

    // ---- More devices and people -----------------------------------------
    async invite(by, record) {
      dynamic();
      unlocked();
      if (!active(by) || !current(record))
        fail(403, "Reconnect before inviting a device");
      const ok =
        record &&
        validId(record.id) &&
        /^[0-9a-f]{64}$/.test(record.authHash) &&
        typeof record.bundle === "string" &&
        record.bundle.length < 4096 &&
        /^[A-Za-z0-9+/=]+$/.test(record.bundle) &&
        roles.includes(record.role) &&
        Number.isSafeInteger(record.expires) &&
        record.expires > Date.now() &&
        record.expires <= Date.now() + 7 * 24 * 60 * minute;
      if (!ok) fail(400, "Invalid invite");
      if (record.role === "owner" && !owner(by))
        fail(403, "Only owners can invite owners");
      const label =
        typeof record.label === "string" ? record.label.slice(0, 60) : "";
      const {
        id,
        authHash: verifier,
        bundle,
        role,
        epoch,
        expires,
        pair,
      } = record;
      if (pair !== undefined || role === "owner") {
        if (
          pair !== sha256Hex(active(by).key) ||
          expires > Date.now() + 5 * minute
        )
          fail(400, "Create a fresh device QR code");
      }
      const stored = {
        id,
        authHash: verifier,
        bundle,
        role,
        epoch,
        expires,
        pair,
        label,
        by,
        created: Date.now(),
      };
      if (!(await records.add("invite", record.id, stored, record.expires)))
        fail(409, "Invite exists");
      changed();
    },
    /**
     * Release an encrypted invite to whoever holds the link. With passkeys or
     * an authenticator set up, the new device must also be approved: a code
     * from the authenticator app, or a passkey in the browser.
     */
    async readInvite(id, auth, code, request) {
      dynamic();
      let invite = validId(id) && (await records.get("invite", id));
      if (
        !current(invite) ||
        typeof auth !== "string" ||
        authHash(auth) !== invite.authHash
      )
        fail(404, "This invite link is wrong, used or expired");
      if (!invite.approved && (await factors.enabled())) {
        if (!code) fail(401, "Approve this device to continue");
        if (!(await factors.totpUse(code))) {
          // A leaked link alone can't be brute forced: five wrong codes end it.
          const misses = (invite.misses ?? 0) + 1;
          if (misses >= 5) await records.remove("invite", id);
          else
            await records.put(
              "invite",
              id,
              { ...invite, misses },
              invite.expires,
            );
          fail(
            403,
            misses >= 5
              ? "Too many wrong codes. Create a new invite."
              : "That code didn’t match",
          );
        }
        invite = { ...invite, approved: "code" };
        await records.put("invite", id, invite, invite.expires);
      }
      if (invite.pair) {
        if (
          !validId(request?.device) ||
          !validPublicKey(request.key) ||
          typeof request.mac !== "string" ||
          !/^[a-f0-9]{64}$/.test(request.mac)
        )
          fail(400, "Scan the device QR code again.");
        const { device, key, mac } = request;
        if (!invite.request) {
          invite.request = { device, key, mac };
          await records.put("invite", id, invite, invite.expires);
        } else if (
          device !== invite.request.device ||
          key !== invite.request.key ||
          mac !== invite.request.mac
        )
          fail(409, "This code is already in use. Create a new one.");
        if (!invite.packet) return { waiting: true };
        return {
          space,
          bundle: invite.bundle,
          ownerKey: active(invite.by)?.key,
          packet: invite.packet,
        };
      }
      return { space, bundle: invite.bundle, role: invite.role };
    },
    async pairing(by, id, packet) {
      const invite = validId(id) && (await records.get("invite", id));
      if (!current(invite) || !invite.pair || !active(by) || invite.by !== by)
        fail(404, "This pairing request expired. Create a new code.");
      if (packet !== undefined) {
        if (
          !invite.request ||
          invite.packet ||
          !validResponse(id, invite.request, packet, active(by).key)
        )
          fail(403, "This approval does not match the request.");
        const { box, sig } = packet;
        await records.put(
          "invite",
          id,
          { ...invite, packet: { box, sig } },
          invite.expires,
        );
      }
      return { scan: invite.request };
    },
    /** A passkey in the browser approved this invite. */
    async approveInvite(id) {
      const invite = validId(id) && (await records.get("invite", id));
      if (!current(invite)) fail(404, "This invite is used or expired");
      await records.put(
        "invite",
        id,
        { ...invite, approved: "passkey" },
        invite.expires,
      );
    },

    async join(id, auth, member, sig) {
      dynamic();
      if (!memberShape(member)) fail(400, "Invalid device");
      if (members.has(member.device)) fail(409, "Device exists");
      unlocked();
      const peek = validId(id) && (await records.get("invite", id));
      if (!peek?.approved && (await factors.enabled()))
        fail(401, "Approve this device to continue");
      if (
        !current(peek) ||
        typeof auth !== "string" ||
        authHash(auth) !== peek.authHash
      )
        fail(404, "This invite link is wrong, used or expired");
      if (
        peek.pair &&
        (!peek.packet ||
          peek.request?.key !== member.key ||
          peek.request?.device !== member.device)
      )
        fail(403, "This device was not approved.");
      if (!validSignature(member.key, enrollment(id, member), sig))
        fail(403, "Invalid device signature");
      const invite = await records.take("invite", id);
      if (!current(invite) || authHash(auth) !== invite.authHash)
        fail(404, "This invite link is wrong, used or expired");
      if (member.role !== invite.role)
        fail(400, "Role does not match the invite");
      await save({ ...publicMember(member), added: Date.now(), by: invite.by });
      return vault.history();
    },
    invites: async () =>
      fixed
        ? []
        : (await records.list("invite"))
            .filter(current)
            .map(({ id, role, label, by, created, expires }) => ({
              id,
              role,
              label,
              by,
              created,
              expires,
            })),
    async revoke(by, id) {
      dynamic();
      const invite = validId(id) && (await records.get("invite", id));
      if (!invite) return;
      if (invite.by !== by && !owner(by)) fail(403, "Not your invite");
      await records.remove("invite", id);
      changed();
    },
    /** Owners remove anyone; anyone may remove themselves. */
    async remove(by, device) {
      dynamic();
      unlocked();
      const m = active(device);
      if (!m) fail(404, "No such device");
      if (by !== device && !owner(by))
        fail(403, "Only owners can remove other devices");
      const owners = [...members.values()].filter(
        (x) => !x.removed && x.role === "owner",
      );
      if (m.role === "owner" && owners.length === 1)
        fail(409, "This is the last owner. Add another device first.");
      await records.put("meta", "epochs", { chain, pending: device });
      pending = device;
      changed();
    },
    async rotate(by, r) {
      dynamic();
      if (!pending || !active(by) || !owner(by) || r?.by !== by)
        fail(409, "No key update expected");
      try {
        verifyRotation(r, space, chain.length, vault.roster(), pending);
      } catch {
        fail(400, "Invalid vault key update");
      }
      const next = [...chain, r];
      await records.put("meta", "epochs", { chain: next });
      chain = next;
      pending = undefined;
      applyLatest();
      changed();
    },
    async seen(device) {
      const m = active(device);
      if (!m || fixed || (m.seen && Date.now() - m.seen < 5 * minute)) return;
      m.seen = Date.now();
      await records.put("member", device, m);
    },

    // ---- Dashboard sign-in -----------------------------------------------
    // A signed-in device (or `cobalt-sync login` on the server) asks for a short
    // one-time link; the browser trades it for a session cookie.
    async loginLink(device) {
      if (!owner(device) && !active(device)) fail(403, "Not a member");
      const t = token();
      const expires = Date.now() + 2 * minute;
      await records.put("login", tokenHash("login", t), { device }, expires);
      return t;
    },
    /**
     * Trade a one-time link for a session. With factors set up, a link from
     * Obsidian also needs an authenticator code (or use a passkey instead).
     * `cobalt-sync login` on the server needs none: a shell there is full control.
     */
    async startSession(loginToken, code) {
      const key =
        typeof loginToken === "string" && tokenHash("login", loginToken);
      const login = key && (await records.get("login", key));
      if (!login || (!owner(login.device) && !active(login.device)))
        fail(
          403,
          "This sign-in link is used or expired. Open the dashboard from Obsidian again.",
        );
      const protectedNow =
        login.device !== "operator" && (await factors.enabled());
      if (protectedNow) {
        if (!code)
          fail(
            401,
            "Enter the code from your authenticator app, or use a passkey",
          );
        if (!(await factors.totpUse(code))) fail(403, "That code didn’t match");
      }
      if (!(await records.take("login", key)))
        fail(403, "This sign-in link is used or expired.");
      return newSession(login.device, true);
    },
    /** Passkeys sign in on their own. */
    passkeySession: () => newSession("passkey", true),
    async session(sessionToken) {
      if (typeof sessionToken !== "string" || !sessionToken) return undefined;
      const s = await records.get(
        "session",
        tokenHash("session", sessionToken),
      );
      if (!s) return undefined;
      const special = s.device === "operator" || s.device === "passkey";
      if (!special && !active(s.device)) return undefined;
      return {
        device: s.device,
        owner: special || owner(s.device),
        strong: Boolean(s.strong),
      };
    },
    endSession: (sessionToken) =>
      records.remove("session", tokenHash("session", String(sessionToken))),
  };
  for (const name of [
    "claim",
    "recover",
    "recoveryPasskey",
    "recoveryTicket",
    "recoveryInfo",
    "join",
    "invite",
    "readInvite",
    "pairing",
    "approveInvite",
    "remove",
    "rotate",
    "seen",
    "revoke",
  ]) {
    const run = vault[name];
    vault[name] = (...args) => serialize(() => run(...args));
  }
  return vault;
}
