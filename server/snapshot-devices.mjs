// A QR code lives only on the owner's authenticated connection. The public
// endpoint can submit a scan and collect an approval for that exact device.
// It cannot create an invitation, list members, or approve the request.
import { validId, validSignature } from "../shared/wire.mjs";
import { same, sha256Hex, validPublicKey } from "../shared/crypto.mjs";
import { memberShape, authHash } from "../shared/pairing.mjs";
import { check, isHash } from "../shared/current-wire.mjs";
import { validResponse, enrollment } from "../shared/scan.mjs";

export function snapshotDevices(
  plan,
  additions,
  enroll,
  now = Date.now,
  access,
) {
  const pending = new Map();
  const members = () => [
    ...plan.members.filter((m) => !m.removed),
    ...additions(),
  ];
  function open(by) {
    const me = members().find((m) => m.device === by);
    check(me);
    let active, permission;
    function close() {
      if (active && pending.get(active.id) === active)
        pending.delete(active.id);
      active = undefined;
    }
    function request(q) {
      if (q.devices === "list")
        return {
          members: members(),
          token: plan.token,
          now: now(),
          blocked: access?.removed(),
          protected: access?.protected(),
        };
      check(me.role === "owner");
      if (q.devices === "authorize") {
        check(["dashboard", "kit", "pair"].includes(q.purpose));
        permission = access.issue(by, q.purpose, q.origin);
        return permission;
      }
      if (q.devices === "authorized") {
        check(permission && permission.wait === q.wait);
        return {
          approved: access.approved(
            q.wait,
            by,
            permission.purpose,
            permission.purpose === "kit",
          ),
        };
      }
      if (q.devices === "create") {
        if (access?.protected())
          check(
            permission &&
              permission.wait === q.wait &&
              access.approved(q.wait, by, "pair", true),
          );
        const {
          id,
          authHash: auth,
          bundle,
          expires,
          pair,
          epoch,
          role,
        } = q.record;
        const time = now();
        check(
          !active &&
            !pending.has(id) &&
            validId(id) &&
            isHash(auth) &&
            role === "owner" &&
            epoch === plan.epoch &&
            pair === sha256Hex(me.key) &&
            typeof bundle === "string" &&
            bundle.length <= 8192 &&
            Number.isSafeInteger(expires) &&
            expires > time &&
            expires <= time + 300000 &&
            additions().length < 32,
        );
        active = { id, auth, bundle, expires, ownerKey: me.key };
        pending.set(id, active);
        return { created: true };
      }
      check(active && active.id === q.id);
      if (active.finished) return { finished: true };
      check(active.expires > now() && pending.get(q.id) === active);
      if (q.devices === "approve") {
        check(
          active.scan &&
            !active.packet &&
            validResponse(q.id, active.scan, q.packet, me.key),
        );
        active.packet = q.packet;
        return { approved: true };
      }
      check(q.devices === "poll");
      return { scan: active.scan, approved: !!active.packet };
    }
    return { close, request };
  }
  function receive(path, { id, auth, request, member, sig }) {
    const a = pending.get(id);
    check(
      a && a.expires > now() && isHash(auth) && same(a.auth, authHash(auth)),
    );
    if (path === "/v1/devices/scan") {
      const { device, key, mac } = request;
      check(validId(device) && validPublicKey(key) && isHash(mac));
      if (!a.scan) a.scan = { device, key, mac };
      check(
        a.scan.device === device && a.scan.key === key && a.scan.mac === mac,
      );
      return a.packet
        ? {
            space: plan.space,
            bundle: a.bundle,
            ownerKey: a.ownerKey,
            packet: a.packet,
          }
        : { waiting: true };
    }
    check(
      path === "/v1/devices/join" &&
        a.packet &&
        memberShape(member) &&
        !member.removed &&
        member.role === "owner" &&
        a.scan.device === member.device &&
        a.scan.key === member.key &&
        validSignature(member.key, enrollment(id, member), sig),
    );
    const result = enroll(member);
    pending.delete(id);
    a.finished = true;
    return result;
  }
  return { open, receive, invalidate: () => pending.clear() };
}
