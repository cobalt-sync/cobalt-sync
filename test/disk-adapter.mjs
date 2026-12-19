import {
  mkdir,
  readdir,
  stat,
  readFile,
  writeFile,
  appendFile,
  rename,
  unlink,
} from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";

// Exercise the shipping store against real files, with the same POSIX keys
// and directory listing shape used by Obsidian on both platforms.
export function diskAdapter(home) {
  const local = (key) => join(home, key);
  return {
    reads: [],
    exists: async (key) => existsSync(local(key)),
    mkdir: async (key) => mkdir(local(key)),
    async list(dir) {
      const files = [],
        folders = [];
      for (const entry of await readdir(local(dir), { withFileTypes: true }))
        (entry.isDirectory() ? folders : files).push(dir + "/" + entry.name);
      return { files, folders };
    },
    async stat(key) {
      const info = await stat(local(key));
      return { type: "file", size: info.size };
    },
    async read(key) {
      this.reads.push(key);
      return readFile(local(key), "utf8");
    },
    write: (key, text) => writeFile(local(key), text),
    append: (key, text) => appendFile(local(key), text),
    remove: (key) => unlink(local(key)),
    rename: (a, b) => rename(local(a), local(b)),
  };
}
