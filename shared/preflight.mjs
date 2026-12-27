// Another sync service on the same vault would fight over its files.
const providers = new Map([
  ["obsidian-livesync", "Self-hosted LiveSync"],
  ["remotely-save", "Remotely Save"],
  ["litesync", "LiteSync"],
  ["obsisync", "Sealed Sync"],
]);
/** @returns {string} why sync must not start here, empty when it may */
export function preflight(community, root) {
  if (
    !Array.isArray(community) ||
    !community.every((id) => typeof id === "string")
  )
    return "Could not verify enabled plugins";
  const other = community.find((id) => providers.has(id));
  if (other) return providers.get(other) + " is enabled here";
  if (
    /(^|[\\/])(Dropbox|OneDrive(?: - [^\\/]+)?|iCloudDrive|iCloud Drive|Google Drive|Mobile Documents)([\\/]|$)/i.test(
      root,
    )
  )
    return "This folder may be mirrored by a cloud drive";
  return "";
}
