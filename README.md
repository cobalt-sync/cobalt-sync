![Cobalt Sync — Switch devices. Keep writing.](site/cover.png)

<p align="center">
  <strong>Pick up where you left off in Obsidian.</strong><br>
  Sync notes and attachments across devices. Edit the same note together.<br>
  End-to-end encrypted on your own server.
</p>

<p align="center">
  <a href="SELF-HOSTING.md">Setup</a> &nbsp; · &nbsp;
  <a href="SECURITY-DESIGN.md">Encryption</a> &nbsp; · &nbsp;
  <a href="RECOVERY.md">Recovery</a> &nbsp; · &nbsp;
  <a href="TESTING.md">Testing</a>
</p>

> **Private alpha.** Use an empty test vault and fresh server storage. Keep a separate backup. This build has not had an independent security review. Automated mobile tests use desktop emulation.

### Connect your first vault

1. **Start the server.** Run `docker compose up -d --build` from this checkout. Open [localhost:8787](http://localhost:8787) and enter the one-time code from `docker compose logs cobalt-sync`.
2. **Install the plugin.** With Node.js 22.20 or later, run `npm ci` and `npm run build`. Copy `main.js`, `manifest.json` and `styles.css` from `dist/` into `.obsidian/plugins/cobalt-sync/` in your test vault. Restart Obsidian and enable Cobalt Sync.
3. **Pair your device.** In **Settings → Cobalt Sync**, scan the QR code or paste the setup link. Save the recovery kit outside your vault. To pair another device, choose **Add a device** and compare the numbers on both screens.

[Use the prebuilt image and plugin](SELF-HOSTING.md#private-alpha-builds) · [Earlier installations](SELF-HOSTING.md#upgrade-from-tandem) · [Try two local editors](DEVELOPMENT.md#try-two-real-editors)

### What stays private?

Your devices encrypt notes and attachments before upload. The server sees device names, traffic timing and message sizes. It never receives the vault key. Local files remain readable by Obsidian and its plugins. [How encryption and device removal work](SECURITY-DESIGN.md)

**Accounts and network access.** Self-hosting requires a compatible server. You don’t need a Cobalt account or a paid plan. The plugin connects to the server you choose for pairing, sign-in, recovery and sync. Use HTTPS for remote access. The plugin sends no analytics.

**Camera and files.** QR scans run on your device. You can paste a link instead. You choose where to save or open a recovery kit. On desktop, optional passkey recovery opens a temporary local page in your browser.

[File limits and history](RECOVERY.md) · [Development guide](DEVELOPMENT.md) · [Report a bug](https://github.com/cobalt-sync/cobalt-sync/issues)

### Licenses

The plugin and shared code are licensed under [Apache 2.0](LICENSE). The self-hosted server, including its CLI, is licensed under [GNU AGPLv3](server/LICENSE). Third-party components retain their own licenses. The plugin bundle includes its dependency notices.

---

An independent Obsidian plugin by **Cobalt**.
