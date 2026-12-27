# Run the server with Docker

One container, one data folder. One server holds one vault. You need Docker with Compose, a local disk, and HTTPS with WebSocket support for your other devices. On Unraid, use the [Unraid guide](unraid.md).

## Set up a new server

1. Make a folder, download the Compose file and start the server with setup allowed.

   ```sh
   mkdir cobalt-sync && cd cobalt-sync
   curl -fsSLO https://raw.githubusercontent.com/cobalt-sync/cobalt-sync/main/compose.yaml
   COBALT_SETUP=1 docker compose up -d
   ```

2. Read the setup code. It works once.

   ```sh
   docker compose exec cobalt-sync cat /data/setup-code.txt
   ```

3. [Give it an HTTPS address](#https).

4. [Install the plugin and connect the first device](index.md#2-install-the-plugin) with that address and the code.

5. Start the server again without setup.

   ```sh
   docker compose up -d
   ```

If setup stopped halfway, run it again. If the server was already created, connect with the recovery kit.

## HTTPS

The server listens on `127.0.0.1:8787`, so only that computer can reach it. Put one of these in front. Forward the whole site, including WebSockets. Do not open port 8787 to the internet.

**Tailscale** keeps the server private to your own devices. Install Tailscale on the server and on every device, then run this on the server. It prints the address.

```sh
tailscale serve --bg 8787
```

**A reverse proxy** with your own domain, for example [Caddy](https://caddyserver.com), which gets the certificate itself:

```text
notes.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

A proxy that runs in its own container cannot reach `127.0.0.1` of the server. Put both containers in one Docker network and forward to `cobalt-sync:8787`.

To try Cobalt Sync on the server’s own computer only, use `http://127.0.0.1:8787`.

## Settings

Put these in a file named `.env` beside `compose.yaml`, then run `docker compose up -d`.

| Setting                              | Default         | Meaning                                                                                      |
| ------------------------------------ | --------------- | -------------------------------------------------------------------------------------------- |
| `COBALT_SYNC_VERSION`                | `beta`          | Image to run. `beta` is the newest release. Set one, such as `0.1.1-beta.32`, to stay on it. |
| `COBALT_SYNC_DATA`                   | a Docker volume | Data folder. It must be on a local disk and belong to the user below.                        |
| `COBALT_SYNC_UID`, `COBALT_SYNC_GID` | `1000`          | User and group that run the server.                                                          |
| `COBALT_SYNC_PORT`                   | `8787`          | Port on `127.0.0.1`.                                                                         |
| `COBALT_SYNC_BACKUP_HOURS`           | `24`            | Hours between backups, up to 720. Zero turns them off.                                       |
| `COBALT_SYNC_BACKUP_KEEP`            | `7`             | Backups to keep, up to 365. Zero turns them off.                                             |

## Update

Plugin and server can be updated in either order. Release notes say if a release needs more.

1. Let your devices finish syncing.
2. Note the version you have now, in case you go back. Nothing is printed for a version you built yourself.

   ```sh
   docker inspect -f '{{index .Config.Labels "org.opencontainers.image.version"}}' cobalt-sync
   ```

3. Stop the server and copy its database, so you can go back. Continue only if this prints `Saved`.

   ```sh
   docker compose stop
   docker compose run --rm cobalt-sync sh -c 'umask 077
     d=/data/before-update-$(date +%Y%m%d-%H%M%S)
     mkdir "$d" && cp -p /data/vault.sqlite* "$d"/ && echo "Saved $d"'
   ```

4. Get the new image and start it. Leave setup off.

   ```sh
   docker compose pull
   docker compose up -d
   ```

5. Check `docker compose ps` and that a device says **Up to date**.

Once everything works, you can delete older `before-update` folders. A newer database does not always work with an older server, so follow [these steps to go back](recovery.md#go-back-to-an-older-server-version).

## Backups

The server checks and saves a copy of the whole database every 24 hours and keeps 7. The first one is made soon after your first sync. The dashboard shows the last one, and errors are in the container log. A failed backup is tried again after an hour.

They are in `/data/backups/snapshots`, on the same disk. **Copy them to another place:**

```sh
mkdir -p cobalt-backups
docker compose cp cobalt-sync:/data/backups/snapshots/. ./cobalt-backups
```

Before you need one, read [how to restore](recovery.md#restore-the-server-from-a-backup).

## Change the server address

Move the data folder, or point the new name to the same server. Then on each device choose **Disconnect** and connect again: the first with **Use recovery kit**, entering the recovery key and the new address, the others with **Add a device**. Save a new recovery kit, since it contains the address.

Passkeys are tied to the host name and stop working. Before moving, make sure you have an authenticator. Otherwise [clear the sign-in methods](recovery.md#lost-every-sign-in-method).

## Without Docker

With Node 22.20 or later, in the [source](https://github.com/cobalt-sync/cobalt-sync):

```sh
npm ci --omit=dev
mkdir data
COBALT_SETUP=1 DATA_DIR="$PWD/data" node server/main.mjs
```

The setup code is in `data/setup-code.txt`. After connecting the first device, start it again without `COBALT_SETUP=1`. `BACKUP_DIR` chooses another folder for backups.
