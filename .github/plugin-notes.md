**Restoring a server backup no longer undoes newer notes.** Before this version, a device could replace newer notes with the older ones from a restored backup, remove notes created since then, or stop syncing. Now a device that is ahead of the backup puts its newer notes back. If a note was changed on both sides, both texts are kept. Update every device and the server before you restore a backup, and follow the [recovery guide](https://github.com/cobalt-sync/cobalt-sync/blob/0.1.1-beta.28/RECOVERY.md).

**No more extra copy of every note.** Beta 26 kept a small copy of each note on every device. Now a device only keeps the last synced text of a note while it has edits that haven’t synced yet, and removes it afterwards. The copies from beta 26 are cleared away by themselves.

Edits you type on two devices still combine, however long one was offline. If another app or plugin changes a note that also changed on another device, both versions are kept as two notes.

**Server storage no longer grows with every edit.** With the server from beta 26 or later, only your current files are stored there. Update every device for the best results.

**Live typing is back.** When the same note is open for editing on two devices, each character appears on the other as you type it. You can both type at once, even in the same line. Characters travel end-to-end encrypted and the server does not store them. Files still sync as before when typing pauses. Needs the server from beta 24. With an older server, edits arrive when the note is saved.

**Phones reconnect at once.** After Obsidian had been in the background, a phone could keep a dead connection. Changes from other devices then never appeared, and its own edits took half a minute to leave. Cobalt now reconnects as soon as you come back, and after a computer wakes from sleep.

**The sync indicator is back on phones,** at the top right of a note. Tap it to see the status.

**Frees up space.** Versions before beta 15 left their old edit history in the plugin folder. Once a device is fully up to date, that folder is deleted. Your notes aren’t touched. It stays if it still holds an edit that was never sent.

**Edited on two devices?** Edits to different parts of a note now combine by themselves. If both devices changed the same words, the version that synced first keeps the name and the other is saved beside it as **Note (conflict 1a2b3c4d)**.

An edited note also survives a deletion made on another device. Files deleted outside Obsidian’s single-file prompt still wait for review.

**Existing snapshot devices** keep their vault, pairing, recovery kit and server address. Snapshot servers from beta 18 onward are compatible. Let BRAT update Cobalt and reopen the vault normally. For the best results, update every device.

**Less to download.** Each sync now transfers only the list of files that changed, instead of the whole vault’s file list. Renaming a folder sends its notes together.

**Server operators** can update separately, before or after the plugin. Smaller downloads need the server from beta 21 or later. **The server from beta 26 permanently deletes replaced file versions when it first starts.** Before updating it, let every device finish syncing and make a verified backup. Going back to an older server afterwards makes its backup check fail, so restore that backup instead if you ever need to. Keep the existing data mount and a separate verified backup. Leave first setup disabled on existing servers.

[Snapshot setup and recovery](https://github.com/cobalt-sync/cobalt-sync/blob/0.1.1-beta.28/docs/SNAPSHOT-ACCESS.md)
