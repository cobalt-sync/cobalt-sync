# Snapshot sync in Obsidian and iOS WebKit

**20 December 2026 · Synthetic vaults only**

The [alpha entry point](../plugin/current.ts) loads as a separate Obsidian plugin with its own ID, state directory and generated device credentials. It uses the [snapshot client](../shared/current-replica.mjs), a [loopback connection](../shared/current-socket.mjs), a [test relay](../server/current-relay.mjs) and a separate SQLite database. The beta.11 entry point and the live vault are unchanged.

See the [rotating verification tests](CURRENT-STATE-VERIFICATION.md#restart-tests) for the current alpha, including reloads between batches. The physical iPhone full-audit measurements below predate rotating verification.

## Paged index on a physical iPhone

The [new device results](../evidence/current-paged-device.json) use the isolated iOS XCTest app and generated files. Neither iCloud nor the Obsidian iOS app participates. The [Mac workload](CURRENT-STATE-BENCHMARKS.md) generated 365,000 edits per vault over ten simulated years. The app expanded the resulting snapshots into separate files in its temporary container, including 15,000 PNGs across the two vaults. It used the actual encrypted journal from each restore.

| Files on iPhone | Active note, median | Active note, range | Background audit | Files byte-checked |
| ---: | ---: | ---: | ---: | ---: |
| 50,000 | 4 ms | 3–7 ms | 32.20 s | 50,000 |
| 100,000 | 6 ms | 5–22 ms | 65.33 s | 100,000 |

Each row covers nine client restarts in one WebKit process and one subsequent audit. Each startup opened the store, read the encrypted head and one page, obtained a new signature over the same saved root from a local synthetic peer and verified one note from iPhone storage. The check also listed two journal directories. It never listed the vault or read another vault file on the startup path. Index boundaries and directory listings still grow with file count. The audit checked the bytes of every local file, listed all paths and verified the root again.

The timings exclude launching WebKit, opening the Obsidian editor, first-time extraction of the test files and network travel. They measure the sync client. They do not establish time to first keystroke. The plugin schedules initialization after layout and lets users work from disk while offline. An active file may be stale until the remote state has been verified.

The raw results also preserve two preliminary tests separately. The index-only run used the real encrypted journals with only the active file present. In the first full run the phone locked during testing. The repeat used a shorter idle timeout and kept the test host awake for the duration of the test. The table uses only the repeat.

### Incoming changes and saves

A separate 10,000-file test installed all files on the phone, including 1,000 PNGs. It covered an initial join, an incoming change, restarts, and three saves during full verification. The unchanged note was already in the head’s recent edits. It took 3–5 ms to check. A **remote replacement** required the inventory and took 149 ms on the first pass, above the 100 ms target. One file body was downloaded. The same-device test peer received each local save at comparison 64 in 7–8 ms, and all 10,000 checks finished. This delivery timing excludes plugin event scheduling, network travel and receipt verification.

### Local Wi-Fi

A 1,000-file test connected the isolated phone to the Mac over local Wi-Fi. After connecting, the client joined in 1.693 s, closed the socket, changed a note offline, then reconnected with a new client. Reconnection and verified publication together took 319 ms. The Mac independently confirmed the edited text. Five subsequent active-note checks on the established socket took 10–11 ms. The temporary peer was shut down after testing.

## Earlier measurements of saves during verification

The [device runs](../evidence/current-audit.json) inject a local save during comparison 64. The timer starts after writing the local note and stops when a synthetic peer on the same device applies the new bytes. In every earlier run, delivery waited for all comparisons. In every updated run, the peer received the change at comparison 64 and the client went on to check every remaining file.

| Platform and file count | Previous delivery | Updated delivery | Updated full check including the save |
| --- | ---: | ---: | ---: |
| iPhone 18 Pro Max, 5,000 | 1,228 ms | 4 ms | 1,280 ms |
| iPhone 18 Pro Max, 10,000 | 3,069 ms | 3 ms | 3,097 ms |
| iOS Simulator, 5,000 | 1,725 ms | 4 ms | 1,800 ms |
| iOS Simulator, 10,000 | 3,538 ms | 5 ms | 3,644 ms |

Each cell is a median of three runs in one WebKit process. Each vault includes 10% generated PNGs and 100 prior edits. Times exclude Obsidian event scheduling, network travel and the sender's subsequent receipt verification. The save falls at a group boundary. An edit arriving mid-group waits for the remaining reads, which may include large images. Small differences of a millisecond are within the precision of the experiment.

A separate restart of each unchanged vault produced the following physical device timings. These include opening the encrypted journal. A remote edit to the active note required downloading one body.

| Files | Active note checked, median of three | All files checked, median of three | Active note changed remotely, one run |
| --- | ---: | ---: | ---: |
| 5,000 | 32 ms | 1,252 ms | 80 ms |
| 10,000 | 70 ms | 3,099 ms | 167 ms |

Those measurements preceded paging. The initial note check read metadata for the full vault. Full checks still read the files. The measurements show that a new save can get through during that work. They do not establish constant processing time as the current vault grows.

The device experiment covers interruptible verification, indexed path lookups, reuse of the last computed inventory root and the split journal. A subsequent [multi-author test](../test/current-replica.test.mjs) covers reuse of previously verified signatures. After verifying 128 publications from another author, a one-file change by the inviting device required one file body and zero repeated signature packets. A damaged new packet stopped the update before disk replacement.

## Earlier startup measurements

The original 3.408 seconds covered a complete local audit after recreating the sync client. Opening a note and returning to a running app do not start that audit. The alpha now schedules initialization after Obsidian reports that the layout is ready. The editor can use local files while the connection is offline. A local note can still be stale until sync reaches the server.

The [first startup measurements](../evidence/current-startup.json) cover 5,000 files, including 500 generated PNGs. Times start when the test opens the store and creates a new client. The first check includes reading and authenticating the encrypted journal, getting a fresh signed snapshot confirmation and checking the active note. The total includes that first check and the full audit. These are cumulative times.

| Physical iPhone 18 Pro Max | Active note checked | All files checked |
| --- | ---: | ---: |
| Original sequential checks | No separate result | 3,408 ms |
| Groups of eight | No separate result | 1,867 ms |
| Active note first | 83 ms | 1,326 ms |
| Active note first with native journal processing | 45 ms | 1,275 ms |
| Active note changed remotely with native journal processing | 116 ms | 1,335 ms |

The final unchanged row uses the median of three client restarts. First checks took 44–48 ms and full checks took 1,272–1,279 ms. One additional restart fetched and installed a remote change to the active note. Each earlier row has one completed run. A grouped hardware run timed out without a measurement before the retry succeeded. The final simulator medians were 57 ms and 1,837 ms. The last physical run also measured a first installation in 3.028 seconds and an incoming change during a running session in 100 ms.

The test creates new clients against the same files in one WebKit process. It excludes launching Obsidian, starting WebKit, network travel, opening the editor and the plugin's scheduling delay between passes. The harness starts the full check immediately. The plugin normally schedules it 160 ms later. A remote change, unresolved file or interrupted upload can require more work. No end-to-end iOS app launch or typing latency is inferred from these timings.

## What ran in Obsidian

Two temporary profiles ran the installed desktop Obsidian app on macOS. One used the native desktop disk implementation. The other used Obsidian's phone emulation and the mobile Vault API. The test checks which implementation is active, requires Obsidian to index every file, and compares every installed file with the independently maintained author view.

- Both profiles joined after 200 replacements of the same note. Each fetched exactly 1,000 current bodies, including 100 PNGs. No historic body is available to the page reader.
- A save in the desktop Markdown editor reached the phone profile. A new note and binary file went the other way.
- One note changed while the phone profile was closed. The test shut down the relay, restarted the phone profile, opened a different local note, typed a draft into the Markdown editor and restored the original text. Only then did the relay restart. The phone profile fetched one changed body, wrote one file and indexed all 1,002 files.
- Both clients recovered after the relay disconnected them and received an updated PNG. Removing a file on the phone profile caused a review indication and left the desktop copy intact.
- The phone profile reloaded its plugin. The test injected a save at read 64 and blocked later reads starting at 160. The edit reached the desktop while the phone still showed “Checking local files”. Both clients reported the same sequence after the test released the remaining reads.

The [offline editor and sync results with paging](../evidence/current-paged-obsidian.json) cover the full test plugin and real WebSocket traffic on one computer. The separate synthetic approval peer verifies each publication, holds its own view and signs a fresh challenge. It shares the test process with the relay. Real enrollment, peer discovery and remote service operation still need implementation.

## Device harness and earlier baseline

An XCTest host loaded the bundled client in an isolated WKWebView on an iPhone 18 Pro Max. This runs the actual JavaScript engine, the shared sync logic, the mobile branch of ObsidianDisk, and AdapterStore. A small substitute for Obsidian routes file operations through a Swift bridge to a temporary directory. The signer and encrypted page source run locally inside WebKit. No data was imported into the user's Obsidian app.

In the 5,000-file test the client joined after 100 prior edits to the same note and verified every file, including 500 generated PNGs. It received one body for the next change and published a local save. Reopening the replica from its encrypted journal required zero file bodies. The test times local snapshot approval, page construction and validation, disk projection and journal writes. The separate byte comparison follows the timed join. Reopening recreates the sync client and store in the same WebKit process.

| 5,000 files, one run per row | Join and install | One changed file | Reopen | Unchanged bodies fetched on reopen |
| --- | ---: | ---: | ---: | ---: |
| Physical iPhone, sequential operations | 5.234 s | 138 ms | 3.408 s | 0 |
| Simulator, sequential operations | 8.922 s | 187 ms | 4.790 s | 0 |
| Same simulator, groups of eight | 4.897 s | 183 ms | 2.656 s | 0 |

The last two rows were run consecutively after the other tests finished. Their generated keys and ciphertext ordering differ, and they required 22 and 21 pages respectively. A separate simulator run during the regression suite took 10.369 seconds to join. A later test measured the grouped build on physical hardware, as shown above. The temporary test apps were removed.

The [device measurements](../evidence/current-device.json) distinguish physical hardware from the iOS Simulator. These are individual runs. They do not establish production phone latency, a long-term trend, background behavior, real network throughput or in-app behavior inside Obsidian on iOS.

## Data protection and remaining work

The plugin stores an authenticated encrypted record of the accepted inventory, the file versions actually installed and any pending publication. Native Web Crypto handles the journal when available, with the same AES-GCM encoding and associated data as the portable implementation. The unchanged active-note check leaves the journal untouched. Background checks save progress in the encrypted head.

The [journal](../shared/current-journal.mjs) keeps up to 256 changes to baseline rows in a small encrypted record alongside any pending upload. Repeated saves of one note replace the same entry. When the record fills, the client writes the new generation to the inactive slot, switches the encrypted reference and then retires the previous generation. Each reference includes a fresh token bound to that baseline's authentication data. The [journal tests](../test/current-journal.test.mjs) cover 300 successive edits, interrupted rotation and substitution of a stale baseline.

The background check reads four index pages at a time, builds the name index in slices and compares up to eight files at a time. It services pending edits and remote notifications between comparison groups. The [idle scheduler](../plugin/current-idle.ts) requests idle time after a 16 ms work interval, with an 8 ms timeout or a short timer on platforms without the idle API. An individual read or digest can exceed the interval. It remembers the names of mismatches, then reconciles them with the latest signed snapshot and fresh stable reads. A comparison never authorizes a replacement or supplies upload bytes. Failed groups finish all outstanding operations before retry.

When the saved projection is complete, the trusted peer can sign the same root against a new challenge without transmitting the inventory. A changed snapshot still requires the inventory and validation of changed objects. The receiver matches the file handle, batch, author and version before reusing metadata. Only real file bytes can be uploaded or used for replacement. A digest comparison can skip a second file metadata lookup when bytes match. A mismatch gets a fresh stable read. Neither size nor modification time alone establishes a match.

A restart checks the active note, queued changes and remote updates first. The plugin shows “Checking local files” until it checks all files, including same-size offline image replacements. The unchanged iPhone run read one local file during the first pass and all 5,000 again during the audit. No encrypted file bodies crossed the connection. A confirmed save that accounts for the whole snapshot no longer schedules an extra full scan. Edits made during the upload stay queued.

The client rejects stale or conflicting snapshots. A lost response can be retried with the same signed bytes. An incoming replacement checks the expected disk bytes and the open editor before writing. The [regression tests](../test/current-replica.test.mjs) cover interrupted installation, concurrent changes, damaged journals, replayed confirmations, partial installations, local conflicts and missed offline edits.

The first installation into an empty vault and the initial local file checks use groups of up to eight operations. A failed group drains before retry. Regular edits are serialized. The plugin saves a conflicting local edit as a separate copy. It holds missing files and unrecognized first-sync files for review. It has no resolution UI, live collaborative editing, automatic deletion propagation or rename reconciliation. A publication superseded before its acceptance can be verified pauses sync for recovery. Multi-file batches use up to 8 MiB of source bytes. A larger edit up to the 64 MiB file limit travels alone. For a single encrypted payload over 1.5 MiB, the client stores encrypted pieces separately and verifies the reconstructed payload against its saved digest before retrying. It still needs memory for the complete file during transfer. The fixture config includes synthetic credentials and works only with a local test relay. Never place it in a real vault.

The encrypted head includes one path boundary per page. Listing the directory and reading that head grow slowly with file count. A full local audit grows with the number of files and total bytes. A changed inventory still requires full metadata validation. Comparing only changed branches of the signed inventory is the next performance opportunity.

## Reproduction

With Obsidian installed, run the automated checks and the separate fixture build from the repository root.

~~~sh
npm test
npm run e2e:current -- --out evidence/current-rolling-obsidian.json
~~~

The iOS project generator requires macOS, Xcode and XcodeGen. It creates a new throwaway app identifier, synthetic keys and a project under the ignored lab directory. Use a paired, unlocked test phone and a locally provisioned development team. Use `--xl` for 10,000 files, `--large` for 5,000 or neither for 1,000. The XCTest prints a single aggregate result and attaches it to the test report.

~~~sh
project=$(node test/ios-current/prepare.mjs --large)
xcodebuild -project "$project/SnapshotLab.xcodeproj" -scheme SnapshotLab \
  -destination "id=$DEVICE_ID" -derivedDataPath "$project/DerivedData" \
  -parallel-testing-enabled NO DEVELOPMENT_TEAM="$DEVELOPMENT_TEAM" test
~~~

For the decade runs, generate the local fixtures using the [benchmark commands](CURRENT-STATE-BENCHMARKS.md). Pass `--payload "$workload/payload"` to the iOS project generator. The test expands each packed vault into individual files in a new temporary app directory before measurements start. Use `--stage` in place of `--stage-vault` in the benchmark for the smaller index-only experiment. The regular 10,000-file test uses `--xl`.

For the local Wi-Fi experiment, run `node test/ios-current/prepare.mjs --lan` in a separate terminal and use the printed project directory in the Xcode command. This mode starts a synthetic in-memory test peer on a private IPv4 address on en0. The relay stops after four minutes or on interrupt. The client in the regular desktop test remains restricted to loopback.

Remove only the generated Cobalt Lab test app after the run. Its bundle identifier appears under the SnapshotLab target in the generated project file. Keep the generated project private and disposable.
