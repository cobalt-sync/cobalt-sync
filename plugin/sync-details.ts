import { Modal, Setting } from "obsidian";
import { fileSize } from "../shared/files.mjs";
import type CobaltSync from "./main";

export class SyncDetails extends Modal {
  private timer?: number;
  constructor(private host: CobaltSync) {
    super(host.app);
  }
  onOpen() {
    this.setTitle("Sync details");
    this.modalEl.addClass("cobalt-sync-ui");
    const p = this.host,
      el = this.contentEl;
    const overview = new Setting(el).setName("This device");
    const queue = new Setting(el).setName("Transfers");
    const storage = new Setting(el).setName("Local sync data");
    const startup = new Setting(el).setName("Last startup");
    const problems = el.createDiv();
    const actions = new Setting(el);
    actions.addButton((b) =>
      b.setButtonText("Rescan files").onClick(() => {
        p.rescan();
        update();
      }),
    );
    let reviewButton: HTMLButtonElement;
    actions.addButton((b) => {
      reviewButton = b.buttonEl;
      b.setButtonText("Review files")
        .setCta()
        .onClick(() => {
          this.close();
          p.review();
        });
    });
    let last = "";
    const update = () => {
      const { files, channel } = p;
      const issues = new Set([...files.missing, ...files.held]);
      const key = [
        p.label,
        channel.pending,
        channel.remaining,
        files.backlog.length,
        files.history.count,
        files.disk.size,
        p.startup.length,
        p.books.noteBuilds,
        channel.roundTrip,
        ...Array.from(issues, (path) => [path, files.problems.get(path)]),
      ];
      const next = JSON.stringify(key);
      if (next === last) return;
      last = next;
      let count = 0,
        size = 0;
      for (const [path, row] of files.disk) {
        if (files.missing.has(path)) continue;
        count++;
        size += files.history.revisions.get(row.body)?.size ?? 0;
      }
      overview
        .setName(p.label)
        .setDesc(
          count.toLocaleString() +
            (count === 1 ? " tracked file" : " tracked files") +
            " · " +
            fileSize(size),
        );
      const pending = channel.pending + Number(!!p.books.edits.pending);
      const transfers = [
        pending ? pending + " waiting to upload" : "",
        channel.remaining ? channel.remaining + " waiting to download" : "",
        files.backlog.length
          ? files.backlog.length + " files left to check"
          : "",
      ].filter(Boolean);
      queue.setDesc(
        transfers.join(" · ") ||
          (channel.online ? "No transfers queued" : "Offline"),
      );
      const used = p.store.storageBytes;
      storage.setDesc(
        (used === undefined ? "" : fileSize(used) + " · ") +
          "Includes history and pending uploads.",
      );
      // Seconds since the plugin loaded when each step first finished.
      startup.setDesc(
        [
          ...p.startup.map(
            ([step, ms]) => step + " " + (ms / 1000).toFixed(1) + " s",
          ),
          ...(p.books.noteBuilds
            ? [
                "Rebuilt " +
                  p.books.noteBuilds +
                  " open notes in " +
                  (p.books.noteBuildMs / 1000).toFixed(1) +
                  " s",
              ]
            : []),
          ...(channel.roundTrip === undefined
            ? []
            : ["Server round trip " + channel.roundTrip + " ms"]),
        ].join(" · "),
      );
      if (!issues.size) reviewButton.remove();
      else if (!reviewButton.parentElement)
        actions.controlEl.appendChild(reviewButton);
      problems.empty();
      if (issues.size)
        new Setting(problems).setName("Needs attention").setHeading();
      for (const path of Array.from(issues).slice(0, 5)) {
        new Setting(problems)
          .setName(path)
          .setDesc(
            files.problems.get(path) ??
              "Missing on this device. Review the file before syncing a deletion.",
          );
      }
      if (issues.size > 5)
        problems.createDiv({ text: "And " + (issues.size - 5) + " more" });
    };
    update();
    this.timer = window.setInterval(update, 1000);
  }
  onClose() {
    window.clearInterval(this.timer);
    this.contentEl.empty();
  }
}
