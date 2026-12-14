import { join, dirname } from "node:path";
import {
  lstatSync,
  mkdirSync,
  realpathSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  linkSync,
  unlinkSync,
} from "node:fs";
import { id } from "./wire.mjs";
import {
  supported,
  segment,
  digest,
  maxBytes,
  OversizedFile,
  ChangingFile,
} from "./files.mjs";

function inspect(path, dir) {
  const s = lstatSync(path, { throwIfNoEntry: false });
  if (!s) return;
  if (
    s.isSymbolicLink() ||
    (dir ? !s.isDirectory() : !s.isFile() || s.nlink !== 1) ||
    realpathSync.native(path) !== path
  )
    throw Error("Unsafe file or directory");
  return s;
}
function locate(root, name, create = false) {
  if (!supported(name) || !inspect(root, true))
    throw Error("Invalid vault path");
  const parts = name.split("/");
  let path = root;
  for (const part of parts.slice(0, -1)) {
    path = join(path, part);
    if (!inspect(path, true)) {
      if (!create) return;
      mkdirSync(path);
      if (!inspect(path, true)) throw Error("Missing folder");
    }
  }
  return join(path, parts.at(-1));
}
export function read(root, name) {
  const path = locate(root, name);
  if (!path) return;
  const s = inspect(path, false);
  if (!s) return;
  if (s.size > maxBytes) throw new OversizedFile(s.size);
  const bytes = readFileSync(path);
  const end = inspect(path, false);
  if (
    bytes.length !== s.size ||
    !end ||
    s.ino !== end.ino ||
    s.mtimeMs !== end.mtimeMs ||
    s.size !== end.size
  )
    throw new ChangingFile("File changed during read");
  return bytes;
}
export function scan(root) {
  const files = [];
  function visit(prefix) {
    const here = prefix ? join(root, prefix.slice(0, -1)) : root;
    if (!inspect(here, true)) throw Error("Missing folder");
    for (const entry of readdirSync(here, { withFileTypes: true })) {
      if (!segment(entry.name) || entry.isSymbolicLink()) continue;
      const name = prefix + entry.name;
      if (
        entry.isDirectory() &&
        name.length < 400 &&
        name.split("/").length < 24
      )
        visit(name + "/");
      else if (entry.isFile() && supported(name)) files.push(name);
    }
  }
  visit("");
  return files;
}

// Stage in the destination directory. Linking a complete file fails if someone
// else won the name. Keep a displaced original until installation succeeds.
export function replace(root, name, expected, bytes) {
  const path = locate(root, name, bytes !== undefined);
  if (!path) throw Error("Folder disappeared");
  const tmp = join(dirname(path), ".cobalt-sync-" + id());
  const backup = tmp + ".previous";
  let displaced = false,
    staged = false;
  try {
    if (bytes !== undefined) {
      writeFileSync(tmp, bytes, { flag: "wx", mode: 0o600, flush: true });
      staged = true;
    }
    if (expected !== undefined) {
      const original = read(root, name);
      if (!original || digest(original) !== expected)
        throw Error("File changed during sync");
      renameSync(path, backup);
      displaced = true;
      if (!inspect(backup, false) || digest(readFileSync(backup)) !== expected)
        throw Error("Original preserved");
    }
    if (staged) linkSync(tmp, path);
    if (displaced) unlinkSync(backup);
  } catch (error) {
    if (displaced) {
      // Never overwrite a racing writer. Leave .previous for manual recovery
      // if its original name has already been reclaimed.
      try {
        linkSync(backup, path);
        unlinkSync(backup);
      } catch {}
    }
    throw error;
  } finally {
    if (staged) unlinkSync(tmp);
  }
}

// Desktop vault access with hard-link staging and symlink refusal.
export class NodeDisk {
  constructor(root) {
    this.root = root;
  }
  async read(name) {
    return read(this.root, name);
  }
  async scan() {
    return scan(this.root);
  }
  async replace(name, expected, bytes) {
    replace(this.root, name, expected, bytes);
  }
}
