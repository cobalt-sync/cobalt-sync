# Everyday use

There is nothing to press. Changes sync while Obsidian is open. Phones pause apps in the background, so a phone catches up when you open Obsidian.

The status is at the bottom right on computers, and at the top right of a note on phones.

## How it behaves

- **Live typing.** With the same note open on two devices, you see each character as it is typed.
- **Offline edits combine** if they touch different parts of a note. If two devices changed the same words, the version that synced first keeps the name and the other is saved beside it as **Note (conflict 1a2b3c4d)**. Copy what you need and delete the extra note. Canvases, drawings and attachments are never combined.
- **An edited file survives** a deletion made on another device. Files deleted by another device go to your vault’s trash folder.
- **Only current files are stored** on the server, so it does not grow with every edit. There is no version history.

## What syncs

Notes, canvases, bases, `.txt`, `.csv`, `.json`, images (PNG, JPEG, GIF, WebP, AVIF), PDF, audio (MP3, M4A, OGG, WAV) and video (MP4, MOV, WebM), up to 64 MB each.

Not synced:

- Obsidian’s own settings, themes and plugins.
- Other file types and larger files.
- Names that some systems do not allow, such as `What next?.md`.

These stay on their device. Settings shows how many there are, with names and reasons.

## Devices

**Add.** See [add your other devices](index.md#4-add-your-other-devices). A vault can have up to 100 added devices. Removed ones count. Every device you add can read and change the whole vault and add other devices, so add only your own.

**Remove.** Open the dashboard on another device, choose **Remove** and confirm. This needs a sign-in method. The removed device keeps its own copy of your notes. See [what removal does and does not do](security.md#removing-a-device).

**Disconnect.** **Settings → Cobalt Sync → Disconnect** stops syncing on this device and keeps its notes. Remove the old entry in the dashboard afterwards.

## Update the plugin

BRAT updates it. In BRAT’s settings you can check for updates at startup, or run **Check for updates** from the command palette. Plugin and server can be updated in either order, unless the release notes say otherwise.

## Problems

| You see                          | What to do                                                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Offline · trying again           | The server cannot be reached. Check the address in a browser, your VPN and the container.              |
| Sync paused                      | The message or the developer console says why. It keeps trying.                                        |
| Review files                     | Open Settings → Cobalt Sync. See [files that need a decision](recovery.md#files-that-need-a-decision). |
| This device was removed          | Choose **Disconnect**, then connect again.                                                             |
| This device’s keys are missing   | Choose **Disconnect**, then connect again. Your notes stay.                                            |
| Setup needs an empty data folder | The message names the file in the way.                                                                 |

Something else? [Report a bug](https://github.com/cobalt-sync/cobalt-sync/issues). Do not include notes, links or recovery keys.
