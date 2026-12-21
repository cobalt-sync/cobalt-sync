# A current snapshot on every save

**Snapshot sync · beta.16** uses the signed inventory directly. The live server opens one vault database. A returning device checks its saved inventory first. Replacement devices use the current recovery kit to download a fresh snapshot.

Run `npm run build` for the plugin and `npm test` for the headless tests. The [server](../server/main.mjs) requires an initialized, signed `vault.sqlite` in its data directory. Keep the latest recovery kit separate from the server. Verify a copy with [inspectCopy](../server/paired-backup.mjs) before starting a restored server in isolation. Never bring a stale copy online alongside an active writer.

The design notes and measurements below describe the original experiments. The unsigned lab adapter is confined to tests. The deployed server accepts only signed publications through `/v1/current` and serves recovery through `/v1/vault` and `/v1/recover`.

A phone should be able to join a five-year-old vault as quickly as a new vault with the same files. Give a fresh client access to the current snapshot, deny it access to every earlier version, then have a long-offline writer reconnect. Both clients must still be able to edit.

**Read the vault as a snapshot. Commit changes by file.** Every accepted transaction leaves a complete, directly readable inventory of current encrypted files. The server maintains that inventory as part of each write. It can present one consistent view while edits continue. Older versions live behind a separate history interface.

Start a new protocol, server schema and local journal. Keep the existing vault files, recovery guarantees and useful merge policies. Leave beta.11 replay in an offline importer. No old-client compatibility code, mixed writers, periodic desktop snapshots or replay fallback belong in the new engine.

## Implemented in the isolated alpha

The [SQLite store](../server/storage/current.mjs), [client](../shared/current-client.mjs) and [binary transfer pages](../shared/current-pages.mjs) run against generated vaults. The protocol uses separate tables and requires its own database. The [Obsidian and iPhone test report](CURRENT-STATE-DEVICES.md) explains the separate plugin build, authenticated local journal, restart checks and device coverage. Later sections describe the intended product, including work still to do.

**Writes.** One application of `prepareBatch` seals up to 64 changes with a combined encrypted size limit of 64 MiB plus 4 KiB. Each new body includes the encrypted path and raw file bytes. A single signed publication binds the author, space, epoch, counter, name precondition, handles and expected and new ciphertext digests. The store commits all rows or none. A verified subscriber checks the entire publication, including the private paths, before updating its in-memory view. A blind server cannot determine whether a writer concealed a rename. An invalid publication blocks advancement and needs recovery.

**Joins.** A trusted device signs the inventory it independently holds, including the original author and publication for every current file. The joining device supplies a fresh random challenge. Its pairing channel must authenticate the expected peers, policy, challenge and roster independently of the relay. Use a different signing domain for each decision.

| Receiver policy | What the joining device checks |
| --- | --- |
| `originals` | One trusted inventory signature and each referenced original signed publication, once per batch. |
| `author` | One author signs the inventory and reaffirms its own files together. Fetch the original publications of all other authors. This suits pairing a second device when one device wrote the whole vault. |
| `checkpoint` | Two different trusted devices with distinct signing keys attest to the same inventory and challenge. The receiver delegates original-author verification to those devices. This changes the trust assumption and requires both devices at pairing. |

There is no automatic switch between policies. All three verify every downloaded ciphertext digest, decrypt with the expected author and handle, and check paths and collisions before returning the reconstructed view. The store keeps each referenced original publication for inspection and recovery. A publication may include hashes of earlier versions and other operations in its batch. It contains no historical file bytes.

**Transfer.** A request names up to 256 missing objects. The relay packs an ordered prefix into a binary response targeting 2 MiB. An individual larger object travels alone. A staging cache keyed by digest lets a disconnected reader resume. The client verifies a private copy of the signed inventory before requesting files, checks each sealed object before caching it and verifies the cached bytes again before opening it. An in-memory session can reuse files from its previous verified view when handle, author, batch and version all match. It rejects a lower sequence, a regressing name counter or a different inventory at the same sequence. A complete local installation can request a fresh signed confirmation of an unchanged root. With the same verified inviter in author mode, the receiver can reuse an earlier original publication check for an exact match of handle, author, batch and version. A new row in a known batch still requires the original packet. Changed snapshots still transfer the whole inventory and reconstruct the view in memory. The loopback harness uses an encrypted installation journal and an in-memory transfer cache. It prioritizes the active note on restart, then checks the vault in groups with opportunities to sync edits between groups. A small encrypted change record keeps repeated edits from rewriting the entire local file index. Production still needs a bounded disk cache and a way to fetch a requested note early during first installation.

