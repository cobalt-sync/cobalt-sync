import { Notice, setIcon } from "obsidian";
import type { DeviceRequest } from "./channel";

// Move one card between settings and the vault. Neither move renews the request.
export class RequestCard {
  private card = createDiv({ cls: "cobalt-sync-ui cobalt-sync-request" });
  private notice?: Notice;
  private clock: number;

  constructor(request: DeviceRequest, review: () => void) {
    const icon = this.card.createSpan({ cls: "cobalt-sync-request-icon" });
    setIcon(icon, "monitor-smartphone");
    const copy = this.card.createDiv();
    copy.createEl("strong", { text: "Connect " + request.label + "?" });
    const timer = copy.createDiv({ attr: { role: "timer" } });
    const tick = () => {
      const left = Math.max(0, Math.ceil((request.until - Date.now()) / 1000));
      timer.setText(
        "Expires in " +
          Math.floor(left / 60) +
          ":" +
          String(left % 60).padStart(2, "0"),
      );
    };
    tick();
    this.clock = window.setInterval(tick, 1000);
    this.card.createEl("button", {
      cls: "mod-cta",
      text: "Review request",
    }).onclick = review;
    // An incidental click on a native notice would dismiss it.
    this.card.onclick = (event) => event.stopPropagation();
  }

  show(slot?: HTMLElement) {
    if (slot) {
      slot.appendChild(this.card);
      this.notice?.hide();
      this.notice = undefined;
    } else if (!this.notice) {
      this.notice = new Notice(
        createFragment((f) => f.appendChild(this.card)),
        0,
      );
      this.notice.containerEl.addClass("cobalt-sync-request-notice");
    }
  }

  dispose() {
    window.clearInterval(this.clock);
    this.card.remove();
    this.notice?.hide();
  }
}
