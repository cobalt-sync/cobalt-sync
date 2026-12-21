# Cobalt Sync beta 19 audit

## Scope

The review covered the repository, the installed plugin files and both Linux image architectures. Automated checks parsed 213 JavaScript and TypeScript files plus five inline scripts, checked import targets, and examined JSON, YAML, shell, Swift, XML, SVG, CSS and local documentation links. Manual review focused on startup, pairing, filesystem access, backup scheduling, packaging and deployment configuration. This is a release audit. Independent security review and physical device testing remain separate work.

## Findings and changes

| Area | What changed | How to check |
| --- | --- | --- |
| Docker | The image now includes the 28 source modules reachable from the server and backup worker, both license files and six direct production dependencies. PostgreSQL and object-store clients stay in development. | `npm run build` compares the import graph with the Docker context and dependencies. The image smoke test compares actual files against the list. |
| Deployment | Replaced obsolete CLI checks, separated the snapshot image tag, corrected the new Unraid data path and made first setup opt-in. Existing installations keep their existing volume mapping. | Run [image checks](../scripts/smoke-image.sh) for both architectures and [template checks](../scripts/check-unraid.sh) on AMD64. |
| Server | The first automatic backup retries while setup is unfinished. Long schedules use bounded timers so the 720-hour setting cannot overflow a Node timer. | [Timer tests](../test/snapshot-schedule.test.mjs) cover delayed readiness, long intervals, disabling and cancellation. An isolated container also produced a verified scheduled copy on disk. |
| Plugin | Startup defers storage until the layout is ready and checks keys in a worker when available. Removed the recurring migration cache scan, older recovery UI, retired routes and unused styles from the installed files. Desktop filesystem imports are guarded. | The build checks both bundles for retired code. `npm run test:release` exercises the packaged settings, dashboard, enrollment, restore and startup. |
| Dependencies | Resolved the development dependency advisories. | Both `npm audit` and `npm audit --omit=dev` reported zero known vulnerabilities at release review. This check covers npm packages only. |

## Verification

- All 363 standard tests passed on Node 22 and Node 26. All four packaged release tests passed. Five additional transfer and guided tests passed, including 253 synthetic files. The site passed nine viewport sizes.
- A disposable device ran the published beta 18 plugin, then beta 19 against a local copy of the beta 18 server code. It retained the device record and local snapshot and reached **Up to date**. A separate photo test decoded a synthetic invitation and confirmed that the QR decoder stayed unloaded until use.
- Linux ARM64 and AMD64 passed setup, device enrollment, restart with setup disabled, and backup verification. The Unraid template ran under UID 99 and GID 100 with the application filesystem read-only and Linux capabilities dropped. AMD64 ran under emulation. These were isolated tests, with no changes to the live server or personal vault.

The Windows run exposed a teardown error in the test harness. The affected tests now close client connections and SQLite handles before removing temporary directories.

## Backup growth experiment

Run `node test/bench/snapshot-backups.mjs` to reproduce the [isolated storage test](../test/bench/snapshot-backups.mjs). Five local runs kept 45 notes and five 512 KiB synthetic image files. Every fifth edit replaced image bytes. Each copy opened with its original signed snapshot root.

| Edits | Server check for an unchanged root | Verified copy | Database copy |
| ---: | ---: | ---: | ---: |
| 0 | 5.54 µs | 32 ms | 2.96 MB |
| 100 | 4.75 µs | 149 ms | 14.32 MB |
| 500 | 5.33 µs | 612 ms | 59.73 MB |

These are medians from one Mac. The unchanged check measures the local database call with a known snapshot root. It excludes network traffic, Obsidian startup and device verification. Changed snapshots and writes still process the current inventory, so more live files can add work.

## Remaining work

1. **Backup size and duration grow with retained history.** The server keeps superseded encrypted objects and publications. [Backup verification](../server/paired-backup.mjs) reads the complete archive. The copy limit controls the number of successful backups only. Failed copies can also consume space. Monitor free space and backup duration, keep an independent copy and test restores. A bounded retention design needs recovery and offline-device tests before any history can be discarded.
2. **Earlier engines still have source and regression fixtures.** The production entry points are [paired-only.ts](../plugin/paired-only.ts) and [main.mjs](../server/main.mjs). Historical code, benchmarks and evidence remain available for comparison. Some original record identifiers are required to read existing signed records. The build checks keep retired setup flows out of the release.
3. **Three lint warnings remain.** Two settings tabs use dynamic controls that Obsidian cannot index in global settings search. Only the snapshot tab ships. The third warning concerns local trash. Remote deletions deliberately stay recoverable even when the local preference allows permanent deletion.
4. **Live operations require separate verification.** The health endpoint reports availability. It cannot establish backup freshness or restorability. Follow the [restore guide](../RECOVERY.md) on an isolated volume.