**Returning devices.** The isolated plugin waits for Obsidian’s layout before starting the connection. In author mode a client with a complete installed snapshot sends its last accepted root and a new challenge. If the signature confirms the same root, the [encrypted journal](../shared/current-journal.mjs) can check the active file from the head and at most one page of 192 rows. The head records the upper path boundary for each page and at most 256 replaced or appended rows. The directory and boundary list still grow with the number of pages. Older single-file baselines migrate on the next journal save above 512 files.

**Local verification.** The [replica](../shared/current-replica.mjs) loads the other pages in the background. [Rotating verification](CURRENT-STATE-VERIFICATION.md) checkpoints up to 300 randomly chosen files at a time, excluding previously checked positions. It preserves progress across restarts and requeues changed versions. Unexpected mismatches trigger a full check. Indexed size and modification time prioritize likely changes. A matching timestamp never exempts a file from verification. After each group of eight file checks the plugin can service new edits or remote notifications and yield time to the editor. A pending upload, unresolved conflict, changed root or differing local bytes can require the complete index. A missing or corrupt page stops the affected operation. The plugin only reports completion after the audit succeeds.

**Retention.** The store defaults to keeping every version. With an explicit recovery interval, each replaced or deleted body starts its clock at supersession. Two distinct active signing keys must approve the exact latest inventory, interval and server time. That approval sets a maximum sequence and time cutoff. Waiting longer cannot advance either boundary. The store deletes eligible versions in small transactions and frees a publication only when no surviving object needs it as its original or retiring publication.

Call `snapshot(ttl)` with a positive lifetime for a slow download. The transaction creates a lease protecting every version current at that sequence, even after replacement and restart. An expired lease can require a new snapshot. A backup or dispute can use `holdHistory(ttl)` to suspend collection entirely. Release holds when finished. Use the same retention setting across collectors. A disabled connection never collects. Missing approvals or active holds can increase disk use. A single device cannot authorize cleanup. The experiment assumes a trustworthy server clock, an already verified fixed roster and working storage. Two signatures over an inventory do not test a physical backup or detect later disk corruption.

See [measurements and commands](CURRENT-STATE-BENCHMARKS.md) and [failure tests](../test/current-alpha.test.mjs). The product still needs rotation, offline merge and recovery UI, independent backup verification, policy configuration, remote enrollment and a full run inside the iOS Obsidian app.

## What a user experiences

- **New device.** Pair, get the current file list, then fetch notes in batches, prioritizing the requested note. Fetch attachments in the background with visible progress. A downloaded, verified note can open while the rest arrives. An undownloaded path is never treated as a local deletion. Show “Up to date” only after all included bytes, local writes and pending edits are accounted for.
- **Returning device.** Compare the saved tree with the current tree. Skip matching branches. If one note changed 28,000 times, the device fetches its latest content once. A damaged local cache uses the same read path.
- **Offline work.** The author keeps the exact base it saw and its own draft. If the Mac renames a note and changes the lunch time while the phone changes the ferry time, the phone combines the edits at the new path. Another device downloads that result directly.
- **Existing folder with no trusted journal.** Match identical path and bytes. Stage remote-only files. Ask before replacing different bytes or uploading local-only files, even if the latter look new. A missing name might be a deletion or a move. This trades some of beta.11's automatic recognition of old files for a safe first sync without a history search.

## What is stored

| Part | Contents |
| --- | --- |
| Current inventory | For each opaque random file handle, one exact current object digest. A sequence identifies the view. A second counter advances only when names or membership of the file set change. |
| Sealed file | Stable ID and handle, normalized path, independent name and content revisions, kind, length, digest and ordered content references. A collaborative note also carries a generation and the reference to its current Yjs state. |
| Immutable objects | Current note bytes and bounded editor state, encrypted attachment chunks and metadata. Reuse unchanged objects. Current profiles live in a separate branch. |
| Join authorization | The approving device signs its verified inventory commitment, bound to the vault, epoch and pairing exchange. A server response alone has no authority to remove files. |
| Device state | Verified inventory, actual disk projection, exact last projected Markdown bytes, pending drafts, frozen outgoing batch and unfinished disk writes. |
| History | Independently retained versions, deleted entries, author evidence and originals of merged files. Restoring creates a fresh file ID. |

The server sees stable opaque handles, object reuse, timing, sizes and whether the name set changed. This makes repeated writes to one handle linkable. Review that metadata cost before production. Paths, plaintext digests, content and merge details stay encrypted. Clients verify path safety, handle binding, order, lengths, digests and sender authority. They reject a duplicate folded name or file/folder collision before installing anything.

