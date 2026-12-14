# Cobalt Sync · Self-hosted sync and collaboration for Obsidian

**Design decisions and proposed features**

The product should feel like writing in a normal local vault. The person who runs the server installs one application. Everybody else accepts an invitation or pairs a device, sees a small sign that their changes are safe, and gets back to writing. A failed network request should never become a decision about which copy of a vault to destroy.

[Run the desktop lab](DEVELOPMENT.md) · [Interactive walkthrough](walkthrough.html) · [Invitations and plugin compatibility](ONBOARDING.md) · [Live image capture](evidence/image-embed.png) · [Settings capture](evidence/settings.png) · [Security design](SECURITY-DESIGN.md) · [Operations and release](RELEASE.md)

## What exists today

The TypeScript community plugin runs in isolated Obsidian desktop profiles. Two people can edit ordinary Markdown notes together, see each other’s cursors and selections, and pause independently. A local Node/SQLite server stores encrypted changes. Other supported files throughout the test vault sync on save, with nested moves, chunked attachments, searchable history and recovery onto a third provisioned profile. The fixture creates the identities and keys on the test machine. [Current capabilities and tests](DEVELOPMENT.md) and [the recovery guide](RECOVERY.md) distinguish the working build from the production plan that follows.

**Keep real notes out of this build.** The current boundary is deliberately narrow. The [live Markdown path](RECOVERY.md) has size and format limits. Hidden configuration, unsupported files and untrusted paths stay out of sync. A production client must first pass the gates in this plan.

## 1. Design decisions

