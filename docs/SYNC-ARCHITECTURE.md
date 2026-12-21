# Cobalt Sync architecture plan: flat cost over years

Status: historical design, 2026-12-19.

> The [clean alpha design](CURRENT-STATE-SYNC.md) supersedes the periodic snapshot, cutover frame and build sequence below. This document preserves the original constraints, alternatives and validation scenarios. Beta.11 still uses the original feed.

This plan comes from four independent reviews: server, device data path, convergence, and an adversarial review of what grows over time. A fifth reviewer critiqued the combined plan, and its fixes are folded in below (marked †).

## The contract

No operation may get slower, heavier or larger as years pass. Cost may grow only with:

- **V**: the vault's current size;
- **R**: the recent change rate;
- **W**: the retention window, which is fixed;
- **M**: the current members.

It must never grow with **Y** (years), total edits, total frames or members who have been removed.

| Operation | Device cost | Server cost |
|---|---|---|
| Startup | Read `head.json` and the path-to-id map, which is O(V) at ~100 B per file. A background check runs O(V) on in-memory stats. † | O(log RW) |
| Local edit (one coalesced frame) | 1 sign + 1 note write + 1 bucket mark | 1 verify + 1 append |
| Incoming change | 1 verify + apply to one file + 1 bucket mark | O(log RW) per page |
| Catch up after a gap g | min(O(R·g), reset = changed buckets) | Same |
| New device | O(V + R·W), streamed, with bounded memory | Same |
| Snapshot | O(buckets changed since the last snapshot), on a desktop | Store the changed objects |
| Login | O(rotations since my epoch + current roster) | Same |
| Storage | O(V) plus unsent changes | O(V + R·W) |

## Principles

1. **The server orders everything.** Devices apply frames in seq order, and seq is the only notion of "later". This is already true.
2. **Devices keep only current state.** Per file that means the current content (a Yjs state for notes, a content hash for attachments), its path, its version, and the last seq applied. Devices also keep unsent changes and their log position. The server keeps history.
3. **Receivers never judge; they apply.** Any merge decision that needs an old version is made once, by the author, before the frame is sent. Every receiver then applies the frame with rules that read only current state, so drift cannot start.
4. **One mechanism for snapshots, checks and repair.** A snapshot root carries the 256 bucket fingerprints. Comparing against a root is the drift check, and loading buckets from a root is the repair.

## Device design

**Remove:** `history/`, `index/`, `pieces/` after apply, `kept/`, `base.json`, `projection.json`, `marks.json`, the 30-day window, `fork`, `mergeHeads`, parent-keyed `effects`, the `applyChange` result-hash rejection, `staleParent`, and ML-DSA signatures on files that stay on the device. Local files use the device AEAD key that `drafts/` already uses.

**State on disk:**

- `state/b/00..ff.bin`: 256 buckets keyed by a hash of the file id. Each is AEAD-sealed and holds that bucket's file records `{id, path, kind, version, contentHash, size, mtime, seq, deleted?}` plus the bucket hash.
  - A deleted record is dropped once its seq falls below the server floor. †
- `state/notes/<id>.bin`: Yjs state, loaded only when the note is opened.
- `state/head.json`: `{seq, epoch, chain, 256 fingerprints}`. It is written last and is the commit point.
- `outbox/` and `drafts/`: unchanged.

**Writes:** dirty buckets are flushed together every ~2 s and when the app goes to the background. Each write goes to a temp file and is then renamed, and directories are created once. A record's `seq` makes replay after a crash idempotent.

**Confirmed state and unsent edits:** buckets and fingerprints change only through frames from the server, including our own frames when they come back. Unsent edits are an overlay of outbox plus drafts on top. Nothing is skipped when comparing fingerprints.

**Fingerprints †:**

- When a bucket is flushed, hash its sorted records `(id, path, contentHash, version)` and store that hash inside the bucket file. The bucket is rewritten whole anyway, so this costs nothing extra, it survives a crash, and unlike XOR it cannot cancel out.
- Never hash encoded Yjs bytes.
- When a root is pending, the device stops applying a page exactly at `covers` so it can compare at that seq.

**Startup:**

1. Read `head.json` and the outbox list.
2. The app is ready.
3. In the background, one bucket per idle tick, compare records with `app.vault.getFiles()` stats, which Obsidian holds in memory. Hash a file only when its mtime or size changed.

**Memory:** open notes, an LRU of about 20 note states, the path-to-id map (~100 B per file), and one page of at most 64 frames or 4 MB. Nothing is pinned per frame.

**Incoming attachments** stream piece by piece into a temp vault file, which is then renamed. No local piece archive is kept.

