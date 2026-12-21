// Device-local encrypted identity for an existing vault.
import { openLocal, sealLocal } from "./local.mjs";
import { check, isHash } from "./current-wire.mjs";
import { validId } from "./wire.mjs";
import { journal } from "./current-journal.mjs";

const file = "writer.json";
export function readWriter(c, store) {
  if (!store.has(file)) return;
  const text = store.read(file);
  check(JSON.parse(text).local === 1, "Invalid writer state");
  const route = openLocal(c, file, text);
  check(
    route.space === c.space &&
      route.device === c.device &&
      route.epoch === (c.epoch ?? 0) &&
      route.server === c.server &&
      validId(route.token) &&
      isHash(route.initial) &&
      route.keys?.[c.device] === c.keys[c.device] &&
      !!route.keys[c.device] &&
      route.phase === "active",
    "Wrong writer state",
  );
  return route;
}

async function save(c, store, value) {
  await store.write(file, sealLocal(c, file, value));
  await store.checkpoint?.();
  const copy = readWriter(c, store);
  check(
    JSON.stringify(copy) === JSON.stringify(value),
    "Could not save writer state",
  );
  return copy;
}

export function pairedConfig(c, route) {
  check(route?.phase === "active", "Missing signed vault identity");
  return {
    ...c,
    keys: route.keys,
    activation: { token: route.token, initial: route.initial },
  };
}

// A recovery kit bootstraps a fresh replica from the signed active snapshot.
// Do not replace a journal or an in-progress writer decision.
export async function restoreWriter(c, routing, projection) {
  const pin = c.recovered;
  check(
    pin &&
      validId(pin.token) &&
      isHash(pin.initial) &&
      pin.keys?.[c.device] === c.keys[c.device] &&
      !!pin.keys[c.device] &&
      !routing.has(file) &&
      !projection.has("projection.json"),
    "Expected a new recovered device",
  );
  const log = journal(c, projection);
  await log.save(await log.load());
  return save(c, routing, {
    ...pin,
    device: c.device,
    phase: "active",
    server: c.server,
    space: c.space,
    epoch: c.epoch ?? 0,
  });
}
