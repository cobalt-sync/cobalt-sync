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
            " sync. Open file history for details."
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

/**
 * The snapshot session's own label, as the phone's header chip shows it.
 * While a failed pass is being retried, its attempts are not progress.
 * @param {string} label @param {boolean} failing @returns {Tone}
 */
export function toneOfLabel(label, failing = false) {
  const tone = (kind, short) => ({ kind, short, title: label, detail: label });
  if (label === "Sync paused on this device") return tone("paused", "Paused");
  if (label.startsWith("Sync paused ·") || label.startsWith("Sync held"))
    return tone("issue", "Sync paused");
  if (label.startsWith("Offline")) return tone("off", "Offline");
  if (label === "This device was removed") return tone("issue", "Removed");
  if (failing) return tone("off", "Not syncing");
  if (label === "Up to date") return tone("ok", "Synced");
  if (label === "Review files") return tone("issue", "Review");
  return tone("busy", "Syncing");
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

// Group nearby acknowledgements into one visual update. The transport and
// the details sheet always report the actual state immediately.
export class Settle {
  busy = false;
  syncedAt = 0;
  // Set at startup: the next completed sync shows at once.
  instant = false;
  hold = true;
  /** @param {Kind} kind @returns {Kind} */
  step(kind, now = Date.now()) {
    if (kind === "busy") this.busy = true;
    else if (kind !== "ok") {
      this.busy = false;
      this.syncedAt = 0;
    } else {
      if (this.busy) {
        this.syncedAt = now;
        this.hold = !this.instant;
        this.instant = false;
      }
      this.busy = false;
      if (this.hold && this.syncedAt && now - this.syncedAt < 1200)
        return "busy";
    }
    return kind;
  }
}
