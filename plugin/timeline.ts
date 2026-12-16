import {
  FileView,
  ItemView,
  Notice,
  setIcon,
  TFile,
  WorkspaceLeaf,
} from "obsidian";
import { diffWordsWithSpace } from "diff";
import type CobaltSync from "./main";
import { avatar } from "./photo";
import { supported } from "../shared/files.mjs";

const type = "cobalt-sync-file-history";
type Revision = {
  id: string;
  path: string;
  file?: string;
  at: number;
  device: string;
  kind: string;
  size?: number;
  parent?: string;
  parents?: string[];
  index?: number;
  patch?: boolean;
  imported?: boolean;
};
type Group = { first: Revision; last: Revision; count: number };
const readable = /\.(md|txt|canvas|base|csv|json)$/i;
const raster = /\.(png|jpe?g|gif|webp|avif)$/i;
const clock = new Intl.DateTimeFormat(undefined, {
  hour: "numeric",
  minute: "2-digit",
});
const size = (n: number) =>
  n < 1024
    ? n + " B"
    : n < 1048576
      ? Math.ceil(n / 1024) + " KiB"
      : (n / 1048576).toFixed(1) + " MiB";
function day(at: number) {
  if (!at) return "Original";
  const d = new Date(at),
    today = new Date();
  if (d.toDateString() === today.toDateString()) return "Today";
  today.setDate(today.getDate() - 1);
  if (d.toDateString() === today.toDateString()) return "Yesterday";
  return d.toLocaleDateString(undefined, {
    month: "short",
    day: "numeric",
    year: "numeric",
  });
}

export function installHistoryPane(host: CobaltSync) {
  const workspace = host.app.workspace;
  host.registerView(type, (leaf) => new HistoryPane(leaf, host));
  const show = async (file: TFile | null) => {
    let leaf: WorkspaceLeaf | null = workspace.getLeavesOfType(type)[0] ?? null;
    if (!leaf) {
      leaf = workspace.getRightLeaf(false);
      if (!leaf) {
        new Notice("Couldn’t open the sidebar.");
        return;
      }
      await leaf.setViewState({ type, active: true });
    }
    await workspace.revealLeaf(leaf);
    if (leaf.view instanceof HistoryPane) leaf.view.follow(file);
  };
  host.addCommand({
    id: "file-history",
    name: "Show history for current file",
    callback: () => show(workspace.getActiveFile()),
  });
  const buttons = new Map<FileView, HTMLElement>();
  const attach = () => {
    const live = new Set<FileView>();
    workspace.iterateAllLeaves((leaf) => {
      const view = leaf.view;
      if (!(view instanceof FileView)) return;
      live.add(view);
      if (buttons.get(view)?.isConnected) return;
      const action = view.addAction("history", "Show file history", () =>
        show(view.file),
      );
      action.addClass("cobalt-sync-history-toggle");
      buttons.set(view, action);
    });
    for (const [view, action] of buttons)
      if (!live.has(view)) {
        action.remove();
        buttons.delete(view);
      }
  };
  host.register(() => {
    for (const action of buttons.values()) action.remove();
    buttons.clear();
  });
  workspace.onLayoutReady(attach);
  host.registerEvent(workspace.on("layout-change", attach));
  host.registerEvent(workspace.on("file-open", attach));
  host.registerEvent(
    workspace.on("file-menu", (menu, file) => {
      if (file instanceof TFile)
        menu.addItem((i) =>
          i
            .setIcon("history")
            .setTitle("Show file history")
            .onClick(() => show(file)),
        );
    }),
  );
}

