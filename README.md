![Cobalt Sync — Switch devices. Keep writing.](site/cover.png)

<p align="center">
  <strong>Pick up where you left off in Obsidian.</strong><br>
  Sync notes and attachments across devices. Edit the same note together.<br>
  End-to-end encrypted on your own server.
</p>

<p align="center">
  <a href="SELF-HOSTING.md">Setup</a> &nbsp; · &nbsp;
  <a href="docs/screenshots/">Screenshots</a> &nbsp; · &nbsp;
  <a href="SECURITY-DESIGN.md">Encryption</a> &nbsp; · &nbsp;
  <a href="RECOVERY.md">Recovery</a> &nbsp; · &nbsp;
  <a href="TESTING.md">Testing</a>
</p>

> **Preview.** Use an empty test vault and fresh server storage. Keep a separate backup. This build has not had an independent security review. Automated mobile tests use desktop emulation.

### Get started

Use a local vault with other sync services turned off. Keep it outside iCloud, OneDrive and Dropbox. The preview syncs files up to **64 MiB each**. Update every device before adding larger attachments. Open **Settings → Cobalt Sync → Sync details** to check file counts, storage and transfers on this device. [What happens at the limit](RECOVERY.md#preview-limits).

1. **Install Cobalt Sync.** [Build the plugin locally](SELF-HOSTING.md#1-install-the-plugin) or download it from a [matching release](https://github.com/cobalt-sync/cobalt-sync/releases). Put `main.js`, `manifest.json` and `styles.css` in `.obsidian/plugins/cobalt-sync/` in the test vault. Restart Obsidian and enable Cobalt Sync in **Settings → Community plugins**.
2. **Start the server.** From the same version of the source code, run `docker compose up -d --build`. For a local test, open [localhost:8787](http://localhost:8787) and enter the setup code from `docker compose logs cobalt-sync`. To use a phone or a second computer, [configure HTTPS first](SELF-HOSTING.md#guided-setup-with-tailscale-serve). Localhost only works on the server itself.
3. **Connect the first device.** Open the setup link in Obsidian or scan the code in **Settings → Cobalt Sync**. Save your recovery kit outside your vault. Save a new kit after removing a device. Before adding devices, [set up a sign-in passkey or authenticator app](SELF-HOSTING.md#3-protect-sign-in).
4. **Connect another device.** Enable the plugin in the vault you want to sync. On your connected device open **Settings → Cobalt Sync → Add a device**. On the new device, choose **Scan QR code** or **Enter address or link**. Enter the eight digits from the new device on the first one. Choose **Approve device**, then verify in the browser on the first device. The new device connects automatically.
5. **Check your first sync.** If Cobalt finds local files to upload or conflicting copies, review the [first sync summary](RECOVERY.md#first-sync). Choose **Keep both** if you’re unsure. Create a note on one device and edit it on the other to check that changes travel both ways.

Deleting one file through Obsidian also deletes it on your other devices. You can restore it from [File history](RECOVERY.md). Cobalt asks before syncing unexpected or grouped removals.

[Server setup and troubleshooting](SELF-HOSTING.md) · [File limits and history](RECOVERY.md) · [Try two local editors](DEVELOPMENT.md#try-two-real-editors)

### What stays private?

Your devices encrypt notes and attachments before upload. The server sees device names, traffic timing and message sizes. It never receives the vault key. Local files remain readable by Obsidian and its plugins. [How encryption and device removal work](SECURITY-DESIGN.md)

**Accounts and network access.** Self-hosting requires a compatible server. You don’t need a Cobalt account or a paid plan. The plugin connects to the server you choose for pairing, sign-in, recovery and sync. Use HTTPS for remote access. The plugin sends no analytics.

**Camera and files.** QR scans run on your device. You can paste a link instead. The plugin can read a QR image or recovery file you select outside the vault. You choose where to save your recovery kit. Sign-in passkeys open the dashboard and confirm sensitive actions. They can’t decrypt notes. A separate [recovery passkey](SELF-HOSTING.md#3-protect-sign-in) can restore your vault in the experimental desktop build.

[Development guide](DEVELOPMENT.md) · [Report a bug](https://github.com/cobalt-sync/cobalt-sync/issues)

### Licenses

The plugin and shared code are licensed under [Apache 2.0](LICENSE). The self-hosted server, including its CLI, is licensed under [GNU AGPLv3](server/LICENSE). Third-party components retain their own licenses. The plugin bundle includes its dependency notices.

---

An independent Obsidian plugin by **Cobalt**.
