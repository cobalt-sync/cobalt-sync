import { checkDeviceKeys } from "../shared/device.mjs";
import type { DeviceKeys } from "./verify-device";

// One request per worker. No vault key, owner credential or file data.
self.onmessage = ({ data }: MessageEvent<DeviceKeys>) => {
  self.postMessage(checkDeviceKeys(data) === "");
};
