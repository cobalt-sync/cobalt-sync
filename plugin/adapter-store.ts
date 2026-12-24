import type { DataAdapter } from "obsidian";
import type { Store } from "./io";
import { maxFrame } from "../shared/wire.mjs";
import { maxArchiveBytes, SyncLimitError } from "../shared/files.mjs";

const archiveFull =
  "Sync paused. Notes and sync records reached the 64 MiB memory limit. Back up this vault.";

const loadBatch = 24;

// The editor needs synchronous reads. Bound the in-memory archive and serialize
// writes through temporary files so a failed write stops later checkpoints.
export class AdapterStore implements Store {
  private files = new Map<string, string>();
  // The directory is always available synchronously. Large immutable values
  // live only on disk once their ordered write has completed.
  private sizes = new Map<string, number>();
  private staged = new Map<string, string>();
  // Keys with a write still queued. Their text must stay in memory.
  private writing = new Map<string, number>();
  get storageBytes() {
    let total = 0;
    // A cold store has only listed some files. Omit the size in Sync details
    // until it is known, without requesting extra stats at startup.
    for (const size of this.sizes.values()) {
      if (size < 0) return undefined;
      total += size;
    }
    return total;
  }
  private chain: Promise<void> = Promise.resolve();
  onFailure?: (reason: string) => void;
  private failed = false;
  private closed = false;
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
    let planned = 0;
    const visit = async (dir: string) => {
      const { files, folders } = await adapter.list(dir);
      const paths = new Set(files);
      const check = async (file: string) => {
        const temp = file.endsWith(".tmp");
        const dest = temp ? file.slice(0, -4) : file;
        if (temp && paths.has(dest)) return;
        const key = dest.slice(home.length + 1);
        const lazy =
          /^(?:history|pieces|index)\/\d{12}\.json$|^(?:outbox|uploads)\/\d{12}-[0-9a-f]{48}\.json$|^notes\/[0-9a-f]{48}\.json$/.test(
            key,
          );
        // A record read later is size-checked then. Listing it is enough.
        if (lazy && !temp) {
          store.sizes.set(key, -1);
          return;
        }
        const stat = await adapter.stat(file);
        if (
          !stat ||
          stat.type !== "file" ||
          !Number.isSafeInteger(stat.size) ||
          stat.size < 0
        )
          throw Error("Could not check sync data size");
        if (lazy && stat.size > maxFrame)
          throw new SyncLimitError("Invalid local sync record size.");
        // Refuse oversized files before reading their contents into memory.
        // Files in one batch are checked together, before any is pinned.
        if (!lazy && (planned += stat.size) > maxArchiveBytes)
          throw new SyncLimitError(archiveFull);
        const text = await adapter.read(file);
        if (temp) {
          try {
            JSON.parse(text);
          } catch {
            return;
          }
          await adapter.rename(file, dest);
        }
        if (lazy) store.sizes.set(key, stat.size);
        else store.pin(key, text);
      };
      // Each call crosses the mobile file bridge. Run a bounded batch at once.
      for (let i = 0; i < files.length; i += loadBatch)
        await Promise.all(files.slice(i, i + loadBatch).map(check));
      for (const folder of folders) await visit(folder);
    };
    await visit(home);
    return store;
  }
  // Count UTF-8 bytes, including queued edits. A replacement only pays the difference.
  pin(key: string, text: string) {
    const next =
      this.bytes -
      Buffer.byteLength(this.files.get(key) ?? "") +
      Buffer.byteLength(text);
    if (next > maxArchiveBytes) {
      this.onFailure?.(archiveFull);
      throw new SyncLimitError(archiveFull);
    }
    this.files.set(key, text);
    this.sizes.set(key, Buffer.byteLength(text));
    this.bytes = next;
  }
  private full(key: string) {
    return this.home + "/" + key;
  }
  private async ensure(dir: string) {
    if (!(await this.adapter.exists(dir))) await this.adapter.mkdir(dir);
  }
  has(key: string) {
    return this.sizes.has(key);
  }
  read(key: string) {
    const text = this.files.get(key);
    if (text === undefined) throw Error("Missing local state: " + key);
    return text;
  }
  async fetch(key: string) {
    const value = this.files.get(key) ?? this.staged.get(key);
    if (value !== undefined) return value;
    const size = this.sizes.get(key);
    if (size === undefined) throw Error("Missing sync record");
    if (size > maxFrame) throw Error("Invalid sync record size");
    // The size was recorded on write, or is unknown (-1) for a record only
    // listed at startup. Checking the bytes read saves a file call.
    const text = await this.adapter.read(this.full(key));
    const length = Buffer.byteLength(text);
    if (size < 0 ? length > maxFrame : length !== size)
      throw Error("Invalid sync record size");
    if (size < 0 && this.sizes.get(key) === size) this.sizes.set(key, length);
    return text;
  }
  list(dir: string) {
    const prefix = dir + "/";
    const names = new Set<string>();
    for (const key of this.sizes.keys())
      if (key.startsWith(prefix) && !key.slice(prefix.length).includes("/"))
        names.add(key.slice(prefix.length));
    return [...names].sort();
  }
  private queue(run: (again: boolean) => Promise<void>) {
    // Later checkpoints must not get ahead of a write that never reached
    // disk. Keep trying that one, since a locked file or a full disk passes.
    const next = this.chain.then(() => this.attempt(run));
    this.chain = next.catch(() => {
      this.failed = true;
    });
    return next;
  }
  private async attempt(run: (again: boolean) => Promise<void>) {
    for (let n = 0; ; n++) {
      if (this.failed) throw Error("Local sync storage is unavailable");
      try {
        return await run(n > 0);
      } catch (error) {
        if (this.closed) throw error;
        if (n === 3)
          this.onFailure?.("can’t save sync data. Check your free space.");
        await new Promise((resolve) => {
          window.setTimeout(resolve, Math.min(5000, 100 * 3 ** n));
        });
      }
    }
  }
  close() {
    this.closed = true;
  }
  write(key: string, text: string) {
    this.pin(key, text);
    return this.persist(key, text);
  }
  // Add to the end of a log. Logs are never rewritten in place: a new log
  // gets a new key, so a queued removal or write can't race an append. A
  // crash can leave a torn last line, which readers ignore.
  append(key: string, text: string) {
    const prior = this.files.get(key);
    const whole = (prior ?? "") + text;
    this.pin(key, whole);
    return this.queue(async (again) => {
      const dest = this.full(key);
      const parts = key.split("/").slice(0, -1);
      for (let i = 1; i <= parts.length; i++)
        await this.ensure(this.full(parts.slice(0, i).join("/")));
      // A failed append may have left half a line behind.
      if (again) await this.replace(dest, whole);
      else if (!(await this.adapter.exists(dest)))
        await this.adapter.write(dest, text);
      else if (this.adapter.append) await this.adapter.append(dest, text);
      // Without an append call, write the whole log. Each later queued
      // append writes it again, so a skipped one is never lost.
      else await this.adapter.write(dest, this.files.get(key) ?? text);
    });
  }
  private async replace(dest: string, text: string) {
    await this.adapter.write(dest + ".tmp", text);
    if (await this.adapter.exists(dest)) await this.adapter.remove(dest);
    await this.adapter.rename(dest + ".tmp", dest);
  }
  writeCold(key: string, text: string) {
    if (this.has(key)) throw Error("Duplicate sync record");
    const size = Buffer.byteLength(text);
    if (size > maxFrame) throw Error("Oversized sync record");
    this.sizes.set(key, size);
    this.staged.set(key, text);
    return this.persist(key, text);
  }
  size(key: string) {
    return this.sizes.get(key);
  }
  // Drop a record from memory once it is safely on disk. The next read
  // fetches it again.
  unpin(key: string) {
    const text = this.files.get(key);
    if (text === undefined || this.writing.has(key)) return false;
    this.bytes -= Buffer.byteLength(text);
    this.files.delete(key);
    return true;
  }
  private persist(key: string, text: string) {
    this.writing.set(key, (this.writing.get(key) ?? 0) + 1);
    const done = () => {
      const left = (this.writing.get(key) ?? 1) - 1;
      if (left) this.writing.set(key, left);
      else this.writing.delete(key);
    };
    const job = this.queue(async () => {
      const dest = this.full(key);
      const parts = key.split("/").slice(0, -1);
      for (let i = 1; i <= parts.length; i++)
        await this.ensure(this.full(parts.slice(0, i).join("/")));
      // Superseded by a later write or removal: skip the stale copy.
      if ((this.files.get(key) ?? this.staged.get(key)) !== text) return;
      await this.replace(dest, text);
      this.staged.delete(key);
    });
    job.then(done, done);
    return job;
  }
  remove(key: string) {
    this.bytes -= Buffer.byteLength(this.files.get(key) ?? "");
    this.files.delete(key);
    this.staged.delete(key);
    this.sizes.delete(key);
    return this.queue(async () => {
      if (this.has(key)) return;
      const dest = this.full(key);
      // Remove the temporary copy first, or a restart could resurrect this key.
      if (await this.adapter.exists(dest + ".tmp"))
        await this.adapter.remove(dest + ".tmp");
      if (await this.adapter.exists(dest)) await this.adapter.remove(dest);
    });
  }
  // Callers waiting for an attachment must stop immediately on a failed
  // write, even before the channel's error handler is installed on startup.
  async checkpoint() {
    await this.chain;
    if (this.failed) throw Error("Could not save local sync data");
  }
  settled() {
    return this.chain;
  }
}
