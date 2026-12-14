# Operating and releasing Cobalt Sync

[Product plan](PLAN.md) · [Security design](SECURITY-DESIGN.md) · [Local demo](DEVELOPMENT.md)

## Product identity

HDS Studios LLC publishes **Cobalt Sync** under the **Cobalt** brand. The plugin ID, package name, Compose service and CLI are all `cobalt-sync`. [The repository](https://github.com/cobalt-sync/cobalt-sync) builds the plugin and self-hosted server from the same revision.

[Private alpha builds, trial checklist and Unraid submission](ALPHA.md)

## Current deployment

The [Compose file](compose.yaml) builds [the local image](Dockerfile) as `cobalt-sync:local` with a pinned Node 24 base and production dependencies. It uses a read-only root and writable storage at `/data`. Normal installations pair through a setup link. Only the [test overlay](compose.lab.yaml) mounts a fixed public roster and restricts the published port to loopback. See [Self-hosting](SELF-HOSTING.md) for setup and backup instructions.

## Database choice

SQLite is the default. The [server](server/sync-server.mjs) keeps events in SQLite and larger encrypted pieces in local files under a persistent Docker volume. Keep this volume on local storage. Preserve the data directory when upgrading.

PostgreSQL and S3-compatible storage are available as [optional backends](SELF-HOSTING.md#bring-your-own-database-or-object-storage). Use one server instance per vault. Multiple simultaneous server instances still need cross-process notifications.

## Intended install

**Operator promise.** One versioned image for Linux amd64 and arm64, one persistent data directory, one HTTP port behind HTTPS, no separate database, email provider or object store. The same binary serves the API, WebSocket upgrades and a minimal account and operations panel. The eventual command should be `docker compose up -d` with a downloaded release manifest. Preserve a local-only bind by default. Expose remote access through a trusted proxy, ideally [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) for a private homelab, or a reverse proxy with a public certificate for invited users. Neither route requires collaborators to handle a database or token.

| Operator input | Default and behavior |
| --- | --- |
| Data location | Named volume or a dedicated local SSD-backed directory owned by the container UID. Test locking, free space, writability, fsync and restore on startup. Never point this at an Obsidian vault. |
| Service address | Port 8787, bound privately. Wizard validates a stable canonical HTTPS origin, callback route and WebSocket PATH from an actual joining device. Trust forwarded headers only from configured proxies. |
| Registration | Closed until the local host claim. Invite-only afterwards. The operator can configure SSO later. No plaintext secrets in the template or persistent logs. |
| Storage and retention | Show actual encrypted usage, quota, reserved headroom, trash and next pruning date. Pause new large imports first when space runs low. Never quietly erase history to complete an upload. |
| Backups | Ask for a separate destination, retention and schedule. Default nightly, plus a verified snapshot before migrations. Report the last successful restore exercise separately from backup success. |

**First-run diagnostics.** Fail with an actionable message for read-only data, two writers, invalid public URL, a proxy dropping upgrade headers, clock issues, invalid database schema or missing data after a mount change. The deployer gets a “Test from another device” link. No operator fields for sync intervals, chunk size or replication algorithms. A connectivity problem never asks anyone to delete a local vault.

**Data layout.** Use a single writer process per data directory with an exclusive startup lock. Put metadata, memberships, signed envelopes and delivery log in SQLite WAL mode. Put immutable ciphertext chunks on the same local filesystem under opaque IDs. Use staging and garbage collection directories. Verify bytes, flush the blob, rename, then transactionally publish its reference. A failed transaction leaves reclaimable orphan data. No live SQLite over SMB/NFS or concurrent replicas. [SQLite WAL](https://www.sqlite.org/wal.html) requires shared host coordination. For a larger deployment, specify an external transactional database and object store only after measured contention requires it.

**Visibility.** Separate liveness from readiness. Readiness checks durable storage, schema, exclusive writer and minimum space. Publish aggregate queue age, transfer rate, retries, store size, integrity result and backup freshness. Keep metrics private. Use bounded logs with no vault names, usernames, note content, paths, codes or keys. The current lab provides a liveness endpoint only.

## Upgrades, backups and failure drills

1. Verify the image signature, supported protocol range and disk budget. Use a pinned immutable release. Export a consistent database snapshot with the [SQLite backup API](https://www.sqlite.org/backup.html), then copy the exact immutable ciphertext objects referenced by that snapshot while garbage collection is pinned. Include the public instance identity, configuration and separately protected operator service secrets. Keep client recovery material offline and separate.
2. Store a signed inventory and checksums in a second failure domain. Keep historical versions even when clients propagate an unwanted deletion. Restore monthly to a fresh isolated volume. Test reading a note, a large file, version history and a deleted note using a trusted device. A usable backup requires both server data and a working decryption path.
3. Drain writes, run schema migrations under lock and restart. Support the current and previous client protocol where safe. Refuse an unsupported version without touching local data. Do not retire a revision format until offline clients have a migration path.
4. On failure, stop writes. Restore the last matching image and consistent snapshot to a new directory. Keep failed data available for investigation. Announce the restored server generation to clients. Require checkpoint comparison and import of any newer client branches before enabling destructive operations. A server rollback never commands a device to erase newer notes.
5. Test power loss at every commit boundary, full disk during upload, missing volume mount, failed backup, a second instance and a failed migration. Set initial objectives of less than 24 hours between independent backups and a verified one-hour restore for the reference 10 GB vault. Measure before publishing those promises.

## Unraid Community Applications

Test the [single-container Docker template](templates/cobalt-sync.xml) on a trusted LAN. Verify with the [official submission portal](https://ca.unraid.net/submit) at release.

- Build a public, signed multi-architecture image with SBOM, provenance, versioned tags, a compatibility matrix and an upgrade guide. Validate a clean install on actual Unraid hardware. Never ship a development registry placeholder.
- Use an active public GitHub template repository, an OSI-approved root license, a root `ca_profile.xml` containing a nonempty Profile, real support and project links, and one version 2 Docker XML template. Include Repository, Name, Overview, Category, Icon, TemplateURL, Support, Project, WebUI and a beta flag during trials. See [submission requirements](https://ca.unraid.net/submit/help), [repository format](https://ca.unraid.net/submit/help/repository-xml) and [field reference](https://ca.unraid.net/submit/help/xml-field-reference).
- Default to bridge networking with a private upstream port and no privileged mode, Docker socket or host filesystem access. Supply one application data mapping under the chosen pool's appdata share, outside array mover activity. Confirm the host path has correct ownership for the non-root UID. Document UID/GID handling, permissions repair and how to reach HTTPS setup. Keep unsafe direct HTTP limited to a non-sensitive local instructions screen.
- Run clean install, reboot, update, backup, restore and uninstall while preserving appdata. Validate and scan after each meaningful XML edit, preview the listing, handle duplicate checks and submit for review. Publication requires a real release, maintainer account and approval. The alpha image is private. The template is for private testing until submission and approval.

## Plugin distribution

The [Cobalt organization](https://community.obsidian.md/users/cobalt-sync) owns the public profile. The plugin is still in private testing.

1. Keep the version in [manifest.json](manifest.json), [package.json](package.json) and the npm lockfile in sync. Use three numbers with no `v` prefix. Update [release notes](.github/plugin-notes.md) for the build. The default branch must contain the same manifest that users install.
2. Run **Actions → Draft Obsidian release → Run workflow** on `main` and enter the exact version. The [workflow](.github/workflows/plugin-draft.yml) builds and tests the plugin, then creates an unpublished draft with three individual install files and SHA-256 checksums. It never publishes a release. Compare the checksums against a fresh build. Never ship `.lab/plugin/`, which can load test keys from disk.
3. Test the draft on real devices. The community build excludes the experimental desktop recovery helper and its Node HTTP dependency. Run the [physical device checklist](TESTING.md#physical-device-checklist) on iOS and Android. Verify the minimum app version, pairing, approval, recovery, device removal and reconnects. Complete the security and backup checks below.
4. After approval for public distribution, publish the reviewed source and matching release. In the [Community directory](https://community.obsidian.md), connect GitHub, choose **Plugins → New plugin**, enter the public repository URL and select **Cobalt** as owner. Check the README disclosures, icon, screenshots and payment category. When hosted plans become available, select **Optional payment** and update the account and pricing disclosures.
5. Resolve the [automated review](https://docs.obsidian.md/community-directory/manage-entry) findings before publishing the listing. For a rejected release, fix the source and increment the version. Confirm a clean install from Obsidian and an upgrade from the previous build.

## Release checks

1. **Desktop.** Run the [conflict suite](TESTING.md) on each supported OS from a clean install. Check filesystem normalization, offline edits and recovery after a restart.
2. **Mobile.** Run the phone emulation suite, then test [Obsidian on physical devices](https://docs.obsidian.md/plugins/mobile). Check camera permissions, app suspension, interrupted transfers, reconnects and the photo picker on iOS and Android.
3. **Private builds.** The repository runs validation and a private alpha workflow. Add macOS once it passes locally. The plugin draft workflow is manual. Add a protected server release workflow with signed multi-architecture images before public distribution. Rehearse a private prerelease and clean upgrade first. The validation workflow has read-only repository permissions. The alpha publisher has package write access.
4. **Distribution.** Release the reviewed plugin artifacts before submitting the [community directory listing](https://docs.obsidian.md/Plugins/Releasing/Submit%20your%20plugin). Test the production server and backup/restore on Unraid, then submit its template through [Community Applications](https://ca.unraid.net/submit/help). Keep both submissions separate from routine CI.

## Release criteria

| Area | What to verify |
| --- | --- |
| Collaboration | Check typing, cursor positions, composition, local undo, selections and multiple panes with five editors. |
| Storage | Test large vaults, interrupted writes, case-only renames, storage failures and recovery on a fresh device. See [recovery](RECOVERY.md). |
| Attachments and plugins | Check resumable uploads, embedded files, external edits, exclusions and file formats used by other plugins. |
| Identity | Verify signed membership, recovery without a trusted device, device removal and key rotation. Confirm that account access alone cannot unlock a vault. |
| Compatibility | Exercise low disk space, interrupted upgrades and full restores across supported desktop and mobile systems. |
| Security and distribution | Resolve findings from an independent review, test backup and recovery on Unraid, and check release signatures and installation instructions. |

**Reliability targets, to measure.** Use a reproducible corpus with 10,000 notes, 10 GB of mixed attachments and a separate stress case with 100,000 tiny files. Run randomized operations across 2–5 clients for 10,000 seeds with duplicate, lost and reordered messages, long partitions, clock skew and deliberate app kills. Include offline rename versus edit, delete versus edit, two independently created daily notes, split panes, external formatting and cutoff during compaction. Compare hashes, item identities and review branches after quiescence. Any silent loss, unauthorized disclosure, spurious mass deletion or falsely clean status blocks release.

Aim for p95 remote typing below 250 ms on a healthy 50 ms RTT connection, p95 cursor motion below 200 ms and no editor stall above 50 ms attributable to sync during bulk transfer. Limit memory by open documents and bounded chunks. Test five new users pairing without instructions. Target under a minute after plugin installation and successful recovery without an operator handling a vault key. Run a two-week soak on disposable data before opt-in use with a duplicated real vault. No single benchmark or scripted E2E run substitutes for this gate.
