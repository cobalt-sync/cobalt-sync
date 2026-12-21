import { checkDeviceFields, checkDeviceKeys } from "../shared/device.mjs";
import type { Config } from "./channel";

export type DeviceKeys = Pick<Config, "device" | "keys" | "privateKey">;

// Undefined means the host could not run a worker. A failed verification
// (false) is final, including cancellation and unexpected replies.
async function inWorker(
  input: DeviceKeys,
  signal: AbortSignal,
): Promise<boolean | undefined> {
  if (typeof Worker !== "function" || typeof __KEY_WORKER__ !== "string")
    return undefined;
  let url: string | undefined;
  let worker: Worker | undefined;
  let timer: number | undefined;
  let cancel: (() => void) | undefined;
  try {
    url = URL.createObjectURL(
      new Blob([__KEY_WORKER__], { type: "text/javascript" }),
    );
    const task = new Worker(url);
    worker = task;
    return await new Promise<boolean | undefined>((resolve) => {
      cancel = () => resolve(false);
      signal.addEventListener("abort", cancel, { once: true });
      task.onmessage = (event: MessageEvent<unknown>) =>
        resolve(event.data === true);
      task.onerror = (event) => {
        event.preventDefault();
        resolve(undefined);
      };
      task.onmessageerror = () => resolve(undefined);
      timer = window.setTimeout(() => resolve(undefined), 3000);
      task.postMessage(input);
    });
  } catch {
    // Some webviews or content policies disable blob workers.
    return undefined;
  } finally {
    if (cancel) signal.removeEventListener("abort", cancel);
    window.clearTimeout(timer);
    worker?.terminate();
    if (url) URL.revokeObjectURL(url);
  }
}

export async function verifyDevice(c: Config, signal: AbortSignal) {
  if (signal.aborted || checkDeviceFields(c)) return false;
  const { device, keys, privateKey } = c;
  const input = { device, keys, privateKey };
  const result = await inWorker(input, signal);
  if (signal.aborted) return false;
  if (result !== undefined) return result;
  // Preserve the exact same validation on hosts without worker support.
  await new Promise<void>((resolve) => {
    if (typeof window.requestIdleCallback === "function")
      window.requestIdleCallback(() => resolve(), { timeout: 250 });
    else window.setTimeout(resolve, 0);
  });
  return !signal.aborted && checkDeviceKeys(input) === "";
}