**Typing:** coalesce adaptively. Send every 5 s when the note is edited by one person, and about every 1 s while another device has it open (presence already reports this). Each frame carries a 4.6 KB signature, so 300 ms is too costly. † Write the draft at most once a second.

**Outbox:** an unsent full-text entry also stores its base text until the server acknowledges it. That is the author's common ancestor for the 3-way merge. †

## Deterministic rules

Every frame carries `base`: the version of the file the author started from.

| Frame | Rule (uses current state only) |
|---|---|
| Live text edit (Yjs, same generation) | Apply to a clone of the current doc. If nothing is left pending, keep the clone. Otherwise drop the frame; the author re-sends. |
| Full-text edit (outside Obsidian, or an author-side merge result) | The author computes the Yjs update and ships its bytes, so receivers never diff and every device gets identical structs. † If `base` equals the current version, apply the bytes. Otherwise keep the current text and add a conflict copy. A re-sent text equal to the current text is a no-op. † |
| Attachment or raw file | If `base` equals current, replace. Otherwise keep both, and the later seq becomes the copy. |
| Create / Rename | One naming rule †: the earliest seq that claims a folded path (`fold()`, case-insensitive) keeps it. A later claimant gets a suffix. A rename bumps the version, so a concurrent delete is ignored and the rename wins. |
| Delete | If `base` is not current, ignore it (the concurrent edit wins). Otherwise mark deleted. |
| Edit after delete | A full-text or raw frame recreates the file. A Yjs edit on a deleted file is dropped and the author rebases. |
| Key rotation and members | Frame validity is judged by the epoch and membership in effect at its seq. |

**Author-side merging:** before sending, the author pulls to head, which it already does. If the file moved past its base, the author has both versions. It runs the line merge or makes the same-span decision (one intact winner plus a conflict sibling) and sends the result as a full-text frame against the current version. The only thing left to receivers is the sub-second race between that pull and the push. Live Yjs edits merge at the character level there, which is accepted under "same-word edits are the user's problem". Full-text and raw frames fall back to a conflict copy through `base`.

**Conflict copies** are created without a frame:

- id: `H(loser frame id ‖ "conflict")`
- name: `<name> (conflict <device> <seq>).<ext>`, then the usual collision suffix

Every device derives the same copy.

**Receivers never guess about other devices †:** a stale frame is dropped and the author's outbox re-sends it. A receiver never decides that an author is gone.

## Bounding Yjs growth

- **Client ids stay random per session †.** A stable id could reuse clock numbers after a crash, or collide when a vault folder is copied to another machine. Generations bound the state-vector growth instead.
- **Generations.** When a note's state is more than ~4× its text size, **and no other device has the note open** †, a device sends `rebase{file, generation+1, textHash}`. At that frame's seq, every device rebuilds the doc from the text with `clientID = H(file ‖ seq)`, which gives identical structs everywhere.
  - A Yjs frame on an older generation is stale. Receivers drop it, and its author re-sends the edit as a full-text frame.
  - If a receiver's text does not match `textHash`, it repairs that bucket from the latest root. It never rebuilds from its own text. †
  - Two concurrent rebases: the later seq is stale.
  - `effects` are dropped at each rebase.
- **Pending structs:** apply updates to a clone. If anything stays pending, discard the clone and take the stale path. Pending state is never stored.

## Server design (needs one redeploy)

Two stores:

- **log**: small frames, kept for the retention window only.
- **objects**: content-addressed sealed blobs of at most 4 MiB. These hold attachment pieces and snapshot buckets. Upload and download go over WebSocket `put`/`get`, deduplicated by id and hash.

**Pieces move out of the log.** A change frame carries a plaintext `refs: [objectId]`. The server already sees which pieces come before which frame, so this leaks nothing new.

**Snapshot root:** a log frame of kind `snapshot`.

- Plaintext: `{covers: seq, refs: [256 bucket objects]}`.
- Sealed under the current epoch key: chain hash at `covers`, epoch, and the 256 bucket hashes.
- Each bucket object holds the records plus a reference to each note's Yjs state object. Each attachment record holds its piece refs and the piece key (envelope keys). †
- Snapshots are incremental: only buckets that changed are uploaded, and unchanged buckets keep their object id.

**Trust:**

- A root is *confirmed* only after a second device reaches `covers`, compares all 256 fingerprints, and posts a small signed `confirm{root}`.
- Retention and new devices use confirmed roots only.
- If a device disagrees, it repairs the mismatched buckets and the server flags the root as disputed. A drifted device can't poison everyone, and a disputed or stuck floor is shown on the server status page. †
- **Single-device vault †:** the device confirms its own root after recomputing every bucket hash from scratch at `covers`.

