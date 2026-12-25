import { ItemView, setIcon, type View } from "obsidian";
import { icons, type Kind } from "../shared/status.mjs";

// The phone's sync indicator, a button in the note header. Obsidian hides the
// status bar on phones. Since 1.16 phones draw the header natively and show
// only buttons added with addAction, as an icon without text.
export class SyncButton {
  private el?: HTMLElement;
  private view?: View;
  constructor(private open: () => void) {}
  update(view: View | undefined, kind: Kind, label: string) {
    if (!(view instanceof ItemView)) return this.remove();
    const title = "Sync · " + label;
    if (this.view !== view || !this.el?.isConnected) {
      this.remove();
      this.view = view;
      this.el = view.addAction(icons[kind], title, this.open);
      this.el.addClass("cobalt-sync-button");
    }
    const el = this.el;
    if (el.getAttribute("aria-label") !== title)
      el.setAttribute("aria-label", title);
    // Drawing the same icon again would restart its animation.
    if (el.dataset.kind === kind) return;
    el.dataset.kind = kind;
    setIcon(el, icons[kind]);
  }
  remove() {
    this.el?.remove();
    this.el = this.view = undefined;
  }
}
