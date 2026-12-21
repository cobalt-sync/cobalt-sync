import { unanimous } from "./current-wire.mjs";
export { unanimous };
// Public data only. The display code is never accepted as an approval.
import { validId, authentic, maxFrame } from "./wire.mjs";

import { check, hash, inspect, isHash, json } from "./current-wire.mjs";

import { migrationRoster, planId } from "./activation-identity.mjs";
export { migrationRoster, planId };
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
