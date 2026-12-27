# Recovery

- [Replace a lost device](#replace-a-lost-device)
- [Lost every sign-in method](#lost-every-sign-in-method)
- [Files that need a decision](#files-that-need-a-decision)
- [Restore the server from a backup](#restore-the-server-from-a-backup)
- [Go back to an older server version](#go-back-to-an-older-server-version)

Two things protect you, and you need both. The **recovery kit** lets a new device join. **Server backups** contain the encrypted files. A kit without a database restores nothing. Without any device or kit, nobody can decrypt the database.

## Replace a lost device

With another connected device, choose **Settings → Cobalt Sync → Add a device** there. Then remove the lost one in the dashboard.

Without one, install the plugin on the new device, choose **Use recovery kit** and select the file, or enter the recovery key and the server address. If the vault has a sign-in method, you are asked for it.

## Lost every sign-in method

Run this on the server. It removes all passkeys and the authenticator. Removed devices stay removed.

```sh
docker exec cobalt-sync node server/reset-sign-in.mjs
docker restart cobalt-sync
```

Then open the dashboard from a connected device and add a new method.

**No connected device either?** If you never removed a device, the recovery kit now works without a sign-in method. If you did, allow the kit for one use within 30 minutes:

```sh
docker exec cobalt-sync node server/reset-sign-in.mjs --allow-kit
docker restart cobalt-sync
```

A removed device knows the same recovery key, so use the kit right away.

## Files that need a decision

**Settings → Cobalt Sync** lists them.

- **Missing on this device.** They were deleted outside Obsidian, for example in Finder or Explorer. **Put back** downloads them again. **Delete everywhere** moves them to the trash folder of your other devices.
- **To check.** A file was renamed or changed in two places in a way that has no clear answer. Rename the file here to continue.
- **Not synced.** The file type, name or size isn’t supported. It stays on this device only.
- **Note (conflict 1a2b3c4d).** Two devices changed the same words. Copy what you need and delete the extra note.

## Restore the server from a backup

Restore only if the server’s data is lost or damaged. It is not a way to get an older text back, because your devices put their newer text back.

**Before you start,** every device needs plugin 0.1.1-beta.28 or later and one finished sync with it. Older versions can overwrite newer notes with those in the backup. The server needs 0.1.1-beta.28 or later too.

Automatic backups are folders named `snapshot-…` in `/data/backups/snapshots`. A complete one contains `vault.sqlite` and `verified.json`. The highest number is the newest.

1. Stop the server and open a shell on its data. This works with Docker and on Unraid, wherever the data folder is.

   ```sh
   docker stop cobalt-sync
   docker run --rm -it --network none --volumes-from cobalt-sync \
     --user "$(docker inspect -f '{{.Config.User}}' cobalt-sync)" \
     "$(docker inspect -f '{{.Config.Image}}' cobalt-sync)" sh
   ```

   The next two steps are typed in that shell.

2. Choose a backup and check it. This prints the number of files. If it prints an error, choose another backup.

   ```sh
   ls /data/backups/snapshots
   BACKUP=/data/backups/snapshots/snapshot-1766500000000
   node --input-type=module -e '
     import { inspectCopy } from "./server/paired-backup.mjs";
     const { sequence, files } = inspectCopy(process.argv[1]);
     console.log({ sequence, files });' "$BACKUP"
   ```

3. Set the current database aside and put the backup in its place. Do not delete the old one. If this prints `Ready`, type `exit`. If it doesn’t, check the name in `BACKUP` and try again. If there is no `/data/vault.sqlite` left, leave out the `mv` line.

   ```sh
   umask 077
   OLD=/data/before-restore-$(date +%Y%m%d-%H%M%S)
   test -s "$BACKUP/vault.sqlite" && mkdir "$OLD" &&
     mv /data/vault.sqlite* "$OLD"/ &&
     cp "$BACKUP/vault.sqlite" /data/vault.sqlite && echo Ready
   ```

4. Start the server.

   ```sh
   docker start cobalt-sync
   ```

5. Open Obsidian on every device soon, and let each finish syncing. Then check the device list in the dashboard.

### Use a backup from another place

Do this before the steps above. On a new server or an empty data folder, first create the container as in the setup guide, but leave setup off. It stops with “No vault”, which is expected.

```sh
docker stop cobalt-sync
docker run --rm --network none --user 0 --volumes-from cobalt-sync \
  "$(docker inspect -f '{{.Config.Image}}' cobalt-sync)" \
  mkdir -p /data/backups/snapshots
docker cp snapshot-1766500000000 cobalt-sync:/data/backups/snapshots/
docker run --rm --network none --user 0 --volumes-from cobalt-sync \
  "$(docker inspect -f '{{.Config.Image}}' cobalt-sync)" \
  chown -R --reference=/data /data/backups
```

### What happens to newer notes

- Each device puts back what it changed, renamed or created since the backup.
- If a note was also changed elsewhere after the restore, both texts are kept.
- Notes deleted since the backup come back.
- A device added since the backup has to be added again. A device removed since then has access again until you remove it.
- Let all devices finish before you restore another time. Until the device that wrote a newer note reconnects, others can show the older text.
- Backups made before 0.1.1-beta.28 do not record what they contained. Newer text is then kept as a conflict copy beside the older note.

## Go back to an older server version

Use the copy you made before the update. An older server must not open the newer database, so change the version last.

1. Stop the server and open a shell on its data, as in [step 1 above](#restore-the-server-from-a-backup).

2. Choose the copy and put it in place. If this prints `Ready`, type `exit`. If it doesn’t, check the name in `COPY` and try again. If there is no `/data/vault.sqlite` left, leave out the `mv` line.

   ```sh
   ls -d /data/before-update-*
   COPY=/data/before-update-20261227-141500
   ```

   ```sh
   umask 077
   OLD=/data/after-update-$(date +%Y%m%d-%H%M%S)
   test -s "$COPY/vault.sqlite" && mkdir "$OLD" &&
     mv /data/vault.sqlite* "$OLD"/ &&
     cp -p "$COPY"/vault.sqlite* /data/ && echo Ready
   ```

3. Start the older version. Do not use `docker start`, which would start the newer one again.
   - **Docker:** set `COBALT_SYNC_VERSION` in `.env` to the version you came from and run `docker compose up -d`.
   - **Unraid:** edit the container, change the end of **Repository** to that version, such as `:0.1.1-beta.32`, and choose **Apply**.

Devices then [put back newer notes](#what-happens-to-newer-notes) as after a restore. A note changed since the update can appear twice, as a conflict copy.
