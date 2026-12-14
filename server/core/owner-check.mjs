import { id, validId } from "../../shared/wire.mjs";

// One pending confirmation per device. Restart, expiry, loss of ownership
// and every change of epoch invalidate it. Called under the vault writer lock.
export function ownerChecks(vault, fail) {
  const pending = new Map();
  const titles = new Map([
    ["kit", "View recovery kit"],
    ["replaceKit", "Replace recovery key"],
    ["pairing", "Approve a new device"],
    ["remove", "Remove a device"],
    ["invite", "Invite someone"],
    ["recoveryPasskey", "Add a recovery passkey"],
  ]);
  function current(token, by) {
    const c = pending.get(by);
    if (
      !c ||
      !validId(token) ||
      c.token !== token ||
      Date.now() >= c.until ||
      c.epoch !== vault.epoch ||
      vault.pending ||
      vault.member(by)?.role !== "owner"
    )
      fail(403, "Verification expired. Try again in Obsidian.");
    return c;
  }

  async function requireMethod() {
    if (!(await vault.factors.enabled()))
      fail(
        403,
        "Set up a sign-in passkey or authenticator app first. Open the dashboard for instructions.",
      );
  }
  return {
    requireMethod,
    async begin(by, { action, target, epoch }) {
      const member = vault.member(by);
      if (
        member?.role !== "owner" ||
        epoch !== vault.epoch ||
        vault.pending ||
        !titles.has(action) ||
        typeof target !== "string" ||
        target.length > 64
      )
        fail(403, "Reconnect an owner device and try again.");
      pending.delete(by);
      await requireMethod();
      const token = id();
      pending.set(by, {
        token,
        by,
        action,
        target,
        epoch,
        until: Date.now() + 120000,
        attempts: 0,
      });
      return { token };
    },
    status(by, token, cancel) {
      const c = current(token, by);
      if (cancel) pending.delete(by);
      return { verified: !!c.verified && !cancel };
    },
    async browser({ token, response, code }, step, place) {
      const { by } = [...pending.values()].find((c) => c.token === token) ?? {};
      const c = current(token, by);
      if (c.verified) fail(409, "Already verified. Return to Obsidian.");
      const purpose = "owner:" + token;
      const factors = vault.factors;
      if (step === "info") {
        const { passkeys, totp } = await factors.summary();
        return {
          title: titles.get(c.action),
          label: vault.member(by).label,
          passkeys: !!passkeys.length,
          totp,
        };
      }
      if (step === "options")
        return factors.signInOptions({ ...place, purpose });
      if (++c.attempts >= 5) pending.delete(by);
      if (response) await factors.signIn({ ...place, purpose, response });
      else if (typeof code !== "string" || !(await factors.totpUse(code)))
        fail(403, "That code didn’t match. Try a new code.");
      c.verified = true;
      c.until = Math.min(c.until, Date.now() + 30000);
      pending.set(by, c);
      return { ok: true };
    },
    async consume(by, token, action, target) {
      await requireMethod();
      const c = current(token, by);
      if (!c.verified || c.action !== action || c.target !== target)
        fail(403, "Verify this action in Obsidian first.");
      pending.delete(by);
    },
  };
}
