// Only synthetic editor fixtures start with a predetermined Yjs document.
import type CobaltSync from "../plugin/main";
import type { Store } from "../plugin/io";
import { Room } from "../plugin/editor";
import { open, seal } from "../shared/box.mjs";

export function seedRoom(host: CobaltSync, store: Store, refresh: () => void) {
  const c = host.c;
  const checkpoint = "checkpoint.json";
  let start = c.seed;
  if (store.has(checkpoint)) {
    const f = JSON.parse(store.read(checkpoint));
    const data = open(c, f);
    if (
      f.device !== c.device ||
      data.type !== "checkpoint" ||
      data.note !== c.note
    )
      throw Error("Untrusted local checkpoint");
    start = data.state;
  }
  const saveCheckpoint = () => {
    const state = seal(c, "change", {
      type: "checkpoint",
      note: c.note,
      state: room.snapshot(),
    });
    void store.write(checkpoint, JSON.stringify(state));
  };
  const room = new Room(c.note, start, {
    send: (p) => host.channel?.presence(p),
    changed: () => refresh(),
    error: (r) => host.channel?.stop(r),
    local: (u) => {
      try {
        const frame = host.channel.enqueue({
          type: "text",
          at: Date.now(),
          note: c.note,
          update: Buffer.from(u).toString("base64"),
        });
        host.files.accept(frame);
        saveCheckpoint();
      } catch {
        host.channel.stop("Unable to save the local queue");
      }
    },
  });

  return { room, saveCheckpoint };
}
