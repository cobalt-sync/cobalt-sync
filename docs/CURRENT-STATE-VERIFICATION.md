# Checking a large vault for offline changes

The [alpha replica](../shared/current-replica.mjs) checks two different things. A trusted author signs a fresh challenge over the saved inventory root. This confirms the remote snapshot. It says nothing about edits to files on this phone while the app was closed.

The active note is checked first against its digest in the authenticated local journal. The background pass prioritizes size and timestamp differences where Obsidian has indexed them, then checks every remaining file by SHA-256 and lists the vault to discover new paths. On a mismatch the replica reads the file again, checks stability and reconciles it against a fresh remote view. The plugin can service queued saves between comparison groups. A scan observes files at different times, so edits during the scan still need the live change queue.

## How much can a sample tell us?

With a fixed population of N files, K changed files and n uniformly selected files without replacement, the chance of finding at least one change is

`1 − choose(N − K, n) / choose(N, n)`

This is conditional on a particular number of changed files. A clean result does not supply a probability that the vault is clean. The [calculation](../test/bench/current-sampling.mjs) checks the formula by enumerating all subsets of populations up to ten files. The [results](../evidence/current-sampling.json) use 100,000 files.

| Files changed | Check 300 | Check 3,000 | Checks for at least 95% detection |
| ---: | ---: | ---: | ---: |
| 1 | 0.3% | 3% | 95,000 |
| 10 | 2.96% | 26.26% | 25,886 |
| 100 | 25.96% | 95.25% | 2,950 |
| 1,000 | 95.12% | >99.99% | 298 |

Uniform sampling is useful for early warning about widespread problems. After prioritizing suspected changes, use the size of the remaining population for N. A small change in an otherwise ordinary note can still evade the sample.

## What the spot checks cost

The [isolated device experiment](../evidence/current-verification.json) used 100,000 fresh files totaling 622,942,226 bytes, including 10,000 PNGs. The [comparison harness](../test/ios-current/verify.mjs) tested the regular mobile disk adapter over a WebKit bridge and a test-only Swift helper. The latter streams file bytes into CryptoKit in groups of up to eight paths and returns one SHA-256 digest per path. The plugin’s installed DataAdapter interface has no equivalent native hashing method.

| iPhone 18 Pro Simulator, one run | 300 files | 3,000 files |
| --- | ---: | ---: |
| WebKit mobile disk adapter | 237 ms | 1,690 ms |
| Native helper in the test host | 28 ms | 281 ms |

Both paths checked the same uniformly drawn subset without replacement. The first 300 checks are included in the 3,000. The times include idle scheduling and exclude setup, sample selection, rechecking the remote root, finding new names and loading the local journal. Separately opening and decrypting that journal took 557 ms. These are simulator observations with warm files. The physical phone completed an experimental native audit in 56.58 seconds, then locked during the WebKit run. That test timed out. There is no paired physical speedup measurement.

To show a concrete failure mode, the test deliberately replaced a PNG outside the sample with a different valid PNG of the same length and restored its timestamp to within 0.01 ms. All sampled files matched. Both comparison methods then rejected the original digest and confirmed the replacement digest when checking the changed file directly. The deliberate exclusion demonstrates a possible miss. It does not estimate the miss rate.

## Rotating checks in the isolated alpha

The [plugin](../plugin/current.ts) starts the active-note check after layout. It checks newly opened notes, live edits and incoming updates independently of the background queue. On a clean restart the first background pass loads the remaining encrypted pages, builds the name index and prioritizes differences in Obsidian’s file list, sizes and timestamps. The actual directory walk still runs at the end to discover unindexed paths.

The [queue](../shared/current-sweep.mjs) draws up to 300 other files without replacement. With timestamp hints, the plugin gives three turns to files modified in the last seven days and one to older or undated files while both groups have work. Selection is uniform within each group. If one group empties, the other gets all the turns. Completed positions determine the next turn even after a restart. The uniform sampling probabilities above do not describe this mixed queue.

The plugin targets 100 ms per ordinary batch. After 75 ms it stops scheduling new groups, leaving 25 ms for outstanding work and the checkpoint. The replica drains groups of up to eight and services live changes between them. It budgets 4 MiB per batch using previously installed sizes. A larger file or a file with unknown size gets a turn alone. These are soft limits. A changed file can be bigger than expected, and an individual read can take longer. The limits exclude startup, index loading, suspected changes, the final directory walk and mandatory or explicit full checks.

The replica saves one coverage bit per installed row in the encrypted journal head. At 100,000 files the bitset takes 12,500 bytes before encoding and encryption. Checkpointing does not rewrite the index pages. The first batch in a process pays the cost of loading the index. Subsequent batches reuse the work list while the installed projection stays the same.

