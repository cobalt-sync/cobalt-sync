import { join, dirname } from "node:path";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";

// Device-local state (encrypted archive, outbox, checkpoints) addressed by
// POSIX-style keys relative to one home directory. Every write is durable
// before it returns, so the returned promise is already settled.
//
// The same interface is implemented over Obsidian's async adapter for mobile,
// where writes become durable later and callers await the promise.
export class NodeStore {
  constructor(home) {
    this.home = home;
    mkdirSync(home, { recursive: true });
  }
  path(key) {
    return join(this.home, ...key.split("/"));
  }
  has(key) {
    return existsSync(this.path(key));
  }
  read(key) {
    return readFileSync(this.path(key), "utf8");
  }
  list(dir) {
    const path = this.path(dir);
    return existsSync(path) ? readdirSync(path).sort() : [];
  }
  write(key, text) {
    const dest = this.path(key);
    mkdirSync(dirname(dest), { recursive: true });
    const tmp = dest + "." + process.pid + "." + Date.now() + ".tmp";
    writeFileSync(tmp, text, { mode: 0o600, flag: "wx", flush: true });
    // Windows can briefly lock a freshly written draft. Retry the same
    // atomic rename without deleting the previous checkpoint.
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, dest);
        break;
      } catch (e) {
        if (process.platform !== "win32" || e.code !== "EPERM" || attempt === 4)
          throw e;
        Atomics.wait(
          new Int32Array(new SharedArrayBuffer(4)),
          0,
          0,
          10 * 2 ** attempt,
        );
      }
    }
    return Promise.resolve();
  }
  // Add to the end of a log. A crash can leave a torn last line, which
  // readers ignore.
  append(key, text) {
    const dest = this.path(key);
    mkdirSync(dirname(dest), { recursive: true });
    appendFileSync(dest, text, { mode: 0o600, flush: true });
    return Promise.resolve();
  }
  remove(key) {
    const path = this.path(key);
    if (existsSync(path)) unlinkSync(path);
    return Promise.resolve();
  }
  settled() {
    return Promise.resolve();
  }
}
