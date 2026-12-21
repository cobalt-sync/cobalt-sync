import { newOwner } from "./join.mjs";
import { pairedEndpoint } from "./current-socket.mjs";
import { id } from "./wire.mjs";
import { certificateId } from "./activation-identity.mjs";
import { check, commitment, hash, stamp } from "./current-wire.mjs";
import { normalCode, serverAddress } from "./pairing.mjs";

export function prepareVault(address, setupCode, name, label) {
  const server = serverAddress(address);
  check(server, "Enter the HTTPS address of your new server.");
  const code = normalCode(setupCode);
  check(code, "Enter the 16-character setup code.");
  const { member, device, recovery, ownerRoot } = newOwner(server, name, label);
  pairedEndpoint(device);
  const plan = {
    space: device.space,
    token: id(),
    epoch: 0,
    head: 0,
    owner: device.device,
    members: [member],
  };
  const initial = commitment({ sequence: 0, names: 0, rows: [] });
  const proof = stamp(device, "migration-ready", [
    certificateId(plan),
    0,
    0,
    initial,
    hash(Buffer.from(recovery)),
  ]).toString("base64");
  return {
    kit: { server, space: device.space, ownerRoot },
    async checkServer(post) {
      const { status, json } = await post(server, "/v1/setup", {
        code,
        probe: true,
      });
      check(
        status === 200 && json?.empty === true,
        "Check the server address and setup code. Only new, empty servers support setup.",
      );
    },
    async create(post) {
      const { status, json } = await post(server, "/v1/setup", {
        code,
        plan,
        recovery,
        proof,
      });
      check(
        status === 200 &&
          json?.token === plan.token &&
          json.initial === initial,
        "Setup was not confirmed. Check the server and code. If setup finished, use your saved kit.",
      );
      return {
        ...device,
        recovered: { token: plan.token, initial, keys: device.keys },
      };
    },
  };
}
