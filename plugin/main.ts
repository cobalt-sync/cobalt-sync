import { productName, productId } from "../shared/product.mjs";
import {
  MarkdownView,
  Menu,
  Notice,
  Platform,
  Plugin,
  setIcon,
  TFile,
} from "obsidian";
import { Channel, type Config, type DeviceRequest } from "./channel";
import { SyncLimitError } from "../shared/files.mjs";
import type { Store } from "./io";
import { boot, notSetUp, saveDevice, saveEpoch, type Booted } from "./boot";
import {
  ConnectModal,
  RestoreModal,
  type Joined,
  type RecoveryChoice,
} from "./connect";
import { RecoveryKit } from "./kit";
import { RequestCard } from "./request-card";
import { InviteModal, type Member } from "./devices";
import { applyMembers } from "../shared/join.mjs";
import { parseLink } from "../shared/pairing.mjs";
import { SyncChip, sheetHeader } from "./status";
import { toneOf, icons, Settle, type Tone } from "../shared/status.mjs";
import { avatar } from "./photo";
import { Preferences } from "./settings";
import type { Room } from "./editor";
import { Notebooks } from "./notebooks";
import { FirstSync } from "./first-sync";
import { Recovery } from "./recovery";
import { watchDeletions } from "./deletions";
import { History, type Version } from "../shared/history.mjs";
import { installHistoryPane } from "./timeline";
import { VaultSync } from "../shared/vault.mjs";
import { supported } from "../shared/files.mjs";
import { seedRoom } from "../test/seed-room";
import { checkProviders } from "./boot";
import { installRecovered, resumePaired, SnapshotSettings } from "./paired";
import { isComparison } from "../shared/upgrade-presence.mjs";
import { UpgradePreview } from "./upgrade";

export default class CobaltSync extends Plugin {
  c!: Config;
  channel!: Channel;
  room?: Room;
  books!: Notebooks;
  get activeRoom() {
    const path =
      this.app.workspace.getActiveViewOfType(MarkdownView)?.file?.path;
    return this.books?.current(path);
  }
  private status!: HTMLElement;
  private rail?: HTMLElement;
  private settle = new Settle();
  private chip = new SyncChip((anchor) => this.menu(anchor));
  tab?: Preferences;
  kit?: RecoveryKit;
  private loaded = false;
  // When each startup step first finished, in milliseconds since load.
  readonly startup: [string, number][] = [];
  private began = performance.now();
  mark(step: string) {
    if (this.startup.some(([name]) => name === step)) return;
    this.startup.push([step, Math.round(performance.now() - this.began)]);
  }
  private rosterKey = "";
  files!: VaultSync;
  store!: Store;
  private dirty = new Set<string>();
  private moves: [string, string][] = [];
  private deletions: Version[] = [];
  private checkAt = 0;
  private initial = true;
  firstSync?: FirstSync;
  upgrade?: UpgradePreview;
  upgradeRoster = "";
  private get issue() {
    if (this.firstSync?.waiting) return "Review files";
    if (!this.files) return "";
    const count = new Set([...this.files.missing, ...this.files.held]).size;
    return count ? "Review " + count + (count === 1 ? " file" : " files") : "";
  }
  blockedReason = "";
  private connected = false;
  /** Roster from the server, trusted entries only. Empty in lab vaults. */
  members: Member[] = [];
  inviting?: InviteModal;
  request?: DeviceRequest;
  private incomingId?: string;
  private requestTimer?: number;
  private prompt?: RequestCard;
  showRequest() {
    if (
      !this.loaded ||
      !this.request ||
      this.inviting ||
      this.request.until <= Date.now()
    )
      return;
    this.prompt ??= new RequestCard(this.request, () => this.reviewRequest());
    this.prompt.show(this.tab?.requestSlot);
  }
  private deepLink?: { id: string; server: string };
  private updateRequest(id?: string) {
    if (this.incomingId === id) return;
    this.incomingId = id;
    this.prompt?.dispose();
    this.prompt = undefined;
    this.request = undefined;
    window.clearTimeout(this.requestTimer);
    this.tab?.refreshDevices();
    if (
      !id ||
      !this.members.some(
        (m) => m.device === this.c.device && m.role === "owner" && !m.removed,
      )
    )
      return;
    // The first roster arrives before the head message on reconnect.
    void this.channel
      .request({ type: "requester", id }, true)
      .then(({ request, retryable }) => {
        if (retryable && this.incomingId === id) this.incomingId = undefined;
        if (
          !this.loaded ||
          this.incomingId !== id ||
          request?.id !== id ||
          request.until <= Date.now()
        )
          return;
        this.request = request;
        this.requestTimer = window.setTimeout(
          () => this.updateRequest(),
          Math.min(300000, request.until - Date.now()),
        );
        this.tab?.refreshDevices();
        if (
          this.deepLink?.id === id &&
          this.deepLink.server === this.c.server
        ) {
          this.deepLink = undefined;
          this.reviewRequest();
          return;
        }
        this.showRequest();
      });
  }
  reviewRequest() {
    if (!this.request || this.request.until <= Date.now())
      return new Notice("This request expired.");
    if (this.inviting) return new Notice("Finish the open invitation first.");
    this.prompt?.dispose();
    this.prompt = undefined;
    this.inviting = new InviteModal(this, "device", this.request);
    this.inviting.open();
  }
  /** This device has keys (it may still be held by a preflight check). */
  setUp = false;
  private setupStatus?: HTMLElement;

