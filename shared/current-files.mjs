import { fold } from "./files.mjs";

// Track occupied files and how many descendants each folder has. Names are
// private to the client. A rename must discount the slot's own old path.
function parents(name) {
  const result = [];
  for (let i = name.indexOf("/"); i >= 0; i = name.indexOf("/", i + 1))
    result.push(name.slice(0, i));
  return result;
}

export class IndexedFiles extends Map {
  #names = new Map();
  #folders = new Map();
  constructor(rows = []) {
    super();
    for (const [slot, row] of rows) this.set(slot, row);
  }
  slotFor(path) {
    return this.#names.get(fold(path));
  }
  check(slot, path, moving) {
    const key = fold(path);
    const taken = (name) => {
      const holder = this.#names.get(name);
      return holder !== undefined && holder !== slot && !moving?.has(holder);
    };
    let own = 0;
    if (this.#folders.has(key))
      for (const member of moving ?? [slot]) {
        const old = this.get(member);
        if (old && fold(old.path).startsWith(key + "/")) own++;
      }
    if (
      taken(key) ||
      parents(key).some(taken) ||
      (this.#folders.get(key) ?? 0) > own
    )
      throw Error("Path already claimed");
  }
  set(slot, row) {
    if (this.get(slot)?.path !== row.path) {
      this.check(slot, row.path);
      this.delete(slot);
      const key = fold(row.path);
      this.#names.set(key, slot);
      for (const p of parents(key))
        this.#folders.set(p, (this.#folders.get(p) ?? 0) + 1);
    }
    return super.set(slot, row);
  }
  delete(slot) {
    const old = this.get(slot);
    if (!old) return false;
    const key = fold(old.path);
    this.#names.delete(key);
    for (const p of parents(key)) {
      const n = this.#folders.get(p) - 1;
      if (n) this.#folders.set(p, n);
      else this.#folders.delete(p);
    }
    return super.delete(slot);
  }
  clear() {
    this.#names.clear();
    this.#folders.clear();
    super.clear();
  }
}
