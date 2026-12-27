# Self-hosting

One container, one data folder. You need Docker, HTTPS with WebSocket support for other devices, and a local disk. One server holds one vault.

## Set up a new server

1. Get the source of the release you want to run and start it with setup allowed.

   ```sh
   COBALT_SETUP=1 docker compose up -d --build
   ```

   It listens on `127.0.0.1:8787`. Put a reverse proxy or a private network such as Tailscale Serve in front of it for HTTPS. Forward the whole site, including WebSockets.

2. Read the setup code. It works once.

   ```sh
   docker compose exec cobalt-sync cat /data/setup-code.txt
   ```

3. [Install the plugin](README.md#install-the-plugin). In Obsidian, choose **Settings → Cobalt Sync → Set up a new server** and enter the address, the code and your name. Notes already in this vault are uploaded.

4. Save the recovery kit outside your vault, for example in a password manager.

5. Start the server again without setup.

   ```sh
   docker compose up -d
   ```

6. Choose **Open dashboard** and add a passkey or an authenticator. Add a second one in case you lose the first. The last one cannot be removed in the dashboard.

If setup stopped halfway, run it again. If the server was already created, connect with the recovery kit.

## Add and remove devices

**Add.** On a connected device choose **Add a device**. On the new one, install the plugin and choose **Scan QR code** or **Paste link**. Type the eight digits it shows on the first device. The link works once, within five minutes. Notes on both devices are combined. If a note with the same name differs, both are kept.

**Remove.** Open the dashboard on another device, choose **Remove** and confirm. This needs a sign-in method. The removed device keeps its own copy of your notes. See [what removal does and does not do](SECURITY-DESIGN.md#removing-a-device).

**Disconnect.** **Settings → Cobalt Sync → Disconnect** stops syncing on this device and keeps its notes. Remove the old entry in the dashboard afterwards.

A vault can have up to 100 added devices. Removed ones count.

## Change the server address

Move the data folder, or point the new name to the same server. Then on each device choose **Disconnect** and connect again: the first with **Use recovery kit**, entering the recovery key and the new address, the others with **Add a device**. Save a new recovery kit, since it contains the address.

Passkeys are tied to the host name and stop working. Before moving, make sure you have an authenticator. Otherwise [clear the sign-in methods](RECOVERY.md#lost-every-sign-in-method).

## Update

Plugin and server can be updated in either order. Release notes say if a release needs more.

1. Let your devices finish syncing.
2. Make a copy of the database. `docker stop` first, so the copy is complete.

   ```sh
   docker stop cobalt-sync
   cp -a /path/to/data /path/to/data-before-update
   ```

3. Get the new source, then run `docker compose up -d --build`. Keep the same data folder, user and port, and leave setup off.
4. Check `docker compose ps` and that a device says **Up to date**.

To go back, restore that copy with the version it came from. A newer database does not always work with an older server.

## Unraid

Use the [template](templates/cobalt-sync.xml). It runs as user 99, group 100.

- Put the data folder directly on a pool, such as the template’s `/mnt/cache/appdata/cobalt-sync-snapshot`. SQLite is not safe on `/mnt/user` or on a network share. The log warns about it.
- Set **Allow first setup** to 1 for a new server only. Read the code with `cat /data/setup-code.txt` in the container’s console, and set it back to 0 after connecting.

- To update, stop the container, copy the data folder, then choose **Force update**, or change **Repository** to the image of the new release. Keep the data path and the other settings.

## Backups

The server checks and saves a copy of the whole database every 24 hours and keeps 7. The first one is made soon after your first sync. The dashboard shows the last one, and errors are in the container log. A failed backup is tried again after an hour.

`COBALT_SYNC_BACKUP_HOURS` (up to 720) and `COBALT_SYNC_BACKUP_KEEP` (up to 365) change this. Zero turns backups off. In the Unraid template they are called **Hours between SQLite backups** and **SQLite backups to keep**.

They are in `/data/backups/snapshots`, on the same disk. Outside Docker, `BACKUP_DIR` chooses another folder. **Copy them to another place.** Before you need one, read [how to restore](RECOVERY.md#restore-the-server-from-a-backup).

## What syncs

Notes, canvases, bases, `.txt`, `.csv`, `.json`, images (PNG, JPEG, GIF, WebP, AVIF), PDF, audio (MP3, M4A, OGG, WAV) and video (MP4, MOV, WebM), up to 64 MB each. Names that some systems do not allow, such as `What next?.md`, stay on their device. Settings shows how many files are not synced, with names and reasons. Obsidian settings, themes and plugins are not synced.

## Problems

| You see                          | What to do                                                                                             |
| -------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Offline · trying again           | The server cannot be reached. Check the address in a browser, your VPN and the container.              |
| Sync paused                      | The message or the developer console says why. It keeps trying.                                        |
| Review files                     | Open Settings → Cobalt Sync. See [files that need a decision](RECOVERY.md#files-that-need-a-decision). |
| This device was removed          | Choose **Disconnect**, then connect again.                                                             |
| This device’s keys are missing   | Choose **Disconnect**, then connect again. Your notes stay.                                            |
| Setup needs an empty data folder | The message names the file in the way.                                                                 |
