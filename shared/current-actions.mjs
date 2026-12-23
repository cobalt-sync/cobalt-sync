// Only explicit editor actions authorize moves or deletions. A disk scan
// finding a missing file cannot say why it disappeared.
import { openLocal, sealLocal } from "./local.mjs";
import { supported } from "./files.mjs";
import { check } from "./current-wire.mjs";

const name = "actions.json";
export function fileActions(c, store) {
  const pending = new Map(
    store.has(name) ? openLocal(c, name, store.read(name)) : [],
  );
  let saved = Promise.resolve();
  function persist() {
    const text = sealLocal(c, name, [...pending]);
    // One failed write must not block the ones after it.
    saved = saved.catch(() => {}).then(() => store.write(name, text));
    return saved;
  }
  return {
    async list() {
      await saved.catch(persist);
      return new Map(pending);
    },
    async record(row, to) {
      if (!row) return;
      check(supported(row.path) && (to === null || supported(to)));
      const prior = pending.get(row.slot);
      if (prior && prior.version === row.version && prior.to === row.path) {
        if (to === prior.path) pending.delete(row.slot);
        else pending.set(row.slot, { ...prior, to });
      } else pending.set(row.slot, { ...row, to });
      await persist();
    },
    moved(path) {
      for (const item of pending.values())
        if (item.to === path) return { ...item, path };
    },
    // The name a renamed file was last synced under.
    from(path) {
      for (const item of pending.values())
        if (item.to === path) return item.path;
    },
    async clear(items) {
      let changed = false;
      for (const [key, item] of items)
        if (pending.get(key) === item) {
          pending.delete(key);
          changed = true;
        }
      if (changed) await persist();
    },
  };
}