## Writes

1. **Capture.** Journal the observed revisions, exact base and local result. Freeze one outgoing batch per installation. Later keystrokes remain in a durable overlay. A file waiting for review stays outside the ready batch.
2. **Prepare.** Resolve conflicts on the author. Sign the vault, epoch, author counter, intent, affected handles, expected versions and new ciphertext digests. Stage large objects before opening a database transaction. Keep staged objects protected until commit or expiry.
3. **Check only the dependencies.** A normal edit compares the current version of its file. A name change also compares the name counter because the client had to see all occupied paths. Creating a sibling checks both the source and the fresh target. A rename or delete checks the identity and observed versions. All conditions must hold together. Two writers editing different files can start from the same view, even on the same index page.
4. **Commit.** In one transaction validate membership, epoch, counter, affected versions and durable references. Update the current mapping, receipt, history index and sequence together. Update the name counter only for creates, moves and removals. Sequence identifies a read boundary. A later sequence alone cannot invalidate an unrelated write.
5. **Retry.** On a failed condition publish nothing. Refresh only the affected state and reconsider the original intent. Reuse staged objects. On a lost reply retry the exact signed bytes first. Keep the last accepted request digest, counter, resulting IDs and sequence per active installation. Reject counter reuse with different bytes. Retire the outbox only after verified acceptance and a durable local checkpoint. Rebase later drafts onto that result.

A shared name counter keeps names and folder relationships private. It can serialize unrelated renames and imports. Batch folder moves and creates, bound retry delays and measure fairness. Never hold a database lock during upload, device approval or decryption.

## Reads

The approving device pins its **own verified inventory**. A fresh device verifies that pin against a consistent server view. Each referenced object is immutable and retained while the download is pinned. A newer edit leaves the older view available to a slow reader. Resume at the missing objects, then compare against the latest verified inventory.

The first SQLite prototype uses one sorted table scan for a full join. For returning devices maintain a tree of object digests, partitioned by handle prefix. Update the affected pages inside the write transaction. Compare from the root, skip unchanged branches and request changed objects in batches. Split oversized pages and collapse empty branches. A reader with stale or missing state uses the same verified snapshot API. The tree model tests this optimization separately.

Keep only a bounded transfer queue. Verify each file in staging storage. Journal both the verified view and the last file actually installed. Recheck the disk bytes and open buffer before replacement. Preserve unexpected edits as drafts. A crash resumes pending installations. Missing, corrupt or unverifiable data leaves local files intact and blocks a success indication.

## When a write races another device

| Race | Author's decision |
| --- | --- |
| Independent Markdown edits | Three-way merge the saved base, local draft and current bytes. Keep the originals in history. |
| Ambiguous replacement, structured file or binary | Keep the current version and publish the other intact under a stable sibling ID derived from the intent. |
| Rename and edit | Apply the edit by file ID at its current path. A rename changes only the name revision. |
| Two renames of one file | Keep the committed name. An edit made under the competing name follows it. |
| Two files claim one name | First committed claimant keeps it. Allocate a portable suffix for the other. Check NFC, case folding, file/folder collisions and path limits before publishing. |
| Confirmed deletion | Require both observed revisions to match. A changed file requires review. An absent ID is a no-op. A reused path confers no authority over its new occupant. |
| Offline edit to a deleted ID | Preserve the draft under a fresh ID and a recovery name. Never resurrect the deleted identity or overwrite a replacement. |

**Live Markdown.** Keep Yjs for collaborative typing. Store a single exact, verified state for the current generation alongside the bytes. A client opening a live note fetches that state directly. Compatible live updates can merge on the author. Check that the resulting text matches the proposed bytes and that no dependencies remain pending. For uncertain overlapping replacements, preserve alternatives. Presence and speculative updates do not acknowledge a save.

Bound encoded state at publication. The experiment uses 4 KiB plus four times the current text size. Beyond that limit, publish a fresh generation with the same text and exact initial state in the same commit. A device with an old generation must rebase its saved text or preserve a copy. Never apply an old patch to new identities. Protect pending edits, composition and selection during the editor switch. Benchmark the extra upload cost of large active notes, including frequent compactions.

## Trust and retention

