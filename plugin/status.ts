import { setIcon } from "obsidian";
import { icons, Settle, ago, type Tone } from "../shared/status.mjs";

// The phone's sync indicator: a chip in the note header. Obsidian hides the
// status bar on phones, so this is the only always-visible state.
export class SyncChip {
  private el?: HTMLElement;
  private key = "";
  private settle = new Settle();
  constructor(private open: (anchor: HTMLElement) => void) {}
  get syncedAt() {
    return this.settle.syncedAt;
  }
  update(where: HTMLElement | null, tone: Tone) {
    const labelled = this.settle.step(tone.kind);
    if (!where) return this.remove();
    if (!this.el || !where.contains(this.el)) {
      this.el?.remove();
      const el = (this.el = createEl("button", { cls: "cobalt-sync-chip" }));
      el.onclick = () => this.open(el);
      where.prepend(el);
      this.key = "";
    }
    const key = tone.kind + labelled + tone.short + tone.detail;
    if (key === this.key) return;
    this.key = key;
    const el = this.el;
    el.dataset.kind = tone.kind;
    el.toggleClass("is-labelled", labelled);
    el.setAttribute("aria-label", "Sync · " + tone.detail);
    el.empty();
    setIcon(el.createSpan({ cls: "cobalt-sync-chip-icon" }), icons[tone.kind]);
    el.createSpan({ cls: "cobalt-sync-chip-label", text: tone.short });
  }
  get element() {
    return this.el;
  }
  remove() {
    this.el?.remove();
    this.el = undefined;
  }
}

// First row of the sync sheet: what is happening, in one sentence.
export function sheetHeader(tone: Tone, syncedAt: number) {
  return createFragment((f) => {
    const box = f.createDiv({ cls: "cobalt-sync-sheet-head" });
    box.dataset.kind = tone.kind;
    box.createDiv({ cls: "cobalt-sync-sheet-title", text: tone.title });
    box.createDiv({
      cls: "cobalt-sync-sheet-sub",
      text:
        tone.kind === "ok"
          ? (syncedAt ? "Last sync " + ago(syncedAt) + " · " : "") +
            "End-to-end encrypted"
          : tone.detail,
    });
  });
}
