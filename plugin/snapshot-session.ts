import {
  Component,
  MarkdownView,
  Notice,
  Platform,
  type Plugin,
  TFile,
  TFolder,
} from "obsidian";
import { watchDeletions } from "./deletions";
import { currentReplica } from "../shared/current-replica.mjs";
import { idleBudget } from "../shared/current-sweep.mjs";
import {
  RemovedDevice,
  type connectCurrent,
} from "../shared/current-socket.mjs";
import { supported, digest, unsyncedReason } from "../shared/files.mjs";
import { idleChecks } from "./current-idle";
import { ObsidianDisk, type Store } from "./io";
import type { Config } from "./channel";
import { SyncChip } from "./status";
import { LiveEditor } from "./live-editor";
import { toneOfLabel } from "../shared/status.mjs";

type Link = Awaited<ReturnType<typeof connectCurrent>>;
// Someone is typing. The next attempt sees the saved text.
const unsaved = "Open note has unsaved changes";
const removed = "This device was removed";
const offline = "Offline · trying again";

// The editor shows every line ending as "\n" and hides a byte order mark. The
// file may have either, for example when it was written on Windows.
function shows(view: MarkdownView, expected?: string) {
  const text = view.editor.getValue();
  const plain = (s: string) => s.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  const forms = [text, text.replace(/\n/g, "\r\n")];
  if (view.data && plain(view.data) === text)
    forms.push(view.data.replace(/^\uFEFF/, ""));
  return forms.some(
    (form) =>
      digest(Buffer.from(form)) === expected ||
      digest(Buffer.from("\uFEFF" + form)) === expected,
  );
}

