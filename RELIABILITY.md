# Cobalt Sync reliability matrix

> For the snapshot release, see [setup and access](docs/SNAPSHOT-ACCESS.md) and [server operation](SELF-HOSTING.md). The following material includes the earlier engine and experimental tools.

A green indicator is insufficient. Two devices can agree on the same damaged note. Check each device against a separately generated answer, verify the Obsidian index, then reopen and repeat the checks.

## Two computers

One operator starts the Windows side. The Mac operator joins from a local terminal or agent on the Mac. Swap roles on the second pass. Use the same commit and a local checkout outside synced folders on both computers. Install Node 22.20 or newer, Obsidian and Tailscale. On each computer run `npm ci`, `npm run build:fixtures`, `git rev-parse HEAD` and `tailscale ip -4`. If the Mac CLI is outside PATH, set `COBALT_SYNC_TAILSCALE` to its executable path.

1. Rehearse on one computer with `npm run test:pair`. It launches two isolated Obsidian profiles and a temporary loopback server.
2. With both operators ready, Windows runs `npm run test:pair -- host MAC_TAILSCALE_IP`. Substitute the Mac's private IPv4 address. Pass the printed join command to the Mac operator immediately. It expires in three minutes.
3. Mac runs the printed `npm run test:pair -- join WINDOWS_TAILSCALE_IP PORT`. A different build or round count stops the run. The host listens on its Tailscale IP and accepts only the specified peer. If the tailnet or firewall blocks it, record a blocked run. Do not open a public port.
4. Wait for **both** final PASS lines. Record the commit, fixture hash, OS, Node and Obsidian versions, round counts, elapsed times, file and frame counts and first failed stage. Repeat with Mac hosting and ten rounds on both ends. PowerShell uses `$env:COBALT_SYNC_ROUNDS='10'`. On Mac use `export COBALT_SYNC_ROUNDS=10`. The default is three, the maximum is 30.

The [pair runner](test/pair.mjs) uses a fresh SQLite store, random device identities and temporary vaults under ignored `.lab/`. There is no input for an existing vault or Cobalt account. Keep these profiles and test keys private. The coordinator exchanges public keys, a test key encapsulation and phase markers. Only the sync plugin carries file changes. Close unrelated work before running, since Obsidian can take keyboard focus on launch.

Each round pauses both clients, changes separate lines of one open journal, then writes 32 notes and a multipart binary fixture per side. One computer restarts with uploads queued, alternating each round. Both resume together. Each side checks both counters, every file's SHA-256, exact paths, index membership, history count, held files and queue state. The final cold restart and rescan must each add zero frames. Expect **1 + 66 × rounds** synced files plus one local editor fixture. Resume times include verification and waiting for the other computer. They are not per-edit latency.

## What to run

| ID | Exercise | Pass condition |
| --- | --- | --- |
| P1 | Run the paired drill locally, then Windows ↔ Mac in both host directions. | Both sides pass every round, including a restart with uploads queued. The unit tests in `test/live-edits.test.mjs` force the narrower autosave race. No duplicated text, stale indexes or extra revisions on rescan. |
| P2 | Run `npm run test:schedules` with `COBALT_SYNC_CASES=128` and `COBALT_SYNC_SEED=20261214`. Rotate seeds on subsequent runs. | Three writers survive partitions, reordered branches, duplicate delivery, moves and restart. Every original is recoverable and IDs stay stable. |
| P3 | Run `node --test test/first-sync.test.mjs` and `npm run e2e:setup` with a populated joining vault. | Matching files stay single. New files survive. Conflicts wait for review. Deferring sends nothing. |
| P4 | Run `node --test test/large-vault.mjs test/attachments.test.mjs`. Test 64 MiB and one byte over on a disposable vault. | Incomplete transfers resume. Original bytes return after restart. The oversized file is identified locally and a small neighboring note still syncs. |
| P5 | Run `npm run e2e`, then `npm run e2e:docker` with built-in storage. Repeat with Postgres and S3. | Independent edits converge after a server outage. A third profile reconstructs the vault. A replacement empty server cannot erase local files. |
| P6 | Run `npm run test:conflicts` and `node --test test/deletions.test.mjs`. | Explicit single deletion propagates. Unexpected loss remains local. A rename racing edits preserves content. Validate Markdown, Canvas and other formats against their own rules. |
| P7 | Run `npm run e2e:mobile`, then repeat on a real phone with a disposable vault. Background during upload, change networks, force quit and reopen. | The queue drains on resume, exact bytes survive and browsing unchanged notes creates no changes. Emulation alone cannot pass the phone check. |
| P8 | Run `npm run e2e:recovery` and the pairing tests. On a separate test server exercise a real hardware key and offline removal. | A fresh profile can read both epochs. A removed device cannot rejoin or open later edits. Obsolete kits fail. |
| P9 | Use an isolated quota-limited test volume for a full disk during a save, then restore space and restart. | A visible error stops unsafe progress. Last good versions survive and unsent changes recover. Never fill a workstation's main volume. |
| P10 | Leave one isolated client offline overnight while a peer edits, moves and imports. Rejoin and start a clean third profile. | All three match the expected manifest and histories. Record cold-start duration, process memory, bytes transferred and idle writes for comparison against the same workload on the prior build. |

P1 covers the sync engine with pre-provisioned test identities. P3 and P8 separately cover the shipping onboarding and approval flows. For storage configuration, existing automated coverage and seed replay, see [Testing](TESTING.md).

## Failure protocol

Stop at the first unexplained mismatch. Keep synthetic evidence locally. Share only the stage, version, seed, expected and actual counts or hashes, and a minimal invented example. Preserve the failed run separately from retries. Reduce it to a failing automated test, apply the fix and replay the same case and neighboring scenarios. Mark unavailable platforms **blocked** or **not run**.

A lost or duplicated edit, overwritten independent version, false success, unrecoverable history, disclosure of plaintext or unauthorized access blocks release. A slow result needs a same-machine comparison before attributing it to the product. Track each run separately.

| Commit and fixture | Case and host → peer | Seed or rounds | Expected / actual | Recovery and replay | Outcome |
| --- | --- | --- | --- | --- | --- |
| fc21679 · 56864b66547d | P1 Windows → Windows, loopback | 10 rounds | 661/661 synced files and 87 frames on each side | Both indexes and hashes matched after restart. Rescan added zero frames. | Pass |
| fc21679 · 56864b66547d | P1 Windows → Windows, final runner | 3 rounds | 199/199 synced files and 27 frames on each side | Unchanged history on cold restart and rescan. | Pass |
| fc21679 | P2 Windows | 20261214–20261341 | 128/128 schedules | Replayed after correcting duplicate autosave import. | Pass |
| fc21679 | P4 Windows, large folder and attachment tests | 6 cases | 6/6 passed, 253 files checked in the large folder | Receiver restarted mid-transfer. Standalone 64 MiB boundary drill pending. | Partial |
| fc21679 | P5 Windows native and Docker SQLite | Native, then WSL | 61/61 native checks, 60/60 Docker checks on rerun | Two Docker runs timed out when WSL stopped the daemon. Keeping WSL open for the test fixed both-client disconnects. External storage pending. | Partial |
| | P1 Windows → Mac, then Mac → Windows | 3 then 10 rounds | 199 then 661 files per side | | Pending |
