# Self-hosting Cobalt Sync

Use the snapshot server with an existing snapshot vault or a new empty local folder. Keep the data directory and the recovery kit backed up separately. For the pre-snapshot engine, see the [archived beta 11 guide](https://github.com/cobalt-sync/cobalt-sync/blob/0.1.1-beta.11/SELF-HOSTING.md).

## Existing snapshot servers

Keep your current mount, volume name, user, port, and HTTPS endpoint. Back up the database and check the restored copy before changing images. Leave `COBALT_SETUP=0`. Run one writable server per vault. Beta 19 of the plugin can use the beta 18 snapshot server.

## New server

1. Use a fresh project directory with the [Compose file](compose.yaml) and source from the same release. Choose a persistent local volume. The service runs as UID and GID 1000 unless you set `COBALT_SYNC_UID` and `COBALT_SYNC_GID`.
2. Run `COBALT_SETUP=1 docker compose up -d --build`. The default host port is bound to loopback. For remote access, put it behind HTTPS with WebSocket support. Forward the root path and preserve the origin. Use `http://127.0.0.1:8787` only for local testing.
3. Read the private setup code with `docker compose exec cobalt-sync cat /data/setup-code.txt`. Follow the [first device instructions](docs/SNAPSHOT-ACCESS.md#first-device-on-a-new-server). The server deletes the code after the first owner connects.
4. Run `docker compose up -d` with setup disabled. Check `docker compose ps` and verify that the dashboard opens from Obsidian. Connect additional devices from **Settings → Cobalt Sync → Add a device**.

## Private alpha builds

[Private Compose](compose.alpha.yaml) pulls the snapshot image after you authenticate to the registry. Use `COBALT_SYNC_IMAGE` to pin a tested image digest. The floating tag is `snapshot-alpha`. Earlier `alpha` and `pq-alpha` images and volumes are separate. Keep your existing volume mapping when updating.

## Unraid

The [template](templates/cobalt-sync.xml) uses UID 99, GID 100 and a read-only application filesystem. The data directory must be writable by that account on a local pool. Check the actual mapping before installing or updating. Keep SQLite off network shares and the user-share layer. For a new server only, set **Allow first setup** to 1, read the private code from the container console and return the setting to 0 after connecting.

## Storage and backups

The snapshot server stores encrypted file data, the inventory and access settings together in `/data/vault.sqlite`. The older PostgreSQL, object-store and fixed-roster Compose overlays are historical test fixtures. They cannot be used to configure this image.

Automatic copies go under `/data/backups/snapshots`. Compose exposes `COBALT_SYNC_BACKUP_HOURS` (default 24, maximum 720) and `COBALT_SYNC_BACKUP_KEEP` (default 7, maximum 365). Zero for either disables automatic copies. Each verified copy covers the full database, including retained file versions. Monitor free space as changes accumulate. See [recovery](RECOVERY.md) before restoring.
