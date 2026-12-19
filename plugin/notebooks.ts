import { LiveEdits } from "../shared/live-edits.mjs";
import { Room } from "./editor";
import type { VaultSync } from "../shared/vault.mjs";
import { bodyKey } from "../shared/history.mjs";
import { textOf } from "../shared/notes.mjs";

import type { Version } from "../shared/history.mjs";
type Session = { room: Room; version: Version };

export class Notebooks {
  sharing = true;
  // Time spent rebuilding notes from history when an editor first opens them.
  noteBuilds = 0;
  noteBuildMs = 0;
  readonly edits: LiveEdits;
  private sessions = new Map<string, Session>();
  private watchers = new Set<() => void>();
  constructor(
    private files: VaultSync,
    private seed: Room | undefined,
    private send: (p: object) => void,
    private refresh: () => void,
    private fail: (message: string) => void,
  ) {
    this.edits = new LiveEdits(
      files,
      (next: Version) => {
        const entry = this.sessions.get(next.file);
        if (entry) entry.version = next;
      },
      () => this.fail("Could not save this note’s changes"),
    );
    files.present = (_before: Version, after: Version) => {
      let entry = this.sessions.get(after.file);
      // Projection may beat the first editor tick or the queued bind.
      if (!entry?.room.mounted) {
        for (const refresh of this.watchers) refresh();
        entry = this.sessions.get(after.file);
        if (entry) for (const view of entry.room.views) entry.room.bind(view);
      }
      if (!entry?.room.mounted || entry.room.note !== after.path) return false;
      if (bodyKey(entry.version) !== bodyKey(after)) {
        // A remote revision raced the timer. Commit against the exact
        // displayed base, then let the next projection merge both heads.
        if (this.edits.pending?.op.file === after.file) {
          this.edits.flush();
          return true;
        }
        const note = files.history.note(after);
        entry.room.apply(note.state);
        if (entry.room.text.toJSON() !== textOf(note.bytes))
          throw Error("Unexpected text projection");
        files.expect(after);
      }
      entry.version = after;
      return true;
    };
  }
  get(file: string) {
    return this.sessions.get(file)?.room;
  }
  current(path?: string) {
    path = path?.normalize("NFC");
    if (this.seed && path === this.seed.note) return this.seed;
    const row = path && this.files.disk.get(path);
    return row ? this.get(row.file) : undefined;
  }
  extension() {
    return Room.extension((path) => this.resolve(path), this.watchers);
  }
  resolve(path: string) {
    path = path.normalize("NFC");
    if (this.seed && path === this.seed.note) return this.seed;
    const row = this.files.disk.get(path);
    if (!row || !this.files.history.collaborative(row)) return;
    const existing = this.sessions.get(row.file);
    // A new note can be captured empty, then saved with text before
    // the first bind. Only replace a room that never owned editor edits.
    if (
      existing &&
      !existing.room.everBound &&
      bodyKey(existing.version) !== bodyKey(row)
    ) {
      existing.room.close();
      this.sessions.delete(row.file);
    } else if (existing) {
      existing.room.note = path;
      existing.version = {
        ...existing.version,
        path,
        name: row.name,
        aliases: row.aliases,
      };
      return existing.room;
    }
    // Part of this note's history is on disk only. Load it, then bind on
    // the next refresh, instead of reading it during this call.
    const history = this.files.history;
    if (!history.ready(row)) {
      void history.warm(row).then(() => {
        for (const refresh of this.watchers) refresh();
      });
      return;
    }
    try {
      const began = performance.now();
      const note = this.files.history.note(row);
      this.noteBuilds++;
      this.noteBuildMs += Math.round(performance.now() - began);
      const entry: Session = {
        version: row,
        room: new Room(path, Buffer.from(note.state).toString("base64"), {
          send: (p) => this.send({ ...p, file: row.file }),
          changed: this.refresh,
          error: this.fail,
          local: (u) => {
            try {
              this.edits.add(
                entry.version,
                u,
                entry.room.text.toJSON(),
                entry.room.peers.size > 0,
              );
              this.refresh();
            } catch {
              this.fail("Could not save this note’s changes");
            }
          },
        }),
      };
      this.sessions.set(row.file, entry);
      entry.room.sharing = this.sharing;
      this.files.checkEditorVersion(path);
      return entry.room;
    } catch {
      this.fail("Could not verify this note");
      return;
    }
  }
  tick() {
    for (const refresh of this.watchers) refresh();
    this.seed?.tick();
    for (const [file, { room }] of this.sessions) {
      if (room.views.size) room.tick();
      else {
        if (this.edits.pending?.op.file === file) this.edits.flush();
        room.announce();
        room.close();
        this.sessions.delete(file);
        this.files.checkEditorVersion(room.note);
      }
    }
  }
  forEach(run: (room: Room) => void) {
    if (this.seed) run(this.seed);
    for (const { room } of this.sessions.values()) run(room);
  }
  close() {
    this.edits.flush();
    this.forEach((room) => room.close());
    this.sessions.clear();
    this.watchers.clear();
  }
}