Each change to the installed rows carries progress forward only for the same slot and unchanged immutable row at the same position. An interrupted batch can repeat. A committed batch survives reopening, including after unrelated saves. New or replaced versions go back into the queue. A mismatch outside the priority set records the need for a full pass before reconciling the edit. The full pass also checks previously visited rows. A normal save already confirmed during a comparison does not cause that escalation. The snapshot plugin schedules these checks automatically. **Show sync status** reports progress.

While checking, the plugin shows the outstanding count where available. It pauses for one second after the first sample and during recent editing. Otherwise it schedules the next slice after 16 ms, with additional idle yields during work. A quiet open vault starts another sweep on the hourly timer. A clean restart resumes any outstanding sweep or begins the next one if the last sweep finished. New files, conflicts and pending writes can require more work.

A completed sweep covers the versions observed at different times. An offline edit that preserves the size and timestamp of an already visited file can wait for the next sweep, a live event, an explicit check or opening that file. Coverage is scheduling information only. The disk precondition for replacement and stable reads for publication remain mandatory.

## Background work with time and byte limits

The [isolated Obsidian test](../evidence/current-budgeted-obsidian.json) tracked the paths read across two plugin loads. The phone layout checked 300 files, restarted, then checked another 280. All 580 paths were distinct and the remaining count fell from 702 to 422. A save also reached the desktop while background reads were blocked.

The [isolated WebKit test](../evidence/current-budgeted-device.json) ran twice on the iPhone 18 Pro Simulator with the same 100,000 synthetic files, including 10,000 PNGs. Each run checked all 622,942,226 bytes without repeating a completed file across three restarts. One 12 MiB attachment ran alone. The simulator has no Obsidian timestamp index, so the [replica tests](../test/current-replica.test.mjs) check the age split separately.

| Time reserved | Ordinary batches over 100 ms | Median | 95th percentile | Entire sweep |
| ---: | ---: | ---: | ---: | ---: |
| 0 ms | 439 of 461 | 104 ms | 121 ms | 52.06 s |
| 25 ms | 19 of 608 | 79 ms | 95 ms | 52.90 s |

In the second run the three active-note checks on restart took 11, 9 and 10 ms. The first background batch including index loading took 980 ms. Ordinary batches exclude the first after each open and the final directory walk. These are elapsed times including idle yields and checkpoint writes. They exclude app launch, fixture setup, network travel and the plugin's pauses between batches. Each configuration ran once with a different random order. The shorter batches spread the same work over more checkpoints.

## Earlier fixed-size restart tests

The [desktop Obsidian integration](../evidence/current-rolling-obsidian.json) used isolated desktop and phone layouts. The plugin was disabled between batches with 702 files left. After it reloaded, the next batch left 402. The test also verified a save during a blocked batch, a reconnect, offline editing and missing-file review.

The [iPhone 18 Pro Simulator runs](../evidence/current-rolling-device.json) used 100,000 individual synthetic files including 10,000 PNGs. Both runs checked all 100,000 paths exactly once in 334 slices, with new client instances after 300, 600 and 49,800 files. Each instance separately checked the active note. No real phone or Obsidian iOS vault was used for this test.

In the final run, the active-note checks after the three interruptions took 10, 10 and 11 ms. The first background slice took 2.52 s including index loading. Across 329 ordinary batches of 300 files the median was 140 ms and the 95th percentile was 185 ms. These ordinary batches exclude the first batch after each open and the final directory walk. The complete test took 53.40 s including checkpoint writes and idle yields, with no extra plugin timer delays. These timings exclude test app launch and fixture creation. Rotation saves repeated work after an interruption. A complete sweep still reads all file contents.

The [replica tests](../test/current-replica.test.mjs) cover checkpoint failure, restart during escalation, previously checked files changing, newly indexed files, live saves during comparisons and forced full checks.

## Reproduce locally

Run the following from the repository root. The fixture generator prints a workload directory. Set `workload` to that generated directory and use the resulting test project as described in the [device instructions](CURRENT-STATE-DEVICES.md#reproduction).

~~~sh
node test/bench/current-sampling.mjs
node --expose-gc --max-old-space-size=8192 test/bench/current-decade.mjs --fresh-only --size 100000 --stage-vault
project=$(node test/ios-current/prepare.mjs --compare --payload "$workload/payload")
~~~

Use `--budgeted` in place of `--compare` to run the plugin's current limits with three restarts. Use `--rolling` for the earlier fixed-size queue, or `--samples-only` for the spot checks and hidden-image experiment. Run `npm run e2e:current -- --out evidence/current-budgeted-obsidian.json` for the two desktop Obsidian profiles.

The test app works entirely in its temporary container. Remove the generated project, workload and app when finished. Only the aggregate reports belong in the evidence directory.
