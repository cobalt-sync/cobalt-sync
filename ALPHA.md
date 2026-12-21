# Shipping Cobalt Sync

## Private alpha

The [workflow](.github/workflows/alpha.yml) runs for plugin, shared code, server and build changes on `develop` in the private repository. It stops publishing when the repository becomes public. It checks the plugin and tests, packages just the three plugin files, starts both Linux images, verifies setup, enrollment, restart and backup on each image, then publishes to GitHub Container Registry. It checks the remote manifest for amd64 and arm64 and verifies private visibility.

Use the [private install guide](SELF-HOSTING.md#private-alpha-builds) to pair a specific plugin artifact with its matching image. Record the commit and image digest when testing. The `snapshot-alpha` tag moves. The earlier `alpha` and `pq-alpha` tags are reserved for their original engines. Keep the two installations separate. Keep a copy of the plugin and checksum before workflow artifacts expire. Release assets should be versioned separately when ready.

## Private plugin updates with BRAT

Use the universal plugin on desktop and mobile. Keep your recovery kit outside the vault.

1. In **Settings → Community plugins**, install and enable **BRAT**. Leave Cobalt Sync installed.
2. [Create a fine-grained GitHub token](https://github.com/settings/personal-access-tokens/new?name=Cobalt%20BRAT%20iPhone&target_name=cobalt-sync&expires_in=90&contents=read). Set the owner to **cobalt-sync**. Choose **Only select repositories**, select only **cobalt-sync/cobalt-sync**, and grant **Contents → Read-only**. GitHub includes read-only metadata. This grants access to the private source as well as the release files. Keep the token private.
3. Open **Settings → BRAT → Add beta plugin**. Enter **cobalt-sync/cobalt-sync**. Under **GitHub token**, create a secret named **cobalt-brat** and paste the token there. Select that secret. A private repository may appear missing until the token is selected.
4. Choose **Latest version → Add plugin**, then restart Obsidian. Confirm Cobalt shows the same device and finishes syncing. Leave **Auto-update plugins at startup** enabled for future betas. If the token expires, replace its value in Obsidian.

### Prepare the next beta

Use a successful **Private alpha** run on develop with passing sync checks. Run the following in Bash or Git Bash with the version and numeric run ID. Use a beta version higher than the last one. The next public release must outrank the last beta.

```sh
bash scripts/brat.sh 0.1.1-beta.1 RUN_ID
```

This creates a private draft using the tested plugin files and sets the beta version in the packaged manifest. Verify the three files against the draft checksums and test an upgrade in a disposable paired vault. Publish the draft as a prerelease with the repository still private. BRAT users following **Latest version** can receive it immediately. Keep the public release workflow separate.

## Personal trial

Use a disposable vault on a trusted network. Start from empty storage. Never point this test at your working vault.

- Install the plugin from the ZIP. Claim the server, save the recovery kit offline, add a sign-in method and pair a second device.
- Edit a shared note, rename its folder and attach a photo. Disconnect one device, edit both and reconnect. Compare file hashes and verify the current snapshot. Check that deleting a file needs confirmation.
- Restart both apps and the server. Use a fresh profile to recover, then remove it and save the new kit. Verify the removed device stays disconnected. Test recovery again with the new kit.
- Back up the snapshot database and verify the copied inventory. Restore both on an isolated host. Verify note and attachment contents and check the device list before permitting connections. Old backups can reintroduce removed devices.
- Repeat on a physical phone across lock, background, Wi-Fi loss and restart. Run on macOS and Windows. Record versions and test failures without any secrets.

Before using personal data, resolve every unexplained mismatch and review the [security and release gates](SECURITY-DESIGN.md#7-gates-before-any-public-release). Plan a two-week trial with disposable data and an independent review. Keep an offline backup even after these checks.

## Unraid Community Applications

[Template](templates/cobalt-sync.xml) · [Maintainer profile](ca_profile.xml) · [Official submission checklist](https://ca.unraid.net/submit/help)

1. Test on a real Unraid host. The private image requires registry access. Create a local pool directory writable by UID 99 and GID 100. Use bridge networking, a trusted LAN and the documented application port. Enable HTTPS for remote devices. Verify persistence across update, removal and reinstall with the same data path.
2. Before submission, verify the license files, review history for sensitive files, approve public distribution, publish a tested public image and make the template repository public. Update the template to use the release tag and public canonical branch. Remove the private alpha notice only when appropriate.
3. From a signed-out machine confirm the image pulls, the raw template and PNG URLs work, and the support link accepts issues. Verify the root profile. Run Validate and Scan in the [submission portal](https://ca.unraid.net/submit) and review the terms before submitting.

## Website

[Compare the three designs](designs.html) locally. Pages leads with switching devices and uses the lake illustration as a synced attachment. Lake emphasizes offline edits and Orbit focuses on privacy. The static site is in [site/](site/index.html). Serve only that folder over HTTPS. It has no analytics, form backend or runtime CDN. Run `npx playwright install chromium` once, then `node scripts/check-site.mjs` from the project root. The test uses a local file with networking checked. Keep font licenses in the deployed folder.

Run `node scripts/build-brand.mjs` after changing the logo or the cover layout. This rebuilds the PNG icon and social card from the website. The illustrations are original. The primary icon combines overlapping pages into a lock. The site uses Manrope and Instrument Serif. The font files come from Fontsource Manrope Variable 5.3.2 and Instrument Serif 5.3.1 under their included SIL Open Font Licenses. The sample encrypts text locally with a fresh browser key. It illustrates content privacy without reproducing the signed vault protocol.

Before public launch, replace private GitHub links and setup copy, check the sharing image at https://cobaltsync.app/cover.png, and verify the installation from a clean computer without repository access.
