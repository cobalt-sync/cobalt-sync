![Cobalt Sync — Switch devices. Keep writing.](site/cover.png)

<p align="center">
  <strong>Pick up where you left off in Obsidian.</strong><br>
  Sync notes and attachments across devices from the latest signed snapshot.<br>
  End-to-end encrypted on your own server.
</p>

<p align="center">
  <a href="SELF-HOSTING.md">Self-hosting</a> &nbsp; · &nbsp;
  <a href="RECOVERY.md">Recovery</a> &nbsp; · &nbsp;
  <a href="SECURITY-DESIGN.md">Security</a> &nbsp; · &nbsp;
  <a href="DEVELOPMENT.md">Development</a>
</p>

> **Preview.** Keep a separate backup of your notes. This has not had an independent security review.

### Install the plugin

Cobalt Sync is not in Obsidian’s plugin list yet. Install it with [BRAT](https://github.com/TfTHacker/obsidian42-brat), which also updates it:

1. In Obsidian, install and enable **BRAT** from **Settings → Community plugins**.
2. In BRAT, choose **Add beta plugin** and enter `cobalt-sync/cobalt-sync`.
3. Enable **Cobalt Sync**. Turn off other sync services for this vault.

Or download `main.js`, `manifest.json` and `styles.css` from a [release](https://github.com/cobalt-sync/cobalt-sync/releases) into `.obsidian/plugins/cobalt-sync` in your vault.

### Start

1. **First device:** [set up your server](SELF-HOSTING.md#set-up-a-new-server) and save the recovery kit outside your vault.
2. **Other devices:** on the first device choose **Settings → Cobalt Sync → Add a device**. On the new one choose **Scan QR code** and type the eight digits. Notes already on it are kept and combined.
3. Open the dashboard and add a passkey or an authenticator, better two.

The status is at the bottom right on computers, and at the top right of a note on phones.

### How it behaves

- **Live typing.** With the same note open on two devices, you see each character as it is typed.
- **Offline edits combine** if they touch different parts of a note. If two devices changed the same words, the version that synced first keeps the name and the other is saved beside it as **Note (conflict 1a2b3c4d)**. Canvases, drawings and attachments are never combined.
- **An edited file survives** a deletion made on another device. Files deleted by another device go to your vault’s trash folder.
- **Only current files are stored** on the server, so it does not grow with every edit. There is no version history.
- **Some files are not synced:** larger than 64 MB, unusual file types and Obsidian’s own settings. Settings shows which. See [what syncs](SELF-HOSTING.md#what-syncs).

### Privacy

Notes, attachments and file names are encrypted on your devices. Your server never receives the key. It sees device names, times and sizes. The plugin connects only to the server you choose. There is no Cobalt account and no analytics. The camera is used only to scan a QR code. [How it works, and its limits](SECURITY-DESIGN.md)

[Report a bug](https://github.com/cobalt-sync/cobalt-sync/issues)

### Licenses

The plugin and shared code are licensed under [Apache 2.0](LICENSE). The self-hosted server is licensed under [GNU AGPLv3](server/LICENSE). Third-party components retain their own licenses. The plugin bundle includes its dependency notices.

---

An independent Obsidian plugin by **Cobalt**.
