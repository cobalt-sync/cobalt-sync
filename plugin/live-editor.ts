import { Annotation, Transaction } from "@codemirror/state";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";
import { MarkdownView, type App, type Component, type Plugin } from "obsidian";
import {
  LiveNotes,
  liveBox,
  liveLimit,
  livePacket,
} from "../shared/live-note.mjs";
import { supported } from "../shared/files.mjs";
import type { Config } from "./channel";
import type { Store } from "./io";

const remote = Annotation.define<boolean>();
const file = "live.json";
type Installed = { digest: string; slot: string };
type Bound = { view: MarkdownView; path: string; text: string };

// Connects open notes to the live channel. Obsidian stays in charge of saving
// them, and the snapshot engine of syncing what was saved.
export class LiveEditor {
  readonly notes: LiveNotes;
  private box: ReturnType<typeof liveBox>;
  private bound = new Map<EditorView, Bound>();
  private send?: (box: string) => boolean;
  private saving?: number;
  private persist: () => void;
  private due = new Map<string, { timer: number; first: number }>();
  private closed = false;
  constructor(
    private host: Plugin,
    scope: Component,
    c: Config,
    store: Store,
    private installed: (path: string) => Promise<Installed | undefined>,
    private sync: (path: string) => void,
  ) {
    this.box = liveBox(c);
    let remembered: Record<string, string[]> = {};
    try {
      if (store.has(file))
        remembered = JSON.parse(store.read(file)) as Record<string, string[]>;
    } catch {
      // Only avoids an extra copy after a restart.
    }
    this.notes = new LiveNotes({
      device: c.device,
      remembered,
      send: (message) => {
        const box = this.send && this.box.seal(message);
        return !!box && box.length < livePacket && !!this.send?.(box);
      },
      editor: (path) => this.editor(path),
      recheck: sync,
      // Written well before Obsidian saves the note itself.
      remember: (saved) => {
        remembered = saved;
        this.saving ??= window.setTimeout(() => this.persist(), 250);
      },
    });
    this.persist = () => {
      if (this.saving === undefined) return;
      window.clearTimeout(this.saving);
      this.saving = undefined;
      void store.write(file, JSON.stringify(remembered)).catch(() => undefined);
    };
    const update = (change: ViewUpdate) => this.update(change);
    const gone = (view: EditorView) => this.unbind(view);
    const extension = [
      ViewPlugin.define((view) => ({
        update,
        destroy: () => gone(view),
      })),
    ];
    host.registerEditorExtension(extension);
    const { workspace } = host.app;
    const scan = () => this.scan();
    scope.registerEvent(
      host.app.vault.on("rename", (file, from) => {
        this.notes.renamed(from, file.path);
      }),
    );
    scope.registerEvent(workspace.on("file-open", scan));
    scope.registerEvent(workspace.on("layout-change", scan));
    scope.registerInterval(
      window.setInterval(() => {
        this.scan();
        this.notes.tick();
        for (const { path } of this.bound.values())
          if (!this.notes.slots.has(path))
            void this.identify(path).catch(() => undefined);
      }, 1000),
    );
    scope.register(() => {
      this.closed = true;
      // Obsidian keeps the array, so emptying it takes the extension away.
      extension.length = 0;
      workspace.updateOptions();
      this.persist();
      for (const { timer } of this.due.values()) window.clearTimeout(timer);
      for (const view of [...this.bound.keys()]) this.unbind(view);
    });
    this.scan();
  }
  private get app(): App {
    return this.host.app;
  }
  connect(send: (box: string) => boolean) {
    this.send = send;
    this.scan();
    this.notes.connected();
  }
  receive(from: string, box: string) {
    this.notes.receive(from, this.box.open(from, box));
  }

