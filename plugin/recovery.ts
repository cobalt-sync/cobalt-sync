import { productName } from "../shared/product.mjs";
import { Modal, Notice, Setting } from "obsidian";
import type CobaltSync from "./main";
import { avatar } from "./photo";

export class Recovery extends Modal {
  private query = "";
  private limit = 20;
  private list!: HTMLElement;
  constructor(private host: CobaltSync) {
    super(host.app);
  }
  onOpen() {
    this.setTitle("File history");
    this.modalEl.addClass("cobalt-sync-ui", "cobalt-sync-history");
    const el = this.contentEl;
    el.empty();
    el.createDiv({
      cls: "setting-item-description",
      text: `Restore a file to its original location. If the name is taken, ${productName} saves a copy.`,
    });
    const search = el.createEl("input", {
      type: "search",
      placeholder: "Find a file or folder",
    });
    search.setAttribute("aria-label", "Search file history");
    search.oninput = () => {
      this.query = search.value.toLowerCase();
      this.limit = 20;
      this.render();
    };
    this.list = el.createDiv();
    this.render();
  }
  private async act(fn: () => unknown) {
    if (this.host.channel.error) {
      new Notice("Sync is held. Check the status before making changes.");
      return;
    }
    try {
      await fn();
      this.render();
    } catch {
      new Notice(
        "Couldn’t apply that change. Check the file and refresh history.",
      );
    }
  }
  private render() {
    const p = this.host,
      sync = p.files,
      history = sync.history,
      el = this.list;
    el.empty();
    const matches = (path: string) => path.toLowerCase().includes(this.query);
    const missing = [...sync.missing].filter(matches);
    if (missing.length) {
      new Setting(el).setName("Missing on this device").setHeading();
      for (const path of missing.slice(0, this.limit)) {
        const saved = sync.disk.get(path);
        if (!saved) continue;
        const { body } = saved;
        new Setting(el)
          .setName(path)
          .setDesc("Your other devices still have their copies.")
          .addButton((b) =>
            b
              .setButtonText("Restore here")
              .onClick(() => this.act(() => sync.undoMissing(path, body))),
          )
          .addButton((b) =>
            b.setButtonText("Delete everywhere").onClick(() => {
              if (b.buttonEl.dataset.confirm !== "true") {
                b.buttonEl.dataset.confirm = "true";
                b.setButtonText("Confirm delete").setDestructive();
              } else void this.act(() => sync.confirmDelete(path, body));
            }),
          );
      }
    }
    const held = [...sync.held].filter(matches);
    if (held.length) {
      new Setting(el).setName("Waiting to sync").setHeading();
      for (const path of held.slice(0, this.limit))
        new Setting(el)
          .setName(path)
          .setDesc(
            sync.problems.get(path) ?? "Waiting to sync on this device.",
          );
    }
    const targets = history.targets();
    const rows = [...history.revisions.values()]
      .reverse()
      .filter(
        (op) => matches(op.path) || matches(targets.get(op.file)?.path ?? ""),
      );
    const show = (op: (typeof rows)[number]) => {
      const actor = p.c.people[op.device]?.name ?? "Device";
      const when = new Date(op.at).toLocaleString(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      });
      const target = targets.get(op.file);
      const joined = target?.others?.length && history.collaborative(target);
      const part =
        joined && (target.body === op.id || target.others?.includes(op.id));
      const status =
        op.kind === "remove"
          ? "Deleted"
          : op.kind === "move"
            ? "Renamed"
            : part
              ? "Concurrent edit"
              : target?.body === op.id
                ? "Current"
                : "Earlier version";
      const path = target?.body === op.id ? target.path : op.path;
      const row = new Setting(el)
        .setName(path)
        .setDesc([status, actor, when].join(" · "));
      if (part) {
        row.settingEl.addClass("cobalt-sync-variant");
        const person = p.c.people[op.device];
        if (person) {
          const badge = avatar(
            row.settingEl,
            person,
            p.files.history.profiles.get(op.device)?.pixels,
          );
          row.settingEl.prepend(badge);
        }
      }
      if (op.hash) {
        const preview = row.descEl.createDiv({ cls: "cobalt-sync-sample" });
        if (
          /\.(md|txt|csv|base|json|canvas)$/i.test(op.path) &&
          (op.size ?? 0) < 65536
        ) {
          void history.loadBytes(op.id).then(
            (bytes) =>
              preview.setText(
                bytes.toString("utf8").slice(0, 200) || "Empty file",
              ),
            () => preview.setText("Version unavailable"),
          );
        } else
          preview.setText(
            (op.size ?? 0) >= 1048576
              ? ((op.size ?? 0) / 1048576).toFixed(1) + " MiB"
              : Math.ceil((op.size ?? 0) / 1024).toLocaleString() + " KiB",
          );
      }
      if (op.hash && (target?.body !== op.id || part)) {
        row.addButton((b) =>
          b.setButtonText(target ? "Save copy" : "Restore").onClick(() =>
            this.act(async () => {
              const dest = await sync.restore(op.id);
              new Notice("Recovered " + dest);
            }),
          ),
        );
      }
    };
    const joinedFiles = [...targets.values()].filter(
      (row) => row.others?.length && matches(row.path),
    );
    if (joinedFiles.length) {
      new Setting(el).setName("Synced automatically").setHeading();
      for (const row of joinedFiles.slice(0, this.limit)) {
        const info = new Setting(el).setName(row.path);
        if (history.collaborative(row)) {
          info.setDesc("Current text · Earlier edits are saved below");
          const sample = info.descEl.createDiv({ cls: "cobalt-sync-sample" });
          void history.loadContent(row).then(
            (bytes) =>
              sample.setText(
                bytes.toString("utf8").slice(0, 200) || "Empty note",
              ),
            () => info.setDesc("Preview unavailable"),
          );
        } else info.setDesc("Current file · Other versions are saved below");
      }
    }
    new Setting(el).setName("Recent file changes").setHeading();
    if (!rows.length)
      el.createDiv({
        cls: "setting-item-description",
        text: this.query ? "No matching versions." : "No saved versions yet.",
      });
    for (const op of rows.slice(0, this.limit)) show(op);
    if (Math.max(rows.length, held.length, missing.length) > this.limit)
      el.createEl("button", { text: "Show more" }).onclick = () => {
        this.limit += 30;
        this.render();
      };
  }
}
