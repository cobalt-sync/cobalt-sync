import { isIP } from "node:net";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { serverAllowed } from "../shared/pairing.mjs";

// Every setting comes from the environment so Docker and Unraid templates can
// set it. Defaults suit a single container with one mounted /data folder.
export function config(env = process.env) {
  const number = (name, fallback, min, max) => {
    const raw = env[name];
    if (raw === undefined || raw === "") return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max)
      throw Error(`${name} must be an integer from ${min} to ${max}`);
    return n;
  };
  // Any secret can come from a file instead (Docker and Kubernetes secrets):
  // DATABASE_URL_FILE=/run/secrets/db keeps it out of `docker inspect`.
  const secret = (name) => {
    const file = env[name + "_FILE"];
    if (file) return readFileSync(file, "utf8").trim();
    return env[name] || undefined;
  };
  const data = env.DATA_DIR || "/data";
  // How devices reach this server, e.g. https://notes.example.com
  const publicUrl = env.PUBLIC_URL
    ? env.PUBLIC_URL.replace(/\/+$/, "")
    : undefined;
  if (publicUrl && !serverAllowed(publicUrl))
    throw Error(
      "PUBLIC_URL must be https://host (plain http only for a home network or Tailscale address)",
    );
  const ownerHash = secret("TAILSCALE_SETUP_OWNER_SHA256");
  const proxyIP = env.TAILSCALE_SETUP_PROXY_IP || "127.0.0.1";
  if (
    "TAILSCALE_SETUP_PROXY_IP" in env ||
    "TAILSCALE_SETUP_OWNER_SHA256_FILE" in env ||
    "TAILSCALE_SETUP_OWNER_SHA256" in env
  ) {
    if (
      !/^[a-f0-9]{64}$/.test(ownerHash) ||
      !isIP(proxyIP) ||
      env.TRUST_PROXY !== "1" ||
      !publicUrl?.startsWith("https://") ||
      new URL(publicUrl).origin !== publicUrl
    )
      throw Error(
        "Tailscale setup requires a SHA-256 owner pin, a valid proxy IP, TRUST_PROXY=1 and an HTTPS PUBLIC_URL",
      );
  }
  const databaseUrl = secret("DATABASE_URL");
  if (databaseUrl && !/^postgres(ql)?:\/\//.test(databaseUrl))
    throw Error("DATABASE_URL must start with postgres://");
  const blobUrl = env.BLOB_URL || undefined;
  if (blobUrl && !blobUrl.startsWith("s3://"))
    throw Error("BLOB_URL must start with s3://");
  const owner = env.COBALT_REHEARSAL_OWNER;
  const token = env.COBALT_TRANSITION_RECEIPT;
  if (token && (!owner || !/^[a-f0-9]{48}$/.test(token)))
    throw Error("A transition requires an owner and a rehearsal receipt");
  if (
    owner &&
    (!/^[a-f0-9]{48}$/.test(owner) ||
      databaseUrl ||
      blobUrl ||
      env.ROSTER ||
      (env.BLOB_DIR && resolve(env.BLOB_DIR) !== resolve(data, "blobs")) ||
      !publicUrl?.startsWith("https://"))
  )
    throw Error(
      "Rehearsal requires an owner device ID, HTTPS, built-in SQLite and default local file storage",
    );
  const s3 = blobUrl && {
    endpoint: env.S3_ENDPOINT || undefined,
    region: env.S3_REGION || "us-east-1",
    accessKeyId: secret("S3_ACCESS_KEY_ID"),
    secretAccessKey: secret("S3_SECRET_ACCESS_KEY"),
  };
  if (s3 && (!s3.accessKeyId || !s3.secretAccessKey))
    throw Error("BLOB_URL needs S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY");
  return {
    ...(token
      ? { transition: { owner, token } }
      : owner
        ? { rehearsal: { dir: data, owner } }
        : {}),
    databaseUrl,
    blobUrl,
    s3,
    data,
    blobs: env.BLOB_DIR || join(data, "blobs"),
    backups: env.BACKUP_DIR || join(data, "backups"),
    backupHours: number("BACKUP_HOURS", 24, 0, 24 * 30),
    backupKeep: number("BACKUP_KEEP", 7, 0, 365),
    // Fixed lab roster. Without it, devices join with setup and invite links.
    roster: env.ROSTER || undefined,
    publicUrl,
    // Print the one-time setup link in the log while the server is empty.
    tailscaleSetup: ownerHash ? { ownerHash, proxyIP } : undefined,
    setupLog: !ownerHash && env.SETUP_LOG !== "0",
    // Behind NGINX, Caddy or Traefik: take the client address from
    // X-Forwarded-For so rate limits apply per visitor, not to the proxy.
    trustProxy: env.TRUST_PROXY === "1",
    port: number("PORT", 8787, 1, 65535),
    host: env.HOST || (env.CONTAINER === "1" ? "0.0.0.0" : "127.0.0.1"),
    // Escape hatch for people who accept the risk. Logged loudly.
    allowNetworkDatabase: env.ALLOW_NETWORK_DATABASE === "1",
  };
}
export const loadRoster = (path) => JSON.parse(readFileSync(path, "utf8"));

/** For logs: never print passwords or keys. */
export function describe(settings) {
  const redact = (url) => {
    const u = new URL(url);
    if (u.password) u.password = "***";
    u.search = "";
    return u.toString();
  };
  return {
    database: settings.databaseUrl
      ? "PostgreSQL " + redact(settings.databaseUrl)
      : "built-in SQLite in " + settings.data,
    blobs: settings.blobUrl
      ? "S3 " +
        settings.blobUrl +
        (settings.s3.endpoint ? " at " + settings.s3.endpoint : "")
      : "built-in files in " + settings.blobs,
  };
}
