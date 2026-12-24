import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

// Folder names carry the start time. Only a finished copy has a record.
export function copies(out) {
  if (!existsSync(out)) return [];
  return readdirSync(out, { withFileTypes: true })
    .filter((e) => e.isDirectory() && /^snapshot-\d{13}$/.test(e.name))
    .map(({ name }) => ({
      path: join(out, name),
      time: Number(name.slice(9)),
      verified: existsSync(join(out, name, "verified.json")),
    }))
    .sort((a, b) => b.time - a.time);
}
// An unreadable backup folder must not stop the server from syncing.
export function lastBackup(out) {
  try {
    return copies(out).find((c) => c.verified)?.time ?? 0;
  } catch {
    return 0;
  }
}

// Keep each timeout below Node's signed 32-bit millisecond limit, including
// the full 720-hour configuration. Wait for the initial setup to finish.
export function scheduleBackups(
  { hours, keep },
  ready,
  save,
  timers = globalThis,
  last = 0,
) {
  if (!hours || !keep) return () => {};
  const minute = 60_000;
  const day = 24 * 60 * minute;
  let timer,
    stopped = false;
  function schedule(delay) {
    const step = Math.min(day, delay);
    timer = timers.setTimeout(() => {
      if (delay > step) return schedule(delay - step);
      if (!ready()) return schedule(minute);
      schedule(hours * 60 * minute);
      // Try a failed copy again soon, not a whole interval later.
      save(() => {
        if (stopped) return;
        timers.clearTimeout(timer);
        schedule(Math.min(hours, 1) * 60 * minute);
      });
    }, step);
  }
  // Resume the interval after a restart. Otherwise a few restarts in one day
  // would replace every older copy. A clock set back cannot postpone it further.
  const interval = hours * 60 * minute;
  const due = last ? last + interval - Date.now() : 0;
  schedule(Math.max(minute, Math.min(due, interval)));
  return () => {
    stopped = true;
    timers.clearTimeout(timer);
  };
}
