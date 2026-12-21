import { validId } from "./wire.mjs";
import { memberShape } from "./pairing.mjs";
import { check, count, hash, json } from "./current-wire.mjs";
export function vaultRoster(plan) {
  const { token, space, epoch, head, members, owner } = plan;
  check(
    validId(token) &&
      validId(space) &&
      count(epoch) &&
      count(head) &&
      Array.isArray(members) &&
      members.length,
    "Invalid vault plan",
  );
  const keys = {},
    seen = new Set(),
    publicKeys = new Set();
  for (const m of members) {
    check(
      memberShape(m) && !seen.has(m.device) && !publicKeys.has(m.key),
      "Invalid vault member",
    );
    seen.add(m.device);
    publicKeys.add(m.key);
    if (!m.removed) keys[m.device] = m.key;
  }
  check(
    members.some((m) => !m.removed && m.device === owner && m.role === "owner"),
    "Missing original owner",
  );
  return { space, epoch, keys };
}

export function certificateId({ token, space, epoch, head, members, owner }) {
  return hash(
    json([
      "cobalt/migration/1",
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
