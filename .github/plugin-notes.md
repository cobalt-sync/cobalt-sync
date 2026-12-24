**Your existing notes now sync from the start.** Connecting a vault that already had notes used to leave them waiting under “Review files”. Now they are uploaded and combined with what is on the server.

**Deleting a folder works.** All its files are removed on your other devices too. Files deleted outside Obsidian now offer two buttons in Settings: **Put back** and **Delete everywhere**.

**First download on a phone.** Files appear right away and memory use stays low, however large the vault. If the app closes or the connection drops, it continues where it stopped.

**One file no longer blocks the rest.** Large files get the time they need on slow connections. A file that is too large, unreadable or not supported is skipped, and Settings now shows which files are not synced and why.

**Notes with Windows line endings** can be changed on another device while they are open here.

**Disconnect and reconnect.** Settings has a new **Disconnect** button, for example for a new server address. A device that was removed says so. Pausing works without restarting Obsidian.

**Security.** Guessing authenticator codes during recovery is slowed down much more, and connections from unknown devices can no longer use up the server’s memory. Both need the new server. If you lose every sign-in method, you can now [clear them on the server](https://github.com/cobalt-sync/cobalt-sync/blob/0.1.1-beta.29/RECOVERY.md#lost-every-sign-in-method).

**Server.** The dashboard shows the last backup, and a failed backup is tried again. Plugin and server can be updated in either order.

Beta 29 works with existing vaults, devices and recovery kits. Update every device and the server before you ever [restore a backup](https://github.com/cobalt-sync/cobalt-sync/blob/0.1.1-beta.29/RECOVERY.md#restore-the-server-from-a-backup).

**Updating from a version before beta 26?** The server from beta 26 permanently deletes replaced file versions when it first starts. Let every device finish syncing and make a backup first.

[Self-hosting](https://github.com/cobalt-sync/cobalt-sync/blob/0.1.1-beta.29/SELF-HOSTING.md) · [Recovery](https://github.com/cobalt-sync/cobalt-sync/blob/0.1.1-beta.29/RECOVERY.md) · [Security](https://github.com/cobalt-sync/cobalt-sync/blob/0.1.1-beta.29/SECURITY-DESIGN.md)
