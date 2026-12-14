import {
  randomBytes,
  sha256Hex,
  validPublicKey,
} from "../../shared/crypto.mjs";
import { validResponse, enrollment, requestId } from "../../shared/scan.mjs";
import { validId, validSignature, id as newId } from "../../shared/wire.mjs";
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
import { passkeyName, validWrap } from "../../shared/recovery.mjs";
import { verifyRotation } from "../../shared/rotation.mjs";
import { ownerChecks } from "./owner-check.mjs";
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
      (!invite.requestId ||
        (pairingRequest?.offer?.invite === invite.id &&
          pairingRequest.source === invite.ticketKey &&
          pairingRequest.id === invite.requestId)) &&
      (invite.epoch ?? 0) === chain.length &&
      (invite.expires === undefined || invite.expires > Date.now())
    );
  }
  // Older invitations could be issued or approved without verification.
  const currentInvite = (record) => record?.policy === 2 && current(record);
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

  async function newSession(device, strong, passkeyId = undefined) {
    const t = token();
    const expires = Date.now() + 12 * 60 * minute;
    await records.put(
      "session",
      tokenHash("session", t),
      { device, strong, passkeyId },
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
    return record;
  }
  // A single short-lived request per vault. Only the ticket holder can
  // collect the offer. Restart, removal or expiry cancels a pending request.
  let pairingRequest;
  const waiting = () =>
    current(pairingRequest) && !pairingRequest.offer
      ? pairingRequest
      : undefined;
  async function recoveryKeys() {
    const saved = await records.get("meta", "recoveryKeys");
    return current(saved) ? saved.keys : [];
  }
  // Only a reference and label go to the dashboard. The encrypted recovery
  // material requires a dashboard ticket or the passkey-specific lookup.
  function lookupHash(value) {
    if (typeof value !== "string" || !/^[a-f0-9]{64}$/.test(value))
      fail(400, "Invalid passkey lookup.");
    return tokenHash("prf-lookup", value);
  }
  const recoveryId = (k) => tokenHash("recovery-passkey", k.credential);
  const recoveryLabel = (k) =>
    k.name || "Recovery passkey " + recoveryId(k).slice(0, 6);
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
        request: waiting()?.id,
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
    async firstDeviceCode() {
      dynamic();
      if (!guided || space || !(await factors.enabled()))
        fail(409, "Setup unavailable");
      const code = newSetupCode();
      const expires = Date.now() + setupMinutes * minute;
      await records.put(
        "setup",
        "first-device",
        { hash: codeHash(code), expires },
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
          current.passkeyRequired === false ||
          !(await factors.enabled())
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
    async recoveryTicket(proof) {
      dynamic();
      unlocked();
      if (!space) fail(409, "Set up this server first.");
      if (proof) await factors.signIn(proof);
      const ticket = newId(),
        until = Date.now() + 5 * minute,
        epoch = chain.length;
      await records.put("restore", ticketKey(ticket), { epoch, until }, until);
      return { ticket, space, epoch, until };
    },
    async recoveryInfo(ticket, lookup) {
      dynamic();
      if (lookup !== undefined) {
        if (ticket !== undefined) fail(400, "Choose one recovery method.");
        unlocked();
        const hash = lookupHash(lookup);
        const key = (await recoveryKeys()).find((k) => k.lookupHash === hash);
        if (!key)
          fail(
            404,
            "No matching recovery passkey. Try another or use your recovery kit.",
          );
        return {
          space,
          epoch: chain.length,
          wraps: [{ credential: key.credential, box: key.box }],
        };
      }
      if (ticket !== undefined) await checkTicket(ticket);
      return {
        space,
        epoch: chain.length,
        ...(ticket !== undefined
          ? {
              approvers: [...members.values()]
                .filter((m) => active(m.device)?.role === "owner")
                .map((m) => m.label || "Owner device"),
              wraps: (await recoveryKeys()).map(({ credential, box }) => ({
                credential,
                box,
              })),
            }
          : {}),
      };
    },
    async deviceRequest({ ticket, id, key, label, cancel }) {
      dynamic();
      const record = await checkTicket(ticket);
      const source = ticketKey(ticket);
      if (typeof id !== "string" || !/^[a-f0-9]{64}$/.test(id))
        fail(400, "Invalid device request.");
      if (key !== undefined) {
        if (record.started || !validPublicKey(key))
          fail(409, "Create a new code on the dashboard.");
        if (current(pairingRequest))
          fail(409, "Another device is waiting. Finish that request first.");
        await records.put(
          "restore",
          source,
          { ...record, started: true },
          record.until,
        );
        pairingRequest = {
          id,
          source,
          key,
          label: typeof label === "string" ? label.slice(0, 40) : "Device",
          expires: record.until,
          epoch: record.epoch,
        };
        changed();
      }
      if (
        !current(pairingRequest) ||
        pairingRequest.source !== source ||
        pairingRequest.id !== id
      )
        fail(410, "This request ended. Start again.");
      if (cancel) {
        if (pairingRequest.offer)
          await records.remove("invite", pairingRequest.offer.invite);
        pairingRequest = undefined;
        changed();
        return {};
      }
      return { offer: pairingRequest.offer };
    },
    async requester(by, id) {
      const r = waiting();
      if (!r || active(by)?.role !== "owner" || r.id !== id)
        fail(403, "This request is no longer available.");
      return { request: { id, key: r.key, label: r.label, until: r.expires } };
    },
    async securitySummary() {
      return {
        ...(await factors.summary()),
        recovery: (await recoveryKeys()).map((k) => ({
          id: recoveryId(k),
          name: recoveryLabel(k),
          created: k.created,
        })),
      };
    },
    async keyNames(by) {
      if (active(by)?.role !== "owner")
        fail(403, "Only owners can view passkeys.");
      const { passkeys, recovery, totp } = await vault.securitySummary();
      return {
        protected: !!passkeys.length || totp,
        signIn: passkeys.map((k) => k.name),
        recovery: recovery.map((k) => k.name),
      };
    },
    // Called within the same serialized owner and step-up check as sign-in keys.
    async changeRecoveryPasskey(id, name = undefined) {
      unlocked();
      const keys = await recoveryKeys();
      const index = keys.findIndex((k) => recoveryId(k) === id);
      if (index < 0)
        fail(404, "This recovery passkey is no longer registered.");
      if (name === undefined) keys.splice(index, 1);
      else keys[index] = { ...keys[index], name };
      await records.put("meta", "recoveryKeys", { epoch: chain.length, keys });
    },
    async recoveryPasskey(by, epoch, record) {
      dynamic();
      unlocked();
      if (active(by)?.role !== "owner")
        fail(403, "Only an owner device can add a recovery passkey.");
      if (epoch !== chain.length || !validWrap(record))
        fail(400, "Check the current recovery kit and try again.");
      const name = passkeyName(record.name);
      if (record.name !== undefined && !name)
        fail(400, "Use a name with 1 to 40 characters.");
      const hash =
        record.lookup === undefined ? undefined : lookupHash(record.lookup);
      const keys = await recoveryKeys();
      if (
        keys.length >= 12 ||
        (hash && keys.some((k) => k.lookupHash === hash)) ||
        keys.some((k) => k.credential === record.credential)
      )
        fail(
          409,
          "This passkey is already enrolled or the vault has 12 recovery passkeys.",
        );
      await records.put("meta", "recoveryKeys", {
        epoch,
        keys: [
          ...keys,
          {
            credential: record.credential,
            box: record.box,
            ...(name ? { name } : {}),
            ...(hash ? { lookupHash: hash } : {}),
            created: Date.now(),
          },
        ],
      });
      return { count: keys.length + 1, directRecovery: !!hash };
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
      if (ticket !== undefined) {
        const source = ticketKey(ticket);
        await records.remove("restore", source);
        if (pairingRequest?.source === source) {
          if (pairingRequest.offer)
            await records.remove("invite", pairingRequest.offer.invite);
          pairingRequest = undefined;
        }
      }
      await save({
        ...publicMember(member),
        added: Date.now(),
        by: "recovery",
      });
      return vault.history();
    },

    // ---- More devices and people -----------------------------------------
    async invite(by, record, offer = undefined) {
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
      if (!owner(by)) fail(403, "Ask a vault owner for a new invitation.");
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
          role !== active(by).role ||
          pair !== sha256Hex(active(by).key) ||
          expires > Date.now() + 5 * minute
        )
          fail(400, "Create a fresh device QR code");
      }
      if (offer !== undefined) {
        const r = waiting();
        if (
          !r ||
          !pair ||
          role !== "owner" ||
          active(by)?.role !== "owner" ||
          offer?.id !== r.id ||
          expires > r.expires ||
          typeof offer.cipher !== "string" ||
          offer.cipher.length > 4096
        )
          fail(409, "This device request has ended.");
      }
      const stored = {
        policy: 2,
        requestId: offer?.id,
        ticketKey: offer && pairingRequest.source,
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
      if (offer)
        pairingRequest.offer = {
          invite: id,
          cipher: offer.cipher,
          pair,
          until: expires,
        };
      changed();
    },
    // A device link requires the issuer's signature over this recipient.
    // A person link has no live issuer, so keep the configured second factor.
    async readInvite(id, auth, code, request) {
      dynamic();
      let invite = validId(id) && (await records.get("invite", id));
      if (
        !currentInvite(invite) ||
        typeof auth !== "string" ||
        authHash(auth) !== invite.authHash
      )
        fail(404, "This invite link is wrong, used or expired");
      if (!invite.pair && !invite.approved && (await factors.enabled())) {
        if (!code) fail(401, "Verify your identity to accept this invitation.");
        if (!(await factors.totpUse(code))) {
          // A leaked link alone can't be brute forced: five wrong codes end it.
          const misses = (invite.misses ?? 0) + 1;
          if (misses >= 5) {
            await records.remove("invite", id);
            if (invite.requestId) pairingRequest = undefined;
          } else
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
        if (invite.requestId && invite.requestId !== requestId(request))
          fail(403, "This is a different device.");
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
      if (
        !currentInvite(invite) ||
        !invite.pair ||
        !active(by) ||
        invite.by !== by
      )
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
    /** A passkey can release a person invitation, never a device grant. */
    async approveInvite(id) {
      const invite = validId(id) && (await records.get("invite", id));
      if (!currentInvite(invite)) fail(404, "This invite is used or expired");
      if (invite.pair)
        fail(400, "Enter the code in Obsidian on the connected device.");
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
      if (
        !currentInvite(peek) ||
        typeof auth !== "string" ||
        authHash(auth) !== peek.authHash
      )
        fail(404, "This invite link is wrong, used or expired");
      if (!peek.pair && !peek.approved && (await factors.enabled()))
        fail(401, "Verify your identity to accept this invitation.");
      if (
        peek.pair &&
        (!peek.packet ||
          active(peek.by)?.role !== peek.role ||
          peek.request?.key !== member.key ||
          peek.request?.device !== member.device)
      )
        fail(403, "This device was not approved.");
      if (!validSignature(member.key, enrollment(id, member), sig))
        fail(403, "Invalid device signature");
      const invite = await records.take("invite", id);
      if (!currentInvite(invite) || authHash(auth) !== invite.authHash)
        fail(404, "This invite link is wrong, used or expired");
      if (member.role !== invite.role)
        fail(400, "Role does not match the invite");
      if (invite.requestId) {
        if (
          pairingRequest?.offer?.invite !== id ||
          pairingRequest.source !== invite.ticketKey ||
          !current(await records.take("restore", invite.ticketKey))
        )
          fail(410, "Start a new device request.");
        pairingRequest = undefined;
      }
      await save({ ...publicMember(member), added: Date.now(), by: invite.by });
      return vault.history();
    },
    invites: async () =>
      fixed
        ? []
        : (await records.list("invite"))
            .filter(currentInvite)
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
      if (pairingRequest?.offer?.invite === id) pairingRequest = undefined;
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
    async rotate(by, r, replace = false) {
      dynamic();
      if (
        (replace ? !!pending : !pending) ||
        !active(by) ||
        !owner(by) ||
        r?.by !== by
      )
        fail(409, "No key update expected");
      try {
        verifyRotation(
          r,
          space,
          chain.length,
          vault.roster(),
          replace ? null : pending,
        );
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
    passkeySession: (id) => newSession("passkey", true, id),
    async session(sessionToken) {
      if (typeof sessionToken !== "string" || !sessionToken) return undefined;
      const s = await records.get(
        "session",
        tokenHash("session", sessionToken),
      );
      if (!s) return undefined;
      if (
        s.device === "passkey" &&
        (!s.passkeyId || !(await records.get("passkey", s.passkeyId)))
      )
        return undefined;
      const special = s.device === "operator" || s.device === "passkey";
      if (!special && !active(s.device)) return undefined;
      return {
        device: s.device,
        owner: special || owner(s.device),
        strong: Boolean(s.strong),
        passkeyId: s.passkeyId,
      };
    },
    endSession: (sessionToken) =>
      records.remove("session", tokenHash("session", String(sessionToken))),
  };
  // Check and execute under one writer lock. Capture the unqueued methods
  // here so they never recursively wait on the same lock.
  const checks = ownerChecks(vault, fail);
  const { invite, pairing, remove, recoveryPasskey, rotate } = vault;
  vault.verifyOwner = (body, step, place) =>
    serialize(() => checks.browser(body, step, place));
  vault.manage = (by, m) =>
    serialize(async () => {
      const member = active(by);
      if (!member) fail(403, "This device is no longer connected.");
      const ownerDevice = member.role === "owner";
      const requireOwner = async (target) => {
        if (!ownerDevice) fail(403, "Use an owner device.");
        await checks.consume(by, m.verification, m.type, target);
      };
      switch (m.type) {
        case "ownerCheck":
          return m.token === undefined
            ? checks.begin(by, m)
            : checks.status(by, m.token, m.cancel);
        case "kit":
          await requireOwner("");
          unlocked();
          if (m.epoch !== chain.length) fail(409, "Open the latest kit.");
          return { reveal: true };
        case "replaceKit":
          await requireOwner(sha256Hex(JSON.stringify(m.rotation ?? null)));
          return rotate(by, m.rotation, true);
        case "recoveryPasskey":
          await requireOwner(sha256Hex(JSON.stringify(m.record ?? null)));
          return recoveryPasskey(by, m.epoch, m.record);
        case "remove":
          if (ownerDevice || by !== m.device) await requireOwner(m.device);
          return remove(by, m.device);
        case "invite":
          if (!m.invite?.pair) await requireOwner(m.invite?.id);
          else await checks.requireMethod();
          return invite(by, m.invite, m.offer);
        case "pairing":
          if (m.packet !== undefined) await requireOwner(m.id);
          return pairing(by, m.id, m.packet);
        default:
          fail(400, "Unknown device action.");
      }
    });
  for (const name of [
    "claim",
    "recover",
    "recoveryPasskey",
    "recoveryTicket",
    "recoveryInfo",
    "deviceRequest",
    "requester",
    "keyNames",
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
