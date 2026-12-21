# Recovering a snapshot vault

## Replace a device

Use an empty local vault. On an owner device, select **Settings → Cobalt Sync → Add a device** and follow the [pairing instructions](docs/SNAPSHOT-ACCESS.md#pair-or-recover). If no device is available, use **Use recovery kit** on the new device. A protected vault also requires a registered sign-in method. Keep a second method and an independent copy of your files.

## Restore a server

1. Preserve the current data directory, including any SQLite side files. Record the container version and mount. A recovery kit alone cannot reconstruct a lost server database.
2. Locate the newest intact snapshot covering the required edits. A successful automatic copy has both `vault.sqlite` and `verified.json`. Copy it to separate local storage. Preserve any later edits separately.
3. With the matching image, verify a **copy** before using it. Replace the example directory and image below. A successful check prints the sequence number and counts.

```sh
docker run --rm --network none --read-only \
  -v /path/to/copied-snapshot:/check:ro cobalt-sync:local \
  node --input-type=module -e '
    import { inspectCopy } from "./server/paired-backup.mjs";
    const { sequence, files, objects } = inspectCopy("/check");
    console.log({ sequence, files, objects });
  '
```

4. Compare the result to the backup record and expected inventory. Start a separate isolated test with a writable copy, no published port and setup disabled. Confirm the container is healthy. Review device access, revoked devices and sign-in methods as of that backup.
5. Stop the old writer before serving a restored copy. Preserve the offline original until device access and recent edits have been verified. Backups on the same disk do not protect against losing that disk.

Older releases used different storage and recovery procedures. The [historical recovery notes](https://github.com/cobalt-sync/cobalt-sync/blob/0.1.1-beta.11/RECOVERY.md) apply to the previous engine only.
