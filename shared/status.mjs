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