  private views() {
    const found = new Map<EditorView, MarkdownView>();
    this.app.workspace.iterateAllLeaves(({ view }) => {
      if (!(view instanceof MarkdownView) || view.getMode() !== "source")
        return;
      const cm = (view.editor as unknown as { cm?: EditorView }).cm;
      if (cm && view.file) found.set(cm, view);
    });
    return found;
  }
  private scan() {
    if (this.closed) return;
    const views = this.views();
    for (const [cm, { view, path }] of [...this.bound])
      if (views.get(cm) !== view || view.file?.path !== path) this.unbind(cm);
    for (const [cm, view] of views)
      if (!this.bound.has(cm)) this.bind(cm, view);
  }
  // A new note joins once the server knows it.
  private async identify(path: string) {
    const row = await this.installed(path);
    const open = [...this.bound.values()].some((b) => b.path === path);
    if (row && open && !this.closed && !this.notes.slots.has(path))
      this.notes.opened(path, row);
  }
  private binding = new Set<EditorView>();
  // Text that did not match its file, such as one with Windows line endings.
  // Reading the same version again would not change that.
  private unfit = new WeakMap<EditorView, string>();
  private bind(cm: EditorView, view: MarkdownView) {
    const target = view.file!;
    const { path } = target;
    if (
      this.binding.has(cm) ||
      !supported(path) ||
      cm.state.doc.length > liveLimit ||
      [...this.bound.values()].some((b) => b.path === path)
    )
      return;
    const version = path + "/" + target.stat.mtime + "/" + target.stat.size;
    if (this.unfit.get(cm) === version) return;
    this.binding.add(cm);
    void (async () => {
      const [saved, row] = await Promise.all([
        this.app.vault.read(target),
        this.installed(path),
      ]);
      // Start only from text that matches the file, byte for byte.
      const text = cm.state.doc.toString();
      if (saved !== text && saved.replace(/\r\n?/g, "\n") === text)
        this.unfit.set(cm, version);
      if (
        this.closed ||
        view.file?.path !== path ||
        this.views().get(cm) !== view ||
        saved !== text ||
        text.length > liveLimit ||
        [...this.bound.values()].some((b) => b.path === path)
      )
        return;
      this.bound.set(cm, { view, path, text });
      this.notes.opened(path, row);
    })()
      .catch(() => undefined)
      .finally(() => this.binding.delete(cm));
  }
  private unbind(cm: EditorView) {
    const old = this.bound.get(cm);
    if (!old) return;
    this.bound.delete(cm);
    this.notes.closed(old.path);
    this.flushSoon(old.path);
  }
  private editor(path: string) {
    for (const [cm, bound] of this.bound) {
      if (bound.path !== path || bound.view.file?.path !== path) continue;
      return {
        text: () => bound.text,
        composing: () => cm.composing || cm.compositionStarted,
        apply: (from: number, to: number, insert: string) => {
          cm.dispatch({
            changes: { from, to, insert },
            annotations: [remote.of(true), Transaction.addToHistory.of(false)],
          });
        },
      };
    }
  }
  private update(change: ViewUpdate) {
    if (!change.docChanged) return;
    const bound = this.bound.get(change.view);
    if (!bound) return;
    const before = bound.text;
    const after = change.state.doc.toString();
    bound.text = after;
    const { path, view } = bound;
    if (change.transactions.some((tr) => tr.annotation(remote))) return;
    // Obsidian marks a loaded file, or another version of it, with "set".
    // Every device receives that version from the engine. Only typing, and
    // commands that act on this editor, are sent live.
    const events = change.transactions
      .filter((tr) => tr.docChanged)
      .map((tr) => tr.annotation(Transaction.userEvent));
    const changes: { from: number; to: number; insert: string }[] = [];
    let whole = false;
    change.changes.iterChanges((fromA, toA, from, _to, inserted) => {
      whole ||= fromA === 0 && toA === before.length && toA > 0;
      changes.push({
        from,
        to: from + toA - fromA,
        insert: inserted.toString(),
      });
    });
    if (
      events.includes("set") ||
      view.file?.path !== path ||
      change.startState.doc.toString() !== before ||
      (events.includes(undefined) &&
        (whole || this.notes.recentlyWritten(path)))
    ) {
      this.notes.external(path);
      return;
    }
    this.notes.local(path, before, changes, after);
  }

  // Save open notes first, so the engine compares what is on screen.
  async flush() {
    for (const { view, path, text } of [...this.bound.values()])
      if (
        this.notes.rooms.has(path) &&
        view.file?.path === path &&
        view.data !== text
      )
        await view.save();
  }
  // While someone watches, characters already travel live. Sync the file when
  // typing pauses, and at least every ten seconds.
  later(path: string) {
    if (!this.send || !this.notes.shared(path)) return false;
    const now = Date.now();
    const old = this.due.get(path);
    const first = old?.first ?? now;
    window.clearTimeout(old?.timer);
    const wait = Math.max(0, Math.min(2500, first + 10_000 - now));
    const timer = window.setTimeout(() => {
      this.due.delete(path);
      this.sync(path);
    }, wait);
    this.due.set(path, { timer, first });
    return true;
  }
  private flushSoon(path: string) {
    const old = this.due.get(path);
    if (!old) return;
    window.clearTimeout(old.timer);
    this.due.delete(path);
    if (!this.closed) this.sync(path);
  }
  hidden() {
    this.persist();
    for (const path of [...this.due.keys()]) this.flushSoon(path);
  }
}