- Obsidian offers [no on-premises version of Sync](https://obsidian.md/help/Teams/Syncing%2Bfor%2Bteams). Its [public plugin API](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts) gives us editor extensions, commands, settings, views and a desktop status area. Use those surfaces and our own service. The small avatar rail in this build also touches the view header DOM. Isolate that integration, test it per release, and fall back to a native view action if it changes. Never patch login or core Sync.
- [LiveSync’s active-file warning code](https://github.com/vrtmrz/obsidian-livesync/blob/48249603a6c0477141c8f905d17bb15d7b013bb1/src/modules/features/ModuleLog.ts#L333-L384) checks filename portability, case collisions, ignored items and size limits. A warning can mean a file was excluded or another platform might reject it. Show exclusions during setup and distinguish them from unsent edits.
- [LiteSync's Markdown reconciliation](https://github.com/KJoner/litesync/blob/a82ca5e7f277ee9649c89037a0aa1bd83744c6b4/src/sync/auto-merge.ts) uses a known ancestor, compares revisions, retries races and rechecks local edits. Its [server rename implementation](https://github.com/KJoner/litesync-server/blob/938e43635abdfe5092eb924a8b6349c3cea9ec0a/internal/sync/rename.go) separates identity and metadata from content. Adopt these ideas for changes originating outside the editor. A frontend reskin alone would leave us building a second system for keystroke collaboration.
- [Sealed Sync](https://github.com/Vedant817/obsisync/blob/56c298cef124e37cee7c551d7b5dac4c98c261e6/packages/plugin/src/live-editing.ts) demonstrates that an Obsidian editor can host collaborative text. Its [live room identity derives from the path](https://github.com/Vedant817/obsisync/blob/56c298cef124e37cee7c551d7b5dac4c98c261e6/packages/live-core/src/cipher.ts). Use random persistent IDs so moving a note leaves collaborators and history attached. These comparisons are based on source code. They do not measure performance or establish security.
- The working server uses Node 24 in Docker. Sharing the frame parser with the desktop harness reduced integration work. Keep it until benchmarks justify porting to Go. Use the simple SQLite deployment for one host. Large encrypted objects should move out of the event rows before general use.

## 2. Setup and daily use

### Install once

1. From Unraid Apps choose **Install** or use Compose. Pick a data location. The setup page checks storage, a reachable HTTPS origin and a real WebSocket round trip. Offer a private Tailscale route and an existing reverse proxy recipe. The installer explains which URL the phone will use. A raw LAN IP usually needs extra certificate setup.
2. Claim the server once from the host using a short-lived secret. Create a passkey in the system browser and choose a display name. No SMTP, database credentials or manually copied API keys in the default flow. The first visitor can never claim an exposed installer just by getting there first.
3. Install the community plugin in a new local vault. Open the connection link, check the server name and approve sign-in. The plugin offers **Create a vault** and **Join a vault**. The new-vault screen proposes the current name and previews included content. Create keys on this device, save a recovery kit, and verify one recovery step before relying on the remote copy.
4. During import show one progress line, for example “2,481 of 2,506 files verified · 25 remaining”. Show **Ready on this device** only after remote receipt, verified replay and local checks. Imported notes remain editable. Recheck files that change during the import.

### Sign in somewhere else

The existing device chooses **Devices → Add device**. The new device opens the short-lived link or scans a QR, signs in with its passkey, and shows matching words on both screens. The existing device confirms the new one and grants keys. A phone with a camera can use the OS scanner, and a desktop can use a link plus manual confirmation. Expired requests get one **Try again** action. A lost device follows the recovery path in [Security design](SECURITY-DESIGN.md).

A fresh local vault downloads the encrypted manifest first. Prioritize the active note, recently edited notes and visible attachments. An existing non-empty directory always gets a read-only comparison first. The default creates a separate vault. An advanced import preserves unique local files and places ambiguous matches in Review. No automatic mirror, wipe or mass upload.

### Invite someone else

From **People → Invite**, choose a vault and role. The confirmation explicitly says “Can read all 382 notes and attachments in Coast notebook” plus the applicable history policy. Make a short-lived single-use invitation. Recipient creates an account with a passkey or signs in, then requests access. An authorized owner confirms the recipient's device identity before sending encrypted key material. A forwarded link alone cannot disclose notes.

Start with one security boundary per vault and owner, editor and viewer roles. Server administration and vault ownership are independent. A viewer can read, optionally show presence and export a local copy. Only editors and owners can publish content. Only owners can approve members, alter roles and rotate membership keys. Revoking access cannot erase old downloads. For sharing a single project use a separate shared vault until separate per-folder keys and move semantics are designed.

### Recover without technical choices

Ordinary concurrent editing requires zero decisions. Both people continue to type while their replicas converge. The [per-file history tab](evidence/file-history.png) follows the active file in the right sidebar. File history is for optional inspection and recovery. Show the combined result, device, time and individual changes. Save an earlier copy without replacing the current note. Reserve action prompts for a concrete risk such as an unverified deletion, an unreadable path or an invalid signature.

## 3. Interaction and visual design

Preserve the user's theme, typography, reading width, keybindings and note structure. Use Obsidian's settings rows, native menus and familiar line icons. Reserve the theme accent for the selected action, and collaborator colors for people. No permanent sync dashboard in the editor. The reference interaction is [Google Docs collaborator navigation](https://support.google.com/docs/answer/6239410?hl=en), including a keyboard path to a person's location.

| Surface | Default appearance | Action and edge cases |
| --- | --- | --- |
| Note header | Nothing when alone. Small overlapping avatars for up to three others, then +N. | Click to see people on **this note**, with name, role and Viewing, Typing, Selecting or Away. Group one person's devices. Click a person to scroll once without moving your selection. Optional Follow stops on local scroll, edit or Escape. |
| Editor | Two-pixel caret, soft translucent selection, small matching first-name flag. | A name appears when a person moves or types and fades after about 2.5 seconds. Hover, focus or jump reveals it. Handle duplicate names with initials. Clamp flags to the viewport, shift below the first line, stack collisions and collapse overlapping selections into a named list. |
| Highlighting | Local selection keeps its native appearance. Remote selection tracks both ends as text moves. | Selections are temporary, never persisted to Markdown. Persistent highlights and comments would be a separate feature. Respect folded sections and hidden Live Preview syntax. Show a gutter hint when the range is hidden. |
| Status | Small cloud. Show text for offline, queue length or an actionable problem. | Menu shows last verified contact, outstanding work, pause, history, review and settings. Separate “Saved here”, “On server” and device receipts. A healthy socket alone proves none of these. |
| Settings | Connected identity, vault, connection state, one pause button and cursor privacy. | People, Devices, Files and exclusions, History and recovery, then advanced diagnostics. Put maintenance under the server's operator UI. The everyday surface has no tuning controls. |
| Mobile | One presence button in a view action or sidebar and a bottom sheet. | Long press for identity, 44 px touch targets, a compact catch-up line on resume. Obsidian's desktop status bar is unavailable on mobile. Real-time delivery requires an active app. [Sync FAQ](https://obsidian.md/help/sync/faq) |
| Alerts | Brief interruptions are quiet. Persistent failures get one grouped item with a remedy. | Example “3 changes saved on this laptop. Retrying when online.” For a case collision, show both paths and **Rename safely**. For an unverified update, isolate the file and offer **Save a copy**. |

**Presence rules.** Publish a viewing state only for a visible open note. A blurred tab becomes idle after 30 seconds and a hidden window clears its live cursor. Reading view counts as viewing. Use expiring encrypted heartbeats, a session nonce and increasing counter. In production use receiver monotonic time for expiry. Never rely on synchronized device clocks. Drop presence before delaying text. Color and short labels identify people together. Provide independent controls for sharing location and showing others. Respect reduced motion, high contrast and screen readers. Announce a join, departure or review item once, never every keystroke.

**Acceptance review.** Capture light and dark themes, narrow desktop, phone, tablet, scaled text, long names, multiple panes, one remote user and five concurrent cursors. Record a keyboard-only path for inviting, jumping, pausing and resolving. Check quiet mode, hidden names and overlapping text. No layout shift on a remote keystroke. No audible notification for routine edits. The captures above are from the desktop lab and cover only a subset.

## 4. One editing history per note

**Data ownership.** The local vault stays ordinary files. An encrypted per-device journal outside the synced tree tracks identity, base state, local intentions, receipts and materialization. Every Markdown note has one Yjs document. Open editors bind to that document and closed files are projections of the same history. The server orders encrypted events for delivery and cannot merge the plaintext. Every installation starts from the same encoded document state. Initializing each peer from the same visible string independently would duplicate text.

| Object | Durable information and rules |
| --- | --- |
| Vault | Random ID, protocol version, signed membership epochs, encrypted metadata, retained checkpoints and monotonically increasing delivery sequence. |
| Item | Stable random ID, encrypted parent/name/type, independent metadata revision, document generation, content reference and optional delete record. Folders also have IDs. |
| Event | Random operation ID, signed sender, epoch, authenticated encrypted payload, causal parents and item revision where needed. Enforce uniqueness per vault. Distinguish delivery order from authorship. |
| Text | One body, binary updates, periodic encrypted Yjs snapshots and a separate human-readable restore history. Keep line endings and encoding information for round trips. |
| Attachment | Immutable encrypted chunks, authenticated ordered manifest, byte count, integrity digest inside encryption and predecessor revision. Upload once, resume missing chunks, commit manifest last. |
| Device | Pinned identity, local queue, verified contiguous receive cursor, independent projection cursor, last verified disk digest and pending review records. |
| Presence | Ephemeral, session-bound, encrypted, excluded from SQLite, backups, analytics and history. |

### Write, deliver, apply, recover

1. Convert CodeMirror transactions into minimal Yjs operations. Tag their origin. Keep undo scoped to local transactions using [selective undo](https://docs.yjs.dev/api/undo-manager). Preserve IME composition, selections and scroll. Defer remote projection during composition and apply rebased deltas on completion. Map positions using [relative positions](https://docs.yjs.dev/api/relative-positions). Use one binding per pane and one state per note.
2. Persist an encrypted operation in a serialized local journal before transmission. Group small writes off the UI thread, coalesce network updates over roughly 30–80 ms and keep a bounded outstanding window. Local persistence and server acknowledgement have separate indicators. In the lab, synchronous writes make the durability boundary easy to inspect. Replace them before measuring typing performance.
3. Authenticate the sender, check entitlement and epoch, validate frame limits and deduplicate by operation ID. Atomically commit ciphertext plus delivery sequence. Return the existing receipt for an identical retry and reject a different payload with the same ID. Notify other clients after commit. Use a single ordered writer per vault.
4. On receipt verify membership, signature, authenticated context and declared bounds before use. Persist the encrypted inbox and advance its contiguous cursor together. Project into the editor or file in a separate recoverable step. A bad event blocks its affected item and creates a durable exception. Never advance past unverifiable history silently. A missing sequence causes a gap request.
5. On wake, reconnect or missing heartbeats pull since the last verified cursor. Use a bounded HTTPS catch-up path if a proxy breaks WebSockets. Treat notifications as hints. Reconcile by hashes in the background and process queued work fairly. New text and small files take priority over bulk uploads. Recheck the server head after draining. Define “up to date” as no pending included work, blocked writes, unexplained gaps or outstanding projections against that verified head.
6. On client restart recover committed journal entries, verify checkpoints, compare disk with the last projection, then replay. An old offline replica can use a trusted encrypted checkpoint and subsequent deltas even when the server has pruned the original feed. An unknown vault identity or rollback freezes automatic writes and offers comparison. Preserve unsent work on logout, disconnect and upgrade.

[Yjs updates](https://docs.yjs.dev/api/document-updates) converge under duplicate and reordered delivery. Convergence can still produce awkward prose when two people replace the same phrase. Keep pre-merge versions, detect concurrent overlapping replacements using local change spans and common ancestry when available, and surface a quiet review item for ambiguous results. Do not promise that a CRDT understands meaning.

### Merge policy

| Situation | Decision |
| --- | --- |
| Live or offline edits from enrolled replicas | Apply Yjs updates once by identity. Deduplicate echoes. Editing a closed note from another client still uses the same document. |
| Markdown changed externally by a script or another editor | Diff against the last exact projection. Apply the change to a clone of that historical Yjs state and integrate the delta with current state. Equal replacement spans can converge deterministically. Preserve originals for optional recovery. A missing base requires a safe hold. |
| Frontmatter | Independent keys may merge when the original syntax, comments and data types can be preserved. Production should keep a deterministic valid value plus recoverable alternatives for concurrent writes to one key. The current text engine cannot guarantee YAML validity. Never normalize an entire YAML block on ordinary sync. |
| Canvas, Bases, PDF, image, audio or other binary | Compare the base revision. Clean successor advances the head. Divergent replacements preserve both versions. No raw line merge of structured files. Defer object-aware Canvas reconciliation to a separate test suite. |
| Rename plus edit | Apply content by stable item ID and the path change by metadata version. A folder move updates the parent link. Reject cycles. Reconcile concurrent moves and case-only renames with a stable temporary name and a journal. |
| Two independent creations at the same path | Identical verified content may be linked after checking the mapping. Otherwise keep both IDs and give the second a deterministic suffix on every device. Explicitly handle Windows reserved filenames, case folding and Unicode normalization. |
| Delete plus edit | Delete creates a retained tombstone. Keep a concurrent unseen edit live and make earlier versions recoverable. A remote delete never silently removes an unsaved buffer. Repeat delivery is harmless. |
| Absent, unreadable, excluded or unmounted directory | Absence by itself has no delete authority. Require a verified prior identity and explicit reliable delete evidence. A changed filter, incomplete scan or lost permissions suspends that scope. |
| Settings, themes and plugin files | Start with all configuration off. Later allowlist harmless preferences per device. Keep workspaces, secrets, caches, executable plugins, custom CSS and machine paths local. Never remotely install executable code. |

**Disk safety.** Serialize by item, re-read the expected digest at commit, preserve the existing bytes, stage on the same filesystem, flush, commit, then verify. Apply [Vault.process](https://docs.obsidian.md/Plugins/Vault) where appropriate. Mobile adapters may lack atomic replacement. Use a recoverable two-phase journal plus read-back and reject launch on a platform until interrupted-write tests pass. Tag only exact writes as self-originated, never ignore all file events for a timer window. Validate decrypted paths, parent chains and symlinks at materialization. No direct writes to an open note behind CodeMirror.

**Compaction.** A trusted client periodically produces a signed encrypted snapshot and verifies it on an independent client before authorizing log pruning. Retain deletes, minimum required generations and recovery checkpoints. Avoid creating a fresh text document during ordinary compaction. A forced generation reset requires explicit migration of stale branches. Store restore points for meaningful edit sessions, renames, pre-merge states, deletes and milestones. A restore appends a new revision. Keep a configurable 30-day history by default, with separate disaster backups. Warn before retention is shortened.

## 5. Moving off LiveSync

1. Start with expendable synthetic vaults, then a separate copy only with the owner's consent. Back up each device independently before assuming that any copy is complete. Preserve the existing server and its history. Save unresolved variants.
2. Freeze the old writers for cutover. Confirm LiveSync, core Sync and other file mirroring are inactive for the new target. Never run both engines in the same directory. Work from a neutral staging copy with executable plugin files excluded.
3. Generate a read-only inventory per device of paths, lengths and client-computed hashes. Compare case and Unicode, ignored files, zero-byte anomalies, attachments and size limits. Union unique content. Put disagreements in Review. Never infer a delete from a missing file during migration.
4. Import one reconciled staging copy as the initial history. Decrypt the uploaded result in a fresh second vault and compare every included byte. Compare counts, file digests and sampled internal links. Persist a signed import report with redacted export.
5. Use the recovered copy for a trial. Keep the old vaults static and separately backed up. Rollback stops the new writers, exports any new work and reconciles into a separate copy before switching back. Preserve the old history outside the new system.

## 6. What proves it is ready

[Security gates](SECURITY-DESIGN.md) and [release gates](RELEASE.md) are part of this design. In particular the product needs to pass encrypted multi-vault recovery, dual-device onboarding, invalid path and interrupted-write tests before it touches a personal vault. Continue the lab with the next narrow milestone of a verified many-note import and fresh-device restore. The user should be able to inspect the differences and cancel without a single change to the source.