  private paired?: Awaited<ReturnType<typeof resumePaired>>;
  async onload() {
    if (__UPGRADE_PREVIEW__) {
      this.paired = await resumePaired(this);
      if (this.paired) {
        this.addSettingTab(new SnapshotSettings(this, () => this.paired));
        return;
      }
    }
    this.tab = new Preferences(this);
    this.addSettingTab(this.tab);
    // QR codes and links open obsidian://cobalt-sync?server=…&setup|invite=…
    this.registerObsidianProtocolHandler(productId, (params) =>
      this.openLink(params),
    );
    let booted: Booted | string;
    try {
      this.began = performance.now();
      booted = await boot(this);
      this.mark("Listed local sync files");
      if (typeof booted !== "string") {
        await this.start(booted);
        return;
      }
    } catch (error) {
      if (error instanceof SyncLimitError) {
        this.setUp = true;
        new Notice(error.message);
        booted = error.message;
      } else {
        if (this.setUp) throw error;
        booted = "Could not read this device's setup";
      }
    }
    if (booted !== notSetUp) this.blockedReason = booted;
    const status = (this.setupStatus = this.addStatusBarItem());
    status.addClass("cobalt-sync-status", "mod-clickable");
    status.setText(
      `${productName} · ` + (booted === notSetUp ? "Connect" : booted),
    );
    status.onclick = () => this.openSettings();
  }
  // The settings window is optional and can live in a separate popout.
  get settingsWindow() {
    return (
      this.app as {
        setting?: {
          open(): void;
          openTabById(id: string): void;
          close(): void;
        };
      }
    ).setting;
  }
  openSettings() {
    const setting = this.settingsWindow;
    setting?.open();
    setting?.openTabById(this.manifest.id);
  }
  openLink(params: Record<string, string> | string) {
    const query = typeof params === "string" ? undefined : params;
    if (query?.approve && /^[a-f0-9]{64}$/.test(query.approve)) {
      if (this.request?.id === query.approve && this.c.server === query.server)
        return this.reviewRequest();
      if (!this.channel?.online) {
        this.deepLink = { id: query.approve, server: query.server };
        return new Notice("Open the connected vault and keep Obsidian online.");
      }
      return new Notice("No matching request in this vault.");
    }
    const link = parseLink(params);
    if (!link) return new Notice(`This isn’t a valid ${productName} link.`);
    if (this.setUp)
      return new Notice(`This vault is already connected to ${productName}.`);
    this.tab?.hide();
    if (link.kind === "restore") {
      new RestoreModal(
        this.app,
        (config) => this.finishConnect(config),
        link,
      ).open();
      return;
    }
    new ConnectModal(
      this.app,
      link,
      (config) => this.finishConnect(config, link.kind === "setup"),
      typeof params !== "string",
    ).open();
  }
  openRestore(choice?: RecoveryChoice) {
    new RestoreModal(
      this.app,
      (config) => this.finishConnect(config),
      undefined,
      choice,
    ).open();
  }
  private async finishConnect(config: Joined, first = false) {
    if (this.setUp) throw Error("This vault is already connected.");
    if (__UPGRADE_PREVIEW__ && config.recovered) {
      this.paired = await installRecovered(this, config);
      this.setUp = true;
      this.setupStatus?.remove();
      this.tab?.hide();
      this.settingsWindow?.close();
      new Notice(
        "Restoring the snapshot. Reopen the vault to refresh settings.",
      );
      return;
    }
    saveDevice(this, config);
    const booted = await boot(this);
    if (typeof booted === "string") throw Error(booted);
    this.setupStatus?.remove();
    this.setupStatus = undefined;
    await this.start(booted);
    this.tab?.refresh();
    // The first device of a new vault: save the recovery kit now.
    if (first) window.setTimeout(() => new RecoveryKit(this, true).open(), 400);
  }
  openInvite(kind: "device" | "person") {
    this.inviting = new InviteModal(this, kind);
    this.inviting.open();
  }
  async dashboardLink() {
    const reply = await this.channel.request({ type: "dashboard" });
    if (!reply.ok || !reply.token || !this.c.server)
      throw Error(reply.error || "Couldn’t open the dashboard. Try again.");
    const url = new URL("/dashboard", this.c.server);
    url.hash = reply.token;
    return url.href;
  }
  /** Trust only roster entries MACed with the vault key. */
  private applyRoster(list: unknown[], live: boolean) {
    const result = applyMembers(this.c, list);
    this.members = result.members as Member[];
    if (__UPGRADE_PREVIEW__) {
      const roster =
        result.untrusted || result.removed
          ? ""
          : this.members
              .filter((m) => !m.removed)
              .map((m) => m.device)
              .sort()
              .join(",");
      if (this.upgradeRoster !== roster) this.upgrade?.invalidate();
      this.upgradeRoster = roster;
    }
    if (live) {
      void this.store.write("members.json", JSON.stringify(list));
      if (result.removed)
        this.channel.stop("This device was removed from the vault");
      this.inviting?.update(this.members);
      this.tab?.refreshDevices();
    }
  }

