// This beta can only approve a separate rehearsal copy.
import { socketUrl } from "./pairing.mjs";
import { requestChannel, encodeWrite, decodeWrite } from "./current-socket.mjs";
import { encode, decode } from "./current-journal.mjs";
import { check, inspect } from "./current-wire.mjs";
import {
  approveSource,
  exportSnapshot,
  verifySnapshot,
} from "./migration-client.mjs";
import { migrationRoster, unanimous } from "./migration-wire.mjs";

export function rehearseServer(device, openJournal) {
  const { server, relay } = device.files.c;
  check(server && relay === socketUrl(server), "Use the paired beta server");
  const url = new URL(relay);
  check(
    url.protocol === "wss:" ||
      (url.protocol === "ws:" && url.hostname === "127.0.0.1"),
    "Rehearsal requires HTTPS",
  );
  return transferOn(device, relay + "/rehearsal", openJournal);
}

async function transferOn(device, url, openJournal) {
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
    check(plan.rehearsal === true, "Wrong migration mode");
    const roster = migrationRoster(plan);
    const approval = await approveSource(device, plan);
    await request({ op: "approve", proof: encode(approval) });
    await waitFor(["staging", "sealed"]);
    const proofs = (await request({ op: "proofs" })).map(decode);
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
    );
    device.assertIdle();
    await request({ op: "ready", proof: encode(proof) });
    await waitFor(["rehearsed"]);
    {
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
    return { phase: "rehearsed", token: plan.token };
  } finally {
    close();
  }
}
