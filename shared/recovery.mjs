import { productName, productId } from "./product.mjs";
import {
  b64url,
  fromB64url,
  serverAllowed,
  origin,
  recoveryKey,
  parseRecoveryKey,
} from "./pairing.mjs";
import { validId } from "./wire.mjs";
import { randomBytes, hkdf, encrypt, decrypt } from "./crypto.mjs";

export function recoveryLink(server, { ticket, space, epoch, until }) {
  return (
    "obsidian://" +
    productId +
    "?" +
    new URLSearchParams({
      server: origin(server),
      restore: ticket,
      space,
      epoch: String(epoch),
      until: String(until),
    })
  );
}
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
    "Replace this file after removing any device.",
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

// One authenticated owner-root envelope per explicitly enrolled credential.
// A passkey can only restore the server, vault and epoch it was enrolled for.
const context = ({ server, space, epoch }, credential) =>
  Buffer.from(
    JSON.stringify([
      "cobalt/pq2/recovery-passkey",
      origin(server),
      space,
      epoch ?? 0,
      credential,
    ]),
  );
export function credentialOK(id) {
  return (
    typeof id === "string" &&
    /^[a-zA-Z0-9_-]{1,1366}$/.test(id) &&
    b64url(fromB64url(id)) === id
  );
}
export function passkeyName(value) {
  if (typeof value !== "string") return;
  const name = value.trim();
  if (name && name.length <= 40 && !/[\p{Cc}\p{Bidi_Control}]/u.test(name))
    return name;
}

export function validWrap(record) {
  return (
    credentialOK(record?.credential) &&
    typeof record.box === "string" &&
    /^[a-zA-Z0-9_-]{80}$/.test(record.box)
  );
}
function wrappingKey(secret, info) {
  if (secret?.length !== 32) throw Error("This passkey can’t unlock recovery.");
  return hkdf(secret, Buffer.from("cobalt/pq2/passkey-wrap"), info, 32);
}
// This locates one envelope without a dashboard session. It is independent
// of the wrapping key and never substitutes for the owner proof.
export function passkeyLookup(c, credential, secret) {
  if (!credentialOK(credential) || secret?.length !== 32)
    throw Error("Invalid recovery passkey.");
  const lookup = hkdf(
    secret,
    Buffer.from("cobalt/pq2/passkey-lookup"),
    context(c, credential),
    32,
  );
  try {
    return lookup.toString("hex");
  } finally {
    lookup.fill(0);
  }
}

export function protectRoot(c, credential, secret) {
  if (!credentialOK(credential) || !c.ownerRoot)
    throw Error("A recovery passkey requires an owner.");
  const info = context(c, credential),
    iv = randomBytes(12);
  const key = wrappingKey(secret, info);
  try {
    return {
      credential,
      box: b64url(
        Buffer.concat([
          iv,
          encrypt(key, iv, info, Buffer.from(c.ownerRoot, "base64")),
        ]),
      ),
    };
  } finally {
    key.fill(0);
  }
}
export function unlockRoot(c, record, secret) {
  if (!validWrap(record)) throw Error("Invalid recovery record.");
  const info = context(c, record.credential),
    box = fromB64url(record.box);
  const key = wrappingKey(secret, info);
  try {
    return recoveryKey(
      decrypt(key, box.subarray(0, 12), info, box.subarray(12)).toString(
        "base64",
      ),
    );
  } catch {
    throw Error(
      "This passkey doesn’t unlock the current vault. Use your latest recovery kit.",
    );
  } finally {
    key.fill(0);
  }
}
