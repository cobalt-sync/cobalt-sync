import { MarkdownView } from "obsidian";
import { AdapterStore } from "./adapter-store";
import { activatePaired, rehearseServer } from "../shared/migration-link.mjs";
import { compareDevices } from "../shared/upgrade-presence.mjs";
import { idleChecks } from "./current-idle";
import type { Disk } from "./io";
import type CobaltSync from "./main";
import { digest, fileSize, supported } from "../shared/files.mjs";
import {
  prepareUpgrade,
  verifyUpgrade,
  UpgradeIssue,
} from "../shared/upgrade-index.mjs";

const waiting =
  "Waiting for sync to finish. Resolve any files that need review first.";

// The legacy engine is the sole writer. A rehearsal uploads a separate,
// encrypted copy and cannot authorize a switch.
export class UpgradePreview {
  message = waiting;
  busy = false;
  private comparison?: ReturnType<typeof compareDevices>;
  get peerStatus() {
    return this.comparison?.status() ?? "";
  }
  receive(device: string, payload: unknown) {
    if (this.comparison && this.source()?.key === this.candidate)
      this.comparison.receive(device, payload);
  }
  private generation = 0;
  private candidate = "";
  private since = 0;
  private finished = false;
  private stopped = false;
  private failed = false;
  private rehearsed = false;
  private fenced = false;

  constructor(
    private host: CobaltSync,
    private disk: Disk,
  ) {}

  private source() {
    const p = this.host;
    if (
      this.stopped ||
      p.label !== "Up to date" ||
      p.files.waitingToApply.size ||
      p.files.retries.size ||
      p.files.writeRetries.size
    )
      return;
    const feed = p.channel.confirmedFeed;
    if (!feed || feed.size !== p.files.history.count) return;
    return {
      feed,
      key: [p.c.epoch ?? 0, feed.size, feed.hash, p.upgradeRoster].join("/"),
    };
  }
  invalidate() {
    if (this.fenced) return;
    this.comparison = undefined;
    this.generation++;
    this.candidate = "";
    this.finished = false;
    this.message = waiting;
  }
  stop() {
    this.stopped = true;
    this.invalidate();
  }
  tick() {
    if (this.fenced) return;
    const key = this.source()?.key ?? "";
    if (this.candidate !== key) {
      this.invalidate();
      this.candidate = key;
      this.since = performance.now();
    }
    if (this.comparison && !this.comparison.tick()) {
      this.comparison = undefined;
      this.message = "Check expired. Check files again.";
    }
    if (
      key &&
      !this.busy &&
      !this.finished &&
      performance.now() - this.since >= 3000
    )
      void this.run(false);
  }
  get available() {
    return !this.busy && !!this.source();
  }
  private checkEditors() {
    const p = this.host;
    // An open editor can be ahead of both the disk and the sync engine.
    for (const { view } of p.app.workspace.getLeavesOfType("markdown")) {
      if (!(view instanceof MarkdownView) || !view.file) continue;
      const row = p.files.disk.get(view.file.path.normalize("NFC"));
      if (!row) {
        if (supported(view.file.path.normalize("NFC")))
          throw new UpgradeIssue("Save the open note and check again.");
        continue;
      }
      const text = view.getViewData();
      const expected = p.files.history.revisions.get(row.body)?.hash;
      if (
        digest(Buffer.from(text)) !== expected &&
        digest(Buffer.from(text.replace(/\r?\n/g, "\r\n"))) !== expected
      )
        throw new UpgradeIssue("Save the open note and check again.");
    }
  }

