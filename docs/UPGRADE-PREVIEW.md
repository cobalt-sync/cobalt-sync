# Cobalt Sync upgrade preview

The private BRAT release `0.1.1-beta.12` adds an optional file check to the existing sync engine. It keeps your pairing, history, preferences and queued edits. No server change or device reset is needed. It does not migrate the vault or speed up new device setup.

## Check this device

1. Update Cobalt Sync through BRAT and reopen the same vault. Confirm that Community plugins shows `0.1.1-beta.12`. If Cobalt asks you to pair again, stop and check the vault and plugin ID.
2. Open **Settings → Cobalt Sync** directly and scroll just below **File history**. Look for **Sync upgrade preview**. The setting may be absent from Obsidian's settings search.
3. Let sync reach **Up to date**. The plugin builds an encrypted inventory after three quiet seconds. **Index saved** means the inventory is ready.
4. Tap **Check files** to compare the supported files on this device with the synced versions. The check reads attachments too. An edit or disconnect can interrupt it. Wait until sync finishes before trying again.

**Local files matched** applies only to the files checked on this device. Other devices can still have unsent edits. If the check reports a difference, back up any offline drafts separately before rescanning or reviewing file history.

The plugin stores file IDs, paths, revision IDs, sizes and hashes in a separate encrypted `upgrade-preview/` directory inside the plugin folder. It keeps the index on this device. The normal sync engine continues sending edits and deletions. A matching checkpoint lets the preview reuse the saved index. A change can require another walk through the file metadata.

## Test the BRAT package

Run the following from the repository root with the pinned dependencies and desktop Obsidian installed. Place the verified beta.11 release files and checksums in `.lab/beta-11/` first. The test creates a disposable vault with a generated account and a loopback server. It exercises a paused upload, an attachment, the phone layout, a simulated index write failure and a rollback after an edit.

```sh
(cd .lab/beta-11 && shasum -a 256 -c SHA256SUMS)
npm run lint
npm run build
node --test test/*.test.mjs test/large-vault.mjs
node test/upgrade-obsidian.mjs
```

To test the downloaded draft, set `COBALT_BRAT_BUILD` to the directory containing the three verified release files when running the last command.

## Roll back to beta.11

Keep your original installation files, recovery kit and backups of the vault and server. Pause BRAT auto-updates or pin the older version before rolling back. Close Obsidian and restore only the matching beta.11 `main.js`, `manifest.json` and `styles.css` in the existing plugin directory. Leave the directory, credentials and state intact. Beta.11 ignores the separate preview index. Reopen the vault and confirm the same device and sync status.
