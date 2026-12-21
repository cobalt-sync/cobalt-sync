# Testing merge safety

> For the snapshot release, see [setup and access](docs/SNAPSHOT-ACCESS.md) and [server operation](SELF-HOSTING.md). The following material includes the earlier engine and experimental tools.

For a two-computer drill, stress workloads and pass criteria, use the [reliability matrix](RELIABILITY.md).

Use **synthetic data only**. Run `npm ci` on a fresh checkout with Node 22.20 or later. The Node suites create temporary directories and dispose of them. Desktop tests require Obsidian and create isolated profiles under `.lab/` that contain test keys. Never upload those profiles, app logs, databases or crash images from a real vault.

The [beta compatibility test](test/beta-engine.mjs) builds the published beta 6 source from Git. Run the full suite from a complete checkout. For a shallow clone, first run `git fetch --unshallow`.

Check the [workflow runs](https://github.com/cobalt-sync/cobalt-sync/actions/workflows/conflicts.yml) for the commit under test. The screenshots in this repository illustrate selected local runs.

## First sync

Run `node --test test/first-sync.test.mjs` for mixed vaults, prior versions, renames, deleted paths, attachments, edits during review, interrupted writes and restart safety. These cases run in `npm test` on CI. They compare independent vaults after replay and check that another scan sends no extra changes.

Run `npm run e2e:setup` for a real Obsidian release build joining a populated vault at phone width. It checks that a pasted device link connects after approval without a second Join prompt, **Later** blocks uploads, and **Keep both** updates an open tab while preserving its original text in a separate file.

## Live typing

Run `node --test test/live-edits.test.mjs` for fixed deadlines, concurrent edits, interrupted writes and draft recovery. The first edit starts a 50 ms timer when another device is present in the note or 100 ms otherwise. Local typing is immediate. A 64 KiB patch, a note change or hiding the app can flush the batch early.

The traffic test measures serialized, signed change pushes during a rapid burst. It excludes presence, acknowledgments, downloads and transport overhead. Slower typing can still produce one frame per edit. The setup suite also checks two open Obsidian editors, including edits made on both sides of a disconnect.

## What a pass means

Three devices agreeing on corrupt text is a failure. Each fixture supplies an independent expected outcome. After reconnection the [replica harness](test/replicas.mjs) compares paths and SHA-256 hashes, reloads the encrypted archive and local checkpoint, redelivers the feed and rescans the vault. It rejects unexpected extra writes, missing files, held files and divergent disk state. The format and mixed-writer cases reconstruct each original from encrypted history and compare a multiset of hashes, including identical edits made by different people.

| Run | What to use it for |
| --- | --- |
| `npm run test:conflicts` | Targeted format, lifecycle and schedule tests while developing. |
| `npm test` | All of the above, the earlier sync and wire tests, 180 editor transactions and the 2,048-note vault. |
| `npm run build` | Type checking and the universal release bundle. |
| `npm run e2e` | Real isolated Obsidian processes and a loopback server. Includes a returning client encountering a replacement server. |
| `node --test test/guided.mjs` | Chromium with a virtual passkey and simulated Serve headers. Covers setup with and without passkeys, restart, QR replacement, first-device claim and dashboard sign-in. |
| `npm run e2e:setup` | First device, QR scanning with a simulated camera, photo fallback, dashboard requests, one-sided code entry, invites, passkeys, authenticator codes, removal from both interfaces, offline edits, recovery and a cold restart. |
| `npm run e2e:phone` | Two emulated mobile editors with duplicate delivery. |
| `npm run e2e:mobile` | Full plugin in mobile emulation with a desktop peer and a real server. |
| `npm run e2e:docker` | Same desktop collaboration with a temporary Compose volume across restarts. For Docker in Ubuntu under WSL, set `$env:COBALT_SYNC_WSL = 'Ubuntu'` first. Run the two desktop jobs sequentially because they update the same screenshot files. |

The [workflow](.github/workflows/conflicts.yml) runs the build and suite on Windows and Ubuntu on push and pull request in a GitHub repository with Actions enabled. Ubuntu also exercises the dashboard with Chromium and tests the Docker image and Unraid template. Scheduled runs add 128 cases per OS with a rotating first seed. A manual dispatch takes a seed and count. Desktop verification remains a separate local release check.

## Passkey recovery experiment

Run `npm run build:desktop-recovery` to build the private desktop plugin in `.lab/desktop-recovery/`. Install only `main.js`, `manifest.json` and `styles.css` in a test vault. See [recovery setup](SELF-HOSTING.md#4-add-a-device-or-invite-someone).

Run `node test/passkey-prf.mjs` with Playwright Chromium installed. It runs the desktop plugin’s loopback helper with virtual internal and USB authenticators. It covers enrollment, discovery with no credential list, a credential selected from a ticket, a changed epoch, a replacement key, cancellation and unsupported PRF. Run `npm run e2e:recovery` for the separate desktop experiment. The standard plugin excludes the local browser helper.

## Windows and storage

Install Obsidian for Windows. Set `OBSIDIAN_EXE` if the executable is outside its normal per-user location. Run `npx playwright install chromium --only-shell` for the setup browser. Each end-to-end command builds the plugin and launches isolated profiles. Run them one at a time. The setup test uses Chromium’s virtual WebAuthn authenticator. It copies a link from a simulated phone, disconnects the phone, pastes the link on desktop and checks that only the new device displays the code. It checks numeric keyboard hints, leading zeroes, pasted digits and incorrect entries. A separate person invitation still requires verification. Every owner approval requires fresh verification. The setup test checks that a dashboard link from a device cannot enroll the first method, then uses a one-time operator link. The suite checks that a signed-in dashboard cannot reveal a kit, switching away closes it, rotation displays only a reminder, and verified key replacement keeps both owners and history. It checks that a returning device can send a queued edit after removal, that the replacement kit restores old and new notes, and that a second removal survives a restart. The recovery test captures a synthetic text download in memory, checks file and typed-key flows, enrolls and verifies a recovery passkey in Settings, then unlocks through a dashboard link. It cancels before syncing, pauses both owners and clears dashboard cookies. A fresh vault restores using only the server address and the enrolled passkey and must receive notes from both sides of a rotation. QR codes and recovery keys are masked or omitted in screenshots. A physical camera, file-save dialog, real security keys and mobile passkey support still need separate testing.

Use Docker Compose on the host, or point the runner at a WSL distribution with its own running Docker Engine. For example, in PowerShell with Ubuntu under WSL, run the following.

~~~powershell
$env:COBALT_SYNC_WSL = 'Ubuntu'
npm run e2e:docker
$env:COBALT_SYNC_STORAGE = 'external'
npm run e2e:docker
# Optional third run with a locally built MinIO image available to the same engine.
$env:COBALT_SYNC_TEST_MINIO_IMAGE = 'cobalt-sync-minio-test:local'
npm run e2e:docker
Remove-Item Env:COBALT_SYNC_TEST_MINIO_IMAGE, Env:COBALT_SYNC_STORAGE, Env:COBALT_SYNC_WSL
~~~

The first run uses SQLite and local files. The second uses PostgreSQL 17 and RustFS. The third substitutes MinIO for RustFS using [the test overlay](compose.minio-test.yaml). For separate storage tests set `COBALT_SYNC_TEST_PG` and `COBALT_SYNC_TEST_S3` to disposable services as described in [the storage tests](test/server.test.mjs), then run `node --test test/server.test.mjs`. This exercises all four database and blob combinations. Never use production credentials.

The display name lives in [shared/product.mjs](shared/product.mjs). After changing it, run `node scripts/product-docs.mjs` before editing the manifest, then rebuild. Review identifiers, commands and migration needs separately.

## Phone editor coverage

The [phone test](test/phone.mjs) runs `npm run e2e:phone` using two instances of desktop Obsidian in its mobile mode. They use 393 × 852 and 375 × 812 CSS pixels. The [test plugin](test/phone-plugin.ts) binds the same CodeMirror and Yjs editor as the desktop build to a generated note. Opposite sides edit separate paragraphs before either side sees the other update. The runner delivers each edit twice, checks both saved files against independently constructed Markdown, verifies that receiving an update emits no edit, and checks the remote selection and author label. See the [captured selection](evidence/phone-editor.png).

The official [mobile development guide](https://docs.obsidian.md/plugins/mobile) describes the emulation and why Node APIs fail on mobile. The full plugin uses the Vault API and persists encrypted state through Obsidian’s adapter. The mobile header shows [sync status](evidence/chip-sheet-synced.png), [paused sync](evidence/chip-sheet-paused.png) and [files needing review](evidence/chip-sheet-review.png). Encrypted attachment chunks are stored on disk and read on demand. Native iOS and Android lifecycle behavior remains untested.

## Large folder transfers

Run `node --test test/large-vault.mjs` on Windows or Linux. CI runs it separately from the unit tests. The test uses a local WebSocket server, real temporary files and the plugin’s storage implementation with a filesystem adapter that mimics Obsidian. It imports 250 notes and three binary files of about 23 MiB each offline, restarts with unconfirmed uploads, interrupts the receiver, reconnects and compares every file by hash. A cold local restart must leave indexed attachment bodies and queued uploads unread until needed. This test does not run the native mobile app.

## Physical device checklist

Run this on both an iPhone and an Android phone before mobile submission. Use the same build on both devices, an isolated server and disposable notes. Record the platform, OS, Obsidian version, plugin commit and result for each step. Keep codes, recovery keys and private addresses out of reports.

1. Pair an empty local vault with a connected desktop. On the trusted phone check that tapping the code field opens the numeric keypad. A wrong entry must not open verification. Enter all eight digits from the new device and approve.
2. Edit a note on the phone and attach a small image. Open both on the desktop. Edit the note on the desktop and confirm it updates on the phone.
3. Put the phone in the background. Change a note and add a PDF on the desktop. Resume the phone and check the changes. Repeat with an offline phone edit, reconnect and verify both edits survive.
4. Close the app completely and reopen it. Confirm pairing persists, both attachments open and editing still works in both directions. Compare the downloaded files with the originals.
5. Remove the test device. Verify it stays disconnected after a restart and that another trusted device can still read old and new notes.

## What can break

| Workload | Success condition |
| --- | --- |
| Markdown and Unicode | Exact expected text for disjoint insertions, replacements and deletions. Preserve CRLF, final blank lines, CJK, Arabic, combining marks and joined emoji. Repeated completion saves appear once. |
| Properties | Parse the merged YAML with unique keys. Keep the independent fields and prose. Exercise writers adding a new key at different positions, changing it again offline and filling a blank value. Check the values against complete candidates. |
| Plugin-generated Markdown | Compare the exact source for Dataview-style fields and queries, task status and dates, citation keys, templates, tables, Mermaid, callouts, math, embeds, block IDs and wiki links. A Kanban mention in documentation must stay editable. |
| Structured snapshots | A Canvas graph must equal a submitted version and contain valid node references. Parse Bases YAML and JSON exports. Keep quoted multiline CSV, text, Kanban boards, Excalidraw documents and compressed sections byte-exact. The current file is one submitted version. Every competing original remains recoverable. |
| Attachments | Compare complete bytes for PNG, JPG, JPEG, GIF, WebP, AVIF, PDF, MP3, M4A, OGG, WAV, WebM, MP4 and MOV. Cover zero bytes, 8 KiB inline and 768 KiB chunk boundaries, multi-chunk payloads and damaged or missing pieces. The desktop plugin also produces and renders a real PNG. |
| Eligibility and exclusions | Check Markdown at and over 256 KiB, invalid UTF-8, NUL, BOM, CR and mixed newlines. A file over 64 MiB is held while other files transfer. Hidden plugin data, scripts, unsafe paths and linked files stay out. |
| Identity and recovery | Simultaneous renames, a new file claiming the same path, a format-changing move, single-file deletion through Obsidian, a cancelled prompt, device-local disappearance, removal against an unseen edit, delete and recreate, repeated recovery, and a crash on each side of disk installation. Verify exact surviving content and stable IDs. |
| Faults and replay | Reject missing dependencies before applying any part of a batch. Preserve known good bytes for an inconsistent patch. Test interrupted attachments, duplicate packets, interrupted projections, server restart, queued edits, feed truncation and stale editor saves. |

The [format cases](test/formats.conflict.test.mjs) use invented samples, including byte patterns for opaque media. They test storage and merge policy. Only the [Field Study fixture](test/fixture-plugin.cjs) runs as a second plugin. The [desktop case](test/plugin-conflict.mjs) uses Obsidian’s real property, file and plugin settings APIs on independently editing devices. A fresh third profile must recover both original note and Canvas histories, index every restored file and resolve the embedded PNG. Settings must stay local. Server files are scanned for selected plaintext markers. An independent security review is still needed.

The [long partition test](test/branches.conflict.test.mjs) combines two successive reconciliations, a directory move, an additional edit, a late three-way property conflict, deadline changes, a multipart image, a JSON export and a deletion racing an unseen revision. One peer crashes after receiving part of the late branch. Every original must still be recoverable. A second test rejects invalid profile data, checks sender identity and delivers removal before an older thumbnail. The [photo integration](test/photo.mjs) checks bad input, cancellation, center cropping, collaborator rendering, device restart, fresh join, removal and plaintext markers.

## Reproduce a difficult schedule

Each [schedule](test/schedules.conflict.test.mjs) runs three rounds across three devices. One uses a Yjs editor followed by a delayed autosave, one saves note and JSON separately, and one writes externally before a rescan. Roles and folder moves vary. Deliveries interleave independent branches, repeat some messages, sometimes project a single file, restart devices and leave a suffix for retry. The model predicts each line, file ID and allowable JSON version. The [lifecycle cases](test/lifecycle.conflict.test.mjs) exercise invalid ordering separately.

In PowerShell, rerun a failing seed in isolation or raise the count for a longer run.

~~~powershell
$env:COBALT_SYNC_SEED = '16640'
$env:COBALT_SYNC_CASES = '1'
npm run test:schedules
$env:COBALT_SYNC_CASES = '128'
npm run test:schedules
Remove-Item Env:COBALT_SYNC_SEED, Env:COBALT_SYNC_CASES
~~~

The test name and failure diagnostics give the seed and a synthetic trace. Each delivery entry records the sender index and whether it was duplicated, projected or followed by a restart. The seed reproduces actions and delivery decisions. Keys, nonces, Yjs actors and revision IDs stay random, so different valid winners can surface. Keep the seed, platform, failing assertion and synthetic trace. Add the smallest failing input as a permanent deterministic test before changing merge policy.

## Release criteria and gaps

Block release for any missing original, invalid expected structure, overwritten independent edit, extra sync loop, unannounced file copy, leaked marker or inaccessible restored file. Keep a regression for each verified failure. Run the desktop tests with both servers whenever changing the merge engine, file watcher or recovery flow.

The suite cannot certify arbitrary plugin versions, general YAML semantics, media decoding for every codec, mobile suspension, disk exhaustion, physical power loss, or the intended meaning of overlapping prose. Before claiming plugin support, test pinned released versions in disposable vaults, edit from their own UI, verify that each plugin can reopen its document after recovery, and check for automation loops. Add separate macOS, iOS and Android lifecycle runs, capacity faults and long offline soak runs before a real-vault trial.
