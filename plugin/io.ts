import { NativeVault } from "./native-vault";
import { Platform, normalizePath, TFile, type App } from "obsidian";
import {
  fold,
  supported,
  segment,
  digest,
  maxBytes,
  OversizedFile,
  ChangingFile,
} from "../shared/files.mjs";

// Device-local state, addressed by POSIX keys under one home folder.
// Reads are synchronous so the merge engine and live editor stay synchronous.
// Writes report durability through the returned promise.
export interface Store {
  onFailure?: (reason: string) => void;
  fetch?(key: string): Promise<string>;
  pin?(key: string, text: string): void;
  writeCold?(key: string, text: string): Promise<void>;
  has(key: string): boolean;
  read(key: string): string;
  list(dir: string): string[];
  write(key: string, text: string): Promise<void>;
  remove(key: string): Promise<void>;
  checkpoint?(): Promise<void>;
  settled(): Promise<void>;
  // Stop retrying a failed write.
  close?(): void;
}

// The vault itself. Always asynchronous, because Obsidian mobile is.
export interface Disk {
  read(name: string): Promise<Buffer | undefined>;
  scan(): Promise<string[]>;
  scanReadOnly?(pause: () => Promise<void>): Promise<string[]>;
  stat?(name: string): Promise<{ size: number; mtime: number } | undefined>;
  // Size and time from an index already in memory, for the startup check.
  // May lag the disk; a mismatch only costs a read.
  quickStat?(name: string): { size: number; mtime: number } | undefined;
  replace(
    name: string,
    expected?: string,
    bytes?: Buffer,
    beforeWrite?: () => void,
  ): Promise<void>;
}

const toArrayBuffer = (b: Uint8Array) =>
  b.buffer instanceof ArrayBuffer &&
  b.byteOffset === 0 &&
  b.byteLength === b.buffer.byteLength
    ? b.buffer
    : (b.buffer.slice(
        b.byteOffset,
        b.byteOffset + b.byteLength,
      ) as ArrayBuffer);

// Off the main thread where possible, so a large file never blocks typing.
async function fastDigest(bytes: Buffer) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return digest(bytes);
  const hash = await subtle.digest("SHA-256", toArrayBuffer(bytes));
  return Buffer.from(hash).toString("hex");
}

