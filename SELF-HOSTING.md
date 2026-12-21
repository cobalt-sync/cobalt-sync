# Self-hosting Cobalt Sync

> **Using snapshot sync?** Follow [Snapshot setup, security and recovery](docs/SNAPSHOT-ACCESS.md). The instructions below describe the earlier server.

Use disposable vaults with synthetic data. Cobalt Sync has not had an independent security review. You need Docker Compose on the server and Obsidian 1.13 or newer on each device. Building the plugin locally also requires Node.js 22.20 or newer.

**Start fresh.** Use a new test vault, a new Compose project, fresh storage and the matching plugin. [Keep previous installations separate](#upgrade-from-tandem).

## 1. Install the plugin

Use the same version of the plugin and server. If you have a [published release](https://github.com/cobalt-sync/cobalt-sync/releases), download its source code and three plugin files. To build from a checkout instead, run `npm ci` and `npm run build`. The files will be in `dist/`.

Copy `main.js`, `manifest.json` and `styles.css` into `.obsidian/plugins/cobalt-sync/` in each test vault. Restart Obsidian and enable Cobalt Sync under **Settings → Community plugins**.

## 2. Start the server

Using Tailscale Serve? [Set up in the browser](#guided-setup-with-tailscale-serve) to skip the log. Otherwise follow the steps below.

Open a terminal in the extracted source directory. Compose builds the local image `cobalt-sync:local` there.

```sh
docker compose up -d --build
docker compose logs cobalt-sync
```

Open `http://localhost:8787` on the host and enter the setup code from the log. Compose listens only on the server’s loopback interface. For other devices, set up an HTTPS proxy on the server and set `PUBLIC_URL` to its address before pairing. With `PUBLIC_URL` set, the log also includes a QR code and link. Keep these private. A code works once within five minutes while the server has no owner.

Open **Settings → Cobalt Sync → Scan QR code** and point the camera at the code. You can also use your phone’s Camera app or choose **Enter address or link** in Cobalt Sync. If the camera is unavailable in Obsidian, choose a photo of the code. Keep the photo private and delete it after setup. QR codes are read on the device. Enter your name, give the device a recognizable name and select **Set up**. The first device becomes the owner and creates the vault key locally.

Choose **Download kit** to save a plain text file, or print the key. Keep it outside all synced folders. Anyone with the kit and access to the server can restore as an owner. The kit restores access to data you still have on the server. It contains no notes or attachments.

On a new device choose **Settings → Cobalt Sync → Use recovery kit**. Choose the latest text file, or enter your server address and key. Check the address and choose an empty vault if you do not want to share existing files.

### Guided setup with Tailscale Serve

Use a private [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) HTTPS proxy on the same host. Publish the container port only on loopback (`127.0.0.1:8787:8787`). Only use this mode when you trust local processes and can keep other clients from reaching the backend as the proxy. Do not use Funnel or an additional proxy.

1. Choose the owner’s Tailscale login before starting the server. Compute its SHA-256 digest with `printf %s 'owner@example.com' | sha256sum`, substituting the exact login in lowercase without spaces or a newline. Set `TAILSCALE_SETUP_OWNER_SHA256` to the 64 hex characters.
2. Set `TRUST_PROXY=1` and `PUBLIC_URL` to the exact HTTPS origin, including any nonstandard port. Set `TAILSCALE_SETUP_PROXY_IP` to the address the server sees as the proxy. This defaults to `127.0.0.1`. With Docker bridge networking, verify the host gateway using `docker inspect -f '{{range .NetworkSettings.Networks}}{{.Gateway}}{{end}}' cobalt-sync`.
3. Open the WebUI from a device signed in to that account. Select **Set up Cobalt Sync**, then **Create sign-in passkey** (recommended) or **Use an authenticator app**. If you choose the app, scan its QR code and enter the six digits it shows. Enable the plugin, then choose **Open in Obsidian** or scan the QR code on a phone using the same Tailscale account. Save the recovery kit in Obsidian.
4. If you leave before connecting a device, reopen the WebUI. Use your passkey or a fresh authenticator code to get a new link. Only the newest code works, once, for five minutes. Setup codes from logs and the CLI are disabled in this mode.

## 3. Protect sign-in

**If you used guided setup**, you already have a sign-in method. Otherwise, after connecting your first vault, run `docker exec cobalt-sync cobalt-sync login` on the server. Open the private link within two minutes. Choose **Add sign-in passkey** or **Set up** under **Verification codes**. Use the same steps if you previously skipped sign-in or reset security. A link from Obsidian alone cannot register the first method.

On a connected device, choose **Settings → Cobalt Sync → Open dashboard**. On mobile, tap **Open in browser**. If your browser doesn’t open, tap **Copy link** and paste it into your browser. Keep this sign-in link private. It works once and expires in two minutes.

Save the recovery kit somewhere safe. You can restore a new device with that kit alone. Never enter your recovery key on the dashboard.

Keep at least one sign-in method. Add a second one before removing the first. Passkeys need HTTPS or localhost. Once you enable a sign-in method, opening the dashboard from Obsidian and accepting an invitation to join someone else’s vault require additional verification. Removing a device from the dashboard always requires a passkey or authenticator code.

**Owner verification.** Save your kit when you first connect. After that, verify each time you view or replace the kit, enroll a recovery passkey, approve a device, invite someone or remove a device as an owner. Choose **Verify in browser** and return to Obsidian when verified. Signing in to the dashboard earlier doesn’t count. Without a sign-in method, existing devices keep syncing but owner approvals are blocked.

Cobalt shows the kit once during first setup. It closes after 30 seconds or when you switch apps. To reopen it, connect to the server and choose **Settings → Cobalt Sync → Recovery kit → View**. Downloaded files, printouts and clipboard copies remain readable. Protect them separately.

**If someone may have copied your kit**, review the device list and remove unfamiliar devices first. Update the server and every device before using **Replace recovery key**. Save the new kit and enroll recovery passkeys again. Replacement keeps all paired devices connected. It cannot erase copies of notes or keys someone already saved.

## 4. Add a device or invite someone

**With an owner device nearby** choose **Settings → Cobalt Sync → Add a device**. Leave the window open. Enable the plugin on the new device. Use an empty vault or [review an existing one](RECOVERY.md#first-sync). Scan the QR code or paste its link within five minutes. Read the eight digits on the new device. Enter them in Obsidian on the original device and select **Approve device**. Verify in your browser on the original owner device. The new device needs neither a browser nor a recovery key. After three mistakes or a cancellation, create a new link. Your device connects automatically after approval. If you opened the link from outside Obsidian, check the server and choose **Show pairing code** first.

**For a member’s next device**, ask the owner to choose **Invite someone** again. Links issued before the mandatory verification update expire on upgrade. Existing devices stay connected.

**Without a camera**, choose **Enter address or link** and paste an invitation or enter the server address. For an address, choose **Open server in browser → Use sign-in passkey → Open in Obsidian**. Choose **Approve on another device**. If you haven’t set up a sign-in passkey, send a link from a connected device or choose **Use recovery kit**.

**From the dashboard** choose **Add a device**. On the new device open the link in Obsidian or scan the code within five minutes. Choose **Approve on another device**.

1. Open Obsidian on any connected owner device. Tap **Review request** in the notification or in **Settings → Cobalt Sync**. If you don’t see it, choose **Show QR code** on the new device and scan it with the owner device. The code opens the request. It cannot authorize it.
2. Enter the eight digits shown on the new device and choose **Approve device**. Never use a code someone sends you. Verify in the browser on the connected owner device.
3. If you have no connected owner device, choose **Use recovery instead** and open your latest kit or enter the key in Obsidian.

**Sign-in passkeys** open the dashboard and confirm sensitive actions. They cannot decrypt notes. Under **Sign-in passkeys**, you can rename or remove a key. The badge identifies the key used for the current session. Removing a key does not disconnect a paired device.
**Recovery passkeys are experimental and desktop only.** You need the separate desktop build, a compatible browser and a passkey provider or security key that supports WebAuthn PRF. Keep the text kit as a backup.

- **Set up once per vault.** On a connected owner computer, open **Settings → Cobalt Sync → Add recovery passkey**. Give it a name you’ll recognize, like **Blue YubiKey**. Vault owners can see this name. Save and test the new passkey in your browser. Approve with your existing sign-in passkey or authenticator code. Wait for Obsidian to confirm that the passkey was saved and verified.
- **Rename a key.** In the dashboard, choose **Recovery passkeys → Rename**. This changes the name in Cobalt only.
- **Restore on another computer.** Open **Settings → Cobalt Sync → Enter address or link**, enter the original server address, choose **Use recovery passkey** and confirm in your browser. Choose **Start syncing**. You need access to the same credential, either through your passkey provider or on your hardware key. No camera, dashboard sign-in or other paired device is needed.
- **Older servers** require a dashboard link. Choose **Add a device** in the dashboard and open the link in Obsidian. Select **Use recovery passkey**. After upgrading the server, enroll a new recovery passkey to use the address-only flow.

**Invite someone** creates a single-use link valid for three days. Invitees can read and edit the entire vault and its retained history.

## 5. Remove a device

In **Settings → Cobalt Sync → Devices**, select **Remove** next to the device. In the dashboard, select **Remove device** and confirm with a fresh passkey or authenticator code. Changing sign-in methods also requires fresh verification. The last owner device must stay.

The device disconnects immediately. Local files stay on it. Open Obsidian on a remaining owner device to finish changing the vault key. Sync waits until then. Other devices catch up on reconnect. Unused invites expire.

**Print or save the new recovery kit.** Your previous kit and recovery passkeys stop working. Enroll each recovery passkey again. If you dismiss the prompt, open **Settings → Cobalt Sync → Recovery kit** on a remaining owner device.

## Settings

Compose forwards `PUBLIC_URL`, `TRUST_PROXY` and `SETUP_LOG` from your environment or `.env` file. Set `COBALT_SYNC_PORT`, `COBALT_SYNC_DATA`, `COBALT_SYNC_BACKUP_HOURS` and `COBALT_SYNC_BACKUP_KEEP` on the host. The table shows settings inside the container.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PUBLIC_URL` | — | How devices reach the server, e.g. `https://notes.example.com`. Used in setup links, QR codes and passkeys. |
| `TRUST_PROXY` | off | Set `1` behind NGINX, Caddy or Traefik so rate limits apply per visitor. |
| `SETUP_LOG` | on | Set `0` to keep setup codes out of logs; use `docker exec cobalt-sync cobalt-sync setup` instead. |
| `DATA_DIR` | `/data` | Database, file pieces and backups. Must be a local disk. |
| `BACKUP_HOURS` / `BACKUP_KEEP` | 24 / 7 | Built-in SQLite backups. |
| `DATABASE_URL`, `BLOB_URL`, `S3_*` | — | Optional PostgreSQL and S3-compatible storage. See the [storage settings](#bring-your-own-database-or-object-storage). |

## Behind NGINX (custom domain)

Nothing special beyond WebSockets. Set `PUBLIC_URL=https://notes.example.com` and `TRUST_PROXY=1`, then:

```nginx
server {
  server_name notes.example.com;
  listen 443 ssl http2;
  # ssl_certificate … (Let's Encrypt, etc.)
  client_max_body_size 8m;

  location / {
    proxy_pass http://127.0.0.1:8787;
    proxy_http_version 1.1;
    proxy_set_header Upgrade $http_upgrade;     # live sync uses WebSockets
    proxy_set_header Connection "upgrade";
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_read_timeout 1h;
  }
}
```

Caddy does the same, with certificates included:

```caddy
notes.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

Passkeys belong to the domain in `PUBLIC_URL`. If you move to a new domain, add your passkeys again there.

**No domain?** On a home network or [Tailscale](https://tailscale.com), plain `http://192.168.x.x:8787` or `http://100.x.x.x:8787` works: notes are end-to-end encrypted either way. Cobalt Sync refuses plain HTTP to public addresses. Passkeys need HTTPS; `tailscale serve` provides it.

## Commands

Run inside the container. Shell access to the server is what authorizes them.

```sh
docker exec cobalt-sync cobalt-sync status          # set up? how many devices?
docker exec cobalt-sync cobalt-sync setup           # new one-time setup link (empty server only)
docker exec cobalt-sync cobalt-sync login           # one-time dashboard sign-in link
docker exec cobalt-sync cobalt-sync reset-security  # lost every passkey and authenticator
```

## Private alpha builds

The [private build workflow](https://github.com/cobalt-sync/cobalt-sync/actions/workflows/alpha.yml?query=branch%3Adevelop) packages the plugin and server together. Use a successful run for the same revision on both sides. For a fresh local test you can skip the compiler and image build.

1. Download the artifact from that run and extract it. Verify the checksum of `cobalt-sync.zip` against `SHA256SUMS`. Extract the inner ZIP into the test vault’s `.obsidian/plugins/` folder. Restart Obsidian and enable Cobalt Sync.
2. Authenticate Docker to [GitHub Container Registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry#authenticating-to-the-container-registry) with package read access. Keep tokens out of Compose files and shell history.
3. Download [compose.alpha.yaml](compose.alpha.yaml). Set `COBALT_SYNC_IMAGE` to `ghcr.io/cobalt-sync/cobalt-sync:sha-<full commit from the run>` to pin an exact version. The default `pq-alpha` tag follows the latest successful build. Start the stack in a new directory.

```sh
docker compose -f compose.alpha.yaml up -d
docker compose -f compose.alpha.yaml logs cobalt-sync
```

Open [localhost:8787](http://localhost:8787) on the Docker host and continue with step 2 above. This template listens on loopback and uses its own test volume. For access from other devices, configure a trusted HTTPS reverse proxy and set `PUBLIC_URL` to the address they can reach. Keep your setup code private. Stop the test stack with `docker compose -f compose.alpha.yaml down`. Keep the volume for your next run.

## Unraid

The [Unraid template](templates/cobalt-sync.xml) is for private testing. See the [release checklist](ALPHA.md#unraid-community-applications) before submission.

Use a fresh local pool folder such as `/mnt/cache/appdata/cobalt-sync-pq` for `/data`. The template runs as UID 99 and GID 100. Give that identity write access to the new directory. Keep the database off network shares and `/mnt/user`. Use the plugin ZIP and image from the same commit. Keep port 8787 private. For passkey sign-in use HTTPS and set `PUBLIC_URL` to the exact origin your devices can reach.

Before using real notes, run the [personal trial](ALPHA.md#personal-trial) on a disposable vault. Verify a new device can restore old and new files after removal, then restore a separate copy of the database and file pieces on an isolated host.

## Back up

Save a consistent SQLite snapshot from `backups/` or run `pg_dump` for PostgreSQL. Then copy `blobs/` or the matching object bucket. Database snapshots alone omit large attachments. Protect backups and server logs. Device names and authenticator secrets can be present even though note content is encrypted. Test restoration on an isolated server. An older backup may also restore access for removed devices.

## Upgrade from Tandem

This experimental build cannot upgrade a classical vault in place. Keep the old plugin, matching image, data, recovery kit and backups together. Use the instructions bundled with the old release to open or export that vault.

For a PQ2 trial, start from an empty directory and new volumes, database and bucket. Give it a separate server address or port. Copy only disposable sample notes and attachments to a new vault. Do not copy plugin state or pair an existing installation. Save the new kit. Old history stays with the old build. Fresh encryption cannot retroactively protect captured copies.

## Server storage

The server keeps one folder, `/data` in the container:

| Path | Contents |
| --- | --- |
| `events.sqlite` | Append-only log: sequence, frame id, SHA-256, size, and frames up to 64 KiB |
| `blobs/<ab>/<id>-<sha256>.frame` | Larger frames (encrypted file pieces), written durably before the row commits. Named by content, so a forged retry can never overwrite one |
| `backups/events-<time>.sqlite` | Compacted copies of the database, every `BACKUP_HOURS` (24), keeping `BACKUP_KEEP` (7) |

Every stored frame is checked against its hash when read, so a damaged or missing piece is reported (and `/health` returns 503) instead of served. Unfinished pieces from a crash are removed at start. Compatible databases upgrade in place. A database written by a newer server is refused.

The database must be on a local disk. On Linux the server reads the mount table and refuses NFS, SMB and similar network filesystems (override with `ALLOW_NETWORK_DATABASE=1` at your own risk), and warns on union mounts such as Unraid's `/mnt/user`. Use `/mnt/cache/appdata/cobalt-sync-pq` or a pool path. Pieces may live anywhere: set `BLOB_DIR` and mount a larger drive or share there.

Compose settings: `COBALT_SYNC_DATA` (host path), `COBALT_SYNC_VOLUME` (Docker volume name), `COBALT_SYNC_UID`/`COBALT_SYNC_GID` (Unraid: 99/100), `COBALT_SYNC_BACKUP_HOURS`, `COBALT_SYNC_BACKUP_KEEP`. Back up `/data` with the database first; pieces are immutable once written, and the database also holds device metadata and authentication records. Protect it as sensitive data.

### Bring your own database or object storage

The default needs nothing else. To use services you already run, set either or both:

| Setting | Effect |
| --- | --- |
| `DATABASE_URL=postgres://user:pass@host/db` | Event log and device records in PostgreSQL. Built-in backups turn off; use `pg_dump`. |
| `BLOB_URL=s3://bucket/prefix` with `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` | File pieces in AWS S3, Cloudflare R2, Backblaze B2, MinIO, RustFS or Garage. Leave `S3_ENDPOINT` empty for AWS. |

Any secret can be read from a file instead: `DATABASE_URL_FILE`, `S3_ACCESS_KEY_ID_FILE`, `S3_SECRET_ACCESS_KEY_FILE`. Logs never print passwords. [compose.external.yaml](compose.external.yaml) runs the server with its own Postgres and RustFS:

```sh
docker compose -f compose.yaml -f compose.external.yaml up -d
```

Automated tests use [a separate Compose file](compose.test.yaml) with a fixed list of test devices. Use setup and invite links for your own server.

Every backend gets the same guarantees: gapless sequences committed in order (Postgres inserts take one advisory lock), pieces durable before their row, and hashes checked on every read. `npm test` runs the storage contract on SQLite and local files. Set `COBALT_SYNC_TEST_PG=postgres://…` and `COBALT_SYNC_TEST_S3=http://key:secret@host:port/bucket` to run it against Postgres, S3 and both together. `COBALT_SYNC_STORAGE=external npm run e2e:docker` runs the whole Obsidian suite on Postgres + S3 and scans the raw database dump and bucket for plaintext.

Code layout: [config](server/config.mjs) · [filesystem check](server/filesystem.mjs) · [storage](server/storage/index.mjs) ([SQLite](server/storage/sqlite-log.mjs), [Postgres](server/storage/postgres-log.mjs), [files](server/storage/local-blobs.mjs), [S3](server/storage/s3-blobs.mjs)) · [backups](server/backups.mjs) · [protocol](server/sync-server.mjs) · [entry](server/main.mjs).
