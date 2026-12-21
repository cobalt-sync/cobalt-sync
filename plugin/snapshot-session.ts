import { MarkdownView, Notice, type Plugin, TFile } from "obsidian";
import { watchDeletions } from "./deletions";
import { currentReplica } from "../shared/current-replica.mjs";
import { idleBudget } from "../shared/current-sweep.mjs";
import type { connectCurrent } from "../shared/current-socket.mjs";
import { supported, digest } from "../shared/files.mjs";
import { idleChecks } from "./current-idle";
import { ObsidianDisk, type Store } from "./io";
import type { Config } from "./channel";

type Link = Awaited<ReturnType<typeof connectCurrent>>;
// Both entry points use this scheduler. Credentials and the transport come
// from the caller. The session cannot fall back to a different protocol.
export class SnapshotSession {
  constructor(
    private host: Plugin,
    private connect: typeof connectCurrent,
    private paired: boolean,
  ) {
    this.status = host.addStatusBarItem();
    this.set("Starting");
    host.register(() => this.stop());
    host.addCommand({
      id: "snapshot-status",
      name: "Show sync status",
      callback: () => {
        const status =
          this.remaining === undefined
            ? this.label
            : this.label + " · " + this.remaining.toLocaleString() + " left";
        new Notice([status, ...this.review.slice(0, 8)].join("\n"));
      },
    });
  }
  private get app() {
    return this.host.app;
  }
  label = "Starting";
  review: string[] = [];
  private conflicts = new Map<string, string>();
  sequence = 0;
  nativeDisk = false;
  writes = 0;
  published = 0;
  remaining?: number;
  // Runs once, after every file matched the server with nothing to review.
  onSettled?: () => Promise<unknown>;
  private status!: HTMLElement;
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
  private replica?: Awaited<ReturnType<typeof currentReplica>>;
  private config!: Config;
  set(text: string) {
    this.label = text;
    const progress =
      text === "Checking local files" && this.remaining !== undefined
        ? " · " + this.remaining.toLocaleString() + " left"
        : "";
    this.status.setText(
      (this.paired ? "Cobalt · " : "Cobalt Lab · ") + text + progress,
    );
  }
  private schedule(path?: string, ms = 200) {
    if (this.stopped) return;
    if (path) this.dirty.add(path);
    this.pending = true;
    if (this.busy) return;
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.run(), ms);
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
    let idleSlice = false;
    const handled = new Set(paths);
    const firstSlice = this.remaining === undefined;
    try {
      this.set(this.checking ? "Checking local files" : "Syncing");
      if (!this.link) {
        const link = await this.connect(
          this.config,
          () => {
            this.remoteChanged = true;
            this.schedule();
          },
          () => {
            this.link = undefined;
            this.schedule(undefined, 1000);
          },
        );
        if (this.stopped) {
          link.close();
          return;
        }
        this.link = link;
        if (audit) this.remoteChanged = true;
      }
      const active = this.app.workspace.getActiveFile()?.path;
      if (this.starting && active && supported(active)) paths.add(active);
      if (audit) for (const path of paths) this.dirty.add(path);
      const takePriority = () => {
        if (this.stopped) throw Error("Plugin unloaded");
        if (!this.link) throw Error("Snapshot connection closed");
        if (!this.remoteChanged && !this.dirty.size) return;
        const changed = this.dirty;
        for (const path of changed) handled.add(path);
        this.dirty = new Set();
        this.remoteChanged = false;
        this.pending = this.full;
        return changed;
      };
      const result = this.starting
        ? await this.replica.start(paths)
        : audit
          ? full
            ? await this.replica.audit(takePriority)
            : await this.replica.sweep(takePriority)
          : await this.replica.sync(paths);
      if (this.stopped) return;
      this.starting = false;
      this.checking = result.checking;
      this.remaining = result.remaining;
      idleSlice = audit && this.checking && !this.pending && !this.full;
      if (this.checking) this.set("Checking local files");
      this.sequence = result.sequence;
      this.review = result.review;
      this.writes += result.writes;
      this.published += result.published;
      if (result.more) this.full = true;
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
        else this.full = true;
        this.pending = retry = true;
        this.set("Sync paused");
        console.warn(
          "Cobalt Sync",
          error instanceof Error ? error.message : "Failed",
        );
      }
    } finally {
      this.busy = false;
      this.announce();
      // Pause after the first sample and while editing. An idle vault can
      // drain the remaining queue without a one-second delay per slice.
      if (this.pending) {
        const pause = firstSlice || performance.now() - this.lastInput < 2000;
        const delay = idleSlice ? (pause ? 1000 : 16) : 160;
        this.schedule(undefined, retry ? 1500 : delay);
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
          digest(Buffer.from(view.editor.getValue())) !== expected
        )
          throw Error("Open note has unsaved changes");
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
      yieldWork,
      sweepBudget: idleBudget,
      mode: this.paired ? "paired" : "author",
    });
    if (this.stopped) return;
    const onChange = (file: unknown) => {
      if (file instanceof TFile && supported(file.path))
        this.schedule(file.path);
    };
    this.host.registerEvent(
      this.app.workspace.on("editor-change", () => {
        this.lastInput = performance.now();
      }),
    );
    this.host.registerEvent(this.app.workspace.on("file-open", onChange));
    this.host.registerEvent(vault.on("create", onChange));
    this.host.registerEvent(vault.on("modify", onChange));
    this.host.registerEvent(vault.on("delete", onChange));
    const replica = this.replica;
    const capture = (path: string) =>
      replica.capture(path).catch(() => undefined);
    const record = (row: ReturnType<typeof capture>, to: string | null) => {
      void row
        .then((value) => replica.record(value, to))
        .then(() => {
          this.full = true;
          this.schedule();
        })
        .catch(() => this.set("Sync paused · could not save file change"));
    };
    if (this.paired)
      this.host.register(
        watchDeletions(
          this.app.fileManager,
          (file) =>
            !this.stopped && file instanceof TFile && supported(file.path)
              ? { path: file.path, row: capture(file.path) }
              : undefined,
          (entry) => record(entry.row, null),
        ),
      );
    this.host.registerEvent(
      vault.on("rename", (file, oldPath) => {
        if (this.stopped) return;
        if (
          this.paired &&
          file instanceof TFile &&
          supported(file.path) &&
          supported(oldPath)
        ) {
          record(capture(oldPath), file.path);
        } else {
          this.full = true;
          this.schedule();
        }
      }),
    );
    // Revisit files that changed silently after their turn in an earlier
    // sweep, even if the vault stays open. Never restart an ongoing sweep.
    this.host.registerInterval(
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
    this.schedule(undefined, 0);
  }
  stop() {
    if (this.stopped) return;
    this.lifetime.abort();
    window.clearTimeout(this.timer);
    this.link?.close();
  }
}
