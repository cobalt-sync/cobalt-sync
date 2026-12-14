// Built only inside the two disposable test profiles. The runner transports
// updates in memory, with no network, account service or filesystem bridge.
import { Plugin } from "obsidian";
import { Room } from "../plugin/editor";

declare const TEST_VAULT: string;
declare const TEST_NOTE: string;
declare const TEST_SEED: string;

export default class PhoneEditorFixture extends Plugin {
  room?: Room;
  updates: number[][] = [];
  presence?: object;
  failure?: string;

  onload() {
    if (
      !document.body.classList.contains("is-mobile") ||
      this.app.vault.getName() !== TEST_VAULT
    )
      return;
    const room = (this.room = new Room(TEST_NOTE, TEST_SEED, {
      send: (presence) => {
        this.presence = presence;
      },
      local: (bytes) => this.updates.push(Array.from(bytes)),
      changed: () => {},
      error: (message) => {
        this.failure = message;
      },
    }));
    const watchers = new Set<() => void>();
    this.registerEditorExtension(
      Room.extension(
        (path) => (path === TEST_NOTE ? room : undefined),
        watchers,
      ),
    );
    this.registerInterval(
      window.setInterval(() => {
        for (const refresh of watchers) refresh();
        room.tick();
      }, 200),
    );
    this.register(() => room.close());
  }
}
