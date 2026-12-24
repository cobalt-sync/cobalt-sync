import test from "node:test";
import assert from "node:assert/strict";
import { checkDevice, socketAllowed } from "../shared/device.mjs";
import { toneOfLabel } from "../shared/status.mjs";
import { clients } from "./fixtures.mjs";

const device = () => ({
  ...clients(1).devices[0],
  port: 8787,
  note: "Field notes.md",
});

test("a provisioned device file is fully checked before use", () => {
  assert.equal(checkDevice(device()), "");
  const bad = (patch) => checkDevice({ ...device(), ...patch });
  assert.match(bad({ note: "../test.md" }), /note path/);
  assert.match(bad({ device: "x" }), /Invalid device/);
  assert.match(bad({ secret: btoa("short") }), /vault key/);
  assert.match(bad({ privateKey: "not a key" }), /device key/);
  assert.match(bad({ keys: {} }), /not in its own roster/);
  assert.match(bad({ port: 0 }), /port/);
  assert.match(bad({ relay: "ws://server.example:8787/v1" }), /wss/);
  assert.equal(bad({ relay: "ws://192.168.1.5:8787/v1" }), "");
  assert.equal(
    bad({
      note: undefined,
      seed: undefined,
      port: undefined,
      relay: "wss://r.example/v1",
    }),
    "",
  );
  assert.match(bad({ port: undefined }), /port/);
  assert.match(bad({ server: "http://server.example" }), /server/);
  assert.equal(bad({ relay: "wss://server.example/v1" }), "");
  assert.match(checkDevice(null), /not an object/);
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

test("the phone indicator names every state of a snapshot session", () => {
  const shown = (label, failing) => {
    const tone = toneOfLabel(label, failing);
    assert.equal(tone.detail, label);
    return tone.kind + " " + tone.short;
  };
  assert.equal(shown("Up to date"), "ok Synced");
  assert.equal(shown("Review files"), "issue Review");
  for (const label of ["Starting", "Syncing", "Checking local files"])
    assert.equal(shown(label), "busy Syncing");
  assert.equal(shown("Sync paused on this device"), "paused Paused");
  for (const label of [
    "Sync paused · could not verify snapshot",
    "Sync held · Turn off Obsidian Sync",
  ])
    assert.equal(shown(label), "issue Sync paused");
  // Retrying a lost connection must not look like progress.
  assert.equal(shown("Sync paused", true), "off Not syncing");
  assert.equal(shown("Syncing", true), "off Not syncing");
});
