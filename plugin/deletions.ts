import type { FileManager, TAbstractFile } from "obsidian";
import type { Version } from "../shared/history.mjs";

// Vault's delete event also fires for external changes and remote sync.
// Only Obsidian's own single-file deletion prompt supplies a decision.
export function watchDeletions(
  manager: Pick<FileManager, "promptForDeletion">,
  snapshot: (file: TAbstractFile) => Version | undefined,
  confirmed: (row: Version) => void,
) {
  const original = manager.promptForDeletion;
  const own = Object.hasOwn(manager, "promptForDeletion");
  let active = true;
  const prompt: typeof original = async function (this: FileManager, file) {
    const row = active ? snapshot(file) : undefined;
    const removed = await original.call(this, file);
    if (active && removed === true && row && file.path === row.path)
      confirmed(row);
    return removed;
  };
  manager.promptForDeletion = prompt;
  return () => {
    active = false;
    // Leave wrappers installed by other plugins alone.
    if (manager.promptForDeletion !== prompt) return;
    if (own) manager.promptForDeletion = original;
    else Reflect.deleteProperty(manager, "promptForDeletion");
  };
}
