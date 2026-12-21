// Only discard completed, replaceable indexes inside this plugin. Never
// descend into the live journal, a writer record, or a previous archive.
export async function retireCaches(adapter, home) {
  if (!home || !home.endsWith("/plugins/cobalt-sync")) return;
  for (const dir of (await adapter.list(home)).folders) {
    const prefix = home + "/";
    if (!dir.startsWith(prefix)) continue;
    const name = dir.slice(prefix.length);
    const preview = name === "upgrade-preview";
    if (!preview && !/^migration-[a-f0-9]{48}$/.test(name)) continue;
    const { files, folders } = await adapter.list(dir);
    const head = dir + (preview ? "/inventory.json" : "/projection.json");
    if (
      !files.includes(head) ||
      files.some(
        (path) =>
          path !== head &&
          (preview ||
            ![dir + "/projection-0.json", dir + "/projection-1.json"].includes(
              path,
            )),
      )
    )
      continue;
    const index = dir + "/index";
    if (folders.length) {
      if (folders.length !== 1 || folders[0] !== index) continue;
      const pages = await adapter.list(index);
      if (
        pages.folders.length ||
        pages.files.some(
          (path) =>
            !path.startsWith(index + "/") ||
            !/^\d{12}\.json$/.test(path.slice(index.length + 1)),
        )
      )
        continue;
    }
    await adapter.trashLocal(dir);
  }
}
