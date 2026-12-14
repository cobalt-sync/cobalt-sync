import { readFileSync, realpathSync } from "node:fs";

// SQLite's WAL mode needs working file locks and shared memory, which network
// filesystems do not reliably provide. A database there can corrupt silently,
// so refuse to start. Encrypted file pieces have no such requirement.
const network = new Set([
  "nfs",
  "nfs4",
  "cifs",
  "smb3",
  "smbfs",
  "ceph",
  "glusterfs",
  "9p",
  "afs",
  "davfs",
  "fuse.sshfs",
  "fuse.rclone",
  "fuse.s3fs",
]);
// Union filesystems work for SQLite in practice but add a FUSE layer.
// Unraid's /mnt/user is fuse.shfs; /mnt/cache or a pool path is better.
const union = new Set(["fuse.shfs", "fuse.mergerfs", "fuse.unionfs"]);

// mountinfo(5): "id parent dev root mountpoint options [optional...] - type source super"
export function parseMounts(text) {
  const mounts = [];
  for (const line of text.split("\n")) {
    const dash = line.indexOf(" - ");
    if (dash < 0) continue;
    const left = line.slice(0, dash).split(" ");
    const right = line.slice(dash + 3).split(" ");
    const unescape = (s) =>
      s.replace(/\\([0-7]{3})/g, (_, o) => String.fromCharCode(parseInt(o, 8)));
    mounts.push({ point: unescape(left[4]), type: right[0] });
  }
  return mounts;
}
export function mountOf(path, mounts) {
  let best;
  for (const m of mounts) {
    const inside =
      path === m.point ||
      m.point === "/" ||
      path.startsWith(m.point.endsWith("/") ? m.point : m.point + "/");
    if (inside && (!best || m.point.length >= best.point.length)) best = m;
  }
  return best;
}
/** @returns {{ level: "ok" | "warn" | "refuse", type?: string, reason?: string }} */
export function classify(type) {
  if (network.has(type))
    return {
      level: "refuse",
      type,
      reason: `The database folder is on a network filesystem (${type}). SQLite can corrupt there. Map it to a local disk, such as /mnt/cache/appdata/cobalt-sync on Unraid.`,
    };
  if (union.has(type))
    return {
      level: "warn",
      type,
      reason: `The database folder is on a union filesystem (${type}). Prefer a direct disk or pool path, such as /mnt/cache/appdata/cobalt-sync on Unraid.`,
    };
  return { level: "ok", type };
}
// Linux only. Elsewhere (macOS dev machines) there is no mountinfo to read.
export function checkDatabaseDir(dir, mountinfo = "/proc/self/mountinfo") {
  let text;
  try {
    text = readFileSync(mountinfo, "utf8");
  } catch {
    return { level: "ok" };
  }
  const mount = mountOf(realpathSync(dir), parseMounts(text));
  return mount ? classify(mount.type) : { level: "ok" };
}