class HistoryPane extends ItemView {
  private file: TFile | null = null;
  private fingerprint = "";
  private expanded = "";
  private limit = 12;
  private urls: string[] = [];
  private backlog = false;
  constructor(
    leaf: WorkspaceLeaf,
    private host: CobaltSync,
  ) {
    super(leaf);
  }
  getViewType() {
    return type;
  }
  getDisplayText() {
    return "File history";
  }
  getIcon() {
    return "history";
  }
  async onOpen() {
    this.contentEl.addClass("cobalt-sync-timeline");
    const ws = this.app.workspace;
    this.registerEvent(ws.on("file-open", (file) => this.follow(file)));
    this.registerEvent(
      ws.on("active-leaf-change", (leaf) => {
        if (leaf?.view instanceof FileView) this.follow(leaf.view.file);
      }),
    );
    this.registerInterval(window.setInterval(() => this.refresh(), 500));
    this.follow(ws.getActiveFile());
  }
  async onClose() {
    this.release();
    this.contentEl.empty();
  }
  private release() {
    for (const url of this.urls) URL.revokeObjectURL(url);
    this.urls = [];
  }
  follow(file: TFile | null) {
    if (this.file !== file) {
      this.expanded = "";
      this.limit = 12;
      this.fingerprint = "";
      this.contentEl.scrollTop = 0;
    }
    this.file = file;
    this.refresh();
  }
  private refresh() {
    const path = this.file?.path;
    const { history, disk } = this.host.files;
    const identity = path && disk.get(path)?.file;
    const item = identity && history.files.get(identity);
    const version =
      __COBALT_FIXTURES__ && path === this.host.c.note
        ? history.seeded.length
        : item && [[...item.bodies], [...item.names]];
    const key = JSON.stringify([
      path,
      identity,
      version,
      history.profileVersion,
      this.limit,
    ]);
    if (key === this.fingerprint) return;
    if (this.expanded && this.fingerprint) {
      this.backlog = true;
      return;
    }
    this.fingerprint = key;
    const scroll = this.contentEl.scrollTop;
    this.render();
    this.contentEl.scrollTop = scroll;
  }
  private render() {
    const el = this.contentEl,
      file = this.file,
      h = this.host.files.history;
    this.release();
    el.empty();
    this.backlog = false;
    const head = el.createDiv({ cls: "cobalt-sync-history-heading" });
    head.createEl("h4", { text: "File history" });
    const all = head.createEl("button", {
      cls: "clickable-icon",
      attr: { "aria-label": "All vault history" },
    });
    setIcon(all, "archive");
    all.onclick = () => this.host.review();
    if (!file) {
      el.createDiv({
        cls: "cobalt-sync-history-message",
        text: "Open a file to see its history.",
      });
      return;
    }
    const path = file.path,
      seed = __COBALT_FIXTURES__ && path === this.host.c.note;
    const label = el.createDiv({
      cls: "cobalt-sync-history-file",
      attr: { "aria-label": path },
    });
    setIcon(label.createSpan(), raster.test(path) ? "image" : "file-text");
    label.createSpan({
      text: file.extension === "md" ? file.basename : file.name,
    });
    const record = this.host.files.disk.get(path.normalize("NFC"));
    if (!seed && !record) {
      el.createDiv({
        cls: "cobalt-sync-history-message",
        text: supported(path)
          ? "No saved versions yet."
          : "This file is outside the synced formats.",
      });
      return;
    }
    const revisions: Revision[] = seed
      ? [
          {
            id: "original",
            device: "",
            at: 0,
            path,
            kind: "create",
            index: -1,
          },
          ...h.seeded,
        ]
      : [...h.revisions.values()].filter((r) => r.file === record!.file);
    // Group contiguous typing by author. Never group two concurrent branches,
    // a rename, or a saved whole-file replacement into one session.
    const copies = seed ? new Set<string>() : h.conflictCopies(record!.file);
    const groups: Group[] = [];
    for (const rev of revisions) {
      const prev = groups.at(-1);
      if (
        prev &&
        rev.patch &&
        prev.last.patch &&
        !copies.has(prev.last.id) &&
        rev.device === prev.last.device &&
        Math.abs(rev.at - prev.last.at) < 60000 &&
        day(rev.at) === day(prev.last.at) &&
        (seed || (rev.parent === prev.last.id && rev.parents?.length === 1)) &&
        !rev.imported
      ) {
        prev.last = rev;
        prev.count++;
      } else groups.push({ first: rev, last: rev, count: 1 });
    }
    const visible = groups.reverse().slice(0, this.limit);
    const indices = new Set<number>();
    if (seed)
      for (const g of visible) {
        indices.add(g.last.index!);
        if (g.first.index! >= 0) indices.add(g.first.index! - 1);
      }
    let snapshots = new Map<number, Buffer>();
    try {
      if (seed) snapshots = h.seedVersions(indices);
    } catch {
      el.createDiv({
        cls: "cobalt-sync-history-message",
        text: "Couldn’t verify the stored history.",
      });
      return;
    }
    const item = seed ? null : h.files.get(record!.file);
    const merged = item && item.bodies.size > 1 && h.collaborative(record);
    if (merged) {
      const info = el.createDiv({ cls: "cobalt-sync-history-combined" });
      setIcon(info.createSpan(), "git-merge");
      info.createSpan({ text: "Edits combined automatically" });
    }
    let previousDay = "";
    for (const group of visible) {
      const rev = group.last,
        first = group.first;
      const name = day(rev.at);
      if (name !== previousDay) el.createDiv({ cls: "cobalt-sync-history-day", text: name });
      previousDay = name;
      const person = this.host.c.people[rev.device];
      const current = seed
        ? group === visible[0]
        : !merged && record?.body === rev.id;
      const line = el.createDiv({ cls: "cobalt-sync-history-line" });
      const toggle = line.createEl("button", {
        cls: "cobalt-sync-history-entry",
        attr: { "aria-expanded": "false" },
      });
      if (person) avatar(toggle, person, h.profiles.get(rev.device)?.pixels);
      else
        setIcon(
          toggle.createSpan({ cls: "cobalt-sync-avatar cobalt-sync-iris" }),
          "file-text",
        );
      const main = toggle.createSpan({ cls: "cobalt-sync-history-info" });
      const who = main.createSpan({ cls: "cobalt-sync-history-who" });
      who.createSpan({ text: person?.name ?? "Initial version" });
      if (rev.at)
        who.createEl("time", {
          text: clock.format(rev.at),
          attr: { title: new Date(rev.at).toLocaleString() },
        });
      const details = main.createSpan({ cls: "cobalt-sync-history-what" });
      const isMove = rev.kind === "move";
      const isRemove = rev.kind === "remove";
      const text = readable.test(rev.path) && (rev.size ?? 0) < 262144;
      const bytes = async () => (seed ? snapshots.get(rev.index!)! : h.loadBytes(rev.id));
      const parent = first.parent ? h.revisions.get(first.parent) : undefined;
      const prior = async () => {
        if (first.kind === "create") return undefined;
        if (seed) return snapshots.get(first.index! - 1);
        if (!parent || parent.size === undefined || parent.size > 262144)
          return undefined;
        return h.loadContent({
          file: first.file,
          path: first.path,
          body: first.parent,
          others: first.parents?.filter((id) => id !== first.parent),
        });
      };
      const verb = isMove
        ? "Moved from " + (parent?.path ?? "previous path")
        : isRemove
          ? "Deleted"
          : rev.kind === "create"
            ? "Created"
            : group.count > 1
              ? "Edited"
              : rev.patch
                ? "Edited"
                : "Updated";
      if (copies.has(rev.id)) details.createSpan({ text: "Conflict copy · " });
      if (current) details.createSpan({ text: "Current", cls: "cobalt-sync-history-current" });
      details.createSpan({
        text: verb + (!text && rev.size != null ? " · " + size(rev.size) : ""),
      });
      if (text && !isMove && !isRemove) {
        void Promise.all([bytes(), prior()]).then(([nowBytes, oldBytes]) => {
          const now = nowBytes.toString("utf8"),
            old = oldBytes?.toString("utf8") ?? "";
          let pos = 0;
          while (pos < old.length && pos < now.length && old[pos] === now[pos])
            pos++;
          const start = now.lastIndexOf("\n", Math.max(pos - 1, 0)) + 1;
          const line = now.slice(start).trimStart().split("\n", 1)[0] ?? "";
          const offset = Math.max(0, pos - start - 36);
          const excerpt = line
            .slice(offset, offset + 128)
            .trim()
            .replace(/^#+\s+/, "");
          if (excerpt)
            main.createSpan({
              cls: "cobalt-sync-history-excerpt",
              text: (offset ? "…" : "") + excerpt,
            });
        }).catch(() => {
          details.setText("Version unavailable");
          toggle.disabled = true;
        });
      }
      if (isMove || isRemove) {
        toggle.disabled = true;
        continue;
      }
      const preview = line.createDiv({ cls: "cobalt-sync-history-detail" });
      preview.hidden = true;
      const arrow = toggle.createSpan({ cls: "cobalt-sync-history-arrow" });
      setIcon(arrow, "chevron-right");
      toggle.onclick = async () => {
        const open = preview.hidden;
        for (const btn of el.querySelectorAll(".cobalt-sync-history-entry"))
          btn.setAttribute("aria-expanded", "false");
        for (const node of el.querySelectorAll<HTMLElement>(".cobalt-sync-history-detail")) {
          node.hidden = true;
          node.empty();
        }
        this.release();
        this.expanded = open ? rev.id : "";
        if (!open) {
          if (this.backlog) this.refresh();
          return;
        }
        toggle.setAttribute("aria-expanded", "true");
        preview.hidden = false;
        if (group === visible[0]) el.scrollTop = 0;
        try {
          if (text) {
            const [now, before] = await Promise.all([bytes(), prior()]);
            if (this.expanded !== rev.id || !preview.isConnected) return;
            this.previewText(preview, now.toString("utf8"), before?.toString("utf8"));
          } else if (raster.test(rev.path) && rev.size! <= 8 * 1024 * 1024) {
            const image = await bytes();
            if (this.expanded !== rev.id || !preview.isConnected) return;
            const url = URL.createObjectURL(
              new Blob([new Uint8Array(image)]),
            );
            this.urls.push(url);
            preview.createEl("img", { attr: { src: url, alt: rev.path } });
          } else
            preview.createDiv({
              cls: "cobalt-sync-history-excerpt",
              text: rev.path + " · " + size(rev.size ?? 0),
            });
          const copy = preview.createEl("button", {
            cls: "cobalt-sync-history-copy",
            text: "Save a copy",
          });
          copy.onclick = async () => {
            if (this.host.channel.error) {
              new Notice("Sync is held. Check the status first.");
              return;
            }
            try {
              copy.disabled = true;
              const saved = await this.host.files.saveCopy(path, await bytes(), true);
              new Notice("Saved " + saved);
              copy.setText("Copy saved");
              copy.disabled = true;
            } catch {
              copy.disabled = false;
              new Notice("Couldn’t save a copy. The original is unchanged.");
            }
          };
        } catch {
          preview.setText("Couldn’t verify this version.");
        }
      };
    }
    if (groups.length > this.limit)
      el.createEl("button", {
        cls: "cobalt-sync-history-more",
        text: "Show earlier versions",
      }).onclick = () => {
        this.limit += 12;
        this.expanded = "";
        this.refresh();
      };
  }
  private previewText(el: HTMLElement, now: string, old?: string) {
    const body = el.createDiv({ cls: "cobalt-sync-history-preview" });
    const parts =
      old === undefined
        ? undefined
        : diffWordsWithSpace(old, now, { maxEditLength: 512 });
    const render = (show: boolean) => {
      body.empty();
      if (!show || !parts) body.setText(now || "Empty file");
      else
        for (const p of parts)
          body.createEl(p.added ? "ins" : p.removed ? "del" : "span", {
            text: p.value,
          });
    };
    if (parts) {
      const tabs = el.createDiv({ cls: "cobalt-sync-history-switch" });
      el.prepend(tabs);
      const changes = tabs.createEl("button", { text: "Changes" });
      const version = tabs.createEl("button", { text: "Version" });
      const select = (show: boolean) => {
        changes.setAttribute("aria-pressed", String(show));
        version.setAttribute("aria-pressed", String(!show));
        render(show);
        if (show) {
          const first = body.querySelector<HTMLElement>("ins,del");
          if (first) body.scrollTop = first.offsetTop - 40;
        }
      };
      changes.onclick = () => select(true);
      version.onclick = () => select(false);
      select(true);
    } else render(false);
  }
}
