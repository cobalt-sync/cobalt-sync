# Recovery

- [Replace a lost device](#replace-a-lost-device)
- [Lost every sign-in method](#lost-every-sign-in-method)
- [Files that need a decision](#files-that-need-a-decision)
- [Restore the server from a backup](#restore-the-server-from-a-backup)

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

These commands use a data folder on the server. Set the first three lines to match yours. `99:100` is the usual user on Unraid, the Compose file uses `1000:1000`.

```sh
DATA=/mnt/cache/appdata/cobalt-sync-snapshot
BACKUP=$DATA/backups/snapshots/snapshot-1766500000000
OWNER=99:100
IMAGE=$(docker inspect -f '{{.Config.Image}}' cobalt-sync)
```

1. Check the backup. It prints the number of files.

   ```sh
   docker run --rm --network none --read-only --user $OWNER \
     -v "$BACKUP":/check:ro "$IMAGE" node --input-type=module -e '
       import { inspectCopy } from "./server/paired-backup.mjs";
       const { sequence, files } = inspectCopy("/check");
       console.log({ sequence, files });'
   ```

2. Stop the server and set the current database aside. Do not delete it. The `-wal` and `-shm` files belong to it and must not stay beside the restored one.

   ```sh
   docker stop cobalt-sync
   mkdir "$DATA/before-restore"
   mv "$DATA"/vault.sqlite* "$DATA/before-restore/"
   ```

3. Put the backup in place and start.

   ```sh
   cp "$BACKUP/vault.sqlite" "$DATA/vault.sqlite"
   chown $OWNER "$DATA/vault.sqlite"
   chmod 600 "$DATA/vault.sqlite"
   docker start cobalt-sync
   ```

4. Open Obsidian on every device soon, and let each finish syncing. Then check the device list in the dashboard.

With a named Docker volume, find the folder with `docker volume inspect`.

### What happens to newer notes

- Each device puts back what it changed, renamed or created since the backup.
- If a note was also changed elsewhere after the restore, both texts are kept.
- Notes deleted since the backup come back.
- A device added since the backup has to be added again. A device removed since then has access again until you remove it.
- Let all devices finish before you restore another time. Until the device that wrote a newer note reconnects, others can show the older text.
- Backups made before 0.1.1-beta.28 do not record what they contained. Newer text is then kept as a conflict copy beside the older note.
