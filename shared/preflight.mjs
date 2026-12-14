// Pure decision table. "Enabled" and "connected" are intentionally separate facts.
const providers = new Map([
  ["obsidian-livesync", "Self-hosted LiveSync"],
  ["remotely-save", "Remotely Save"],
  ["litesync", "LiteSync"],
  ["obsisync", "Sealed Sync"],
]);
export function preflight({
  community,
  root,
  coreEnabled,
  connected = false,
  isolated = false,
}) {
  if (connected)
    return { action: "separate", reason: "Obsidian Sync is connected here" };
  if (
    !Array.isArray(community) ||
    !community.every((id) => typeof id === "string")
  )
    return { action: "check", reason: "Could not verify enabled plugins" };
  const other = community.find((id) => providers.has(id));
  if (other)
    return {
      action: "check",
      reason: providers.get(other) + " is enabled here",
    };
  if (
    /(^|[\\/])(Dropbox|OneDrive(?: - [^\\/]+)?|iCloudDrive|iCloud Drive|Google Drive|Mobile Documents)([\\/]|$)/i.test(
      root,
    )
  )
    return {
      action: "check",
      reason: "This folder may be mirrored by a cloud drive",
    };
  if (!isolated && coreEnabled !== false)
    return { action: "check", reason: "Check the remote vault connection" };
  return { action: "ready", reason: "" };
}
