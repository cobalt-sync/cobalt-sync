// A disposable owner for the local Docker test. Keep the setup code on stdin.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { prepareVault } from "../shared/snapshot-setup.mjs";
import { openDevices } from "../shared/snapshot-pair.mjs";

const port = Number(process.argv[2]);
assert(Number.isInteger(port) && port > 0 && port <= 65535);
const origin = "http://127.0.0.1:" + port;
const setup = prepareVault(
  origin,
  readFileSync(0, "utf8").trim(),
  "Test",
  "Docker",
);
async function post(server, path, data) {
  assert.equal(server, origin);
  const r = await fetch(server + path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(data),
    signal: AbortSignal.timeout(10000),
  });
  return { status: r.status, json: await r.json() };
}
await setup.checkServer(post);
const c = await setup.create(post);
const channel = await openDevices({ ...c, activation: c.recovered });
try {
  const { members } = await channel.list();
  assert.equal(members.length, 1);
  assert.equal(members[0].self, true);
} finally {
  channel.close();
}
