// Ciphertext already sealed for the receiving devices. Persist a large
// single-file upload outside the small encrypted journal. Only its committed
// head decides what can be retried, never the presence of leftover pieces.
import { id, validId } from "./wire.mjs";
import { check, hash, maxUpload } from "./current-wire.mjs";
import { encode, decode } from "./current-journal.mjs";

const chunk = 1536 * 1024;
const name = (token, i) =>
  "uploads/" + String(i).padStart(12, "0") + "-" + token + ".json";

export function snapshotOutbox(store) {
  async function stage(bodies) {
    if (bodies.length !== 1 || bodies[0].length <= chunk)
      return bodies.map(encode);
    const [body] = bodies;
    check(body.length <= maxUpload);
    const token = id();
    for (let i = 0; i * chunk < body.length; i++) {
      const key = name(token, i);
      const text = encode(body.subarray(i * chunk, (i + 1) * chunk));
      if (store.writeCold) await store.writeCold(key, text);
      else await store.write(key, text);
    }
    await store.checkpoint?.();
    return { token, length: body.length };
  }
  async function load({ bodies, entries }) {
    if (Array.isArray(bodies)) return bodies.map(decode);
    const { token, length } = bodies;
    check(
      validId(token) &&
        Number.isSafeInteger(length) &&
        length > chunk &&
        length <= maxUpload &&
        entries.length === 1,
      "Invalid attachment reference",
    );
    const body = Buffer.alloc(length);
    for (let i = 0; i * chunk < length; i++) {
      const key = name(token, i);
      const text = store.fetch ? await store.fetch(key) : store.read(key);
      const part = decode(text);
      check(
        part.length === Math.min(chunk, length - i * chunk),
        "Incomplete pending attachment",
      );
      body.set(part, i * chunk);
    }
    check(hash(body) === entries[0][1].version, "Damaged pending attachment");
    return [body];
  }
  async function retire(bodies) {
    if (!bodies || Array.isArray(bodies)) return;
    const { token, length } = bodies;
    check(validId(token) && length <= maxUpload);
    for (let i = 0; i * chunk < length; i++) await store.remove(name(token, i));
  }
  // A power loss before the head commits or after the receipt commits
  // can leave unreferenced encrypted pieces. A single writer owns this
  // directory. Preserve every file for the committed pending operation.
  async function recover(pending) {
    if (!store.list || !store.has("projection.json")) return;
    const keep = pending?.bodies?.token;
    if (pending && !Array.isArray(pending.bodies)) check(validId(keep));
    for (const file of store.list("uploads")) {
      const token = /^\d{12}-([a-f0-9]{48})\.json$/.exec(file)?.[1];
      if (token && token !== keep) await store.remove("uploads/" + file);
    }
  }
  return { stage, load, retire, recover };
}
