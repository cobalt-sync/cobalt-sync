// Runs the plugin's own sync session, disk and local store against the real
// server, on real folders. Only Obsidian's API is replaced.
import { build } from "esbuild";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { diskAdapter } from "./disk-adapter.mjs";
import { temp, post } from "./dashboard-fixture.mjs";
import { defer } from "./cleanup.mjs";
import { deviceLink, receiveDevice } from "../shared/snapshot-pair.mjs";
import { restoreWriter, pairedConfig } from "../shared/paired-state.mjs";

export async function bundle(root = process.cwd()) {
  const out = await build({
    stdin: {
      contents: `export {SnapshotSession} from "./plugin/snapshot-session.ts";
        export {AdapterStore} from "./plugin/adapter-store.ts";
        export {connectPaired} from "./shared/current-socket.mjs";
        export {TFile, TFolder, MarkdownView, Component, Platform} from "obsidian";`,
      resolveDir: root,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    define: { window: "globalThis", activeDocument: "globalThis.fakeDocument" },
    banner: {
      js: 'import {createRequire} from "node:module";const require=createRequire(process.cwd()+"/x.cjs");',
    },
    plugins: [
      {
        name: "obsidian",
        setup(b) {
          b.onResolve({ filter: /^obsidian$/ }, () => ({
            path: "obsidian",
            namespace: "shim",
          }));
          b.onLoad({ filter: /.*/, namespace: "shim" }, () => ({
            contents: `export const Platform={isDesktop:true,isMobile:false}; export class TFile{} export class TFolder{} export class MarkdownView{} export class ItemView{}
         export class Component{off=[]; children=[]; register(f){this.off.push(f)} registerEvent(f){this.off.push(f)} registerInterval(n){this.off.push(()=>clearInterval(n))} registerDomEvent(){}
          addChild(c){this.children.push(c);return c} removeChild(c){this.children=this.children.filter(x=>x!==c);c.unload()} unload(){this.children.splice(0).forEach(c=>c.unload());this.off.splice(0).reverse().forEach(f=>f())}}
         export class Notice{constructor(t){(globalThis.notices??=[]).push(t)}} export class FileSystemAdapter{} export class Modal{} export class PluginSettingTab{}
         export const normalizePath=s=>s; export const setIcon=()=>{};`,
          }));
          b.onResolve({ filter: /^@codemirror/ }, ({ path }) => ({
            path: import.meta.resolve(path),
            external: true,
          }));
        },
      },
    ],
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(out.outputFiles[0].contents).toString("base64") +
      "#" +
      Math.random()
  );
}

// raw: the device credentials as saved by the plugin (with `recovered`).
export async function open(
  t,
  lib,
  raw,
  { mobile = false, vault, faults = {} } = {},
) {
  const {
    SnapshotSession,
    AdapterStore,
    connectPaired,
    TFile,
    TFolder,
    Platform,
    Component,
  } = lib;
  const home = vault ?? temp(t);
  const at = (p) => join(home, p);
  mkdirSync(at(".obsidian/plugins/cobalt-sync"), { recursive: true });
  const a = diskAdapter(home);
  if (!mobile) a.getBasePath = () => home;
  a.exists = async (p) => existsSync(at(p));
  a.stat = async (p) => {
    if (!existsSync(at(p))) return null;
    const s = await stat(at(p));
    return {
      type: s.isDirectory() ? "folder" : "file",
      size: s.size,
      mtime: s.mtimeMs,
      ctime: s.birthtimeMs,
    };
  };
  const list = a.list;
  a.list = async (d) => {
    if (d !== "/") return list(d);
    const r = await list(".");
    return {
      files: r.files.map((f) => f.slice(2)),
      folders: r.folders.map((f) => f.slice(2)),
    };
  };
  let reads = 0;
  a.readBinary = async (p) => {
    reads++;
    if (faults.unreadable?.(p)) throw Error("Permission denied");
    return readFile(at(p));
  };
  let writes = 0;
  const step = () => {
    if (faults.stopAt && ++writes >= faults.stopAt) {
      session.stop();
      faults.stopped?.();
      throw Error("App closed");
    }
  };
  a.writeBinary = async (p, d) => {
    step();
    return writeFile(at(p), new Uint8Array(d));
  };
  const walk = (dir = "") =>
    readdirSync(at(dir || "."), { withFileTypes: true }).flatMap((e) =>
      e.name.startsWith(".")
        ? []
        : e.isDirectory()
          ? walk(dir + e.name + "/")
          : [dir + e.name],
    );
  const file = (p) => {
    const s = statSync(at(p));
    return Object.assign(new TFile(), {
      path: p,
      stat: { size: s.size, mtime: s.mtimeMs },
    });
  };
  const any = (p) =>
    statSync(at(p)).isDirectory()
      ? Object.assign(new TFolder(), { path: p })
      : file(p);
  const events = {};
  const emitter = {
    on: (n, f) => {
      (events[n] ??= new Set()).add(f);
      return () => events[n].delete(f);
    },
  };
  const emit = (n, ...x) => {
    for (const f of events[n] ?? []) f(...x);
  };
  const v = {
    adapter: a,
    configDir: ".obsidian",
    ...emitter,
    getFiles: () => walk().map(file),
    getFileByPath: (p) => (existsSync(at(p)) ? file(p) : null),
    getAbstractFileByPath: (p) => (existsSync(at(p)) ? any(p) : null),
    createFolder: async (p) => mkdirSync(at(p)),
    createBinary: async (p, d) => {
      step();
      return writeFile(at(p), new Uint8Array(d), { flag: "wx" });
    },
    modifyBinary: async (f, d) => {
      step();
      return writeFile(at(f.path), new Uint8Array(d));
    },
    trash: async (f) => {
      mkdirSync(dirname(at(".trash/" + f.path)), { recursive: true });
      renameSync(at(f.path), at(".trash/" + f.path));
      emit("delete", f);
    },
  };
  const views = [];
  const app = {
    vault: v,
    workspace: {
      ...emitter,
      getActiveFile: () => null,
      getLeavesOfType: () => views.map((view) => ({ view })),
      updateOptions() {},
      iterateAllLeaves() {},
      getMostRecentLeaf: () => null,
    },
    fileManager: {
      async promptForDeletion(f) {
        const inside = f instanceof TFolder ? walk(f.path + "/").map(file) : [];
        rmSync(at(f.path), { recursive: true });
        for (const x of [...inside, f]) emit("delete", x);
        return true;
      },
    },
  };
  const labels = [];
  const host = Object.assign(new Component(), {
    app,
    addCommand() {},
    registerEditorExtension() {},
    addStatusBarItem: () => ({ setText: (s) => labels.push(s), remove() {} }),
  });
  Platform.isMobile = mobile;
  Platform.isDesktop = !mobile;
  const dir = ".obsidian/plugins/cobalt-sync";
  const session = new SnapshotSession(
    host,
    faults.connect?.(connectPaired) ?? connectPaired,
    true,
  );
  const routing = await AdapterStore.load(a, dir + "/writer");
  const projection = await AdapterStore.load(a, dir + "/current");
  const { readWriter } = await import("../shared/paired-state.mjs");
  const route =
    readWriter(raw, routing) ?? (await restoreWriter(raw, routing, projection));
  await session.initialize(pairedConfig(raw, route), projection);
  const close = () => {
    session.stop();
    host.unload();
  };
  defer(t, close);
  const d = {
    session,
    labels,
    home,
    close,
    app,
    events,
    at,
    get reads() {
      return reads;
    },
    // Shows a note in an editor, with the text as Obsidian displays it.
    show(p, data) {
      const view = Object.assign(new lib.MarkdownView(), {
        file: file(p),
        data,
        getMode: () => "source",
        editor: {
          getValue: () => data.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n"),
        },
      });
      views.push(view);
      return view;
    },
    text(p) {
      try {
        return readFileSync(at(p), "utf8");
      } catch (error) {
        // Missing, or being replaced right now.
        if (error.code !== "ENOENT") throw error;
      }
    },
    bytes: (p) => readFileSync(at(p)),
    names: () => walk().sort(),
    all: () =>
      Object.fromEntries(
        walk()
          .sort()
          .map((p) => [p, readFileSync(at(p), "utf8")]),
      ),
    save(p, text) {
      mkdirSync(dirname(at(p)), { recursive: true });
      const had = existsSync(at(p));
      writeFileSync(at(p), text);
      emit(had ? "modify" : "create", file(p));
    },
    silent(p, text) {
      mkdirSync(dirname(at(p)), { recursive: true });
      writeFileSync(at(p), text);
    },
    rename(p, to) {
      mkdirSync(dirname(at(to)), { recursive: true });
      renameSync(at(p), at(to));
      emit("rename", file(to), p);
    },
    remove: (p) => app.fileManager.promptForDeletion(any(p)),
    // Gone without Obsidian knowing, for example deleted in Finder.
    vanish: (p) => rmSync(at(p)),
    async until(what, fn, ms = 45000) {
      for (const end = Date.now() + ms; Date.now() < end; await delay(15))
        if (await fn()) return;
      throw Error(
        "Timeout: " +
          what +
          " · " +
          session.label +
          " · " +
          JSON.stringify(session.review),
      );
    },
    idle: () =>
      d.until("idle", () => /^(Up to date|Review files)$/.test(session.label)),
  };
  return d;
}

export async function invite(s, name = "Phone") {
  const i = await s.ch.create();
  const receive = receiveDevice(
    deviceLink(i.link),
    (p, q) => post(s.origin, p, q),
    name,
  );
  const { waiting } = await receive();
  await i.poll();
  if (!(await i.approve(waiting))) throw Error("Not approved");
  return (await receive()).config;
}
// The owner's credentials, as the plugin stores them.
export const owner = ({ c }) => {
  const { activation: _, ...raw } = c;
  return raw;
};
export async function same(a, b, what = "both devices agree") {
  await a.until(
    what,
    () =>
      // Reading every file again and again would slow both devices down.
      [a, b].every((d) => d.session.label === "Up to date") &&
      a.names().join() === b.names().join() &&
      JSON.stringify(a.all()) === JSON.stringify(b.all()),
  );
}