  private async start(booted: Booted) {
    this.setUp = true;
    const { c, store, disk, root } = booted;
    this.c = c;
    this.store = store;
    const check = () => checkProviders(this, root);
    const conflict = await check();
    if (conflict) {
      this.blockedReason = conflict;
      const status = this.addStatusBarItem();
      status.addClass("cobalt-sync-status");
      status.setText("Sync held · " + conflict);
      return;
    }
    const preferences = (await this.loadData()) as {
      sharing?: unknown;
      paused?: unknown;
    } | null;
    const fixture =
      __COBALT_FIXTURES__ && c.note
        ? seedRoom(this, store, () => this.draw())
        : undefined;
    this.room = fixture?.room;
    // Keys of other devices, so stored history verifies before we connect.
    if (store.has("members.json")) {
      const list: unknown = JSON.parse(store.read("members.json"));
      if (!Array.isArray(list)) throw Error("Invalid saved device list");
      this.applyRoster(list, false);
    }
    const history = await History.load(c, store);
    this.mark("Read sync history");
    this.files = new VaultSync(
      c,
      store,
      disk,
      (payload: unknown) => this.channel.enqueue(payload),
      history,
    );
    if (!this.files.loaded) {
      this.files.awaitingFirstSync = true;
      this.firstSync = new FirstSync(this, () => {
        this.firstSync = undefined;
        this.moves = [];
        this.dirty.clear();
        this.initial = true;
        this.tab?.refresh();
        this.draw();
      });
    }
    this.books = new Notebooks(
      this.files,
      this.room,
      (p) => {
        // A fixed roster may not send membership updates.
        if (
          !this.members.length ||
          this.members.some((m) => m.device !== c.device && !m.removed)
        )
          this.channel?.presence(p);
      },
      () => this.draw(),
      (reason) => this.channel?.stop(reason),
    );
    this.channel = new Channel(
      c,
      store,
      {
        state: () => {
          if (this.upgrade && !this.channel?.online) this.upgrade.invalidate();
          this.draw();
        },
        mark: (step) => this.mark(step),
        known: (id) => this.files.history.seen.has(id),
        saveEpoch: (next) => {
          this.kit?.close();
          saveEpoch(this, next);
          window.setTimeout(() => {
            if (
              this.members.some(
                (m) => m.device === this.c.device && m.role === "owner",
              )
            )
              new RecoveryKit(this, true, true).open();
          }, 250);
        },
        members: (list, request) => {
          this.applyRoster(list, true);
          this.updateRequest(request);
        },
        change: (p, frame) => {
          if (
            __COBALT_FIXTURES__ &&
            fixture &&
            p.type === "text" &&
            p.note === c.note
          ) {
            this.files.accept(frame);
            fixture.room.apply(Buffer.from(p.update, "base64"));
            fixture.saveCheckpoint();
          } else if (
            p.type === "files" ||
            p.type === "piece" ||
            p.type === "profile"
          ) {
            this.files.accept(frame);
          } else throw Error("Unknown update");
        },
        presence: (p, device) => {
          if (__UPGRADE_PREVIEW__ && isComparison(p)) {
            this.upgrade?.receive(device, p);
            return;
          }
          (p.file ? this.books.get(p.file) : this.room)?.see(
            device,
            c.people[device],
            p,
          );
        },
      },
      history.count,
    );
    store.onFailure = (reason) => this.channel.stop(reason);
    await this.channel.restoreOutbox(history.seen);
    this.mark("Sync engine ready");
    try {
      this.books.edits.recover();
    } catch (err) {
      this.channel.stop(
        err instanceof SyncLimitError
          ? err.message
          : "Could not recover a pending note edit. Keep the local sync data and back up your vault.",
      );
    }
    const doc = activeDocument;
    this.registerDomEvent(doc, "visibilitychange", () => {
      if (doc.hidden) this.books.edits.flush();
      else this.channel.wake();
    });
    this.books.sharing = preferences?.sharing !== false;
    if (this.room) this.room.sharing = this.books.sharing;
    this.channel.paused = preferences?.paused === true;
    this.status = this.addStatusBarItem();
    this.status.addClass("cobalt-sync-status", "mod-clickable");
    this.status.setAttribute("role", "button");
    this.status.tabIndex = 0;
    this.status.onclick = () => this.menu(this.status);
    this.status.onkeydown = (e) => {
      if (e.key === "Enter" || e.key === " ") this.menu(this.status);
    };
    this.addCommand({
      id: "pause",
      name: "Pause or resume sync",
      callback: () => this.toggle(),
    });
    this.addCommand({
      id: "history",
      name: "Review files and recover versions",
      callback: () => this.review(),
    });
    this.addCommand({
      id: "scan",
      name: "Rescan vault",
      callback: () => this.rescan(),
    });
    if (__UPGRADE_PREVIEW__) {
      this.upgrade = new UpgradePreview(this, disk);
      this.registerEvent(
        this.app.workspace.on("editor-change", () =>
          this.upgrade?.invalidate(),
        ),
      );
    }
    this.loaded = true;
    installHistoryPane(this);
    this.registerEditorExtension(this.books.extension());
    this.app.workspace.onLayoutReady(() => {
      if (!this.loaded) return;
      this.registerEvent(
        this.app.workspace.on("active-leaf-change", () => {
          this.books.edits.flush();
          this.draw();
        }),
      );
      this.registerEvent(this.app.workspace.on("file-open", () => this.draw()));
      const stage = (path: string) => {
        path = path.normalize("NFC");
        if (!supported(path)) return;
        this.upgrade?.invalidate();
        if (this.books.edits.pending?.op.path === path)
          this.books.edits.flush();
        this.dirty.add(path);
        this.checkAt = Date.now() + 350;
      };
      this.register(
        watchDeletions(
          this.app.fileManager,
          (file) => {
            if (
              !(file instanceof TFile) ||
              this.initial ||
              this.firstSync ||
              this.files.scanning ||
              this.files.missing.has(file.path) ||
              this.files.held.has(file.path) ||
              this.channel.error
            )
              return;
            if (this.books.edits.pending?.op.path === file.path)
              this.books.edits.flush();
            return this.files.disk.get(file.path.normalize("NFC"));
          },
          (row) => {
            this.deletions.push(row);
            stage(row.path);
          },
        ),
      );
      this.registerEvent(
        this.app.vault.on("create", (entry) => {
          if (entry instanceof TFile) stage(entry.path);
        }),
      );
      this.registerEvent(
        this.app.vault.on("modify", (entry) => stage(entry.path)),
      );
      this.registerEvent(
        this.app.vault.on("delete", (entry) => {
          stage(entry.path);
          if (!(entry instanceof TFile)) this.initial = true;
        }),
      );
      this.registerEvent(
        this.app.vault.on("rename", (entry, oldPath) => {
          this.books.edits.flush();
          this.moves.push([oldPath, entry.path]);
          stage(oldPath);
          stage(entry.path);
          if (!(entry instanceof TFile)) this.initial = true;
        }),
      );
      this.registerInterval(
        window.setInterval(() => {
          this.channel.heartbeat();
          this.books.tick();
          this.upgrade?.tick();
          this.draw();
        }, 450),
      );
      this.registerInterval(
        window.setInterval(() => void this.reconcile(), 90),
      );
      this.mark("Obsidian layout ready");
      this.settle.instant = true;
      this.channel.connect();
      this.registerInterval(
        window.setInterval(() => {
          void check().then((reason) => {
            if (reason && !this.channel.error)
              this.channel.stop("Sync held · " + reason);
          });
        }, 5000),
      );
      this.draw();
    });
  }
  review() {
    if (this.firstSync) return this.firstSync.open();
    new Recovery(this).open();
  }
  rescan() {
    this.initial = true;
    this.checkAt = Date.now();
  }
  private reconciling = false;
  // A sync that keeps finding history still on disk stops after this many tries.
  private loadRetries = 0;
  private async reconcile() {
    if (this.reconciling) return;
    if (
      this.channel.error ||
      (Date.now() < this.checkAt &&
        (this.dirty.size ||
          this.moves.length ||
          (!this.files.scanning && !this.files.pending)))
    )
      return;
    if (this.firstSync) return this.firstSync.check();
    const project = this.channel.caughtUp;
    if (
      !this.initial &&
      !this.files.scanning &&
      !this.dirty.size &&
      !this.moves.length &&
      !this.files.retryDue &&
      !(project && (this.files.pending || this.files.waitingToApply.size))
    )
      return;
    const busy = new Set<string>();
    for (const leaf of this.app.workspace.getLeavesOfType("markdown")) {
      const view = leaf.view;
      if (view instanceof MarkdownView && view.file) busy.add(view.file.path);
    }
    // Take the batch before awaiting so events during the sync queue again.
    const paths = [...this.dirty],
      moves = this.moves,
      all = this.initial,
      deletions = this.deletions;
    this.deletions = [];
    this.moves = [];
    this.dirty.clear();
    this.initial = false;
    this.reconciling = true;
    try {
      await this.files.sync({
        all,
        paths,
        moves,
        deletions,
        busy,
        project,
        // A burst of staged writes in one renderer turn can overflow the
        // desktop watcher. Yield between small batches so Obsidian can
        // index remote notes and their attachments as they arrive.
        budget: 3,
      });
      this.loadRetries = 0;
      this.checkAt =
        this.files.waitingToApply.size && !this.files.pending
          ? Date.now() + 2400
          : 0;
    } catch (error) {
      if (
        /not loaded/.test(String((error as Error)?.message)) &&
        ++this.loadRetries <= 20
      ) {
        // Part of history was still on disk. It is loading now. Retry the
        // same batch shortly. Moves were applied before anything loads.
        for (const path of paths) this.dirty.add(path);
        this.deletions.push(...deletions);
        if (all) this.initial = true;
        this.checkAt = Date.now() + 300;
      } else this.channel.stop("File sync held · check local storage");
    } finally {
      this.reconciling = false;
      this.draw();
    }
  }
  onunload() {
    if (this.paired) return;
    this.loaded = false;
    this.upgrade?.stop();
    this.tab?.hide();
    this.updateRequest();
    this.firstSync?.dispose();
    this.inviting?.close();
    this.rail?.remove();
    this.kit?.close();
    this.chip.remove();
    this.channel?.presence({ at: Date.now(), here: false });
    this.books?.close();
    this.channel?.dispose();
  }
  toggle() {
    this.books.edits.flush();
    if (!this.channel.paused)
      this.books.forEach((room) => {
        if (room.mounted)
          this.channel.presence({
            at: Date.now(),
            here: false,
            file: this.files.disk.get(room.note)?.file,
          });
      });
    this.channel.pause(!this.channel.paused);
    return this.persistPreferences();
  }
  setSharing(value: boolean) {
    this.books.sharing = value;
    this.books.forEach((room) => (room.sharing = value));
    return this.persistPreferences();
  }
  private async persistPreferences() {
    try {
      await this.saveData({
        sharing: this.books.sharing,
        paused: this.channel.paused,
      });
    } catch {
      this.channel.stop("Unable to save preferences");
    }
  }
  get label() {
    if (this.paired) return this.paired.label;
    const ch = this.channel;
    if (ch.error || this.issue) return ch.error || this.issue;
    if (ch.rotating) return "Updating vault key";
    const queued = ch.pending + Number(!!this.books.edits.pending);
    const pending = queued ? " · " + queued + " queued" : "";
    if (ch.paused) return "Paused" + pending;
    if (!ch.online) return "Offline" + pending;
    if (this.firstSync) return "Checking files";
    if (this.room?.awaitingMatch ?? false)
      return "Check local edits · no overwrite";
    if (
      this.reconciling ||
      !ch.current ||
      this.books.edits.pending ||
      this.files.pending ||
      this.files.scanning ||
      this.initial ||
      this.dirty.size ||
      this.moves.length
    )
      return "Syncing";

    return "Up to date";
  }
  setPhoto(pixels: string | null) {
    this.files.setPhoto(pixels);
    this.draw();
  }
  private draw() {
    if (!this.loaded) return;
    if (this.channel.online) this.mark("Signed in to server");
    if (this.channel.caughtUp) {
      this.mark("Caught up with server");
      if (!this.initial && !this.files.scanning)
        this.mark("Checked vault files");
      if (this.label === "Up to date") {
        this.mark("Up to date");
        // Index newly checked history while idle, for the next start. Full
        // batches are saved as frames arrive. Save a short one here too.
        void this.files.history.saveIndex(32).catch(() => {});
      }
    }
    if (this.connected !== this.channel.online) {
      this.connected = this.channel.online;
      if (this.connected)
        queueMicrotask(() => this.books.forEach((room) => room.announce()));
      else this.books.forEach((room) => room.clear());
    }
    const tone = this.tone;
    const kind = this.settle.step(tone.kind);
    const label =
      kind === "busy" && tone.kind === "ok" ? "Syncing" : this.label;
    if (this.status.dataset.state !== label) {
      this.status.dataset.state = label;
      this.status.empty();
      setIcon(
        this.status.createSpan(),
        this.issue || this.channel.error
          ? "alert-circle"
          : this.channel.paused
            ? "pause-circle"
            : !this.channel.online
              ? "cloud-off"
              : label === "Up to date"
                ? "cloud-check"
                : "refresh-cw",
      );
      this.status.createSpan({ text: label });
      this.status.setAttribute("aria-label", `${productName} · ` + label);
    }
    const view = this.app.workspace.getActiveViewOfType(MarkdownView);
    const where =
      view && this.activeRoom
        ? view.containerEl.querySelector<HTMLElement>(".view-actions")
        : null;
    const peers = Array.from(this.activeRoom?.peers.values() ?? []);
    const fingerprint =
      this.files.history.profileVersion +
      ":" +
      peers.map((p) => p.person.name + this.describe(p)).join();
    if (
      this.rail &&
      (!where ||
        !this.rail.isConnected ||
        !where.contains(this.rail) ||
        fingerprint !== this.rosterKey)
    ) {
      this.rail.remove();
      this.rail = undefined;
    }
    if (where && peers.length && !this.rail) {
      const rail = (this.rail = where.createDiv({ cls: "cobalt-sync-rail" }));
      const chip = this.chip.element;
      if (chip && where.contains(chip)) chip.after(rail);
      else where.prepend(rail);
      this.rosterKey = fingerprint;
      for (const peer of peers) {
        const button = rail.createEl("button", { cls: "cobalt-sync-face" });
        button.setAttribute(
          "aria-label",
          peer.person.name + " · " + this.describe(peer),
        );
        avatar(
          button,
          peer.person,
          this.files.history.profiles.get(peer.device)?.pixels,
        );
        button.onclick = () => this.menu(button);
      }
    }
    if (Platform.isMobile)
      this.chip.update(
        view?.containerEl.querySelector<HTMLElement>(".view-actions") ?? null,
        tone,
        kind,
      );
    this.tab?.refreshStatus();
  }
  describe(peer: Parameters<Room["indices"]>[0]) {
    const span = this.activeRoom?.indices(peer);
    return !span
      ? "Viewing"
      : span.head !== span.anchor
        ? "Selecting text"
        : peer.editing
          ? "Typing"
          : "Viewing";
  }
  get tone(): Tone {
    const ch = this.channel,
      files = this.files;
    return toneOf({
      error:
        ch.error ||
        (ch.rotating
          ? "Open Obsidian on an owner device to finish updating the vault key."
          : ""),
      paused: ch.paused,
      online: ch.online,
      current: this.label === "Up to date",
      pending: ch.pending + Number(!!this.books.edits.pending),
      missing: files.missing.size,
      unreadable: [...files.held].filter((p) => !files.missing.has(p)).length,
      unmatched: this.room?.awaitingMatch ?? false,
    });
  }
  private menu(anchor: HTMLElement) {
    const menu = new Menu();
    if (Platform.isMobile) {
      const tone = this.tone;
      const head = sheetHeader(tone, this.settle.syncedAt);
      menu.addItem((i) =>
        i.setTitle(head).setIcon(icons[tone.kind]).setIsLabel(true),
      );
      menu.addSeparator();
    }
    menu.addItem((i) =>
      i
        .setTitle(this.issue || "File history")
        .setIcon("history")
        .onClick(() => this.review()),
    );
    const current = this.activeRoom;
    for (const p of current?.peers.values() ?? [])
      menu.addItem((i) =>
        i
          .setTitle(p.person.name + " · " + this.describe(p))
          .setIcon("locate")
          .setDisabled(!current?.indices(p))
          .onClick(() => current?.jump(p)),
      );
    if (current?.peers.size) menu.addSeparator();
    menu.addItem((i) =>
      i
        .setTitle(this.channel.paused ? "Resume sync" : "Pause sync")
        .setIcon(this.channel.paused ? "play" : "pause")
        .onClick(() => this.toggle()),
    );
    menu.addItem((i) =>
      i
        .setTitle(this.books.sharing ? "Hide my cursor" : "Share my cursor")
        .setIcon("mouse-pointer-2")
        .onClick(() => this.setSharing(!this.books.sharing)),
    );
    if (!Platform.isMobile)
      menu.addItem((i) =>
        i
          .setTitle("End-to-end encrypted")
          .setIcon("lock-keyhole")
          .setDisabled(true),
      );
    const rect = anchor.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom });
  }
}
