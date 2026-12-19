import { sha256Hex } from "./crypto.mjs";
import { open, seal } from "./box.mjs";
import { saveFrame } from "./history.mjs";

// This is a local continuity check, not a consensus protocol. A new profile
// has no anchor. A returning client checks the signed frame sequence against
// its last completed pull before publishing new work. With `resume`, it
// starts one frame before that checkpoint: the server must return the same
// final frame, without sending the whole feed again. Local history already
// holds every earlier frame. Without `resume`, it replays from zero.
export class FeedGuard {
  size = 0;
  cursor = 0;
  hash = "";
  expected = "";
  // Hash before the most recent frame, saved so the next start can resume.
  last = "";
  anchored = false;
  constructor(c, store, resume = false) {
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
      // Older checkpoints have no `prev`. They replay once, then save one.
      if (typeof d.prev === "string" && /^([0-9a-f]{64})?$/.test(d.prev)) {
        this.anchored = true;
        if (resume) {
          this.cursor = d.size - 1;
          this.hash = d.prev;
        }
      }
    }
  }
  // Check the whole feed again from the first frame.
  restart() {
    this.cursor = 0;
    this.hash = "";
  }
  allows(head) {
    return Number.isSafeInteger(head) && head >= this.size;
  }
  // Caller authenticates each frame before passing it in.
  advance(frame) {
    const next = sha256Hex(this.hash, frame.sig);
    if (this.cursor + 1 === this.size && next !== this.expected) return false;
    this.last = this.hash;
    this.cursor++;
    this.hash = next;
    return true;
  }
  commit() {
    if (this.cursor < this.size || (this.cursor === this.size && this.anchored))
      return;
    saveFrame(
      this.store,
      "feed.json",
      seal(this.c, "change", {
        type: "feed",
        size: this.cursor,
        hash: this.hash,
        prev: this.last,
      }),
    );
    this.size = this.cursor;
    this.expected = this.hash;
    this.anchored = true;
  }
}
