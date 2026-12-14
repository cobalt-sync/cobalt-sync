import { Room } from "./editor";
import type { VaultSync } from "../shared/vault.mjs";
import { bodyKey } from "../shared/history.mjs";
import { textOf } from "../shared/notes.mjs";

type Version = {
  file: string;
  path: string;
  body: string;
  name: string;
  others?: string[];
  aliases?: string[];
};
type Session = { room: Room; version: Version };

export class Notebooks {
  sharing = true;
  private sessions = new Map<string, Session>();
  private watchers = new Set<() => void>();
  constructor(
    private files: VaultSync,
    private seed: Room | undefined,
    private send: (p: object) => void,
    private refresh: () => void,
    private fail: (message: string) => void,
  ) {
    files.present = (_before: Version, after: Version) => {
      const entry = this.sessions.get(after.file);
      if (!entry?.room.mounted || entry.room.note !== after.path) return false;
      if (bodyKey(entry.version) !== bodyKey(after)) {
        const note = files.history.note(after);
        entry.room.apply(note.state);
        if (entry.room.text.toString() !== textOf(note.bytes))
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
    if (this.seed && path === this.seed.note) return this.seed;
    const row = path && this.files.disk.get(path);
    return row ? this.get(row.file) : undefined;
  }
  extension() {
    return Room.extension((path) => this.resolve(path), this.watchers);
  }
  resolve(path: string) {
    if (this.seed && path === this.seed.note) return this.seed;
    const row = this.files.disk.get(path);
    if (!row || !this.files.history.collaborative(row)) return;
    const existing = this.sessions.get(row.file);
    if (existing) {
      existing.room.note = path;
      existing.version = {
        ...existing.version,
        path,
        name: row.name,
        aliases: row.aliases,
      };
      return existing.room;
    }
    try {
      const note = this.files.history.note(row);
      const entry: Session = {
        version: row,
        room: new Room(path, Buffer.from(note.state).toString("base64"), {
          send: (p) => this.send({ ...p, file: row.file }),
          changed: this.refresh,
          error: this.fail,
          local: (u) => {
            try {
              entry.version = this.files.edit(
                entry.version,
                u,
                entry.room.text.toString(),
              );
            } catch {
              this.fail("Could not save this note’s changes");
            }
          },
        }),
      };
      this.sessions.set(row.file, entry);
      entry.room.sharing = this.sharing;
      this.files.pending = true;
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
        room.announce();
        room.close();
        this.sessions.delete(file);
        this.files.pending = true;
      }
    }
  }
  forEach(run: (room: Room) => void) {
    if (this.seed) run(this.seed);
    for (const { room } of this.sessions.values()) run(room);
  }
  close() {
    this.forEach((room) => room.close());
    this.sessions.clear();
    this.watchers.clear();
  }
}
