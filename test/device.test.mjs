import test from "node:test";
import assert from "node:assert/strict";
import { checkDevice, socketAllowed } from "../shared/device.mjs";
import { preflight } from "../shared/preflight.mjs";
import { kindOfLabel } from "../shared/status.mjs";
import { clients } from "./fixtures.mjs";

const device = () => ({
  ...clients(1).devices[0],
  relay: "wss://notes.example.com/v1",
});

test("a provisioned device file is fully checked before use", () => {
  assert.equal(checkDevice(device()), "");
  const bad = (patch) => checkDevice({ ...device(), ...patch });
  assert.match(bad({ device: "x" }), /Invalid device/);
  assert.match(bad({ secret: btoa("short") }), /vault key/);
  assert.match(bad({ privateKey: "not a key" }), /device key/);
  assert.match(bad({ keys: {} }), /not in its own roster/);
  assert.match(bad({ relay: "ws://server.example:8787/v1" }), /wss/);
  assert.equal(bad({ relay: "ws://192.168.1.5:8787/v1" }), "");
  assert.match(bad({ relay: undefined }), /wss/);
  assert.match(bad({ server: "http://server.example" }), /server/);
  assert.equal(bad({ relay: "wss://server.example/v1" }), "");
  assert.match(checkDevice(null), /not an object/);
});

test("another sync service on the same vault holds sync back", () => {
  assert.equal(preflight(["field-study"], "/local/demo"), "");
  assert.match(preflight(["obsidian-livesync"], "/local/demo"), /enabled here/);
  assert.match(preflight([], "C:/Users/demo/OneDrive/Notes"), /cloud drive/);
  assert.match(preflight(null, "/local/demo"), /Could not verify/);
});

test("plain WebSockets are allowed only on private networks, never with credentials", () => {
  assert(socketAllowed("ws://192.168.1.20:8787/v1"));
  assert(socketAllowed("ws://100.101.2.3:8787/v1"));
  assert(socketAllowed("ws://nas.local:8787/v1"));
  assert(!socketAllowed("ws://8.8.8.8:8787/v1"));
  assert(!socketAllowed("ws://172.32.0.1/v1"));
  assert(socketAllowed("ws://127.0.0.1:8787/v1"));
  assert(socketAllowed("ws://localhost:8787/v1"));
  assert(socketAllowed("wss://host.tailnet.ts.net:8443/v1"));
  assert(!socketAllowed("ws://host.tailnet.ts.net/v1"));
  assert(!socketAllowed("wss://user:pass@host/v1"));
  assert(!socketAllowed("wss://host/v1?token=1"));
  assert(!socketAllowed("https://host/v1"));
  assert(!socketAllowed("not a url"));
});

test("the phone indicator shows every state of a snapshot session", () => {
  assert.equal(kindOfLabel("Up to date"), "ok");
  assert.equal(kindOfLabel("Review files"), "issue");
  assert.equal(kindOfLabel("This device was removed"), "issue");
  for (const label of ["Starting", "Syncing", "Checking local files"])
    assert.equal(kindOfLabel(label), "busy");
  assert.equal(kindOfLabel("Sync paused on this device"), "paused");
  for (const label of [
    "Sync paused · could not verify snapshot",
    "Sync held · Turn off Obsidian Sync",
  ])
    assert.equal(kindOfLabel(label), "issue");
  // Retrying a lost connection must not look like progress.
  assert.equal(kindOfLabel("Offline · trying again", true), "off");
  assert.equal(kindOfLabel("Sync paused", true), "off");
  assert.equal(kindOfLabel("Syncing", true), "off");
});
