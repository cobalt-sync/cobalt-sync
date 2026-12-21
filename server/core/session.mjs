import { randomBytes } from "../../shared/crypto.mjs";
import {
  validId,
  authentic,
  proof,
  validSignature,
} from "../../shared/wire.mjs";
import { IntegrityError } from "./errors.mjs";
import { VaultError } from "./vault.mjs";

// One device connection. Portable: the host supplies `send` and `close`
// (Node `ws` today, a Durable Object's hibernating WebSocket later) and feeds
// text messages in order.
//
// Close codes: 1008 refused, 1011 server error, 4003 device removed.
export const removedCode = 4003;

export class Session {
  /**
   * @param {object} o
   * @param {ReturnType<typeof import("./vault.mjs").openVault> extends Promise<infer V> ? V : never} o.vault
   * @param {object} o.storage
   * @param {{ broadcast(message: object, except?: Session): void, damaged(): void, rehearsal?: () => boolean, transition?: () => string | undefined }} o.hub
   * @param {(text: string) => void} o.send
   * @param {(code: number) => void} o.close
   */
  constructor({ vault, storage, hub, send, close, log = console }) {
    Object.assign(this, { vault, storage, hub, log });
    this.raw = send;
    this.close = close;
    this.nonce = randomBytes(24).toString("hex");
    this.device = undefined;
    this.count = 0;
    this.second = 0;
  }
  start() {
    this.send({
      type: "challenge",
      nonce: this.nonce,
      keyNames: true,
      recoveryPasskeyNames: true,
      ownerCheck: true,
    });
  }
  send(message) {
    this.raw(JSON.stringify(message));
  }
  /** @param {string} text */
  async handle(text) {
    try {
      const now = Math.floor(Date.now() / 1000);
      if (now !== this.second) {
        this.second = now;
        this.count = 0;
      }
      if (++this.count > 180 || (!this.device && text.length > 8192))
        return this.close(1008);
      const message = JSON.parse(text);
      if (!this.device) return await this.login(message);
      await this.act(message);
    } catch (error) {
      if (error instanceof IntegrityError) {
        this.hub.damaged();
        this.log.error(error.message);
      } else this.log.error("Server error:", error.message);
      this.close(1011);
    }
  }
  async login({ type, device, sig, space }) {
    const vault = this.vault;
    if (
      type !== "login" ||
      !vault.space ||
      (space !== undefined && space !== vault.space) ||
      !validId(device) ||
      !validSignature(
        vault.key(device),
        proof(vault.space, this.nonce, device),
        sig,
      )
    )
      return this.close(1008);
    this.device = device;
    const roster = vault.roster();
    if (roster)
      this.send({
        ...vault.membership(),
        ...(this.hub.rehearsal?.() ? { rehearsal: true } : {}),
        ...(this.hub.transition?.()
          ? { transition: this.hub.transition() }
          : {}),
      });
    this.send({ type: "head", seq: await this.storage.head() });
    await vault.seen(device);
  }
  async act(message) {
    const { storage, vault } = this;
    // A device removed while connected stops here.
    if (!vault.key(this.device)) return this.close(removedCode);
    switch (message.type) {
      case "pull": {
        if (!Number.isSafeInteger(message.after) || message.after < 0)
          return this.close(1008);
        for (const { seq, frame } of await storage.since(message.after))
          this.send({ type: "event", seq, frame: JSON.parse(frame) });
        return this.send({ type: "end", seq: await storage.head() });
      }
      case "check":
        return this.send({ type: "head", seq: await storage.head() });
      case "push": {
        return vault.serialize(async () => {
          const frame = message.frame;
          if (!vault.key(this.device)) return this.close(removedCode);
          if (vault.pending || (frame?.epoch ?? 0) !== vault.epoch)
            return this.close(4010);
          const roster = {
            space: vault.space,
            keys: { [this.device]: vault.key(this.device) },
          };
          if (!authentic(roster, frame) || frame.device !== this.device)
            return this.close(1008);
          if (frame.kind === "presence")
            return this.hub.broadcast({ type: "presence", frame }, this);
          const stored = await storage.append(frame.id, JSON.stringify(frame));
          // Same id with different bytes: a forged or corrupted retry.
          if (!stored) return this.close(1008);
          if (stored.fresh)
            this.hub.broadcast({ type: "head", seq: stored.seq }, this);
          return this.send({ type: "receipt", id: frame.id, seq: stored.seq });
        });
      }
      case "requester":
      case "keyNames":
      case "ownerCheck":
      case "kit":
      case "replaceKit":
      case "recoveryPasskey":
      case "pairing":
      case "invite":
      case "revoke":
      case "rotate":
      case "remove":
      case "dashboard":
        return this.request(message);
      default:
        return this.close(1008);
    }
  }
  // Management requests answer with { type: "reply", ref, ... } so a device
  // can wait for the result. Refusals are answers, not disconnects.
  async request(message) {
    const ref = message.ref;
    if (!Number.isSafeInteger(ref)) return this.close(1008);
    const by = this.device;
    try {
      let extra = {};
      if (message.type === "requester")
        extra = await this.vault.requester(by, message.id);
      else if (message.type === "keyNames")
        extra = await this.vault.keyNames(by);
      else if (message.type === "revoke")
        await this.vault.revoke(by, message.id);
      else if (message.type === "rotate")
        await this.vault.rotate(by, message.rotation);
      else if (message.type === "dashboard")
        extra = { token: await this.vault.loginLink(by) };
      else extra = await this.vault.manage(by, message);
      this.send({ type: "reply", ref, ok: true, ...extra });
    } catch (error) {
      if (!(error instanceof VaultError)) throw error;
      this.send({ type: "reply", ref, ok: false, error: error.message });
    }
  }
}
