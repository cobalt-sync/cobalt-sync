import { pairedEndpoint, requestChannel } from "./current-socket.mjs";
import { check } from "./current-wire.mjs";
import { validId } from "./wire.mjs";
import {
  memberTrusted,
  parseLink,
  socketUrl,
  vaultSecret,
} from "./pairing.mjs";
import { matchCode, approveScan } from "./scan.mjs";
import { invite, preview, acceptInvitation } from "./join.mjs";

/** @returns {{device:string,name:string,label:string,role:string,self:boolean}[]} */
export function checkMembers(c, { members, token, blocked = [] }) {
  check(token === c.activation.token && Array.isArray(members), "Wrong vault");
  const seen = new Map(),
    keys = new Set();
  for (const m of members) {
    check(
      memberTrusted(c.space, c.secret, m) &&
        !m.removed &&
        !seen.has(m.device) &&
        !keys.has(m.key),
      "Invalid device list",
    );
    seen.set(m.device, m.key);
    keys.add(m.key);
  }
  for (const [device, key] of Object.entries(c.keys))
    check(seen.get(device) === key, "Incomplete device list");
  check(
    Array.isArray(blocked) &&
      blocked.every((id) => seen.has(id) && id !== c.device),
    "Invalid access list",
  );
  return members
    .filter((m) => !blocked.includes(m.device))
    .map(({ device, name, label, role }) => ({
      device,
      name,
      label,
      role,
      self: device === c.device,
    }));
}

// Device management never competes with a download on the sync connection.
export async function openDevices(c, disconnected = () => {}) {
  check(validId(c.activation?.token));
  const socket = new WebSocket(pairedEndpoint(c) + "/current");
  const { request, close } = await requestChannel(
    socket,
    c,
    "paired-connect",
    () => {},
    disconnected,
  );
  async function list() {
    const reply = await request({ devices: "list" });
    return { members: checkMembers(c, reply), serverTime: reply.now };
  }
  async function authorize(purpose) {
    const origin = new URL(c.server).origin;
    const result = await request({ devices: "authorize", purpose, origin });
    if (result.approved === true && purpose !== "dashboard")
      return { approved: true, wait: "", url: "" };
    check(validId(result.link) && validId(result.wait));
    return {
      approved: false,
      wait: String(result.wait),
      url: origin + "/dashboard#" + result.link,
    };
  }
  async function authorized(wait) {
    const r = await request({ devices: "authorized", wait });
    return r.approved === true;
  }
  async function create(wait = "") {
    const { members, serverTime } = await list();
    check(
      members.some((m) => m.self && m.role === "owner") &&
        c.ownerRoot &&
        vaultSecret(c.space, c.ownerRoot) === c.secret,
      "Use an owner device.",
    );
    const made = invite(c, { kind: "device", serverTime });
    const { record, expires, link } = made;
    const result = await request({ devices: "create", record, wait });
    check(result.created);
    let recipient,
      code,
      attempts = 0;
    return {
      link,
      expires,
      async poll() {
        const r = await request({ devices: "poll", id: record.id });
        if (r.finished) return "finished";
        if (r.approved) return "approved";
        if (!r.scan) return "waiting";
        code = matchCode(parseLink(link), r.scan);
        recipient = r.scan;
        return "confirm";
      },
      async approve(input) {
        check(
          recipient && code && Date.now() < expires && attempts < 5,
          "Create a new code.",
        );
        if (input.replace(/\s/g, "") !== code.replace(/\s/g, "")) {
          if (++attempts >= 5) {
            close();
            throw Error("Create a new code.");
          }
          return false;
        }
        const packet = approveScan(c, made, recipient);
        const reply = await request({
          devices: "approve",
          id: record.id,
          packet,
        });
        check(reply.approved);
        return true;
      },
    };
  }
  return { list, create, close, authorize, authorized };
}

export function deviceLink(input) {
  const link = parseLink(input);
  if (
    link?.kind !== "invite" ||
    !link.pair ||
    !link.until ||
    link.until <= Date.now()
  )
    throw Error("Use a current device link or QR code.");
  pairedEndpoint({ server: link.server, relay: socketUrl(link.server) });
  return link;
}

// Keep the scan identity across polls. Only a verified device grant can
// reach enrollment, and only after explicit local confirmation of the vault.
export function receiveDevice(link, http, label) {
  const post = (path, body) => {
    check(path === "/v1/invite" || path === "/v1/join");
    return http(
      path === "/v1/invite" ? "/v1/devices/scan" : "/v1/devices/join",
      body,
    );
  };
  let busy = false,
    complete = false;
  return async function poll() {
    check(!busy && !complete, "Pairing already in progress.");
    busy = true;
    try {
      const approved = await preview(link, post);
      const { waiting, grant } = approved;
      if (waiting) return { waiting };
      check(
        grant?.kind === "device" && grant.role === "owner" && grant.name,
        "Invalid owner invitation",
      );
      const config = await acceptInvitation(link, approved, {
        label,
        autoLabel: true,
        http: post,
      });
      check(config.recovered, "Missing signed snapshot");
      complete = true;
      return { config };
    } finally {
      busy = false;
    }
  };
}