- A signed publication authenticates its referenced versions. It cannot prove a file was included in a complete, current inventory. Pin the approving member's verified view during pairing. A returning device must detect sequence rollback, two different inventories at one sequence and regressing receipts. For short gaps check the signed conditional writes against the last trusted view. For a long gap require a verified checkpoint with a continuity proof or fresh trusted attestation. Define bounded proof updates and owner recovery without a peer before release. A malicious server can withhold updates or present forks.
- Check membership at publication and verification. Reject old-epoch writes during rotation, rewrap the current object keys and refresh the inventory commitment. Keep historic recovery under its own key policy. The experiment uses a fixed roster. It does not implement rotation or recovery.
- Protect current, pinned, disputed, backup and retained history objects plus unfinished uploads. Leave retention disabled by default. Require independent confirmation before destructive retention. A future single-installation policy would need a separate complete reread and comparison.
- The original prototype used a signed frame per file. The newer alpha signs bounded batches, authenticates each referenced digest and retains attributable original writes for recovery. Review both the trust model and the disclosure of batch membership before deployment.

## Evidence and release criteria

See the [five-year mixed-file benchmark](CURRENT-STATE-BENCHMARKS.md) for the larger test with 182,500 saves, real PNG payloads, five simultaneous writers and repeated restores. The following small experiments isolate individual mechanisms.

Run `node --test test/current-state.test.mjs test/current-store.test.mjs test/current-alpha.test.mjs`. The [tree model](../test/model/current-state.mjs) uses synthetic plaintext and a trusted root ID. The reader gets only objects reachable from that root. Its comparison oracle is a separately maintained map of paths and contents.

| 1,000 notes, one fixed-length hot note | After 2,000 edits | After 30,000 edits |
| --- | ---: | ---: |
| Objects read by a cold join | 1,267 | 1,267 |
| Serialized model bytes | 414,283 | 414,285 |
| Old versions requested | 0 | 0 |

The two extra bytes come from decimal counters. Catching up from the first sample to the second reads four objects. A [separate Yjs experiment](../test/model/live-note.mjs) exercises 1,500 rewrites and a late edit across compaction. The model uses fixed-depth pages, an in-memory relay, a limited line merger and simulated binary contents. It excludes encryption overhead, database transactions, network latency, disk projection and the Obsidian editor. The model also tests five writers on separate files and five on the same note. Independent edits all commit on the first attempt. With one shared note, four stale writes retry and all five line changes survive.

The [first encrypted SQLite prototype](../test/model/encrypted-store.mjs) uses a temporary database, Cobalt's existing sealing and signature code, and a signed inventory from a trusted device. Tests cover five edits prepared from one view, a sixth device joining partway through, an injected transaction failure before the receipt, a lost reply, stale deletes, competing names, an omitted entry and damaged ciphertext. The test interleaves writes on two connections. It does not simulate network contention. This prototype has no garbage collection, multi-file transaction API, incremental index, live editor or mobile adapter.

### Encrypted read benchmark

Run `node test/bench/current-store.mjs` to reproduce the [local benchmark](../test/bench/current-store.mjs). A temporary vault contains 1,000 very short notes. One note changes repeatedly without growing. The database keeps every older encrypted object. Each reader opens a new connection, reads the inventory, authenticates and decrypts the current objects, and compares all paths, bytes and versions with the author's independent map. The benchmark fails on any historical or duplicate body read.

| Prior edits | Current bodies read | Historical reads | Encoded bytes including inventory and pin | Median local read and verification |
| ---: | ---: | ---: | ---: | ---: |
| 0 | 1,000 | 0 | 6,695,811 | 317 ms |
| 2,000 | 1,000 | 0 | 6,695,811 | 317 ms |
| 30,000 | 1,000 | 0 | 6,695,812 | 321 ms |

Five samples per row on this Mac, Node 26.13.1, with OS caching allowed. Timings include the SQLite snapshot query and file verification. They exclude pin creation, network, pairing, writing vault files and Obsidian indexing. The result supports the read bound for this workload. It does not establish a phone join time. The existing frame format carries 6,172 base64 signature bytes per file, about 92% of this deliberately tiny-note payload. Measure authenticated batch sizes before settling the wire format.

### Release criteria

Before enabling the new engine, repeat the test with a networked relay, mobile storage, large attachments, concurrent saves and interrupted downloads. Hold current files, membership, network and hardware constant. Measure time to the first usable note and full completion, peak memory, bytes and requests. Target a cold join within 10% of an identical fresh vault at the median and p95, with zero historical reads. Compare normal edit cost with beta.11 and reject unbounded retry or storage growth. Run the existing conflict, recovery, rotation, power-loss and multi-year tests, including a device offline past retention. Require exact file contents and identities against an independent oracle.
