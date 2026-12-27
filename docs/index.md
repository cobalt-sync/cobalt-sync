# Get started

Cobalt Sync keeps an Obsidian vault in step across your computers and phone, through a server you run yourself. Notes are encrypted on your devices, and the server cannot read them.

> **Preview.** Keep a separate backup of your notes. This has not had an independent security review.

You need:

- Obsidian 1.13 or later on every device. It is tested on Mac, Windows and iPhone. Android should work, but has not been tested on a real phone.
- A computer that stays on and runs Docker, such as a home server, a NAS or a small cloud server.
- An HTTPS address for it. A private network such as Tailscale can provide one.

## 1. Start the server

Follow [Docker](self-hosting.md#set-up-a-new-server) or [Unraid](unraid.md). At the end you have two things: the address of your server and a **setup code**.

## 2. Install the plugin

Cobalt Sync is not in Obsidian’s plugin list yet. Install it with [BRAT](https://github.com/TfTHacker/obsidian42-brat), which also updates it. Do this on every device.

1. In Obsidian, install and enable **BRAT** from **Settings → Community plugins**.
2. In BRAT, choose **Add beta plugin** and enter `cobalt-sync/cobalt-sync`.
3. Enable **Cobalt Sync**. Turn off other sync services for this vault.

Or download `main.js`, `manifest.json` and `styles.css` from a [release](https://github.com/cobalt-sync/cobalt-sync/releases) into `.obsidian/plugins/cobalt-sync` in your vault.

## 3. Connect the first device

Start on the device that has your notes.

1. Choose **Settings → Cobalt Sync → Set up a new server**.
2. Enter the server address, the setup code and your name. The notes in this vault are uploaded.
3. Save the **recovery kit** outside your vault, for example in a password manager. If you lose all your devices, it is the only way back to your notes.
4. Turn setup off again on the server, as described in the server guide.
5. Choose **Open dashboard** and add a passkey or an authenticator, better two.

## 4. Add your other devices

1. On the first device choose **Settings → Cobalt Sync → Add a device**. It shows a QR code.
2. On the new device open a vault, empty or with notes, and enable the plugin. Choose **Scan QR code** or **Paste link**.
3. The new device shows eight digits. Type them on the first device and approve.

The link works once, within five minutes. Notes on both devices are combined. If a note with the same name differs, both are kept.

Next: [how syncing behaves](using.md).
