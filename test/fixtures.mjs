// Made-up devices of one vault.
import { generateKeyPair, randomBytes } from "../shared/crypto.mjs";
import { id } from "../shared/wire.mjs";

export function clients(count = 2) {
  const keys = {},
    space = id(),
    secret = randomBytes(32).toString("base64");
  const people = {};
  const devices = ["Maya Chen", "Leo Park", "Ada Ross"]
    .slice(0, count)
    .map((name, index) => {
      const device = id();
      const pair = generateKeyPair();
      keys[device] = pair.publicKey;
      people[device] = { name, tone: index ? "jade" : "iris" };
      return {
        space,
        device,
        keys,
        privateKey: pair.privateKey,
        secret,
        people,
      };
    });
  return { devices, roster: { space, keys } };
}
