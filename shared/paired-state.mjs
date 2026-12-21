// Write a local decision fence before releasing the last device vote.
// A dropped response is not permission to go back to the old writer.
import { openLocal, sealLocal } from "./local.mjs";
import { check, commitment, isHash, unanimous } from "./current-wire.mjs";
import { validId } from "./wire.mjs";
import { journal } from "./current-journal.mjs";
import { inventory } from "./current-client.mjs";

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
      ["pending", "active"].includes(route.phase),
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

async function checkProjection(c, store, initial) {
  check(store.has("projection.json"), "Missing snapshot journal");
  const state = await journal(c, store).load();
  check(
    !state.pending &&
      !state.held.length &&
      state.root === initial &&
      commitment(inventory({ ...state, files: new Map(state.rows) })) ===
        initial,
    "Snapshot journal changed",
  );
}

export async function stageWriter(c, routing, projection, plan, roster, data) {
  const device = c.device;
  await checkProjection(c, projection, data[3]);
  return save(c, routing, {
    phase: "pending",
    token: plan.token,
    initial: data[3],
    target: data,
    device,
    space: c.space,
    server: c.server,
    epoch: plan.epoch,
    keys: roster.keys,
  });
}

export async function commitWriter(c, routing, projection, votes) {
  const record = readWriter(c, routing);
  check(record?.phase === "pending", "Expected a pending transition");
  unanimous(record, "migration-ready", votes, record.target);
  await checkProjection(c, projection, record.initial);
  const { target, ...route } = record;
  return save(c, routing, { ...route, phase: "active" });
}

export function pairedConfig(c, route) {
  check(route?.phase === "active", "Waiting for signed activation");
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
