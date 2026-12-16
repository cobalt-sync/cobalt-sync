import { Annotation, StateEffect, Transaction } from "@codemirror/state";
import {
  Decoration,
  DecorationSet,
  EditorView,
  ViewPlugin,
  ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { editorInfoField } from "obsidian";
import * as Y from "yjs";
import type { Person } from "./channel";

const remote = Annotation.define<boolean>();
const repaint = StateEffect.define<null>();
export type Presence = {
  at: number;
  here: boolean;
  file?: string;
  anchor?: Y.RelativePosition;
  head?: Y.RelativePosition;
  editing?: boolean;
};
type Peer = {
  device: string;
  person: Person;
  at: number;
  active: number;
  anchor?: Y.RelativePosition;
  head?: Y.RelativePosition;
  editing: boolean;
};
type Hooks = {
  send: (presence: object) => void;
  changed: () => void;
  error: (reason: string) => void;
  local: (update: Uint8Array) => void;
};

class Caret extends WidgetType {
  constructor(
    readonly person: Person,
    readonly show: boolean,
    readonly above: boolean,
  ) {
    super();
  }
  eq(other: Caret) {
    return (
      other.person === this.person &&
      other.show === this.show &&
      other.above === this.above
    );
  }
  toDOM(view: EditorView) {
    const mark = view.dom.ownerDocument.createElement("span");
    mark.className =
      "cobalt-sync-caret cobalt-sync-" +
      this.person.tone +
      (this.show ? " is-lit" : "") +
      (this.above ? "" : " below");
    mark.setAttribute("aria-hidden", "true");
    mark.title = this.person.name;
    const label = mark.appendChild(
      view.dom.ownerDocument.createElement("span"),
    );
    label.className = "cobalt-sync-flag";
    label.textContent = this.person.name.split(" ")[0];
    return mark;
  }
}

export class Room {
  readonly doc = new Y.Doc();
  readonly text = this.doc.getText("body");
  readonly peers = new Map<string, Peer>();
  readonly views = new Set<EditorView>();
  readonly ready = new Set<EditorView>();
  private expected: string;
  private lastEdit = 0;
  private lastSent = 0;
  private timer?: number;
  private stopped = false;
  private hideSelection = false;
  private projecting = false;
  private stale = false;
  everBound = false;
  get mounted() {
    return this.ready.size > 0;
  }
  get awaitingMatch() {
    return [...this.views].some((v) => this.isNote(v) && !this.ready.has(v));
  }
  get sharing() {
    return !this.hideSelection;
  }
  set sharing(value: boolean) {
    this.hideSelection = !value;
    this.announce();
  }
  constructor(
    public note: string,
    seed: string,
    private hooks: Hooks,
  ) {
    Y.applyUpdate(
      this.doc,
      Uint8Array.from(atob(seed), (c) => c.charCodeAt(0)),
    );
    this.expected = this.text.toJSON();
    this.doc.on("update", (u: Uint8Array, origin: unknown) => {
      if (origin === "local") this.hooks.local(u);
    });
  }
  private isNote(view: EditorView) {
    return (
      view.state.field(editorInfoField, false)?.file?.path.normalize("NFC") ===
      this.note
    );
  }
  static extension(
    resolve: (path: string) => Room | undefined,
    watchers: Set<() => void>,
  ) {
    return ViewPlugin.fromClass(
      class {
        decorations: DecorationSet = Decoration.none;
        current?: Room;
        refresh = () => {
          const path = this.view.state.field(editorInfoField, false)?.file
            ?.path;
          const next = path ? resolve(path) : undefined;
          if (next !== this.current) {
            this.detach();
            this.current = next;
            next?.views.add(this.view);
            if (next) queueMicrotask(() => next.bind(this.view));
          }
        };
        constructor(readonly view: EditorView) {
          watchers.add(this.refresh);
          queueMicrotask(() => {
            if (watchers.has(this.refresh)) this.refresh();
          });
        }
        detach() {
          const old = this.current;
          this.decorations = Decoration.none;
          this.current = undefined;
          if (!old) return;
          old.views.delete(this.view);
          old.ready.delete(this.view);
          queueMicrotask(() => old.announce());
        }
        update(update: ViewUpdate) {
          this.refresh();
          const room = this.current;
          if (!room) return;
          try {
            if (!room.ready.has(this.view)) {
              queueMicrotask(() => room.bind(this.view));
              return;
            }
            const localEdit =
              update.docChanged &&
              !update.transactions.some((tr) => tr.annotation(remote));
            if (localEdit) {
              if (update.startState.doc.toString() !== room.text.toJSON()) {
                if (update.state.doc.toString() !== room.text.toJSON())
                  room.fail();
              } else {
                room.doc.transact(() => {
                  update.changes.iterChanges(
                    (_from, _to, from, _end, inserted) => {
                      if (_to > _from) room.text.delete(from, _to - _from);
                      if (inserted.length)
                        room.text.insert(from, inserted.toString());
                    },
                  );
                }, "local");
                room.expected = room.text.toJSON();
                room.lastEdit = Date.now();
                queueMicrotask(() => room.project(this.view));
              }
            }
            if (
              room.peers.size &&
              (update.focusChanged ||
                (room.sharing && (update.selectionSet || localEdit)))
            )
              room.announceSoon();
            if (
              update.docChanged ||
              update.transactions.some((t) =>
                t.effects.some((e) => e.is(repaint)),
              )
            )
              this.decorations = room.marks(this.view);
          } catch {
            room.fail();
          }
        }
        destroy() {
          watchers.delete(this.refresh);
          this.detach();
        }
      },
      { decorations: (v) => v.decorations },
    );
  }
  private fail() {
    if (this.stale) return;
    this.stale = true;
    this.hooks.error("The editor changed outside this session");
  }
  bind(view: EditorView) {
    if (
      this.stopped ||
      this.stale ||
      !this.views.has(view) ||
      this.ready.has(view) ||
      !this.isNote(view)
    )
      return;
    const current = view.state.doc.toString();
    if (current !== this.expected && current !== this.text.toJSON()) return;
    this.everBound = true;
    this.ready.add(view);
    this.project();
    this.announceSoon();
    this.hooks.changed();
  }
  apply(update: Uint8Array) {
    Y.applyUpdate(this.doc, update, "wire");
    this.project();
  }
  snapshot() {
    const bytes = Y.encodeStateAsUpdate(this.doc);
    let binary = "";
    for (let offset = 0; offset < bytes.length; offset += 8192)
      binary += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
    return btoa(binary);
  }
  // Send only the changed span to CodeMirror. Leave Obsidian in charge of saving the file.
  private project(except?: EditorView) {
    if (this.stopped || this.stale || this.projecting) return;
    this.projecting = true;
    try {
      const next = this.text.toJSON();
      for (const view of this.ready) {
        if (view === except || !this.isNote(view)) continue;
        const before = view.state.doc.toString();
        if (before === next) continue;
        if (view.composing) continue;
        let start = 0,
          end = 0;
        while (
          start < before.length &&
          start < next.length &&
          before[start] === next[start]
        )
          start++;
        while (
          end < before.length - start &&
          end < next.length - start &&
          before[before.length - end - 1] === next[next.length - end - 1]
        )
          end++;
        view.dispatch({
          changes: {
            from: start,
            to: before.length - end,
            insert: next.slice(start, next.length - end),
          },
          annotations: [remote.of(true), Transaction.addToHistory.of(false)],
        });
      }
      if (this.mounted) this.expected = next;
    } finally {
      this.projecting = false;
    }
  }
  private announceSoon() {
    if (this.timer !== undefined || this.stopped) return;
    this.timer = window.setTimeout(() => {
      this.timer = undefined;
      this.announce();
    }, 65);
  }
  announce() {
    if (this.stopped) return;
    const view =
      [...this.ready].find((v) => v.hasFocus) ||
      this.ready.values().next().value;
    const state: Presence = { at: Date.now(), here: !!view };
    if (view && this.sharing) {
      const { anchor, head } = view.state.selection.main;
      state.anchor = Y.createRelativePositionFromTypeIndex(this.text, anchor);
      state.head = Y.createRelativePositionFromTypeIndex(this.text, head);
      state.editing = Date.now() - this.lastEdit < 1300;
    }
    this.hooks.send(state);
    this.lastSent = Date.now();
  }
  tick() {
    for (const view of this.views) this.bind(view);
    this.project();
    const now = Date.now();
    if (this.mounted && now - this.lastSent > 2000) this.announce();
    let dirty = false;
    for (const [key, p] of this.peers) {
      if (now - p.at > 7500) {
        this.peers.delete(key);
        dirty = true;
      } else if (p.active && now - p.active > 2600) {
        p.active = 0;
        p.editing = false;
        dirty = true;
      }
    }
    if (dirty) this.refresh();
  }
  see(device: string, person: Person, p: Presence) {
    if (
      !person ||
      !Number.isFinite(p.at) ||
      Math.abs(Date.now() - p.at) > 10000
    )
      return;
    const old = this.peers.get(device);
    if (old && p.at <= old.at) return;
    if (!p.here) this.peers.delete(device);
    else {
      if (!old && this.mounted) this.announceSoon();
      const a = p.anchor && Y.createRelativePositionFromJSON(p.anchor);
      const h = p.head && Y.createRelativePositionFromJSON(p.head);
      const moved =
        !!h &&
        (!old?.head ||
          !Y.compareRelativePositions(h, old.head) ||
          (!!a && !!old.anchor && !Y.compareRelativePositions(a, old.anchor)));
      this.peers.set(device, {
        device,
        person,
        at: p.at,
        active: moved || p.editing ? Date.now() : old?.active || 0,
        anchor: a,
        head: h,
        editing: !!p.editing,
      });
    }
    this.refresh();
  }
  clear() {
    if (this.peers.size) {
      this.peers.clear();
      this.refresh();
    }
  }
  private refresh() {
    for (const v of this.ready) v.dispatch({ effects: repaint.of(null) });
    this.hooks.changed();
  }
  indices(p: Peer) {
    if (!p.anchor || !p.head) return;
    const a = Y.createAbsolutePositionFromRelativePosition(p.anchor, this.doc);
    const h = Y.createAbsolutePositionFromRelativePosition(p.head, this.doc);
    if (a?.type === this.text && h?.type === this.text)
      return { anchor: a.index, head: h.index };
  }
  jump(p: Peer) {
    const idx = this.indices(p);
    if (!idx) return;
    for (const v of this.ready)
      v.dispatch({
        effects: EditorView.scrollIntoView(idx.head, { y: "center" }),
      });
    p.active = Date.now();
    this.refresh();
  }
  private marks(view: EditorView) {
    const ranges = [];
    for (const p of this.peers.values()) {
      const span = this.indices(p);
      if (!span) continue;
      const { anchor, head } = span;
      const from = Math.min(anchor, head),
        to = Math.max(anchor, head);
      if (to > view.state.doc.length) continue;
      if (to > from)
        ranges.push(
          Decoration.mark({
            class: "cobalt-sync-range cobalt-sync-" + p.person.tone,
            attributes: { title: p.person.name },
          }).range(from, to),
        );
      ranges.push(
        Decoration.widget({
          widget: new Caret(
            p.person,
            !!p.active,
            view.state.doc.lineAt(head).number > 1,
          ),
          side: 1,
        }).range(head),
      );
    }
    return Decoration.set(ranges, true);
  }
  close() {
    window.clearTimeout(this.timer);
    this.stopped = true;
    this.doc.destroy();
  }
}
