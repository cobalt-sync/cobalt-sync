// The replay engine used before beta 15 left its edit history in the plugin
// folder, often larger than the vault. Snapshot sync never reads it. Keep the
// folder if it still holds an edit that was never sent.
export async function removeOldArchive(adapter, home) {
  if (!home?.endsWith("/plugins/cobalt-sync")) return false;
  const dir = home + "/state";
  if (!(await adapter.exists(dir))) return false;
  const { folders } = await adapter.list(dir);
  for (const unsent of [dir + "/outbox", dir + "/drafts"]) {
    if (!folders.includes(unsent)) continue;
    const { files, folders: nested } = await adapter.list(unsent);
    if (files.length || nested.length) return false;
  }
  await adapter.rmdir(dir, true);
  return true;
}
