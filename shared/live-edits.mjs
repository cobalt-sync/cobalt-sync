import { mergeUpdates } from "yjs";
import { decrypt, encrypt, hkdf, randomBytes } from "./crypto.mjs";
import { validId } from "./wire.mjs";

// The deadline runs from the first edit, even while typing continuously.
// Every sent change carries a 4.6 KB signature and stays in the server's
// log. Typing alone is grouped into one change every 2 seconds; while
// someone else has the note open, about three a second. The encrypted
// draft on this device covers a crash in between.
const liveMs = 300;
const soloMs = 2000;
const largePatch = 64 * 1024;

export class LiveEdits {
  /** @type {{op: ReturnType<import("./vault.mjs").VaultSync["prepareEdit"]>, path: string, patch: Uint8Array} | undefined} */
  pending;

  constructor(files, committed, fail) {
    this.files = files;
    this.store = files.store;
    this.committed = committed;
    this.fail = fail;
    const { privateKey, space, device } = files.c;
    // Local drafts are never accepted as network messages. Only this device
    // can authenticate them, even after the vault key has rotated.
    this.key = hkdf(
      Buffer.from(privateKey),
      Buffer.from(space),
      Buffer.from("cobalt/pq2/local-draft/" + device),
      32,
    );
  }

  // Replay after the signed outbox. An interrupted handoff can leave both
  // copies on disk, so the revision ID must survive promotion unchanged.
  recover() {
    for (const name of this.store.list("drafts")) {
      const path = "drafts/" + name;
      const bytes = Buffer.from(JSON.parse(this.store.read(path)), "base64");
      const raw = decrypt(
        this.key,
        bytes.subarray(0, 12),
        Buffer.from(path),
        bytes.subarray(12),
      );
      const op = JSON.parse(raw.toString("utf8"));
      if (!validId(op.id) || name !== op.id + ".json" || op.kind !== "edit")
        throw Error("Invalid local edit");
      if (!this.files.history.revisions.has(op.id))
        this.files.send({ type: "files", ops: [op] });
      this.retire(path);
    }
  }

  retire(path) {
    // Keep the draft until both the signed outbox and history are written.
    void this.store
      .settled()
      .then(() => this.store.remove(path))
      .catch(this.fail);
  }

  add(row, update, text, live) {
    if (this.pending && this.pending.op.file !== row.file) this.flush();
    const prior = this.pending;
    if (prior && (prior.op.parent !== row.body || prior.op.path !== row.path))
      throw Error("Flush before changing the edit base");
    const patch = prior ? mergeUpdates([prior.patch, update]) : update;
    const op = this.files.prepareEdit(row, patch, text, prior?.op.id);
    const path = "drafts/" + op.id + ".json";
    const iv = randomBytes(12);
    const box = encrypt(
      this.key,
      iv,
      Buffer.from(path),
      Buffer.from(JSON.stringify(op)),
    );
    const draft = JSON.stringify(Buffer.concat([iv, box]).toString("base64"));
    void this.store.write(path, draft).catch(this.fail);
    this.pending = { op, path, patch };
    if (patch.length >= largePatch) return this.flush();
    if (!prior) {
      this.timer = setTimeout(() => this.flush(), live ? liveMs : soloMs);
    }
  }

  flush() {
    if (!this.pending) return;
    clearTimeout(this.timer);
    const { op, path } = this.pending;
    this.pending = undefined;
    try {
      const next = this.files.commitEdit(op);
      this.committed(next);
      this.retire(path);
    } catch {
      this.fail();
    }
  }
}