  get canRehearse() {
    // approveSource scans the vault and verifies the entire checkpoint.
    return !this.rehearsed && this.available && this.host.channel.rehearsal;
  }
  get canSwitch() {
    return (
      !!this.host.channel.transition && !!this.host.c.server && this.available
    );
  }
  rehearse() {
    return this.transfer(false);
  }
  switchVault() {
    return this.transfer(true);
  }
  private async transfer(switching: boolean) {
    const p = this.host;
    const start = this.source(),
      generation = this.generation;
    if (!start || !(switching ? this.canSwitch : this.canRehearse)) return;
    const receipt = p.channel.transition;
    const adapter = p.app.vault.adapter;
    const dir = p.manifest.dir!;
    let created = false;
    const hold = () => {
      this.fenced = true;
      p.channel.stop("Sync held for the snapshot switch");
    };
    this.candidate = start.key;
    this.comparison = undefined;
    this.busy = true;
    this.message = switching
      ? "Checking the snapshot switch on every device…"
      : "Checking local files. Start the rehearsal on each device and keep Obsidian open…";
    p.tab?.refreshStatus();
    try {
      const index = await AdapterStore.load(
        p.app.vault.adapter,
        p.manifest.dir! + "/upgrade-preview",
      );
      if (
        switching &&
        (!receipt ||
          !(await adapter.exists(
            dir + "/migration-" + receipt + "/projection.json",
          )))
      )
        throw Error("Missing local rehearsal");
      const assertIdle = () => {
        if (this.stopped) throw Error("Plugin unloaded");
        if (this.fenced) return;
        if (generation !== this.generation || this.source()?.key !== start.key)
          throw Error("Sync changed");
      };
      const device = {
        localReceipt: switching ? receipt : undefined,
        onFenced: hold,
        files: p.files,
        disk: this.disk,
        index,
        confirmedFeed: () => p.channel.confirmedFeed,
        assertIdle,
        checkEditors: () => this.checkEditors(),
        yieldWork: idleChecks(() => false),
        onPhase: ({
          phase,
          approved,
          verified,
          required,
        }: {
          phase: string;
          approved: number;
          verified: number;
          required: number;
        }) => {
          assertIdle();
          if (phase === "waiting")
            this.message = `${approved} of ${required} devices checked. ${switching ? "Confirm the switch" : "Run rehearsal"} on each device and keep Obsidian open.`;
          if (phase === "copying")
            this.message = "Backing up and checking the server copy…";
          if (phase === "staging")
            this.message = "Uploading the encrypted snapshot…";
          if (phase === "sealed")
            this.message = `${verified} of ${required} devices verified the snapshot. Keep Obsidian open.`;
          p.tab?.refreshStatus();
        },
      };
      const openJournal = (token: string) =>
        AdapterStore.load(
          adapter,
          dir + (switching ? "/current-" : "/migration-") + token,
        );
      if (switching) {
        const result = await activatePaired(
          device,
          receipt,
          openJournal,
          async () => {
            created = true;
            return AdapterStore.load(adapter, dir + "/writer");
          },
        );
        if (result.phase !== "active") throw Error("Missing activation");
        this.message =
          "Snapshot verified. Reopen this vault to start snapshot sync.";
        return;
      }
      const result = await rehearseServer(device, openJournal);
      assertIdle();
      if (result.phase !== "rehearsed") throw Error("Unexpected result");
      this.finished = this.rehearsed = true;
      this.message =
        "Every device verified the server copy. Beta sync is still active.";
    } catch {
      if (switching) {
        if (created && !this.fenced) hold();
        this.message = this.fenced
          ? "Switch pending. Keep both archives and reopen this vault to verify the decision."
          : "Switch stopped before approval. Check all devices and the server.";
      } else if (generation === this.generation)
        this.message =
          "Rehearsal stopped. Beta sync is still active. Wait for all devices to finish syncing, then retry on each device.";
    } finally {
      this.busy = false;
      if (!this.stopped) p.tab?.refreshStatus();
    }
  }

  async run(verify: boolean) {
    const current = this.source();
    if (!current || this.busy) return;
    this.comparison = undefined;
    this.candidate = current.key;
    const generation = this.generation;
    const valid = () =>
      this.generation === generation && this.source()?.key === current.key;
    const yieldWork = idleChecks(() => false);
    const pause = async () => {
      await yieldWork();
      if (!valid()) throw Error("Sync changed");
    };
    const p = this.host;
    this.busy = true;
    this.message = "Preparing the encrypted index on this device…";
    p.tab?.refreshStatus();
    try {
      // Wait for the older engine to finish saving its own records. Failures
      // in our separate disposable cache must never stop regular sync.
      await p.store.checkpoint?.();
      await pause();
      const store = await AdapterStore.load(
        p.app.vault.adapter,
        p.manifest.dir! + "/upgrade-preview",
      );
      const index = await prepareUpgrade(p.files, store, current.feed, pause, {
        rebuild: this.failed,
      });
      await pause();
      this.failed = false;
      let summary =
        index.count.toLocaleString() +
        " synced files · " +
        fileSize(index.bytes);
      let checkpoint = "";
      if (verify) {
        const disk = this.disk;
        if (!disk.scanReadOnly) throw Error("Cannot list files");
        const result = await verifyUpgrade(
          p.files,
          store,
          current.feed,
          pause,
          {
            list: disk.scanReadOnly.bind(disk),
            read: (path: string) => disk.read(path),
            progress: (done: number, total: number) => {
              this.message =
                "Checking local files · " +
                done.toLocaleString() +
                " of " +
                total.toLocaleString();
            },
          },
        );
        // Display only a short comparison aid. Migration uses all 256 bits.
        const code = result.checkpoint.slice(0, 16).toUpperCase();
        summary += " · Checkpoint " + code.match(/.{4}/g)!.join("-");
        checkpoint = result.checkpoint;
      }
      await pause();
      if (verify) {
        this.checkEditors();
        if (p.upgradeRoster)
          this.comparison = compareDevices(
            p.c.device,
            p.members,
            checkpoint,
            (data: unknown) => p.channel.presence(data),
          );
      }
      this.message =
        (verify ? "Local files matched · " : "Index saved · ") + summary;
      this.finished = true;
    } catch (error) {
      if (valid()) {
        this.failed = true;
        this.finished = true;
        this.message =
          error instanceof UpgradeIssue
            ? error.message
            : "Couldn’t check the local index. Check storage and try again.";
      } else if (this.generation === generation) this.invalidate();
    } finally {
      this.busy = false;
      if (!this.stopped) p.tab?.refreshStatus();
    }
  }
}
