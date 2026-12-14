import { sha256Hex } from "./crypto.mjs";
import { open, seal } from "./box.mjs";
import { saveFrame } from "./history.mjs";

// This is a local continuity check, not a consensus protocol. A new profile
// has no anchor. A returning client replays from zero and checks the signed
// frame sequence against its last completed pull before publishing new work.
export class FeedGuard {
  size = 0;
  cursor = 0;
  hash = "";
  expected = "";
  constructor(c, store) {
    this.c = c;
    this.store = store;
    if (store.has("feed.json")) {
      const f = JSON.parse(store.read("feed.json"));
      const d = open(c, f);
      if (
        f.kind !== "change" ||
        f.device !== c.device ||
        d.type !== "feed" ||
        !Number.isSafeInteger(d.size) ||
        d.size <= 0 ||
        !/^[0-9a-f]{64}$/.test(d.hash)
      )
        throw Error("Invalid feed checkpoint");
      this.size = d.size;
      this.expected = d.hash;
    }
  }
  allows(head) {
    return Number.isSafeInteger(head) && head >= this.size;
  }
  // Caller authenticates each frame before passing it in.
  advance(frame) {
    const next = sha256Hex(this.hash, frame.sig);
    if (this.cursor + 1 === this.size && next !== this.expected) return false;
    this.cursor++;
    this.hash = next;
    return true;
  }
  commit() {
    if (this.cursor <= this.size) return;
    saveFrame(
      this.store,
      "feed.json",
      seal(this.c, "change", {
        type: "feed",
        size: this.cursor,
        hash: this.hash,
      }),
    );
    this.size = this.cursor;
    this.expected = this.hash;
  }
}
