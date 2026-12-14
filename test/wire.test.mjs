import test from "node:test";
import assert from "node:assert/strict";
import { clients } from "../scripts/fixtures.mjs";
import { seal, open } from "../shared/box.mjs";
import { validSignature, signature, id, proof } from "../shared/wire.mjs";
import * as Y from "yjs";
import { preflight } from "../shared/preflight.mjs";

test("preflight separates installed, enabled, connected and unknown states", async () => {
  const fresh = {
    community: ["field-study"],
    coreEnabled: true,
    isolated: true,
    root: "/local/demo",
  };
  assert.equal(preflight(fresh).action, "ready");
  assert.equal(preflight({ ...fresh, connected: true }).action, "separate");
  assert.equal(
    preflight({ ...fresh, community: ["obsidian-livesync"] }).action,
    "check",
  );
  assert.equal(
    preflight({ ...fresh, root: "C:/Users/demo/OneDrive/Notes" }).action,
    "check",
  );
  assert.equal(preflight({ ...fresh, isolated: false }).action, "check");
  assert.equal(preflight({ ...fresh, community: null }).action, "check");
});

test("content, filenames and awareness remain opaque to a public roster", async () => {
  const {
    roster,
    devices: [a, b],
  } = clients();
  for (const kind of ["change", "presence"]) {
    const clear = {
      name: "Cliffs at sunset.pdf",
      cursor: "private-range",
      contents: "private-note-123",
    };
    const frame = seal(a, kind, clear);
    assert.deepEqual(open(b, frame), clear);
    assert.throws(() => open(roster, frame));
    for (const marker of Object.values(clear))
      assert(!JSON.stringify(frame).includes(marker));
    assert.notEqual(frame.box, seal(a, kind, clear).box);
    for (const patch of [
      { space: id() },
      { device: b.device },
      { kind: "other" },
      { id: id() },
      { box: "ABCD" + frame.box.slice(4) },
      { sig: "x" },
    ]) {
      assert.throws(() => open(b, { ...frame, ...patch }));
    }
    assert.throws(() =>
      open({ ...b, secret: Buffer.alloc(32).toString("base64") }, frame),
    );
  }
});
test("device proof bound to one fresh challenge and one vault", async () => {
  const {
    devices: [a, b],
  } = clients();
  const nonce = id();
  const sig = signature(a.privateKey, proof(a.space, nonce, a.device));
  assert(
    validSignature(a.keys[a.device], proof(a.space, nonce, a.device), sig),
  );
  assert(
    !validSignature(a.keys[b.device], proof(a.space, nonce, a.device), sig),
  );
  assert(
    !validSignature(a.keys[a.device], proof(a.space, id(), a.device), sig),
  );
  assert(!validSignature(a.keys[a.device], proof(id(), nonce, a.device), sig));
});
test("shared seed, reordered delivery, duplicate packets, relative cursor after insertion", async () => {
  const {
    devices: [a],
  } = clients();
  const docs = [new Y.Doc(), new Y.Doc(), new Y.Doc()];
  for (const d of docs) Y.applyUpdate(d, Buffer.from(a.seed, "base64"));
  const body = (d) => d.getText("body");
  const bookmark = Y.createRelativePositionFromTypeIndex(
    body(docs[0]),
    body(docs[0]).toString().indexOf("pier"),
  );
  const deltas = [];
  for (const [i, d] of docs.entries()) {
    d.on("update", (u, o) => {
      if (o !== "remote") deltas.push(u);
    });
    body(d).insert(i * 5, "device" + i);
    body(d).insert(i * 5, "again");
  }
  for (const d of docs)
    for (const u of [...deltas.reverse(), ...deltas])
      Y.applyUpdate(d, u, "remote");
  for (const d of docs) {
    assert.equal(body(d).toString(), body(docs[0]).toString());
    assert.equal(
      Y.createAbsolutePositionFromRelativePosition(bookmark, d).index,
      body(d).toString().indexOf("pier"),
    );
  }
});
