// What the sync indicator says. Pure, so every wording is unit-tested.
// One calm state at a time: short words for the header, a sentence for the
// sheet. Problems always win over progress.

/** @typedef {"ok" | "busy" | "off" | "paused" | "issue"} Kind */
/** @typedef {{ kind: Kind, short: string, title: string, detail: string }} Tone */

export const icons = {
  ok: "cloud-check",
  busy: "refresh-cw",
  off: "cloud-off",
  paused: "pause",
  issue: "alert-circle",
};

const plural = (n, one, many) => (n === 1 ? "1 " + one : n + " " + many);

/**
 * @param {{ error: string, paused: boolean, online: boolean, current: boolean,
 *   pending: number, missing: number, unreadable: number, unmatched: boolean }} s
 * @returns {Tone}
 */
export function toneOf(s) {
  const queued = s.pending
    ? plural(s.pending, "change", "changes") + " saved on this device"
    : "";
  if (s.error)
    return {
      kind: "issue",
      short: "Sync paused",
      title: "Sync paused",
      detail: s.error,
    };
  const review = s.missing + s.unreadable;
  if (review)
    return {
      kind: "issue",
      short: "Review",
      title: "Needs review",
      detail: [
        s.missing
          ? plural(s.missing, "file is", "files are") +
            " missing from this device. Your other devices still have their copies."
          : "",
        s.unreadable
          ? plural(s.unreadable, "file couldn’t", "files couldn’t") +
            " be read. Sync will try again."
          : "",
      ]
        .filter(Boolean)
        .join(" "),
    };
  if (s.paused)
    return {
      kind: "paused",
      short: "Paused",
      title: "Paused",
      detail: queued || "Changes stay on this device until you resume",
    };
  if (!s.online)
    return {
      kind: "off",
      short: "Offline",
      title: "Offline",
      detail: queued || "Edits are saved here and sync when you reconnect",
    };
  if (s.unmatched)
    return {
      kind: "issue",
      short: "Review",
      title: "Needs review",
      detail:
        "Local edits don’t match the shared note yet. Nothing was overwritten.",
    };
  if (s.current)
    return {
      kind: "ok",
      short: "Synced",
      title: "Up to date",
      detail: "Everything is up to date",
    };
  return {
    kind: "busy",
    short: "Syncing",
    title: "Syncing",
    detail: queued || "Sending and receiving changes",
  };
}

/** "just now", "5 minutes ago", or a clock time. */
export function ago(at, now = Date.now()) {
  if (!at) return "";
  const s = Math.round((now - at) / 1000);
  if (s < 10) return "just now";
  if (s < 60) return s + " seconds ago";
  const m = Math.round(s / 60);
  if (m < 60) return m === 1 ? "a minute ago" : m + " minutes ago";
  return new Date(at).toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
}

// Brief work never flashes a label. A finished burst says "Synced" once.
export class Settle {
  busySince = 0;
  settledUntil = 0;
  syncedAt = 0;
  /** @param {Kind} kind @returns {boolean} whether to show the word */
  step(kind, now = Date.now(), delay = 700, linger = 1800) {
    if (kind === "busy") {
      if (!this.busySince) this.busySince = now;
      return now - this.busySince > delay;
    }
    if (kind === "ok") {
      if (this.busySince && now - this.busySince > delay)
        this.settledUntil = now + linger;
      if (this.busySince) this.syncedAt = now;
    }
    this.busySince = 0;
    return kind === "ok" ? now < this.settledUntil : true;
  }
}
