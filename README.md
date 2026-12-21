![Cobalt Sync — Switch devices. Keep writing.](site/cover.png)

<p align="center">
  <strong>Pick up where you left off in Obsidian.</strong><br>
  Sync notes and attachments across devices from the latest signed snapshot.<br>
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

Already connected? Keep your existing snapshot vault. The beta 22 plugin works with snapshot servers from beta 18 onward. **Settings → Cobalt Sync → Open dashboard** gives an owner a one-time browser link. Your existing devices keep their identities. On mobile, tap **Open in browser**.

1. **Install the plugin.** Enable the plugin files from the [matching release](https://github.com/cobalt-sync/cobalt-sync/releases) in a local Obsidian vault with other sync services turned off.
2. **For a new server only**, follow [Snapshot server setup](docs/SNAPSHOT-ACCESS.md). Choose **Set up a new server** in Cobalt Sync settings and save a recovery kit outside your vault.
3. **Protect dashboard access.** Add a passkey or an authenticator in the dashboard. Set up a second method you can access if you lose a device.
4. **Connect another device.** On an owner device choose **Add a device**. On the new device open an empty vault and choose **Scan QR code** or **Paste link**. Enter the eight digits on the original device and approve. Both devices need to stay open until connected.
5. **Verify sync.** Create a disposable note on one device and edit it on another. Keep a separate backup of your files.

The [snapshot access guide](docs/SNAPSHOT-ACCESS.md) covers setup, security, recovery, backup restore and device removal.

### Edited on two devices?

If a note changed on two devices before they synced, edits to different parts of it are combined. If both changed the same words, the version that synced first keeps the name. The other is saved beside it as **Note (conflict 1a2b3c4d)** and syncs to every device. Copy across what you need, then delete the extra note. Canvases, drawings, boards and attachments are never combined. An edited file also survives a deletion made on another device.

### What stays private?

Your devices encrypt notes and attachments before upload. The server sees device names, traffic timing and message sizes. It never receives the vault key. Local files remain readable by Obsidian and its plugins. [Device removal](docs/SNAPSHOT-ACCESS.md#remove-a-device)

**Accounts and network access.** Self-hosting requires a compatible server. You don’t need a Cobalt account or a paid plan. The plugin connects to the server you choose for pairing, sign-in, recovery and sync. Use HTTPS for remote access. The plugin sends no analytics.

**Camera and files.** QR scans run on your device. You can paste a link instead. The plugin can read a QR image or recovery file you select outside the vault. You choose where to save your recovery kit. Sign-in passkeys open the dashboard and confirm sensitive actions. They can’t decrypt notes.

[Development guide](DEVELOPMENT.md) · [Report a bug](https://github.com/cobalt-sync/cobalt-sync/issues)

### Licenses

The plugin and shared code are licensed under [Apache 2.0](LICENSE). The self-hosted server, is licensed under [GNU AGPLv3](server/LICENSE). Third-party components retain their own licenses. The plugin bundle includes its dependency notices.

---

An independent Obsidian plugin by **Cobalt**.
