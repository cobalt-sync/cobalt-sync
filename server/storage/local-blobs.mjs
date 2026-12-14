import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

// Built-in piece store: one immutable file per key, fsynced before rename.
export function localBlobs(dir) {
  mkdirSync(dir, { recursive: true });
  const path = (key) => join(dir, key.slice(0, 2), key + ".frame");
  return {
    kind: "local",
    async put(key, text) {
      const dest = path(key);
      if (existsSync(dest)) return;
      mkdirSync(join(dir, key.slice(0, 2)), { recursive: true });
      const tmp = dest + "." + randomBytes(6).toString("hex") + ".tmp";
      const fd = openSync(tmp, "wx", 0o600);
      try {
        writeSync(fd, text);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, dest);
    },
    async get(key) {
      const p = path(key);
      return existsSync(p) ? readFileSync(p, "utf8") : undefined;
    },
    async remove(key) {
      const p = path(key);
      if (existsSync(p)) unlinkSync(p);
    },
    // Remove temp files and pieces no row refers to (crash before commit).
    async sweep(keep) {
      let removed = 0;
      for (const shard of readdirSync(dir)) {
        if (!/^[0-9a-f]{2}$/.test(shard)) continue;
        for (const name of readdirSync(join(dir, shard))) {
          const key = name.replace(/\.frame$/, "");
          if (name.endsWith(".tmp") || !keep.has(key)) {
            unlinkSync(join(dir, shard, name));
            removed++;
          }
        }
      }
      return removed;
    },
    // Lab builds before schema 2 named pieces by id alone.
    async adopt(id, key) {
      const old = join(dir, id.slice(0, 2), id + ".frame");
      if (!existsSync(path(key)) && existsSync(old)) renameSync(old, path(key));
    },
    async has(key) {
      return existsSync(path(key));
    },
    close: async () => {},
  };
}