**Who writes snapshots:**

- The server's `head` reply sets `snapshotDue` once the tail since the last root exceeds ~2,000 frames or 32 MiB.
- The first caught-up idle desktop takes a 10-minute lease using the existing atomic `records.add` with expiry.
- Phones write snapshots only when no desktop has been seen for 7 days. †

**Retention:**

- The floor is the `covers` seq of the second-newest confirmed root, and at least 7 days back.
- Rows below the floor are range-deleted, and seq numbers are never reused.
- A daily mark-and-sweep keeps objects reachable from the retained roots and retained frames. Deletes wait longer than the backup retention period.

**Behind the floor:** `pull(after < floor)` returns `{reset, root}`. The device compares fingerprints, downloads only the buckets that differ, and pulls the tail. Its unsent edits are re-sent as full-text frames through the `base` rule.

**Login and membership:**

- The client sends its epoch, and the server returns only the rotations after it, each stored as its own record.
- Removed members are dropped from the roster once no retained frame or root is signed by them.
- Old epoch keys are kept only for epochs that still have frames in the tail.
- **After a key rotation †,** the next snapshot re-seals all 256 buckets and piece keys under the new epoch. Piece bytes stay as they are, under their own keys, so old epoch keys are never needed after that.

**Server housekeeping:**

- Remove the startup full scan and blob sweep; these move into the daily job.
- Back up without blocking: from a separate connection or by copying the WAL, not a synchronous `VACUUM INTO` on the event loop.
- Add an index on `records.expires`.
- Send stored frame text as is on pull.
- Route presence only to devices that have that note open.

## Paths that must stop replaying from frame 1

- The receipt fallback in `channel.ts`.
- The rebuild when local history is shorter than `feed.json`.
- The index-damaged re-check.
- The feed chain starting at frame 1.

Each of these becomes: anchor at the latest confirmed root's `(seq, chain)` and re-bootstrap from it.

## UI consequences

- **Timeline and version history:** fetched from the server, paged, for one file at a time. Never built from local state.
- **Sync details:** use running counters instead of loops over every file.

## Fast join: snapshots plus history on demand (next milestone, revised 2026-12-20)

> **Review outcome (2026-12-20): do not build this on the current engine.**
>
> Three reviews agree. With the current engine:
> - Receivers still read a file's whole history in `fork`/`mergeHeads` (`merge.mjs:12-20`) and in first sync's `older()`.
> - Backfill hops are unbounded for devices that sync rarely.
> - Deleted and renamed files need their full name history.
>
> The fix is to ship stage 1's current-state rules first: `base` on frames, author-side merges, deterministic conflict copies, and no history-dependent merging. Join then becomes "load root and pull", and history on demand is needed only for the timeline UI.
>
> New order: stage 1, then server (stage 3), then join from root (stage 4). Generations (stage 2) can follow.
>
> Kept from the server and trust review:
> - Roots, confirms and cursors live outside the log, as signed object envelopes, so beta.11 devices don't stop.
> - Confirm compares text hashes, not Yjs bytes.
> - FeedGuard is anchored with H(S-1) and H(S).
> - Pruning waits until every member is on v2.
> - Pieces are copied into objects before pruning.
> - Object keys are added to the blob keep set.

**Requirement (owner):** a new device loads current state and never replays the log from frame 1. Join time must not grow with years.

**Superseded design.** The first design, "snapshot at a stable point T" (cursor frames, minimum over members, detachment), was reviewed and found unsound:

- A device can sequence an edit after T that names a parent older than T's heads. Every device that joined from the snapshot would then stop for good.
- The fixes it needed were per-row verified seqs, detaching authors, rollback, and format changes. That is too much machinery.

**Design: any seq can be a snapshot, and history stays on the server.** Revisions live on the server. A device that lacks one fetches it when needed, bounded by the snapshot interval. This is the owner's model: devices hold what they have, and the server is the source of truth.

**Snapshot at S** is written by a caught-up desktop about every 2,000 frames or 32 MiB, under a 10-minute lease. It holds:

- Per live file: name heads and body heads at S, with full revision metadata (id, file, path, kind, parents, patch, imported, text, hash, size, device, at, seq, plus inline bytes or the piece list).
- Notes: the `packNote` state of each body head, stored as its own content-addressed object. It already includes effects.
- Pieces at or before S that no op at or before S references yet.
- Profiles.
- Tombstones (folded path → file, deleted seq), so that first sync into a stale folder doesn't bring deleted files back. Also a few recent body hashes per file, so `older()` still recognises stale copies.
- `S`, `H(S-1)` and `H(S)`, which anchor FeedGuard.

