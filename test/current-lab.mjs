// Separate synthetic writer and verifying peer for fixture enrollment. Neither
// role is provided by a real relay. The peer signs only its own projection.
import { openCurrent } from "./lab-store.mjs";
import {
  applyPublication,
  authorSource,
  IndexedFiles,
  prepareBatch,
} from "../shared/current-client.mjs";
import { packPage } from "../shared/current-pages.mjs";
import { id } from "../shared/wire.mjs";
import { maxChanges } from "../shared/current-wire.mjs";
import { fixture } from "./bench/current-fixture.mjs";

export function createLab(path, owner, readers, count = 0) {
  const db = openCurrent(path, { space: owner.space, keys: owner.keys });
  const view = { sequence: 0, names: 0, files: new IndexedFiles() };
  let counter = 0;
  const slots = Array.from({ length: count }, () => id());
  const stats = { pages: 0, bytes: 0, objects: 0, bodies: 0 };
  function publish(write) {
    const seq = db.publish(write);
    if (seq && seq > view.sequence) applyPublication(owner, view, seq, write);
    return seq;
  }
  function write(changes) {
    const seq = publish(prepareBatch(owner, counter + 1, view, changes));
    if (!seq) throw Error("Unexpected fixture write conflict");
    counter++;
  }
  for (let i = 0; i < count; i += maxChanges)
    write(
      slots
        .slice(i, i + maxChanges)
        .map((slot, j) => ({ slot, value: fixture(i + j, 0) })),
    );
  return {
    db,
    view,
    write,
    slots,
    stats,
    config(index = 0) {
      return { ...readers[index], inviter: owner.device };
    },
    remote: {
      snapshot: authorSource(owner, view, () => db.snapshot(120000)),
      release: db.release,
      base: async (version) => db.read("body", version),
      publish,
      read(items) {
        const page = packPage(db.read, items);
        stats.pages++;
        stats.bytes += page.length;
        let j = 0;
        for (let i = 0; i < page.length; i += 4 + page.readUInt32BE(i)) {
          if (items[j++][0] === "body") stats.bodies++;
          stats.objects++;
        }
        return page;
      },
    },
  };
}
