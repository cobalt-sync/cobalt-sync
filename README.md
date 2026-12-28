![Cobalt Sync — Switch devices. Keep writing.](site/cover.png)

<p align="center">
  <strong>Pick up where you left off in Obsidian.</strong><br>
  Sync notes and attachments across devices from the latest signed snapshot.<br>
  End-to-end encrypted on your own server.
</p>

<p align="center">
  <a href="docs/index.md">Get started</a> &nbsp; · &nbsp;
  <a href="docs/using.md">Everyday use</a> &nbsp; · &nbsp;
  <a href="docs/self-hosting.md">Docker</a> &nbsp; · &nbsp;
  <a href="docs/unraid.md">Unraid</a> &nbsp; · &nbsp;
  <a href="docs/recovery.md">Recovery</a> &nbsp; · &nbsp;
  <a href="docs/security.md">Security</a> &nbsp; · &nbsp;
  <a href="DEVELOPMENT.md">Development</a>
</p>

> **Preview.** Keep a separate backup of your notes. This has not had an independent security review.

### Start

1. **Server:** run it with [Docker](docs/self-hosting.md) or on [Unraid](docs/unraid.md).
2. **Plugin:** add `cobalt-sync/cobalt-sync` in [BRAT](https://github.com/TfTHacker/obsidian42-brat) on every device. It is not in Obsidian’s plugin list yet.
3. **Connect:** set up the first device, save the recovery kit, then add the others with a QR code.

The [guide](docs/index.md) goes through each step.

### How it behaves

- **Live typing.** With the same note open on two devices, you see each character as it is typed.
- **Offline edits combine** if they touch different parts of a note. If two devices changed the same words, the version that synced first keeps the name and the other is saved beside it as **Note (conflict 1a2b3c4d)**. Canvases, drawings and attachments are never combined.
- **An edited file survives** a deletion made on another device. Files deleted by another device go to your vault’s trash folder.
- **Only current files are stored** on the server, so it does not grow with every edit. There is no version history.
- **Some files are not synced:** larger than 64 MB, unusual file types and Obsidian’s own settings. Settings shows which. See [what syncs](docs/using.md#what-syncs).

### Privacy

Notes, attachments and file names are encrypted on your devices. Your server never receives the key. It sees device names, times and sizes. The plugin connects only to the server you choose. There is no Cobalt account and no analytics. The camera is used only to scan a QR code. [How it works, and its limits](docs/security.md)

[Report a bug](https://github.com/cobalt-sync/cobalt-sync/issues) · [contact@cobaltsync.app](mailto:contact@cobaltsync.app)

### Licenses

The plugin and shared code are licensed under [Apache 2.0](LICENSE). The self-hosted server is licensed under [GNU AGPLv3](server/LICENSE). Third-party components retain their own licenses. The plugin bundle includes its dependency notices.

The Cobalt Sync name and logo belong to HDS Studios LLC and are not covered by these licenses. You may use them to refer to this project, but not for your own version of it.

---

An independent Obsidian plugin by **Cobalt**.
