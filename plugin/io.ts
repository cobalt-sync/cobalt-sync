import { normalizePath, TFile, type App, type DataAdapter } from "obsidian";
import { supported, segment, digest, maxBytes } from "../shared/files.mjs";

// Device-local state, addressed by POSIX keys under one home folder.
// Reads are synchronous so the merge engine and live editor stay synchronous.
// Writes report durability through the returned promise.
export interface Store {
  onFailure?: () => void;
  has(key: string): boolean;
  read(key: string): string;
  list(dir: string): string[];
  write(key: string, text: string): Promise<void>;
  remove(key: string): Promise<void>;
  settled(): Promise<void>;
}

// The vault itself. Always asynchronous, because Obsidian mobile is.
export interface Disk {
  read(name: string): Promise<Buffer | undefined>;
  scan(): Promise<string[]>;
  replace(name: string, expected?: string, bytes?: Buffer): Promise<void>;
}

const toArrayBuffer = (b: Uint8Array) =>
  b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

// Obsidian has no synchronous cross-platform file API, so the
// encrypted archive is loaded into memory at startup and every write goes
// through one ordered queue (temp file, then rename).
//
// The archive, including attachment pieces, stays in memory.
export class AdapterStore implements Store {
  private files = new Map<string, string>();
  private chain: Promise<void> = Promise.resolve();
  onFailure?: () => void;
  private failed = false;
  private constructor(
    private adapter: DataAdapter,
    private home: string,
  ) {}
  static async load(adapter: DataAdapter, home: string) {
    const store = new AdapterStore(adapter, normalizePath(home));
    await store.ensure(store.home);
    const temps = new Map<string, string>();
    const visit = async (dir: string) => {
      const { files, folders } = await adapter.list(dir);
      for (const file of files) {
        const key = file.slice(store.home.length + 1);
        const text = await adapter.read(file);
        if (key.endsWith(".tmp")) temps.set(key.slice(0, -4), text);
        else store.files.set(key, text);
      }
      for (const folder of folders) await visit(folder);
    };
    await visit(store.home);
    // A crash between removing the old file and renaming the new one leaves
    // only the temp. Adopt it when it is complete JSON. Every frame is still
    // authenticated by the engine on load.
    for (const [key, text] of temps) {
      if (store.files.has(key)) continue;
      try {
        JSON.parse(text);
        store.files.set(key, text);
      } catch {
        /* Ignore an incomplete temporary write. */
      }
    }
    return store;
  }
  private full(key: string) {
    return this.home + "/" + key;
  }
  private async ensure(dir: string) {
    if (!(await this.adapter.exists(dir))) await this.adapter.mkdir(dir);
  }
  has(key: string) {
    return this.files.has(key);
  }
  read(key: string) {
    const text = this.files.get(key);
    if (text === undefined) throw Error("Missing local state: " + key);
    return text;
  }
  list(dir: string) {
    const prefix = dir + "/";
    const names = new Set<string>();
    for (const key of this.files.keys())
      if (key.startsWith(prefix) && !key.slice(prefix.length).includes("/"))
        names.add(key.slice(prefix.length));
    return [...names].sort();
  }
  private queue(run: () => Promise<void>) {
    // Stop on the first failure. Later checkpoints must not get ahead of
    // a frame that never reached disk.
    const next = this.chain.then(() => {
      if (this.failed) throw Error("Local sync storage is unavailable");
      return run();
    });
    this.chain = next.catch(() => {
      if (this.failed) return;
      this.failed = true;
      this.onFailure?.();
    });
    return next;
  }
  write(key: string, text: string) {
    this.files.set(key, text);
    return this.queue(async () => {
      const dest = this.full(key);
      const parts = key.split("/").slice(0, -1);
      for (let i = 1; i <= parts.length; i++)
        await this.ensure(this.full(parts.slice(0, i).join("/")));
      // Superseded by a later write or removal: skip the stale copy.
      if (this.files.get(key) !== text) return;
      await this.adapter.write(dest + ".tmp", text);
      if (await this.adapter.exists(dest)) await this.adapter.remove(dest);
      await this.adapter.rename(dest + ".tmp", dest);
    });
  }
  remove(key: string) {
    this.files.delete(key);
    return this.queue(async () => {
      if (this.files.has(key)) return;
      const dest = this.full(key);
      if (await this.adapter.exists(dest)) await this.adapter.remove(dest);
    });
  }
  settled() {
    return this.chain;
  }
}

// Vault access through Obsidian's own APIs, so the file explorer, link
// index and open views update on mobile where there is no file watcher.
export class ObsidianDisk implements Disk {
  constructor(
    private app: App,
    private skip: string,
  ) {}
  private get adapter() {
    return this.app.vault.adapter;
  }
  async read(name: string) {
    if (!supported(name)) throw Error("Invalid vault path");
    const path = normalizePath(name);
    if (path !== name) throw Error("Invalid vault path");
    const stat = await this.adapter.stat(path);
    if (!stat) return undefined;
    if (stat.type !== "file") throw Error("Unsafe file or directory");
    if (stat.size > maxBytes) throw Error("Oversized file");
    const bytes = Buffer.from(await this.adapter.readBinary(path));
    const end = await this.adapter.stat(path);
    if (
      !end ||
      bytes.length !== stat.size ||
      end.size !== stat.size ||
      end.mtime !== stat.mtime
    )
      throw Error("File changed during read");
    return bytes;
  }
  async scan() {
    const found: string[] = [];
    const visit = async (dir: string, depth: number) => {
      const { files, folders } = await this.adapter.list(dir);
      for (const file of files) {
        const name = file.replace(/^\/+/, "");
        if (supported(name)) found.push(name);
      }
      for (const folder of folders) {
        const name = folder.replace(/^\/+/, "");
        const last = name.split("/").at(-1)!;
        if (
          name === this.skip ||
          !segment(last) ||
          depth >= 23 ||
          name.length >= 400
        )
          continue;
        await visit(name, depth + 1);
      }
    };
    await visit("/", 0);
    return found;
  }
  async replace(name: string, expected?: string, bytes?: Buffer) {
    if (!supported(name)) throw Error("Invalid vault path");
    if (expected !== undefined) {
      const current = await this.read(name);
      if (!current || digest(current) !== expected)
        throw Error("File changed during sync");
    } else if (bytes !== undefined && (await this.adapter.exists(name)))
      throw Error("Destination already exists");
    const vault = this.app.vault;
    const known = vault.getAbstractFileByPath(name);
    if (bytes === undefined) {
      if (known instanceof TFile) await this.app.fileManager.trashFile(known);
      else if (await this.adapter.exists(name)) await this.adapter.remove(name);
      return;
    }
    const parts = name.split("/");
    for (let i = 1; i < parts.length; i++) {
      const folder = parts.slice(0, i).join("/");
      const stat = await this.adapter.stat(folder);
      if (!stat) {
        try {
          await vault.createFolder(folder);
        } catch {
          if ((await this.adapter.stat(folder))?.type !== "folder")
            throw Error("Missing folder");
        }
      } else if (stat.type !== "folder") throw Error("Missing folder");
    }
    const data = toArrayBuffer(bytes);
    if (known instanceof TFile) await vault.modifyBinary(known, data);
    else if (await this.adapter.exists(name))
      await this.adapter.writeBinary(name, data);
    else await vault.createBinary(name, data);
  }
}
