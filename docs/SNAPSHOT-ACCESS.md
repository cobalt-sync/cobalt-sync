# Snapshot setup, security and recovery

Already syncing? Keep your existing server and devices. Beta 19 of the plugin also works with the beta 18 snapshot server. Reopen your vault to load the new settings. You can find **Open dashboard** in Cobalt Sync settings and in the command palette. The public dashboard page only explains how to sign in.

## First device on a new server

1. Use a fresh local data volume. Keep the service behind your HTTPS endpoint with WebSocket support. For testing on the same machine you can use `http://127.0.0.1:8787`.
2. In a checkout of this release run `COBALT_SETUP=1 docker compose up -d --build`. The server only offers setup in an empty data directory. Leave this option off during normal use.
3. Read the private code with `docker compose exec cobalt-sync cat /data/setup-code.txt`. The code works once and is deleted when the signed database is created. Anyone with the code and access to the unclaimed service can become its first owner.
4. In an unconnected vault open **Settings → Cobalt Sync → Set up a new server**. Enter the server address, setup code and name. Save your kit in a password manager or another secure location outside the vault. Starting sync can upload files already in this vault.
5. On a fresh Compose install, run `docker compose up -d` without the setup flag to return to normal operation. If initial setup was interrupted after the database was created, use the saved recovery kit.

## Open the dashboard

On a connected owner device choose **Open dashboard**. On mobile, tap **Open in browser**. Use the private link once within two minutes. It grants access to that owner’s dashboard, so keep the link private. Browser sessions expire after five minutes. Open a fresh link after changing security settings.

Choose **Add passkey** or **Set up authenticator**. The first method enables verification for the dashboard, new devices, kit display and recovery. Keep an independent second method in case you lose one. Once enabled, the last method cannot be deleted. A recovery kit alone cannot restore a protected vault. Sign-in methods from the earlier server are separate. Check the methods shown here before relying on them.

## Pair or recover

- For a device you own, choose **Add a device** on an owner device. If prompted, verify in your browser and return to Obsidian. In an empty local vault on the new device, choose **Scan QR code** or **Paste link**. Review the server and enter the eight digits on the owner device. This grants full owner access. The link works once within five minutes.
- Choose **View recovery kit** on an owner device to save another copy. To recover, use **Use recovery kit** in a new vault and choose the text file or enter the recovery key and server. If prompted, verify and return to Obsidian. The new device downloads the current snapshot.

## Remove a device

After adding a sign-in method, open the dashboard from a different owner device. Match the device name and short identifier, choose **Remove** and confirm. Removal disconnects that device and blocks future sync, closes dashboard sessions and cancels outstanding invitations. Its public key remains available to verify existing files. A removed device keeps its local copies and any keys already stored there. Removal does not rotate vault encryption keys or remotely wipe files. If a lost device also holds a sign-in method, secure that method and remove it from the dashboard using a different method you control.

## Backups

Automatic backups continue on schedule after a restart. Failed or interrupted copies are removed, and verified copies are kept up to the configured limit. They sit on the same disk as the live vault by default, so keep another copy elsewhere.

Sign-in methods and device blocks are stored in the vault database. Protect server backups accordingly. A backup reflects access as of its creation. Check access before bringing a restored copy online. A rollback to a server without this access policy would ignore device blocks and verification. Never run older builds against a protected vault.

## Local verification

Run `npm run build`, `npm test` and, with Playwright Chromium installed, `npm run test:release`. The release suite exercises startup, settings, sign-in, passkeys, authenticator setup, recovery and removal using a temporary local vault and a virtual authenticator.
