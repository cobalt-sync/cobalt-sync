![Cobalt Sync — Switch devices. Keep writing.](site/cover.png)

<p align="center">
  <strong>Sync your Obsidian vault across devices with end-to-end encryption.</strong><br>
  Pair a device with a QR code. Invite a teammate with a link. Edit the same note together.
</p>

<p align="center">
  <a href="SELF-HOSTING.md">Setup</a> &nbsp; · &nbsp;
  <a href="SECURITY-DESIGN.md">Encryption</a> &nbsp; · &nbsp;
  <a href="RECOVERY.md">Recovery</a> &nbsp; · &nbsp;
  <a href="TESTING.md">Testing</a>
</p>

> **Private alpha.** Use an empty test vault and fresh server storage. This build uses a new key format and has not had an independent security review. Phone tests use desktop emulation.

### Connect your first vault

1. **Start the server.** From this checkout, run `docker compose up -d --build`. Find your one-time code in `docker compose logs cobalt-sync`.
2. **Install the plugin.** Run `npm ci` and `npm run build` with Node.js 22.20+. Copy the three plugin files from `dist/` into `.obsidian/plugins/cobalt-sync/`. Restart Obsidian and enable Cobalt Sync.
3. **Pair your device.** Open [localhost:8787](http://localhost:8787), enter the code, then choose **Settings → Cobalt Sync → Scan QR code** in Obsidian or open the link. Download the recovery kit and keep it outside your vault. Add another device from **Settings → Cobalt Sync**.

[Use the prebuilt image and plugin](SELF-HOSTING.md#private-alpha-builds) · [Earlier installations](SELF-HOSTING.md#upgrade-from-tandem) · [Try two local editors](DEVELOPMENT.md#try-two-real-editors)

### What stays private?

Your devices encrypt notes and attachments before upload. Post-quantum keys protect device pairing and key rotation. The server stores encrypted changes and never gets the vault key. It can see device names, traffic timing and message sizes. Local files remain readable by Obsidian and its plugins.

[How device removal works](SELF-HOSTING.md#5-remove-a-device) · [File limits and history](RECOVERY.md) · [Development guide](DEVELOPMENT.md)

---

An independent Obsidian plugin by **Cobalt**.
