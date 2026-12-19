// Per-operation crypto cost on this machine. Phones run the same pure-JS
// code, typically several times slower.
//
//   node test/bench/crypto.mjs
import { performance } from "node:perf_hooks";
import { generateKeyPair, randomBytes, sign, verify } from "../../shared/crypto.mjs";
import { id } from "../../shared/wire.mjs";
import { seal, open } from "../../shared/box.mjs";
import { createHash } from "node:crypto";

const pair = generateKeyPair();
const device = id();
const conf = {
  space: id(),
  device,
  keys: { [device]: pair.publicKey },
  people: { [device]: { name: "Bench", tone: "iris" } },
  secret: randomBytes(32).toString("base64"),
  privateKey: pair.privateKey,
};
function time(label, n, fn) {
  for (let i = 0; i < 3; i++) fn();
  const t = performance.now();
  for (let i = 0; i < n; i++) fn();
  const each = (performance.now() - t) / n;
  console.log(JSON.stringify({ op: label, ms: +each.toFixed(3) }));
}
const message = new Uint8Array(2048);
const signature = sign(pair.privateKey, message);
time("ML-DSA-87 sign", 50, () => sign(pair.privateKey, message));
time("ML-DSA-87 verify", 50, () => verify(pair.publicKey, message, signature));
const payload = { type: "edit", text: "x".repeat(2000) };
const frame = seal(conf, "change", payload);
time("seal a 2 KB change", 50, () => seal(conf, "change", payload));
time("open a 2 KB change", 50, () => open(conf, frame));
console.log(JSON.stringify({ op: "signed frame size", bytes: JSON.stringify(frame).length }));
const note = randomBytes(50000);
time("SHA-256 of a 50 KB note", 2000, () => createHash("sha256").update(note).digest());
console.log(JSON.stringify({ op: "public key (base64)", bytes: Buffer.from(pair.publicKey, "base64").length ? String(pair.publicKey).length : 0 }));
