// What the phone's sync indicator shows. Pure, so every state is unit-tested.
// Problems always win over progress.

/** @typedef {"ok" | "busy" | "off" | "paused" | "issue"} Kind */

export const icons = {
  ok: "cloud-check",
  busy: "refresh-cw",
  off: "cloud-off",
  paused: "pause",
  issue: "alert-circle",
};

/**
 * While a failed pass is being retried, its attempts are not progress.
 * @param {string} label @param {boolean} failing @returns {Kind}
 */
export function kindOfLabel(label, failing = false) {
  if (label === "Sync paused on this device") return "paused";
  if (label.startsWith("Sync paused ·") || label.startsWith("Sync held"))
    return "issue";
  if (label.startsWith("Offline")) return "off";
  if (label === "This device was removed") return "issue";
  if (failing) return "off";
  if (label === "Up to date") return "ok";
  if (label === "Review files") return "issue";
  return "busy";
}
