# File sync and recovery

> **Using snapshot sync?** Follow [Snapshot setup, security and recovery](docs/SNAPSHOT-ACCESS.md). The instructions below describe the earlier server.

[Setup](SELF-HOSTING.md) · [File history](docs/screenshots/desktop-history.png) · [Security boundaries](SECURITY-DESIGN.md)

**Keep a separate backup.** To restore access on a new device, open **Settings → Cobalt Sync → Use recovery kit** and choose the newest kit. A kit restores access to data on the server. It contains no notes. [Replace the kit after every device removal](SELF-HOSTING.md#5-remove-a-device).

## First sync

Use an empty vault to download your files, or connect an existing one. When you add a device, Cobalt checks its files before syncing. Matching files, downloads and verified updates need no confirmation. Cobalt asks before uploading local-only files or resolving conflicts. Choose **Later** to pause. Return to **Settings → Cobalt Sync → Review files** when you’re ready.

- Matching files stay in place. Files found on just one side are copied to the other. Everyone sharing the vault can read what you upload.
- If a local file matches a verified older version, Cobalt updates it and follows recorded renames.
- If the copies differ and Cobalt can’t establish which came first, **Keep both** saves your local copy under a new name. **Replace with synced copy** discards those local edits. They may never have been saved in history.
- If a file was deleted elsewhere, choose whether to sync it again or delete the local copy. An empty folder on a new device never deletes files on other devices.

If prompted, check the totals and choose **Start syncing**. Saved notes can stay open. If you’re still editing a note that needs to change, let Obsidian save it and choose **Check again**. After setup, Cobalt remembers which version each device last saw so it can merge offline edits.

## History beside the editor

Click the **clock** in the current file's header or run **Cobalt Sync → Show history for current file**. The [right-sidebar tab](docs/screenshots/desktop-history.png) follows the active file. It tracks the same file ID across folder moves and renames. You can also use **Show file history** from the file menu.

- Expand an entry to compare **Changes** or read the saved **Version**. Author initials and timestamps distinguish short editing sessions. Consecutive typing by the same author is grouped when edits are less than a minute apart. The underlying encrypted revisions stay separate.
- **Save a copy** gives the selected bytes a new name in the current folder. This is a new synced file visible to the other provisioned members. The open file is left alone.
- Text previews display plain, unexecuted source. The sidebar limits text previews to small files and shows supported raster images up to 8 MiB. Other files show their name and size with the option to save a copy. Large differences can fall back to a single preview.
- To keep the preview stable while a collaborator types, the timeline waits until you close the expanded item before refreshing. New edits continue to sync while you read. Switch files to follow another note. Use the archive button in the sidebar to open vault-wide recovery for deleted files.

## What to expect

Open **Settings → Cobalt Sync → File history → Review** or run **Cobalt Sync → Review files and recover versions**. Search by folder or filename. The most recent changes appear first in the order this device recorded them. The author and date come from provisioned device identities and their clocks. They do not determine who wins a conflict.

| Situation | What happens | What to do |
| --- | --- | --- |
| A collaborator edits a file you renamed | The file keeps its identity through the move. The saved edit follows it. | A move can wait for the old tab to close. Ordinary edits appear directly in the open editor. |
| Two people edit one Markdown note offline | Cobalt Sync merges edits automatically on both devices. | Keep writing. Earlier versions can be copied from history. |
| Two people replace the exact same text | For qualifying simultaneous replacements Cobalt Sync uses a stable order and keeps the other original. More complex interleavings can keep both pieces of text. | Read the result as you would any collaborative edit. No version picker is required. |
| Two people replace a PDF, image or opaque document | A deterministic revision becomes current. Other originals remain in the encrypted archive. | Use **Save copy** if you want another version in the vault. |
| Two people rename one file | All devices settle on the same name. Both moves are in history. | A later rename from the synced path supersedes both. |
| After setup, two people independently create different files with the same path | One keeps the path. The other normally gets an ID suffix. | Inspect the two files and check links before renaming. |
| You delete one file through Obsidian | Cobalt syncs the deletion after Obsidian confirms it. A concurrent edit on another device survives. | Restore a deleted file from **File history**. If a copy is open on another device, close the note to let sync finish. |
| A file disappears without confirmation, during a scan or in a group | Cobalt leaves the other devices alone. | In **File history**, choose **Restore here** or **Delete everywhere** and confirm. |
| A deletion races an unseen edit | Deletion removes only the content revisions visible to the person confirming. A concurrent edit survives. | Check the surviving version. Earlier bytes remain available in history. |
| You need an earlier file | Restoring makes a new file from the chosen revision. | Click **Restore** or **Save copy**. Occupied paths receive a numbered fallback. |
| An editor cannot safely accept a change, the path is unsafe or a file exceeds the limit | The client can hold that file while processing other paths. | Close the tab, check the type, size and local access, then run **Cobalt Sync → Rescan vault**. |
| The server reports a shorter history or replays a different signed sequence | A returning device stops its connection when it detects a mismatch. | Preserve the device and server data. Verify the correct server and backup. Never clear the local history just to remove the warning. |

## An edit from each device

In the [desktop test](test/desktop.mjs), Maya changes “Ferry at nine” to “Ferry at ten” while Leo edits “Lunch at noon” to “Lunch at one” offline. Both devices display [the combined itinerary](evidence/merged-note.png) on reconnect. Leo can keep typing, and Maya sees the new text and selection. A third test profile rebuilds the same file from the encrypted feed.

- Each eligible Markdown file has one immutable ID, independent of its path. The [editor binding](plugin/notebooks.ts) passes real CodeMirror insertions and deletions to a Yjs document. The client signs and encrypts updates, then archives the original revisions. [Yjs updates](https://docs.yjs.dev/api/document-updates) tolerate repeats and reordering. The surrounding file archive still requires parents before children. Concurrent branches may arrive in either order.
- An external writer supplies a saved file. The [importer](shared/notes.mjs) compares it against the exact bytes last recorded on that device. It converts the differing spans to Yjs edits against that document state. A bounded word diff can fall back to replacing the whole text. A disk save matching an editor's expected output is acknowledged instead of being published twice.
- Direct competitors with the same parents and identical replacement boundaries use the lower immutable revision ID. This applies to imported replacements and multi-character atomic editor replacements. The losing inserted characters are removed from the combined document by identity. Identical imported insertions at the same position also collapse. Distinct insertions and ordinary live keystrokes use Yjs ordering. Neither computer's clock decides. A single update can contain other edits, which still apply.
- A deterministic answer can be wrong in meaning. If two people change “noon” to “one” and “two”, the engine has no knowledge of the correct meeting time. Complex overlaps can produce awkward text or invalid Markdown or YAML. The history panel offers copies of the original revisions. It does not require a decision before writing can continue.
- For external saves against the same parents, the importer recognizes some complete, single-line properties added to an existing flat frontmatter block. It resolves competing additions of the same key or fills of a blank value to one choice, while preserving separate fields. The rule covers simple unquoted keys. It does not provide a general YAML merge. Editing live, changing nested lists, rewriting the entire header and running arbitrary formatters can still require proofreading. All participants should run the same version.
- The text path starts with valid UTF-8 Markdown up to 256 KiB, consistent LF or CRLF endings, no byte-order mark or NUL, and no recognized Excalidraw, Kanban frontmatter or compressed-data markers. A later external save outside that set can switch the file to whole-file history. A rename that changes the extension keeps the combined bytes of earlier Markdown edits.

## What can travel

- [Supported paths](shared/files.mjs) include Markdown, Canvas, Bases, plain text, CSV, JSON, PNG, JPG, JPEG, GIF, WebP, AVIF, PDF, MP3, M4A, OGG, WAV, WebM, MP4 and MOV. The maximum is **64 MiB per file**. Hidden paths including the Obsidian configuration directory, executable extensions, SVG and nonportable paths are excluded or held. Keep symbolic links and hard links out of the vault. Obsidian’s adapter cannot reliably detect them. A synced status covers the supported set only.
- Use NFC names, at most 24 path components, 180 UTF-8 bytes per component and 400 UTF-16 code units for the relative path. Local filesystem limits still apply. Empty folders have no independent identity and old empty folders may remain. Moves reported by Obsidian update the known descendants. A move made with the app closed can appear as a new file and a missing old path.
- File contents written by other plugins can travel. Their code, local caches, private databases, credentials in hidden settings and rendering capabilities stay local. A normal supported file can contain sensitive content, including JSON. Every vault member can read it. Only share with trusted peers. No remote content sandbox is provided.
- Startup scanning and the rescan command inspect the filesystem. During use the client listens for Obsidian vault events. If Obsidian misses an external write, rescan to pick it up. The client checks the current bytes again before replacing a known version. Programmatic changes to open non-Markdown editors and races with other processes still need broader testing.

## Storage and safety

1. The [file synchronizer](shared/vault.mjs) remembers which file ID, path revision and content revision each local path represented. A local edit descends from the version actually present on this device. A new edit or confirmed deletion references the versions actually observed. A concurrent unseen edit stays live.
2. The [history layer](shared/history.mjs) groups up to 96 operations in a signed encrypted message. Files up to 8 KiB can go inline. Larger files use 768 KiB pieces followed by an encrypted manifest of ordered frame IDs, byte length and SHA-256 digest. The client authenticates the frames and checks assembled bytes before installing a file. Incomplete transfers leave the prior visible file alone.
3. The [channel](plugin/channel.ts) persists outgoing ciphertext in order. It removes entries after receiving them back through the authenticated feed. The server stores signed ciphertext. The plugin saves encrypted history, unsent changes and checkpoints under `.obsidian/plugins/cobalt-sync/state`. Wait for sync to finish before uninstalling. Removing that folder can discard unsent edits. Keep it out of other sync services.
4. Desktop and mobile use the same Obsidian adapter. Cobalt checks the existing file before replacement and uses Obsidian’s trash for indexed files. Concurrent external writes can still race. If local state storage fails, sync stops. Back up the vault and its plugin data, check available space and reopen Obsidian.
5. The [feed checkpoint](shared/feed.mjs) records the last completed pull length and a hash of the ordered signatures. It can detect a shorter feed or a changed frame at the recorded boundary. A returning client resumes one frame before that boundary and compares the hash there. It no longer downloads earlier frames, so it does not detect a server that rewrites frames this device already holds. This provides limited continuity checking. A new profile has no independent anchor, a local rollback can remove the checkpoint and a malicious server can withhold updates.

## Evidence and remaining work

The [engine tests](test/vault.test.mjs) use temporary directories and authenticated in-process delivery. They compare a 2,048-note tree across three replicas after restart, offline edits and fresh recovery. A separate test sends 180 editor transactions over 20 rounds, duplicating messages, reordering concurrent branches, and restarting clients. It verifies every test token exactly once and checks for extra messages. The tests also exercise missing mounts, Unicode, unsafe links, competing changes, interrupted imports and corrupted ciphertext. The [desktop suite](test/desktop.mjs) uses a smaller corpus with three real Obsidian profiles, a PDF over 5 MiB, a second plugin's image, a queued multipart transfer across shutdown, a server restart, deletion review, live and saved-file merging and fresh-device recovery. The recovery profile starts with test keys and the live note seed. No existing personal vault or real account is required.

## Preview limits

**64 MiB per file.** Update all devices before importing files over 8 MiB. Older previews can pause when they receive a larger file. Obsidian reads and writes whole files, so a single large file still needs room in memory.

**Settings → Cobalt Sync → Sync details** shows tracked files, their last recorded sizes, queued changes, and the storage used by this device’s sync data. One attachment can take several transfers. Counts reflect what this device knows. If a new file can’t be read here, other devices won’t know it exists yet.

- When a file is still copying, Cobalt retries automatically. Choose **Rescan files** to check again immediately.
- A file over the limit stays local. Keep the original and make a smaller copy if you want to sync it. Other supported files continue syncing in a connected vault. During first sync, resolve unreadable files before approving a merge.
- If an editor is holding a change, close the note on this device. Use **File history** to review missing files or restore an earlier version.

**Local storage.** Cobalt keeps encrypted attachment chunks on disk and loads them when needed. The archive can grow beyond 64 MiB. History and pending uploads take extra disk space, and deleting a file keeps its earlier versions.

**Memory.** The preview limits the serialized records kept in memory to 64 MiB. These include note edits, small inline files, version records and checkpoints read this session. History covered by the local index stays on disk until a note or version needs it, and leaves memory again once more than 16 MiB of it has been read. That budget does not measure total app memory. If sync pauses at this limit, back up each device separately, including unsynced edits. Keep the recovery kit and original vault. Never delete the plugin state to free space.
