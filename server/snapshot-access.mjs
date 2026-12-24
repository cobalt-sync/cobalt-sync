import { renderSVG } from "uqr";
import { id, validId } from "../shared/wire.mjs";
import { check } from "../shared/current-wire.mjs";
import { cleanText } from "../shared/pairing.mjs";
import { factors } from "./core/factors.mjs";
import { VaultError } from "./core/error.mjs";

// Only open links issued by the paired socket, or from an authenticated
// recovery attempt. Browser tokens never double as polling credentials.
export function dashboardAccess(
  db,
  members,
  invalidate,
  lastBackup = () => undefined,
  now = Date.now,
) {
  let policy = db.securityState();
  const enabled = () => !!policy.totp?.confirmed || policy.passkeys.length > 0;
  const allowed = (device) => !policy.removed.includes(device);
  const owner = (device) =>
    allowed(device) &&
    members().some((m) => m.device === device && m.role === "owner");
  check(
    policy.removed.every(
      (d) => validId(d) && members().some((m) => m.device === d),
    ) && members().some((m) => owner(m.device)),
    "Invalid vault access policy",
  );
  const links = new Map(),
    sessions = new Map(),
    waits = new Map();
  let failures = 0,
    reset = 0;
  // Recovery can be tried by anyone who has the kit or a removed device. Each
  // wrong code after the fifth doubles the wait, up to an hour.
  let wrong = 0,
    retry = 0;
  function prune() {
    for (const list of [links, sessions, waits])
      for (const [k, v] of list) if (v.until <= now()) list.delete(k);
  }
  function change(next, resetSessions = true) {
    db.saveSecurity(next);
    policy = next;
    if (resetSessions) {
      links.clear();
      sessions.clear();
      waits.clear();
      invalidate();
    }
  }
  function issue(device, purpose, origin, key) {
    check(
      validId(device) &&
        (purpose === "recover" ? typeof key === "string" : owner(device)),
    );
    check(typeof origin === "string" && origin.length <= 512);
    const url = new URL(origin);
    check(
      url.origin === origin &&
        (url.protocol === "https:" ||
          (url.protocol === "http:" && url.hostname === "127.0.0.1")),
    );
    if (purpose !== "dashboard" && !enabled()) return { approved: true };
    prune();
    check(links.size < 128 && waits.size < 128);
    const link = id(),
      wait = id(),
      until = now() + 120000;
    const entry = { origin, device, purpose, key, until, approved: false };
    links.set(link, entry);
    if (purpose !== "dashboard") waits.set(wait, entry);
    return { link, wait, purpose };
  }
  function approved(wait, device, purpose, consume, key) {
    const entry = waits.get(wait);
    check(
      entry &&
        entry.until > now() &&
        entry.device === device &&
        entry.purpose === purpose &&
        key === entry.key,
    );
    if (entry.approved && consume) waits.delete(wait);
    return entry.approved;
  }

  // Challenges and unconfirmed TOTP secrets are private to one browser
  // session. Only verified methods are persisted with the vault.
  function methods(session) {
    const temp = new Map();
    const get = (type, k) => {
      if (type === "passkey") return policy.passkeys.find((p) => p.id === k);
      if (type === "meta" && k === "totp") return policy.totp;
      const item = temp.get(type + "/" + k);
      if (item?.expires > now()) return item.data;
    };
    const remove = (type, k) => {
      if (type === "passkey")
        change({
          ...policy,
          passkeys: policy.passkeys.filter((p) => p.id !== k),
        });
      else if (type === "meta" && k === "totp")
        change({ ...policy, totp: null });
      else temp.delete(type + "/" + k);
    };
    return factors({
      records: {
        get,
        remove,
        list(type) {
          check(type === "passkey");
          return policy.passkeys;
        },
        take(type, k) {
          const result = get(type, k);
          if (result) remove(type, k);
          return result;
        },
        put(type, k, value, expires) {
          check(session.until > now());
          if (type === "passkey") {
            const old = get(type, k);
            check(!old || old.publicKey === value.publicKey);
            const passkeys = [
              ...policy.passkeys.filter((p) => p.id !== k),
              value,
            ];
            check(passkeys.length <= 12);
            change({ ...policy, passkeys }, !old || old.name !== value.name);
          } else if (type === "meta" && k === "totp") {
            change(
              { ...policy, totp: value },
              value.confirmed !== policy.totp?.confirmed,
            );
          } else {
            check(temp.size < 32 && expires > now());
            temp.set(type + "/" + k, { data: value, expires });
          }
        },
      },
    });
  }
  const info = async (s) => {
    const { totp, passkeys } = await s.factor.summary();
    if (!s.authenticated)
      return { verify: s.purpose, totp, passkey: passkeys.length > 0 };
    check(s.purpose === "dashboard" && owner(s.device));
    return {
      ...db.overview(),
      backup: lastBackup(),
      totp,
      passkeys,
      devices: members()
        .filter((m) => allowed(m.device))
        .map((m) => ({
          device: m.device,
          name: m.name,
          label: m.label,
          role: m.role,
          self: m.device === s.device,
        })),
    };
  };
  async function perform(origin, q) {
    prune();
    if (q.action === "open") {
      const entry = links.get(q.link);
      check(entry && entry.origin === origin && sessions.size < 128);
      links.delete(q.link);
      const session = id();
      const s = {
        ...entry,
        entry,
        authenticated: !enabled() && entry.purpose === "dashboard",
      };
      if (s.authenticated) s.until = now() + 300000;
      s.factor = methods(s);
      sessions.set(session, s);
      return { session, ...(await info(s)) };
    }
    const s = sessions.get(q.session);
    check(
      s && s.origin === origin && (s.purpose === "recover" || owner(s.device)),
    );
    const { factor } = s;
    const rpID = new URL(origin).hostname;
    if (q.action === "logout") {
      sessions.delete(q.session);
      return { done: true };
    }
    if (!s.authenticated) {
      if (q.action === "challenge")
        return factor.signInOptions({ rpID, purpose: "snapshot-" + s.purpose });
      check(q.action === "verify");
      if (now() >= reset) {
        reset = now() + 60000;
        failures = 0;
      }
      const recovering = s.purpose === "recover";
      const guess = recovering && !q.response;
      if (guess ? now() < retry : !recovering && failures >= 8)
        throw new VaultError(
          429,
          guess
            ? "Too many wrong codes. Wait and try again later."
            : "Wait a minute before trying again.",
        );
      // Count it before checking, so parallel attempts gain nothing.
      if (guess) {
        if (++wrong >= 5)
          retry = now() + Math.min(60, 2 ** (wrong - 5)) * 60000;
      } else if (!recovering) failures++;
      const ok = q.response
        ? await factor.signIn({
            rpID,
            origin,
            response: q.response,
            purpose: "snapshot-" + s.purpose,
          })
        : await factor.totpUse(q.code);
      if (!ok)
        throw new VaultError(403, "Check the code or wait for the next one.");
      if (guess) wrong = retry = 0;
      else if (!recovering) failures--;
      check(s.until > now());
      if (s.purpose !== "dashboard") {
        s.entry.approved = true;
        sessions.delete(q.session);
        return { approved: true };
      }
      s.authenticated = true;
      s.until = now() + 300000;
      return info(s);
    }
    check(s.purpose === "dashboard");
    switch (q.action) {
      case "status":
        return info(s);
      case "totp-start":
        check(!policy.totp);
        const { secret, uri } = await factor.totpStart(rpID);
        return { secret, qr: renderSVG(uri, { border: 3 }) };
      case "totp-confirm":
        check(!policy.totp);
        await factor.totpConfirm(q.code);
        break;
      case "totp-remove":
        await factor.totpRemove();
        break;
      case "register-options":
        return factor.registerOptions({
          rpID,
          userName: "Cobalt owner",
          first: true,
        });
      case "register":
        await factor.register({
          origin,
          rpID,
          response: q.response,
          name: cleanText(q.name, 40) || "Passkey",
          first: true,
        });
        break;
      case "rename":
        check(cleanText(q.name, 40));
        await factor.passkeyRename(q.id, cleanText(q.name, 40));
        sessions.delete(q.session);
        break;
      case "passkey-remove":
        await factor.passkeyRemove(q.id);
        break;
      case "remove":
        check(
          enabled() &&
            s.device !== q.device &&
            allowed(q.device) &&
            members().some((m) => m.device === q.device),
        );
        change({ ...policy, removed: [...policy.removed, q.device] });
        break;
      default:
        throw Error("Unsupported action");
    }
    return { done: true };
  }
  // Serialize verification and policy updates so two sign-ins cannot race a
  // removal, reuse an OTP or concurrently remove the last sign-in method.
  let queue = Promise.resolve();
  function dashboard(origin, q) {
    const result = queue.then(() => perform(origin, q));
    queue = result.catch(() => {});
    return result;
  }
  return {
    issue,
    approved,
    purpose: (wait) => waits.get(wait)?.purpose,
    allowed,
    protected: enabled,
    removed: () => [...policy.removed],
    // Opened on the server for an owner who has no device left.
    kitOpen: () => policy.kitUntil > now(),
    closeKit: () => {
      const { kitUntil: _, ...rest } = policy;
      if (policy.kitUntil) change(rest);
    },
    dashboard,
  };
}
