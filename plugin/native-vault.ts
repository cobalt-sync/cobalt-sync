import {
  supported,
  segment,
  fold,
  digest,
  maxBytes,
  OversizedFile,
  ChangingFile,
} from "../shared/files.mjs";

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}
type Swap = { leaf: string; expected: string };

// Desktop only. Keep the exact on-disk spelling for native operations,
// while the archive and Obsidian events use composed vault-relative keys.
export class NativeVault {
  private readonly root: Promise<string>;
  readonly recovered = new Set<string>();
  constructor(
    base: string,
    private skip: string,
    private readonly fs: typeof import("fs").promises,
    private readonly path: typeof import("path"),
  ) {
    this.root = this.fs.realpath(base);
  }
  private async stat(file: string) {
    try {
      const info = await this.fs.lstat(file);
      if (info.isSymbolicLink()) throw Error("Unsafe vault link");
      return info;
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  private async resolve(name: string, create = false) {
    if (!supported(name)) throw Error("Invalid vault path");
    const parts = name.split("/");
    let dir = await this.root;
    for (let i = 0; i < parts.length; i++) {
      let part = parts[i];
      if (part.normalize("NFD") !== part) {
        const matches = (await this.fs.readdir(dir)).filter(
          (v) => v.normalize("NFC") === part,
        );
        if (matches.length > 1) throw Error("Ambiguous Unicode spelling");
        part = matches[0] ?? part;
      }
      const entry = this.path.join(dir, part);
      if (i === parts.length - 1) return entry;
      let info = await this.stat(entry);
      if (!info) {
        if (!create) return;
        try {
          await this.fs.mkdir(entry);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
        }
        info = await this.stat(entry);
      }
      if (!info?.isDirectory()) throw Error("Unsafe vault directory");
      dir = entry;
    }
  }
  private async bytes(file: string) {
    const info = await this.stat(file);
    if (!info) return;
    if (!info.isFile()) throw Error("Unsafe file");
    if (info.size > maxBytes) throw new OversizedFile(info.size);
    const raw = await this.fs.readFile(file);
    const end = await this.stat(file);
    if (
      !end ||
      info.ino !== end.ino ||
      info.size !== raw.length ||
      end.size !== raw.length ||
      end.mtimeMs !== info.mtimeMs
    )
      throw new ChangingFile("File changed during read");
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  }
  async read(name: string) {
    const file = await this.resolve(name);
    return file ? this.bytes(file) : undefined;
  }
  // Size and modified time, so a scan can skip a file it has already read.
  async info(name: string) {
    const file = await this.resolve(name);
    const info = file ? await this.stat(file) : undefined;
    return info?.isFile()
      ? { size: info.size, mtime: info.mtimeMs }
      : undefined;
  }
  async scan(readOnly = false, betweenFolders?: () => Promise<void>) {
    const found: string[] = [];
    const visit = async (dir: string, prefix: string, depth: number) => {
      const entries = await this.fs.readdir(dir, { withFileTypes: true });
      if (betweenFolders) await betweenFolders();
      for (const entry of entries) {
        if (
          !entry.isFile() ||
          !/^\.cobalt-swap-[a-f0-9-]{36}\.json$/.test(entry.name)
        )
          continue;
        if (readOnly) throw Error("Unfinished file replacement");
        const marker = this.path.join(dir, entry.name);
        try {
          const swap = JSON.parse(
            await this.fs.readFile(marker, "utf8"),
          ) as Swap;
          if (
            typeof swap.leaf !== "string" ||
            swap.leaf.includes("/") ||
            !supported(prefix + swap.leaf.normalize("NFC")) ||
            !/^[0-9a-f]{64}$/.test(swap.expected)
          )
            continue;
          await this.finish(marker, prefix, swap);
        } catch {
          // Leave the record intact for another scan if the file is locked.
          continue;
        }
      }
      // A crash while a new file was being written leaves only its staged copy.
      for (const { name } of entries)
        if (
          !readOnly &&
          /^\.cobalt-swap-[a-f0-9-]{36}\.json\.new$/.test(name) &&
          !entries.some((entry) => entry.name === name.slice(0, -4))
        ) {
          const staged = this.path.join(dir, name);
          const info = await this.stat(staged).catch(() => undefined);
          if (info && Date.now() - info.mtimeMs > 3600_000)
            await this.discard(staged).catch(() => undefined);
        }
      for (const entry of entries) {
        const part = entry.name.normalize("NFC"),
          name = prefix + part;
        if (!segment(part) || fold(name) === fold(this.skip)) continue;
        if (entry.isDirectory() && depth < 23 && name.length < 400) {
          try {
            await visit(this.path.join(dir, entry.name), name + "/", depth + 1);
          } catch (error) {
            if (readOnly) throw error;
            /* Tracked paths get individual read retries. */
          }
        } else if (entry.isFile() && supported(name)) found.push(name);
      }
    };
    await visit(await this.root, "", 0);
    if (readOnly) return found;
    const paths = [...new Set([...found, ...this.recovered])];
    this.recovered.clear();
    return paths;
  }
  private async publish(source: string, dest: string) {
    // Never use an overwriting rename to install the new bytes.
    try {
      await this.fs.link(source, dest);
    } catch (e) {
      if (
        !["ENOTSUP", "EOPNOTSUPP", "EPERM", "EXDEV"].includes(
          (e as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw e;
      await this.fs.copyFile(source, dest, this.fs.constants.COPYFILE_EXCL);
    }
    await this.fs.unlink(source);
  }
  private async discard(file: string) {
    try {
      await this.fs.unlink(file);
    } catch (e) {
      if (!missing(e)) throw e;
    }
  }
  // The journal and both siblings are in the destination directory. On
  // restart either restore a missing file or preserve any displaced edit.
  private async finish(
    marker: string,
    prefix: string,
    swap: Swap,
    removed = false,
  ) {
    const backup = marker + ".old",
      dir = this.path.dirname(marker);
    const dest = this.path.join(dir, swap.leaf);
    const old = await this.bytes(backup);
    if (old) {
      if (!removed && !(await this.stat(dest))) {
        await this.publish(backup, dest);
        this.recovered.add(prefix + swap.leaf.normalize("NFC"));
      } else if (digest(old) !== swap.expected) {
        const extension = this.path.extname(swap.leaf);
        const token = this.path.basename(marker).slice(13, 21);
        let leaf =
          this.path.basename(swap.leaf, extension).normalize("NFC") +
          " (conflict " +
          token +
          ")" +
          extension;
        if (!supported(prefix + leaf)) leaf = "Conflict " + token + extension;
        if (!supported(prefix + leaf)) throw Error("No safe conflict path");
        const copy = this.path.join(dir, leaf);
        const existing = await this.bytes(copy);
        if (existing && existing.equals(old)) await this.discard(backup);
        else await this.publish(backup, copy);
        this.recovered.add(prefix + leaf);
      } else await this.discard(backup);
    }
    await this.discard(marker + ".new");
    await this.discard(marker);
  }
  async replace(
    name: string,
    expected?: string,
    bytes?: Buffer,
    beforeWrite?: () => void,
  ) {
    const dest = await this.resolve(name, bytes !== undefined);
    if (!dest) throw new ChangingFile("Directory missing");
    const current = await this.bytes(dest);
    if ((current && digest(current)) !== expected)
      throw new ChangingFile("File changed during sync");
    const marker = this.path.join(
      this.path.dirname(dest),
      ".cobalt-swap-" + crypto.randomUUID() + ".json",
    );
    const staged = marker + ".new",
      backup = marker + ".old";
    const swap = { leaf: this.path.basename(dest), expected: expected ?? "" };
    const prefix = name.slice(0, name.lastIndexOf("/") + 1);
    if (current)
      await this.fs.writeFile(marker, JSON.stringify(swap), {
        flag: "wx",
        flush: true,
        mode: 0o600,
      });
    let installed = false;
    try {
      if (bytes) {
        const mode = current ? (await this.fs.stat(dest)).mode & 0o777 : 0o600;
        await this.fs.writeFile(staged, bytes, {
          flag: "wx",
          flush: true,
          mode,
        });
      }
      beforeWrite?.();
      if (current) {
        await this.fs.rename(dest, backup);
        const displaced = await this.bytes(backup);
        if (!displaced || digest(displaced) !== expected)
          throw new ChangingFile("External save during replacement");
      }
      if (bytes) await this.publish(staged, dest);
      installed = true;
    } finally {
      if (current) await this.finish(marker, prefix, swap, installed && !bytes);
      else await this.discard(staged);
    }
  }
  async recase(from: string, to: string) {
    if (fold(from) !== fold(to) || !supported(to))
      throw Error("Invalid case rename");
    const oldParts = from.split("/"),
      newParts = to.split("/");
    let dir = await this.root;
    for (let i = 0; i < oldParts.length; i++) {
      const entries = (await this.fs.readdir(dir)).filter(
        (v) => fold(v) === fold(oldParts[i]),
      );
      if (entries.length !== 1) throw Error("Missing or ambiguous path");
      const source = this.path.join(dir, entries[0]);
      if (!(await this.stat(source))) throw Error("Missing source");
      dir = this.path.join(dir, newParts[i]);
      if (entries[0].normalize("NFC") !== newParts[i])
        await this.fs.rename(source, dir);
      else dir = source;
    }
  }
}
