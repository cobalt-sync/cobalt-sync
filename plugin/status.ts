import { setIcon } from "obsidian";
import { icons, ago, type Tone } from "../shared/status.mjs";

// The phone's sync indicator: a chip in the note header. Obsidian hides the
// status bar on phones, so this is the only always-visible state.
export class SyncChip {
  private el?: HTMLElement;
  private key = "";
  constructor(private open: (anchor: HTMLElement) => void) {}
  update(where: HTMLElement | null, tone: Tone, kind: Tone["kind"]) {
    const labelled = kind !== "ok" && kind !== "busy";
    if (!where) return this.remove();
    if (!this.el || !where.contains(this.el)) {
      this.el?.remove();
      const el = (this.el = createEl("button", { cls: "cobalt-sync-chip" }));
      el.onclick = () => this.open(el);
      where.prepend(el);
      this.key = "";
    }
    const el = this.el;
    const detail =
      kind === "busy" && tone.kind === "ok" ? "Syncing" : tone.detail;
    if (el.getAttribute("aria-label") !== "Sync · " + detail)
      el.setAttribute("aria-label", "Sync · " + detail);
    // A new queue count must not restart the spinner.
    const key = kind + (labelled ? tone.short : "");
    if (key === this.key) return;
    this.key = key;
    el.dataset.kind = kind;
    el.toggleClass("is-labelled", labelled);
    el.empty();
    setIcon(el.createSpan({ cls: "cobalt-sync-chip-icon" }), icons[kind]);
    if (labelled)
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
