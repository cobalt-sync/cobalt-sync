// A recovered owner first authenticates the original roster with its vault
// key, then verifies the unanimous initial checkpoint. Later additions can
// extend the public keys, never substitute an existing key.
import { trustedAtEpoch, memberTrusted } from "./pairing.mjs";
import { check, inspect, unanimous, isHash } from "./current-wire.mjs";
import { migrationRoster, planId } from "./activation-identity.mjs";

export function acceptAdded(c, added) {
  check(
    Array.isArray(added) && added.length <= 32,
    "Invalid additional owners",
  );
  const keys = { ...c.keys };
  for (const m of added) {
    check(
      memberTrusted(c.space, c.secret, m) && m.role === "owner" && !m.removed,
      "Unverified owner",
    );
    if (keys[m.device]) check(keys[m.device] === m.key, "Owner key conflict");
    else check(!Object.values(keys).includes(m.key), "Repeated owner key");
    keys[m.device] = m.key;
  }
  Object.assign(c.keys, keys);
}
export function recoveryPin(c, { plan, ready, added }) {
  const roster = migrationRoster(plan);
  check(
    !plan.rehearsal &&
      plan.space === c.space &&
      plan.epoch === (c.epoch ?? 0) &&
      plan.members.every((m) => trustedAtEpoch(c, m)),
    "Wrong recovery roster",
  );
  check(
    Array.isArray(ready) && ready.length === Object.keys(roster.keys).length,
  );
  const votes = ready.map((text) => Buffer.from(text, "base64"));
  const { data } = inspect(roster, "migration-ready", votes[0]);
  check(
    Array.isArray(data) &&
      data.length === 5 &&
      data[0] === planId(plan) &&
      isHash(data[3]),
    "Invalid initial checkpoint",
  );
  unanimous(roster, "migration-ready", votes, data);
  const keys = { ...roster.keys };
  acceptAdded({ ...c, keys }, added);
  check(
    keys[c.device] === c.keys[c.device] && !!keys[c.device],
    "New owner missing",
  );
  return { token: plan.token, initial: data[3], keys };
}