// Vault access through Obsidian's own APIs, so the file explorer, link
// index and open views update on mobile where there is no file watcher.
export class ObsidianDisk implements Disk {
  constructor(
    private app: App,
    private skip: string,
  ) {
    const adapter = this.adapter as typeof this.adapter & {
      getBasePath?: () => string;
    };
    if (Platform.isDesktop && adapter.getBasePath) {
      this.native = new NativeVault(
        adapter.getBasePath(),
        skip,
        (require("fs") as typeof import("fs")).promises,
        require("path") as typeof import("path"),
      );
    }
  }
  readonly native?: NativeVault;
  get recovered() {
    return this.native?.recovered;
  }
  async trashVerified(path: string, expected: string, guard: () => void) {
    // A disk that ignores case can keep an older spelling of this name.
    // Always check the bytes of the exact file being moved.
    const file =
      this.app.vault.getFileByPath(path) ??
      this.app.vault.getFiles().find((f) => fold(f.path) === fold(path));
    const bytes = file && (await this.read(file.path));
    if (!file || !bytes || digest(bytes) !== expected)
      throw Error("Changed before moving to trash");
    guard();
    // A deletion received from a peer must stay recoverable in local trash
    // even if this device has permanent deletion selected for user actions.
    await this.app.vault.trash(file, false);
  }
  async recase(from: string, to: string) {
    if (this.native) return this.native.recase(from, to);
    const parent = from.slice(0, from.lastIndexOf("/") + 1);
    if (
      !supported(to) ||
      fold(from) !== fold(to) ||
      parent !== to.slice(0, to.lastIndexOf("/") + 1)
    )
      throw Error("Invalid case rename");
    const { files } = await this.adapter.list(parent.slice(0, -1) || "/");
    const matches = files
      .map((p) => p.replace(/^\/+/, ""))
      .filter((p) => fold(p) === fold(from));
    if (matches.length !== 1 || matches[0] !== from)
      throw Error("Missing or ambiguous case rename");
    await this.adapter.rename(from, to);
  }
  private get adapter() {
    return this.app.vault.adapter;
  }
  async read(name: string) {
    if (this.native) return this.native.read(name);
    if (!supported(name)) throw Error("Invalid vault path");
    const path = normalizePath(name);
    if (path !== name) throw Error("Invalid vault path");
    const stat = await this.adapter.stat(path);
    if (!stat) return undefined;
    if (stat.type !== "file") throw Error("Unsafe file or directory");
    if (stat.size > maxBytes) throw new OversizedFile(stat.size);
    const bytes = Buffer.from(await this.adapter.readBinary(path));
    const end = await this.adapter.stat(path);
    if (
      !end ||
      bytes.length !== stat.size ||
      end.size !== stat.size ||
      end.mtime !== stat.mtime
    )
      throw new ChangingFile("File changed during read");
    return bytes;
  }
  // Comparison only. A positive result cannot authorize a write or
  // supply upload bytes. Mismatches go through read() with both stats.
  async matches(name: string, expected: string) {
    if (this.native) {
      const bytes = await this.native.read(name);
      return !!bytes && (await fastDigest(bytes)) === expected;
    }
    const stat = await this.stat(name);
    if (!stat) return false;
    if (stat.size > maxBytes) throw new OversizedFile(stat.size);
    const bytes = Buffer.from(await this.adapter.readBinary(name));
    return bytes.length === stat.size && (await fastDigest(bytes)) === expected;
  }
  // Give the snapshot verifier a disposable copy. A missing or extra
  // index entry is only a hint until confirmed on the actual disk.
  indexedPaths() {
    const files = this.app.vault.getFiles?.();
    return files && new Set(files.map((file) => file.path));
  }
  // Obsidian indexes every vault file with its size and time when it
  // starts, and keeps that current. On mobile each disk stat crosses the
  // file bridge, so the startup check reads the index instead.
  quickStat(name: string) {
    if (!supported(name)) return undefined;
    const file = this.app.vault.getFileByPath?.(name);
    return file?.stat
      ? { size: file.stat.size, mtime: file.stat.mtime }
      : undefined;
  }
  async stat(name: string) {
    if (this.native) return this.native.info(name);
    if (!supported(name) || normalizePath(name) !== name) return undefined;
    const stat = await this.adapter.stat(name);
    return stat?.type === "file"
      ? { size: stat.size, mtime: stat.mtime }
      : undefined;
  }
  async scan(betweenFolders?: () => Promise<void>) {
    if (this.native) return this.native.scan();
    return this.scanReadOnly(betweenFolders);
  }
  async scanReadOnly(betweenFolders?: () => Promise<void>) {
    // The normal desktop scan also completes interrupted replacements.
    if (this.native) return this.native.scan(true, betweenFolders);
    const found: string[] = [];
    const visit = async (dir: string, depth: number) => {
      const { files, folders } = await this.adapter.list(dir);
      for (const file of files) {
        const name = file.replace(/^\/+/, "");
        if (supported(name)) found.push(name);
      }
      if (betweenFolders) await betweenFolders();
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
  async replace(
    name: string,
    expected?: string,
    bytes?: Buffer,
    beforeWrite?: () => void,
  ) {
    if (!supported(name)) throw Error("Invalid vault path");
    if (this.native)
      return this.native.replace(name, expected, bytes, beforeWrite);
    if (expected !== undefined) {
      const current = await this.read(name);
      if (!current || digest(current) !== expected)
        throw Error("File changed during sync");
    } else if (bytes !== undefined && (await this.adapter.exists(name)))
      throw Error("Destination already exists");
    const vault = this.app.vault;
    const known = vault.getAbstractFileByPath(name);
    if (bytes === undefined) {
      beforeWrite?.();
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
    beforeWrite?.();
    if (known instanceof TFile) await vault.modifyBinary(known, data);
    else if (await this.adapter.exists(name))
      await this.adapter.writeBinary(name, data);
    else await vault.createBinary(name, data);
  }
}