// Both entry points use this scheduler. Credentials and the transport come
// from the caller. The session cannot fall back to a different protocol.
export class SnapshotSession {
  constructor(
    private host: Plugin,
    private connect: typeof connectCurrent,
    private paired: boolean,
  ) {
    // Everything registered here ends with the session, not with the plugin.
    this.scope = host.addChild(new Component());
    this.status = host.addStatusBarItem();
    const show = () => {
      const more = this.review.length - 8;
      const skipped = this.unsynced().length;
      const lines = [this.label + this.progress(), ...this.review.slice(0, 8)];
      if (more > 0) lines.push("and " + more + " more");
      if (this.review.length || skipped)
        lines.push(
          ...(skipped ? [skipped + " not synced"] : []),
          "See Settings → Cobalt Sync.",
        );
      new Notice(lines.join("\n"));
    };
    // Obsidian hides the status bar on phones.
    if (Platform.isMobile) {
      this.chip = new SyncChip(show);
      const move = () => this.drawChip();
      this.scope.registerEvent(
        this.app.workspace.on("active-leaf-change", move),
      );
      this.scope.registerEvent(this.app.workspace.on("layout-change", move));
    }
    this.set("Starting");
    this.scope.register(() => {
      this.stop();
      this.status.remove();
      window.clearTimeout(this.chipTimer);
      this.chip?.remove();
      this.chip = undefined;
    });
    host.addCommand({
      id: "snapshot-status",
      name: "Show sync status",
      callback: show,
    });
  }
  private get app() {
    return this.host.app;
  }
  private readonly scope: Component;
  label = "Starting";
  review: string[] = [];
  // Files that could not be read, since the last complete check.
  private unread = new Map<string, string>();
  // The owner's answer for missing files: put them back, or delete them.
  private choice?: { paths: string[]; back: boolean };
  private running = Promise.resolve();
  private failures = 0;
  private left = 0;
  private conflicts = new Map<string, string>();
  sequence = 0;
  nativeDisk = false;
  writes = 0;
  published = 0;
  remaining?: number;
  // Runs once, after every file matched the server with nothing to review.
  onSettled?: () => Promise<unknown>;
  private status!: HTMLElement;
  private chip?: SyncChip;
  private chipTimer?: number;
  private failing = false;
  private renewing = false;
  private opening?: AbortController;
  private dirty = new Set<string>();
  private full = true;
  private starting = true;
  private checking = false;
  private busy = false;
  private pending = false;
  private remoteChanged = false;
  private readonly lifetime = new AbortController();
  get signal() {
    return this.lifetime.signal;
  }
  private get stopped() {
    return this.signal.aborted;
  }
  private lastInput = 0;
  private timer?: number;
  private link?: Link;
  private live?: LiveEditor;
  private replica?: Awaited<ReturnType<typeof currentReplica>>;
  private config!: Config;
  private store?: Store;
  set(text: string) {
    this.label = text;
    this.status.setText(
      (this.paired ? "Cobalt · " : "Cobalt Lab · ") + text + this.progress(),
    );
    if (!this.chip) return;
    // A save that syncs at once should not make the header flicker.
    if (toneOfLabel(text, this.failing).kind === "busy")
      this.chipTimer ??= window.setTimeout(() => this.drawChip(), 400);
    else this.drawChip();
  }
  private progress() {
    const left =
      this.label === "Checking local files"
        ? this.remaining
        : this.label === "Syncing" && this.left;
    return left ? " · " + left.toLocaleString() + " left" : "";
  }
  /** Files in this vault that stay on this device, and why. */
  unsynced() {
    const found = new Map(this.unread);
    for (const { path, stat } of this.app.vault.getFiles()) {
      const reason = unsyncedReason(path, stat.size);
      if (reason) found.set(path, reason);
    }
    return [...found].map(([path, reason]) => ({ path, reason }));
  }
  /** Files that vanished from this device without a deletion in Obsidian. */
  async missing() {
    return ((await this.replica?.missing()) ?? []).map(({ path }) => path);
  }
  settleMissing(paths: string[], back: boolean) {
    this.choice = { paths, back };
    this.full = true;
    this.schedule(undefined, 0);
  }
  private drawChip() {
    window.clearTimeout(this.chipTimer);
    this.chipTimer = undefined;
    const tone = toneOfLabel(this.label, this.failing);
    const view = this.app.workspace.getMostRecentLeaf()?.view;
    this.chip?.update(
      view?.containerEl.querySelector<HTMLElement>(".view-actions") ?? null,
      tone,
      tone.kind,
    );
  }
  private schedule(path?: string, ms = 200) {
    if (this.stopped) return;
    if (path) this.dirty.add(path);
    this.pending = true;
    if (this.busy) return;
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => {
      this.running = this.run();
    }, ms);
  }
  private async open() {
    let link: Link | undefined;
    let lost = false;
    this.opening = new AbortController();
    link = await this.connect(
      this.config,
      () => {
        this.remoteChanged = true;
        this.schedule();
      },
      () => {
        lost = true;
        if (!link || this.link !== link) return;
        this.link = undefined;
        this.schedule(undefined, 1000);
      },
      this.opening.signal,
      (from, box) => this.live?.receive(from, box),
    );
    if (lost) throw Error("Snapshot connection closed");
    this.link = link;
    const { type } = link;
    this.live?.connect(type);
    return link;
  }
  private async run() {
    if (this.busy || this.stopped || !this.replica) return;
    this.busy = true;
    this.pending = false;
    const paths = this.dirty;
    this.dirty = new Set();
    const audit = !this.starting && (this.checking || this.full);
    if (!audit) this.remoteChanged = false;
    const full = this.full;
    this.full = false;
    let retry = false;
    let connected = false;
    let idleSlice = false;
    const handled = new Set(paths);
    const firstSlice = this.remaining === undefined;
    try {
      const activity = this.checking ? "Checking local files" : "Syncing";
      if (this.label !== offline) this.set(activity);
      if (!this.link) {
        const link = await this.open();
        if (this.stopped) {
          link.close();
          return;
        }
        if (audit) this.remoteChanged = true;
      }
      connected = true;
      this.set(activity);
      if (this.choice) {
        const { paths: chosen, back } = this.choice;
        await this.replica.settleMissing(chosen, back);
        this.choice = undefined;
      }
      // These are read again now, and reported again if that fails.
      if (full) this.unread.clear();
      for (const path of paths) this.unread.delete(path);
      const active = this.app.workspace.getActiveFile()?.path;
      if (this.starting && active && supported(active)) paths.add(active);
      if (audit) for (const path of paths) this.dirty.add(path);
      const takePriority = () => {
        if (this.stopped) throw Error("Plugin unloaded");
        if (!this.link) throw Error("Snapshot connection closed");
        if (!this.remoteChanged && !this.dirty.size) return;
        const changed = this.dirty;
        for (const path of changed) {
          handled.add(path);
          this.unread.delete(path);
        }
        this.dirty = new Set();
        this.remoteChanged = false;
        this.pending = this.full;
        return changed;
      };
      await this.live?.flush();
      const result = this.starting
        ? await this.replica.start(paths)
        : audit
          ? full
            ? await this.replica.audit(takePriority)
            : await this.replica.sweep(takePriority)
          : await this.replica.sync(paths);
      if (this.stopped) return;
      this.starting = false;
      this.failing = false;
      this.failures = 0;
      this.left = result.left ?? 0;
      this.checking = result.checking;
      this.remaining = result.remaining;
      idleSlice = audit && this.checking && !this.pending && !this.full;
      if (this.checking) this.set("Checking local files");
      this.sequence = result.sequence;
      this.review = result.review;
      this.writes += result.writes;
      this.published += result.published;
      // Without a known remainder, look through the whole vault again.
      if (result.more && !result.left) this.full = true;
      if (result.more || this.checking) this.pending = true;
      if (!this.pending)
        this.set(this.review.length ? "Review files" : "Up to date");
      if (!this.pending && !this.review.length && this.onSettled) {
        const settled = this.onSettled;
        this.onSettled = undefined;
        void settled().catch(() => undefined); // Tried again next time.
      }
    } catch (error) {
      if (!this.stopped) {
        // Retry a broken background pass from its last durable checkpoint.
        // Reauthenticate the head and replay any live paths it was servicing.
        for (const path of handled) this.dirty.add(path);
        if (audit && !full && !this.full) this.starting = true;
        // Nothing was checked or changed yet if there was no connection.
        else this.full ||= connected || full;
        this.pending = retry = true;
        // Replacing the connection on purpose is not a problem to report.
        this.failing =
          !this.renewing &&
          !(error instanceof Error && error.message === unsaved);
        if (error instanceof RemovedDevice) {
          this.set(removed);
          this.stop();
          new Notice(
            "This device was removed from the vault. Your notes are still here. To connect it again, open Settings → Cobalt Sync.",
            15000,
          );
          return;
        }
        this.set(connected ? "Sync paused" : offline);
        console.warn(
          "Cobalt Sync",
          error instanceof Error ? error.message : "Failed",
        );
      }
    } finally {
      this.busy = false;
      if (this.renewing) {
        retry = false;
        this.failures = 0;
      }
      this.renewing = false;
      this.announce();
      // Pause after the first sample and while editing. An idle vault can
      // drain the remaining queue without a one-second delay per slice.
      if (this.pending) {
        const pause = firstSlice || performance.now() - this.lastInput < 2000;
        const delay = idleSlice ? (pause ? 1000 : 16) : 160;
        this.schedule(
          undefined,
          retry ? Math.min(30_000, 1500 * 2 ** this.failures++) : delay,
        );
      }
    }
  }

  // One notice per pass, however many notes were edited in two places.
  private announce() {
    if (!this.conflicts.size || this.stopped) return;
    const copies = [...this.conflicts.values()];
    this.conflicts.clear();
    const more = copies.length - 5;
    new Notice(
      [
        "Edited on two devices. Your version was saved as:",
        ...copies.slice(0, 5),
        ...(more > 0 ? ["and " + more + " more"] : []),
      ].join("\n"),
      15000,
    );
  }

  async initialize(c: Config, store: Store) {
    const vault = this.app.vault;
    this.config = c;
    this.store = store;
    store.onFailure = (reason) => this.set("Sync paused · " + reason);
    if (this.stopped) return;
    const disk = new ObsidianDisk(this.app, vault.configDir);
    this.nativeDisk = !!disk.native;
    const remote = {
      snapshot: (challenge: string, knownRoot?: string, since?: number) =>
        this.link!.snapshot(challenge, knownRoot, since),
      base: (version: string) => this.link!.base(version),
      read: (items: unknown) => this.link!.read(items),
      release: (lease: string) => this.link!.release(lease),
      publish: (write: unknown) => this.link!.publish(write),
    };
    const guard = (name: string, expected?: string) => {
      if (this.stopped) throw Error("Plugin unloaded");
      if (expected === undefined && vault.getAbstractFileByPath(name))
        throw Error("A file was created during sync");
      for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
        const view = leaf.view;
        if (
          view instanceof MarkdownView &&
          view.file?.path === name &&
          view.getMode() === "source" &&
          !shows(view, expected)
        )
          throw Error(unsaved);
      }
    };
    const yieldWork = idleChecks(() => {
      if (this.stopped) throw Error("Plugin unloaded");
      return this.pending;
    });
    this.replica = await currentReplica(c, {
      disk,
      store,
      remote,
      guard,
      onConflict: (path: string, copy: string) =>
        this.conflicts.set(path, copy),
      onUnreadable: (path: string, error: unknown) => {
        const { message } = error as Error;
        this.unread.set(path, "couldn’t be read: " + message);
      },
      onProgress: (left: number) => {
        this.left = left;
        this.set(this.label);
      },
      yieldWork,
      sweepBudget: idleBudget,
      mode: this.paired ? "paired" : "author",
      live: {
        relate: (path: string, local: string, incoming: string) =>
          this.live?.notes.relate(path, local, incoming),
        renamed: (from: string, to: string) =>
          this.live?.notes.renamed(from, to),
        borrowed: (path: string, name: string) =>
          !!this.live?.notes.borrowed(path, name),
        hold: (path: string, name: string) =>
          !!this.live?.notes.hold(path, name),
        publishing: (path: string, name: string) =>
          this.live?.notes.publishing(path, name),
        synced: (path: string, name: string, slot: string) =>
          this.live?.notes.synced(path, name, slot),
        wrote: (path: string, name: string) =>
          this.live?.notes.wrote(path, name),
      },
    });
    if (this.stopped) return;
    const { replica: files } = this;
    this.live = new LiveEditor(
      this.host,
      this.scope,
      c,
      store,
      (path) => files.installed(path),
      (path) => this.schedule(path, 0),
    );
    const onChange = (file: unknown) => {
      if (file instanceof TFile && supported(file.path))
        this.schedule(file.path);
    };
    this.scope.registerEvent(
      this.app.workspace.on("editor-change", (_, { file }) => {
        this.lastInput = performance.now();
        // Without the synced text, clashing edits become two notes instead.
        if (file) void files.editing(file.path).catch(() => undefined);
      }),
    );
    this.scope.registerEvent(this.app.workspace.on("file-open", onChange));
    this.scope.registerEvent(vault.on("create", onChange));
    this.scope.registerEvent(
      vault.on("modify", (file) => {
        if (!this.live?.later(file.path)) onChange(file);
      }),
    );
    this.scope.registerEvent(vault.on("delete", onChange));
    const replica = this.replica;
    // Read the installed versions before the file is gone.
    const capture = (paths: string[]) =>
      replica.captureAll(paths).catch(() => []);
    const record = (
      rows: ReturnType<typeof capture>,
      to: string | null,
      paths: string[],
    ) => {
      void rows
        .then((found) => replica.record(found, to))
        .then(() => {
          for (const path of paths) this.schedule(path);
        })
        .catch(() => this.set("Sync paused · could not save file change"));
    };
    const inside = (file: unknown) =>
      (file instanceof TFolder
        ? vault.getFiles().filter((f) => f.path.startsWith(file.path + "/"))
        : file instanceof TFile
          ? [file]
          : []
      )
        .map((f) => f.path)
        .filter(supported);
    if (this.paired)
      this.scope.register(
        watchDeletions(
          this.app.fileManager,
          (file) => {
            const paths = this.stopped ? [] : inside(file);
            return paths.length
              ? { path: file.path, paths, rows: capture(paths) }
              : undefined;
          },
          ({ rows, paths }) => record(rows, null, paths),
        ),
      );
    this.scope.registerEvent(
      vault.on("rename", (file, oldPath) => {
        if (this.stopped) return;
        if (
          this.paired &&
          file instanceof TFile &&
          supported(file.path) &&
          supported(oldPath)
        ) {
          record(capture([oldPath]), file.path, [oldPath, file.path]);
        } else {
          this.full = true;
          this.schedule();
        }
      }),
    );
    // Revisit files that changed silently after their turn in an earlier
    // sweep, even if the vault stays open. Never restart an ongoing sweep.
    this.scope.registerInterval(
      window.setInterval(
        () => {
          if (
            this.stopped ||
            this.starting ||
            this.busy ||
            this.checking ||
            this.review.length
          )
            return;
          this.checking = true;
          this.remoteChanged = true;
          this.schedule(undefined, 0);
        },
        60 * 60 * 1000,
      ),
    );
    this.watchResume();
    this.schedule(undefined, 0);
  }
  // A phone in the background, or a computer asleep, can lose its connection
  // without being told. It would then miss every change from other devices.
  private watchResume() {
    let last = Date.now();
    const reconnect = () => {
      last = Date.now();
      if (this.stopped) return;
      this.renewing = this.busy;
      // An attempt made before the app was suspended may never finish.
      this.opening?.abort();
      this.link?.close();
      this.schedule(undefined, 0);
    };
    this.scope.registerDomEvent(window, "online", reconnect);
    let hidden = 0;
    if (Platform.isMobile)
      this.scope.registerDomEvent(activeDocument, "visibilitychange", () => {
        if (activeDocument.hidden) {
          hidden = Date.now();
          this.live?.hidden();
        } else if (hidden && Date.now() - hidden > 3000) reconnect();
      });
    // Hidden windows may run timers only once a minute. A longer gap is sleep.
    this.scope.registerInterval(
      window.setInterval(() => {
        const gap = Date.now() - last;
        last = Date.now();
        if (gap > 100_000) reconnect();
      }, 20_000),
    );
  }
  /** End this session and wait until nothing writes to the vault or its own
   * records any more. */
  async finish() {
    this.host.removeChild(this.scope);
    await this.running;
    await this.store?.settled();
  }
  stop() {
    if (this.stopped) return;
    this.store?.close?.();
    this.lifetime.abort();
    window.clearTimeout(this.timer);
    this.opening?.abort();
    this.link?.close();
  }
}
