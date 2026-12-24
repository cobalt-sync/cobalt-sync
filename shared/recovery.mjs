import { productName } from "./product.mjs";
import {
  serverAllowed,
  origin,
  recoveryKey,
  parseRecoveryKey,
} from "./pairing.mjs";
import { validId } from "./wire.mjs";

export function recoveryText({ server, space, epoch = 0, ownerRoot }) {
  if (
    !serverAllowed(server) ||
    !validId(space) ||
    !Number.isSafeInteger(epoch) ||
    epoch < 0
  )
    throw Error("Invalid vault");
  return [
    productName + " recovery kit v1",
    "Server: " + origin(server),
    "Vault: " + space,
    "Version: " + epoch,
    "Recovery key: " + recoveryKey(ownerRoot),
    "",
    "Keep this file private and outside your vault. It gives owner access.",
    "Open Obsidian → Settings → " +
      productName +
      " → Use recovery kit and choose this file.",
    "",
  ].join("\n");
}
/** @returns {{key:string, server?:string, space?:string, epoch?:number}} */
export function readRecoveryText(text) {
  if (typeof text !== "string" || text.length > 4096)
    throw Error("Choose a small recovery text file.");
  const lines = text
    .replace(/^\uFEFF/, "")
    .replace(/\r\n/g, "\n")
    .trim()
    .split("\n");
  const raw = parseRecoveryKey(text);
  if (raw) return { key: recoveryKey(raw) };
  const field = (line, label) =>
    line?.startsWith(label + ": ") ? line.slice(label.length + 2) : "";
  const server = field(lines[1], "Server"),
    space = field(lines[2], "Vault"),
    version = field(lines[3], "Version"),
    key = field(lines[4], "Recovery key");
  if (
    lines[0] !== productName + " recovery kit v1" ||
    !serverAllowed(server) ||
    server !== origin(server) ||
    !validId(space) ||
    !/^\d{1,10}$/.test(version) ||
    !parseRecoveryKey(key) ||
    lines.slice(5).some((x) => /^(Server|Vault|Version|Recovery key):/i.test(x))
  )
    throw Error(
      "That file isn’t a valid recovery kit. Try the original download.",
    );
  return { server, space, epoch: Number(version), key };
}
