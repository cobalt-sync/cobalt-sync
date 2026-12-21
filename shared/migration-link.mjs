// Each paired device opts in independently. A server rehearsal has
// a separate signed domain and is pinned to the configured beta endpoint.
import { socketUrl } from "./pairing.mjs";
import { validId } from "./wire.mjs";
import {
  pairedEndpoint,
  requestChannel,
  encodeWrite,
  decodeWrite,
} from "./current-socket.mjs";
import { encode, decode } from "./current-journal.mjs";
import { check, inspect } from "./current-wire.mjs";
import {
  prepareWriter,
  approveSource,
  exportSnapshot,
  verifySnapshot,
  confirmActivation,
} from "./migration-client.mjs";
import { commitWriter } from "./paired-state.mjs";
import { migrationRoster, unanimous } from "./migration-wire.mjs";

/** @returns {Promise<{phase: "active"|"rehearsed", token:string}>} */
export async function migrateOnLoopback(
  device,
  port,
  openJournal,
  { activate = false, openRouting = undefined } = {},
) {
  check(Number.isInteger(port) && port > 0 && port < 65536);
  check(!openRouting || activate === true);
  return transferOn(
    device,
    "ws://127.0.0.1:" + port + "/migration",
    openJournal,
    activate,
    false,
    openRouting,
  );
}

export function rehearseServer(device, openJournal) {
  const { server, relay } = device.files.c;
  check(server && relay === socketUrl(server), "Use the paired beta server");
  const url = new URL(relay);
  check(
    url.protocol === "wss:" ||
      (url.protocol === "ws:" && url.hostname === "127.0.0.1"),
    "Rehearsal requires HTTPS",
  );
  return transferOn(device, relay + "/rehearsal", openJournal, false, true);
}

export function activatePaired(device, receipt, openJournal, openRouting) {
  const relay = pairedEndpoint(device.files.c);
  check(
    validId(receipt) &&
      openRouting &&
      (new URL(relay).hostname === "127.0.0.1" ||
        device.localReceipt === receipt),
    "Missing local rehearsal",
  );
  return transferOn(
    device,
    relay + "/activate",
    openJournal,
    true,
    false,
    openRouting,
    receipt,
  );
}

async function transferOn(
  device,
  url,
  openJournal,
  activate,
  shadow,
  openRouting,
  receipt,
) {
  const c = device.files.c;
  const socket = new WebSocket(url);
  const { request, close } = await requestChannel(
    socket,
    c,
    "migration-connect",
    () => {},
    () => {},
  );
  const deadline = Date.now() + 10 * 60 * 1000;
  async function waitFor(phases) {
    for (;;) {
      device.assertIdle();
      check(Date.now() < deadline, "Timed out waiting for devices");
      const result = await request({ op: "status" });
      device.onPhase?.(result);
      if (phases.includes(result.phase)) return result;
      check(result.phase !== "aborted", "Migration was cancelled");
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  try {
    const plan = await request({ op: "plan" });
    check(
      shadow ? plan.rehearsal === true : plan.rehearsal === undefined,
      "Wrong migration mode",
    );
    check((plan.paired === true) === !!openRouting, "Unexpected writer mode");
    check(receipt === plan.receipt, "Wrong rehearsal receipt");
    const roster = migrationRoster(plan);
    const approval = await approveSource(device, plan);
    await request({ op: "approve", proof: encode(approval) });
    await waitFor(["staging", "sealed"]);
    const proofs = (await request({ op: "proofs" })).map(decode);
    let votes;
    const transfer = {
      async stage(write) {
        return (await request(encodeWrite(write))).sequence;
      },
      async seal(profiles, seal) {
        await request({
          op: "seal",
          profiles: encode(profiles),
          seal: encode(seal),
        });
      },
      async download() {
        const { snapshot, profiles, seal } = await request({ op: "download" });
        return { snapshot, profiles: decode(profiles), seal: decode(seal) };
      },
      async batch(seq) {
        return decodeWrite(await request({ op: "batch", seq }));
      },
      async certificate() {
        const { root, profiles, seal, ready } = await request({
          op: "certificate",
        });
        votes = ready.map(decode);
        return {
          root,
          profiles: decode(profiles),
          seal: decode(seal),
          ready: votes,
        };
      },
    };
    if (c.device === plan.owner)
      await exportSnapshot(device, plan, proofs, transfer);
    await waitFor(["sealed"]);
    const store = await openJournal(plan.token);
    const { proof } = await verifySnapshot(
      device,
      plan,
      proofs,
      transfer,
      store,
      { rehearsal: activate !== true },
    );
    device.assertIdle();
    // Persist the fence only after the complete local snapshot was verified,
    // and before the server can receive this device's final vote.
    const routing = openRouting ? await openRouting() : undefined;
    if (openRouting) {
      await prepareWriter(c, routing, store, plan, proof);
      device.assertIdle();
      device.checkEditors?.();
      device.onFenced?.();
    }
    await request({ op: "ready", proof: encode(proof) });
    const result = await waitFor(["rehearsed", "active"]);
    check(
      result.phase === (activate === true ? "active" : "rehearsed"),
      "Unexpected migration decision",
    );
    if (result.phase === "active") {
      await confirmActivation(device, plan, proofs, transfer, store);
      if (routing) await commitWriter(c, routing, store, votes);
    }
    if (shadow) {
      const votes = await request({ op: "rehearsal-receipt" });
      const role = "migration-rehearsal";
      const target = inspect(roster, role, proof).data;
      check(
        Array.isArray(votes) &&
          votes.length === Object.keys(roster.keys).length,
      );
      unanimous(roster, role, votes.map(decode), target);
      device.assertIdle();
      device.checkEditors?.();
    }
    return { phase: result.phase, token: plan.token };
  } finally {
    close();
  }
}
