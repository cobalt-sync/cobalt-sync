// Public data only. The display code is never accepted as an approval.
import { validId, authentic, maxFrame } from "./wire.mjs";
import { memberShape } from "./pairing.mjs";
import { check, count, hash, inspect, isHash, json } from "./current-wire.mjs";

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

export function unanimous(roster, role, proofs, expected) {
  const missing = new Set(Object.keys(roster.keys));
  for (const proof of proofs) {
    const { device, data } = inspect(roster, role, proof);
    check(missing.delete(device), "Duplicate device approval");
    check(
      JSON.stringify(data) === JSON.stringify(expected),
      "Devices disagree on the migration checkpoint",
    );
  }
  check(!missing.size, "Waiting for every active device");
}

export function verifySource(plan, proofs) {
  const roster = migrationRoster(plan);
  check(proofs.length > 0, "Waiting for device approvals");
  const { data } = inspect(roster, "migration-source", proofs[0]);
  check(
    Array.isArray(data) &&
      data.length === 3 &&
      data[0] === planId(plan) &&
      (plan.head ? isHash(data[1]) : data[1] === "") &&
      isHash(data[2]),
    "Wrong source checkpoint",
  );
  unanimous(roster, "migration-source", proofs, data);
  return data;
}

export function verifySeal(plan, source, root, profiles, seal) {
  const { device, data } = inspect(
    migrationRoster(plan),
    "migration-export",
    seal,
  );
  const expected = [...source, root, hash(profiles)];
  check(
    device === plan.owner && JSON.stringify(data) === JSON.stringify(expected),
    "Snapshot does not match owner export",
  );
  return expected;
}

// The operator cannot decrypt the proposed catch-up frames. Every device
// signs the exact ordered bytes after independently replaying them.
export function returnTarget(plan, initial, current, frames) {
  const roster = migrationRoster(plan);
  check(
    !plan.rehearsal &&
      isHash(initial) &&
      isHash(current) &&
      Array.isArray(frames),
  );
  const seen = new Set();
  const digests = frames.map((text) => {
    check(typeof text === "string" && Buffer.byteLength(text) <= maxFrame);
    const f = JSON.parse(text);
    check(
      f.kind === "change" &&
        f.device === plan.owner &&
        (f.epoch ?? 0) === plan.epoch &&
        authentic(roster, f) &&
        !seen.has(f.id),
      "Invalid return frame",
    );
    seen.add(f.id);
    return hash(text);
  });
  return [planId(plan), initial, current, hash(json(digests))];
}
