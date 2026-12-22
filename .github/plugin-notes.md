**A renamed note no longer gets stuck in “Review files”.** If you created a note and renamed it straight away, both names could stay on that list, and the old one stayed behind on your other devices. The rename now finishes by itself, also where it was already stuck.

**Live typing is back.** When the same note is open for editing on two devices, each character appears on the other as you type it. You can both type at once, even in the same line. Characters travel end-to-end encrypted and the server does not store them. Files still sync as before when typing pauses. Needs the server from beta 24. With an older server, edits arrive when the note is saved.

**Phones reconnect at once.** After Obsidian had been in the background, a phone could keep a dead connection. Changes from other devices then never appeared, and its own edits took half a minute to leave. Cobalt now reconnects as soon as you come back, and after a computer wakes from sleep.

**The sync indicator is back on phones,** at the top right of a note. Tap it to see the status.

**Frees up space.** Versions before beta 15 left their old edit history in the plugin folder. Once a device is fully up to date, that folder is deleted. Your notes aren’t touched. It stays if it still holds an edit that was never sent.

**Edited on two devices?** Edits to different parts of a note now combine by themselves. If both devices changed the same words, the version that synced first keeps the name and the other is saved beside it as **Note (conflict 1a2b3c4d)**. Combining needs the matching server. With an older server you get the extra note as before.

An edited note also survives a deletion made on another device. Files deleted outside Obsidian’s single-file prompt still wait for review.

**Existing snapshot devices** keep their vault, pairing, recovery kit and server address. Snapshot servers from beta 18 onward are compatible. Let BRAT update Cobalt and reopen the vault normally. For the best results, update every device.

**Less to download.** Each sync now transfers only the list of files that changed, instead of the whole vault’s file list. Renaming a folder sends its notes together.

**Server operators** can update separately, before or after the plugin. Combining edits and the smaller downloads need the server from beta 21 or later. No data is converted. Keep the existing data mount and a separate verified backup. Leave first setup disabled on existing servers.

[Snapshot setup and recovery](https://github.com/cobalt-sync/cobalt-sync/blob/0.1.1-beta.25/docs/SNAPSHOT-ACCESS.md)
