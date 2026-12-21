import { validId } from "./wire.mjs";
import { memberShape } from "./pairing.mjs";
import { check, count, hash, json } from "./current-wire.mjs";
export function migrationRoster(plan) {
  const { token, space, epoch, head, members, owner } = plan;
  check(
    validId(token) &&
      validId(space) &&
      count(epoch) &&
      count(head) &&
      Array.isArray(members) &&
      members.length,
    "Invalid migration plan",
  );
  const keys = {},
    seen = new Set(),
    publicKeys = new Set();
  for (const m of members) {
    check(
      memberShape(m) && !seen.has(m.device) && !publicKeys.has(m.key),
      "Invalid migration member",
    );
    seen.add(m.device);
    publicKeys.add(m.key);
    if (!m.removed) keys[m.device] = m.key;
  }
  check(
    members.some((m) => !m.removed && m.device === owner && m.role === "owner"),
    "An active owner must export the snapshot",
  );
  return { space, epoch, keys };
}

export function planId({
  token,
  space,
  epoch,
  head,
  members,
  owner,
  rehearsal,
}) {
  return hash(
    json([
      rehearsal === true ? "cobalt/rehearsal/1" : "cobalt/migration/1",
      token,
      space,
      epoch,
      head,
      owner,
      members.map((m) => [
        m.device,
        m.key,
        m.role,
        m.name,
        m.label,
        m.tone,
        m.proof,
        m.removed || null,
      ]),
    ]),
  );
}
