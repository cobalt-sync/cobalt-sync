// Keep each timeout below Node's signed 32-bit millisecond limit, including
// the full 720-hour configuration. Wait for the initial setup to finish.
export function scheduleBackups(
  { hours, keep },
  ready,
  save,
  timers = globalThis,
) {
  if (!hours || !keep) return () => {};
  const minute = 60_000;
  const day = 24 * 60 * minute;
  let timer;
  function schedule(delay) {
    const step = Math.min(day, delay);
    timer = timers.setTimeout(() => {
      if (delay > step) return schedule(delay - step);
      if (!ready()) return schedule(minute);
      schedule(hours * 60 * minute);
      save();
    }, step);
  }
  schedule(minute);
  return () => timers.clearTimeout(timer);
}
