// Keep the editor responsive on WebKit, which may not expose the idle API.
// Never wait for idle time if an incoming change or local save is queued.
export function idleChecks(pending: () => boolean) {
  let slice = performance.now();
  return async () => {
    if (pending() || performance.now() - slice < 16) return;
    await new Promise<void>((resolve) => {
      if (typeof window.requestIdleCallback === "function")
        window.requestIdleCallback(() => resolve(), { timeout: 8 });
      else window.setTimeout(resolve, 4);
    });
    slice = performance.now();
  };
}
