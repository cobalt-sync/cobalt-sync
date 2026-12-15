import { MarkdownView, Modal } from "obsidian";
import {
  applyFirstSync,
  compareFiles,
  ReviewError,
} from "../shared/first-sync.mjs";
import { digest } from "../shared/files.mjs";
import type { Disk } from "./io";
import type CobaltSync from "./main";

type Plan = Awaited<ReturnType<typeof compareFiles>>;
type Choice = "keep" | "synced";

export class FirstSync extends Modal {
  private plan?: Plan;
  private choices = new Map<string, Choice>();
  private running = false;
  private error = "";
  private step = -1;
  private disposed = false;

  constructor(
    private host: CobaltSync,
    private finish: () => void,
  ) {
    super(host.app);
    this.modalEl.addClass("cobalt-sync-ui", "cobalt-sync-first");
  }
  private ready = () =>
    !this.disposed && this.host.channel.caughtUp && !this.host.channel.paused;
  private busy = (path: string, hash: string) =>
    this.app.workspace.getLeavesOfType("markdown").some(({ view }) => {
      if (!(view instanceof MarkdownView) || view.file?.path !== path)
        return false;
      // CodeMirror can use LF for a CRLF file. Compare every open copy to
      // the reviewed bytes, including edits that have not reached disk yet.
      const text = view.getViewData();
      return (
        digest(Buffer.from(text)) !== hash &&
        digest(Buffer.from(text.replace(/\r?\n/g, "\r\n"))) !== hash
      );
    });

  get waiting() {
    return !this.running && (!!this.plan || !!this.error);
  }
  check() {
    if (this.ready() && !this.running && !this.waiting) void this.run();
  }
  dispose() {
    this.disposed = true;
    this.close();
  }
  private async run(approved?: Plan) {
    if (this.running) return;
    this.running = true;
    this.error = "";
    this.render();
    try {
      if (!this.ready())
        throw new ReviewError("Reconnect and resume sync, then check again.");
      const files = this.host.files;
      const plan = approved ?? (await compareFiles(files));
      if (!approved && plan.needsReview) {
        this.plan = plan;
        this.step = -1;
        this.choices.clear();
      } else {
        await applyFirstSync(files, plan, this.choices, this.ready, this.busy);
        this.close();
        if (!this.disposed) this.finish();
        return;
      }
    } catch (e) {
      this.error =
        e instanceof ReviewError
          ? e.message
          : "Couldn’t finish syncing. Check your files and available storage.";
    } finally {
      this.running = false;
    }
    if (this.disposed) return;
    if (!this.modalEl.isConnected) this.open();
    else this.render();
  }
  onOpen() {
    this.render();
  }
  private button(text: string, action: () => void, primary = false) {
    const b = this.contentEl.createEl("button", { text });
    if (primary) b.addClass("mod-cta");
    b.onclick = action;
  }
  private go(step: number) {
    this.step = step;
    this.render();
  }
  // Read only the pair on screen. Never render vault content as HTML.
  private async preview(el: HTMLElement, q: Plan["questions"][number]) {
    if (!q.target) return;
    try {
      const files = this.host.files;
      const local = await (files.io as Disk).read(q.path);
      if (!el.isConnected) return;
      if (!local || digest(local) !== q.hash) throw Error();
      const synced = await files.history.loadContent(q.target);
      if (!el.isConnected) return;
      const show = (label: string, value: string) => {
        const row = el.createDiv();
        row.createDiv({ cls: "setting-item-description", text: label });
        row.createDiv({ text: value });
      };
      if (
        /\.(md|txt|csv|json|canvas|base)$/i.test(q.path) &&
        Math.max(local.length, synced.length) < 1024 * 1024
      ) {
        const a = local.toString("utf8"),
          b = synced.toString("utf8");
        let i = 0;
        while (i < a.length && a[i] === b[i]) i++;
        const excerpt = (s: string) => {
          if (!s) return "Empty file";
          const start = Math.max(0, i - 25),
            end = i + 55;
          return (
            (start ? "…" : "") +
            s.slice(start, end).replace(/\r/g, "␍").replace(/\n/g, " ↵ ") +
            (end < s.length ? "…" : "")
          );
        };
        show("This device", excerpt(a));
        show("Synced", excerpt(b));
      } else {
        show("This device", local.length.toLocaleString() + " bytes");
        show("Synced", synced.length.toLocaleString() + " bytes");
      }
    } catch {
      el.setText("Preview unavailable. Keep both to save both copies.");
    }
  }
  private render() {
    const el = this.contentEl,
      plan = this.plan;
    el.empty();
    this.setTitle("First sync");
    if (this.running) {
      el.createEl("p", { text: "Checking files…" });
      return;
    }
    if (this.error || !plan) {
      el.createEl("p", {
        text:
          this.error ||
          "Waiting for your vault. Make sure sync is on and you’re online.",
      });
      this.button("Check again", () => void this.run(), true);
      return;
    }
    const total = plan.questions.length;
    const q = plan.questions[this.step];
    if (q) {
      this.setTitle(`File ${this.step + 1} of ${total}`);
      el.createEl("strong", { text: q.path });
      const different = q.kind === "different";
      if (different)
        void this.preview(el.createDiv({ cls: "cobalt-sync-compare" }), q);
      el.createEl("p", {
        text: different
          ? "Keep both to save this device’s copy as “" + q.copy + "”."
          : q.target
            ? "This file moved to “" + q.target.path + "”. Keep this copy too?"
            : q.kind === "removed"
              ? "Deleted on another device. Sync this copy again?"
              : "This name was used before. Sync this copy as a new file?",
      });
      const choose = (value: Choice) => {
        this.choices.set(q.path, value);
        this.go(this.step + 1);
      };
      this.button(
        different || q.target ? "Keep both" : "Sync this copy",
        () => choose("keep"),
        true,
      );
      this.button(
        different ? "Replace with synced copy" : "Delete local copy",
        () => choose("synced"),
      );
      this.button("Back", () => this.go(this.step - 1));
      return;
    }
    const done = this.step === total;
    const line = (label: string, count: number) => {
      if (!count) return;
      const row = el.createDiv({ cls: "cobalt-sync-count" });
      row.createSpan({ text: label });
      row.createEl("strong", { text: String(count) });
    };
    const selected = (value: Choice) =>
      done ? [...this.choices.values()].filter((v) => v === value).length : 0;
    line("Already match", plan.matches.length);
    line("Download", plan.downloads.size);
    line("Update on this device", plan.updates.length);
    const extra = done
      ? plan.questions.filter(
          (q) =>
            this.choices.get(q.path) === "keep" &&
            (!q.copy || !plan.local.has(q.copy)),
        ).length
      : 0;
    line("Upload", plan.uploads.length + extra);
    if (done) {
      const removed = plan.questions.filter(
        (q) => q.kind !== "different" && this.choices.get(q.path) === "synced",
      ).length;
      line("Replace here", selected("synced") - removed);
      line("Delete here", removed);
    } else line("Need your review", total);
    if (plan.uploads.length || extra)
      el.createEl("p", {
        text: "Everyone sharing this vault can read the files you upload.",
      });
    if (!done && total) this.button("Review files", () => this.go(0), true);
    else this.button("Start syncing", () => void this.run(plan), true);
    if (
      !done &&
      total > 1 &&
      plan.questions.every((q) => q.kind === "different")
    )
      this.button("Keep both for all files", () => {
        for (const q of plan.questions) this.choices.set(q.path, "keep");
        this.go(total);
      });
    if (done && total) this.button("Back", () => this.go(total - 1));
    else this.button("Later", () => this.close());
  }
}
