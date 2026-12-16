import { spawn } from "node:child_process";
import { build } from "esbuild";
import { readFile, writeFile, stat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { diskAdapter } from "./disk-adapter.mjs";
// Bundle the shipping adapter with only the Obsidian runtime stubbed.
const bundle = await build({
  entryPoints: ["plugin/io.ts"],
  bundle: true,
  platform: "node",
  format: "esm",
  banner: {
    js: 'import {createRequire} from "node:module";const require=createRequire(process.cwd()+"/test.cjs");',
  },
  write: false,
  plugins: [
    {
      name: "obsidian",
      setup(b) {
        b.onResolve({ filter: /^obsidian$/ }, () => ({
          path: "obsidian",
          namespace: "shim",
        }));
        b.onLoad({ filter: /.*/, namespace: "shim" }, () => ({
          contents:
            "export const Platform = {isDesktop:true}; export class TFile {} export const normalizePath = s => s;",
        }));
      },
    },
  ],
});
export const { ObsidianDisk } = await import(
  "data:text/javascript;base64," +
    Buffer.from(bundle.outputFiles[0].contents).toString("base64")
);
export async function nativeDisk(b, mobile = false, Disk = ObsidianDisk) {
  const adapter = diskAdapter(b.dir);
  if (!mobile) adapter.getBasePath = () => b.dir;
  const local = (p) => join(b.dir, p);
  adapter.stat = async (p) => {
    if (!(await adapter.exists(p))) return;
    const info = await stat(local(p));
    return {
      type: info.isDirectory() ? "folder" : "file",
      size: info.size,
      mtime: info.mtimeMs,
      ctime: info.birthtimeMs,
    };
  };
  adapter.readBinary = (p) => readFile(local(p));
  adapter.writeBinary = (p, data) => writeFile(local(p), new Uint8Array(data));
  adapter.process = async (p, fn) =>
    writeFile(local(p), fn(await readFile(local(p), "utf8")));
  const vault = {
    adapter,
    getAbstractFileByPath: () => null,
    createFolder: (p) => mkdir(local(p)),
    createBinary: (p, data) =>
      writeFile(local(p), new Uint8Array(data), { flag: "wx" }),
  };
  await mkdir(local(".obsidian"));
  const disk = new Disk({ vault }, ".obsidian");
  await disk.detectCase?.(".obsidian");
  b.files.io = disk;
  return { disk, adapter, local };
}

export async function lock(path) {
  const ps = spawn(
    "pwsh",
    [
      "-NoProfile",
      "-Command",
      "$f=[IO.File]::Open('" +
        path.replaceAll("'", "''") +
        "','Open','Read','ReadWrite'); [Console]::WriteLine('locked');[Console]::ReadLine();$f.Dispose()",
    ],
    { windowsHide: true },
  );
  ps.stderr.pipe(process.stderr);
  await new Promise((resolve, reject) => {
    ps.once("error", reject);
    ps.once("exit", () =>
      reject(Error("PowerShell exited before acquiring the lock")),
    );
    ps.stdout.once("data", resolve);
  });
  return async () => {
    ps.stdin.end("\n");
    await new Promise((r) => ps.on("exit", r));
  };
}
