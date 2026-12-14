import type { DataAdapter } from "obsidian";
import type { Store } from "./io";
import { maxArchiveBytes, SyncLimitError } from "../shared/files.mjs";

const archiveFull =
  "Sync paused. This device reached the 64 MiB sync data limit. Back up your vault before starting a new one.";

// The editor needs synchronous reads. Bound the in-memory archive and serialize
// writes through temporary files so a failed write stops later checkpoints.
export class AdapterStore implements Store {
  private files = new Map<string, string>();
  private chain: Promise<void> = Promise.resolve();
  onFailure?: (reason: string) => void;
  private failed = false;
  private bytes = 0;
  private readonly adapter: DataAdapter;
  private readonly home: string;
  private constructor(adapter: DataAdapter, home: string) {
    this.adapter = adapter;
    this.home = home;
  }
  static async load(adapter: DataAdapter, home: string) {
    const store = new AdapterStore(adapter, home);
    await store.ensure(home);
    const visit = async (dir: string) => {
      const { files, folders } = await adapter.list(dir);
      const paths = new Set(files);
      for (const file of files) {
        const temp = file.endsWith(".tmp");
        const dest = temp ? file.slice(0, -4) : file;
        if (temp && paths.has(dest)) continue;
        const stat = await adapter.stat(file);
        if (
          !stat ||
          stat.type !== "file" ||
          !Number.isSafeInteger(stat.size) ||
          stat.size < 0
        )
          throw Error("Could not check sync data size");
        // Refuse oversized files before reading their contents into memory.
        if (store.bytes + stat.size > maxArchiveBytes)
          throw new SyncLimitError(archiveFull);
        const text = await adapter.read(file);
        if (temp) {
          try {
            JSON.parse(text);
          } catch {
            continue;
          }
        }
        store.keep(dest.slice(home.length + 1), text);
      }
      for (const folder of folders) await visit(folder);
    };
    await visit(home);
    return store;
  }
  // Count UTF-8 bytes, including queued edits. A replacement only pays the difference.
  private keep(key: string, text: string) {
    const next =
      this.bytes -
      Buffer.byteLength(this.files.get(key) ?? "") +
      Buffer.byteLength(text);
    if (next > maxArchiveBytes) {
      this.onFailure?.(archiveFull);
      throw new SyncLimitError(archiveFull);
    }
    this.files.set(key, text);
    this.bytes = next;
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
      this.onFailure?.(
        "Couldn’t save sync data. Check your storage and reopen the vault.",
      );
    });
    return next;
  }
  write(key: string, text: string) {
    this.keep(key, text);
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
    this.bytes -= Buffer.byteLength(this.files.get(key) ?? "");
    this.files.delete(key);
    return this.queue(async () => {
      if (this.files.has(key)) return;
      const dest = this.full(key);
      // Remove the temporary copy first, or a restart could resurrect this key.
      if (await this.adapter.exists(dest + ".tmp"))
        await this.adapter.remove(dest + ".tmp");
      if (await this.adapter.exists(dest)) await this.adapter.remove(dest);
    });
  }
  settled() {
    return this.chain;
  }
}