Records go into 256 buckets keyed by file id. Only changed buckets and changed note objects are uploaded again.

**Confirm.** A second device that has caught up with S downloads the root through the joiner's own load path. It compares (id, heads, size, text hash) per file, never Yjs bytes, and posts `confirm` or `dispute`. A vault with a single device self-confirms after a full recompute.

**Join:**

1. Ask for the newest confirmed, undisputed root.
2. Load its buckets: head revisions become revisions with `order = seq` and pinned anchors.
3. Write `feed.json {S, H(S), prev H(S-1)}`.
4. Pull from S-1, checking that frame S reproduces H(S).

**History on demand.** A frame after S can name a parent, other or piece that the device doesn't have. This happens rarely, for example when an offline device edits a stale version. The apply pauses, and the device:

1. Asks the server for the missing revision's frame by id, which gives its seq q.
2. Takes the newest root R with R.S < q, loads the needed file's heads from R, and fetches frames (R.S, q] to replay just that file. This is bounded by the snapshot interval. A stale hop repeats this.
3. Adds those revisions as historical only. They get `order = seq` and anchors. Current heads and the projection are not touched.

Everything stays a pure function of the log and the roots, so receivers still agree. There are no cursors and no member bookkeeping, and no frame format changes. Old devices are unaffected because roots live outside the log.

**Engine changes:**

- `order` is the frame seq.
- Historical add mode.
- Revisions without a source frame: `bytes`, `loadBytes` and `warm` use the snapshot record.
- Snapshot anchors are pinned. They are exempt from `keep()` pruning and from deletion on build error, and are downloaded again on failure.
- Count offset by S, and receipts at or below S are treated as known.
- A missing parent becomes a backfill request instead of a throw.

**Forgetting (bounded device storage)** comes later, on the same mechanism. A device may drop frames older than the newest confirmed root, because anything it needs again can be fetched on demand.

**Server (one redeploy):**

- Separate signed object envelopes: `object`, `root`, `confirm`, `dispute`.
- `put`, `get {ids}`. `get` also serves log frames by id with their seq.
- `range {after, until}`.
- `root` (the newest confirmed root, cached).
- Lease through `records.add`.
- `head` adds `{root, due}` for v2 sessions only.
- Object keys are added to the startup blob keep set.
- No pruning in this milestone.

## Build order

Each stage is a beta, and all devices update together.

1. **Client, no server change.** This stage adds a **cutover frame**. Frames below the cutover seq still go through the legacy reconciler, so a device joining later replays old frames exactly as before. † The legacy code is deleted in stage 4, once retention has removed those frames. Until then, a new device replays the whole log with bounded memory (O(total frames) time). That is acceptable as a stopgap.
   - Local state without signatures.
   - Buckets plus `head.json`, with startup from in-memory stats.
   - Streamed apply with bounded memory.
   - `base` on frames, author-side merging, deterministic conflict copies.
   - Remove history-dependent merging.
   - Stable Yjs client ids.
   - Adaptive coalescing.
   - Confirmed fingerprints, posted as small checkpoint frames until roots exist.
2. **Client, Yjs generations** (`rebase` frames).
3. **Server redeploy (Unraid).** Objects store, refs, snapshot roots plus confirm, lease, retention floor plus reset, GC, rotations-since-epoch, housekeeping.
4. **Client on the new server.**
   - Bootstrap from a root, chain anchor, reset path.
   - Pieces as objects.
   - Server-backed timeline.
   - Remove all replay-from-1 paths.

The frame format changes in stage 1. A device must refuse frames from a newer format and show "Update Cobalt" rather than misapply them.

## Validation (the bar for each release)

- **Simulator, 3 years, 10,000 notes, 5 devices.** Weekly checks require zero drift (files and fingerprints) and **flat trends**: the regression slope over years must be about zero for startup, per-edit write bytes, per-incoming-change time, peak memory, and device and server storage.
- **New device joins at year 2:** bounded memory and time O(V).
- **Device offline beyond retention:** reset path, unsent edits preserved.
- **Deliberately corrupted bucket:** detected at the next root and repaired.
- **Poisoned snapshot:** never confirmed and never used.
- **iOS killed mid-flush:** restart is idempotent.
- **Phone benchmark:** ML-DSA-87 sign and verify, and catch-up time for 2,000 frames.
- **Crash before the draft flushes, then restart and keep editing:** no clock reuse and no divergence. †
- **Same rename and create racing on case-insensitive paths:** every device picks the same names. †
- **Single-device and phones-only vaults:** roots get confirmed and the floor advances. †
- **Daily note edited 50 times a day for 3 years:** state stays within ~4× its text.
