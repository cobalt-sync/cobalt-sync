# Developing Cobalt Sync

> For the snapshot release, see [setup and access](docs/SNAPSHOT-ACCESS.md) and [server operation](SELF-HOSTING.md). The following material includes the earlier engine and experimental tools.

Use synthetic data only. [Setup](SELF-HOSTING.md) · [Release checks](ALPHA.md) · [Test guide](TESTING.md) · [Walkthrough](walkthrough.html) · [Plan](PLAN.md)

Development happens on `develop`. The default branch, `main`, is reserved for release builds.

## Try two real editors

From this directory on a trusted desktop with Obsidian and Node 22.20+ installed, run the following. Run `npm ci` first on a fresh checkout.

~~~powershell
npm run demo
~~~

On Windows the launcher uses the normal per-user install location. Set `OBSIDIAN_EXE` for another location. The demo starts the server on a random loopback port. It opens Maya and Leo in individual generated profiles using a temporary local browser debugging port for each test window. Allow both to finish loading. Put them side by side.

1. Type in **Field notes**. Watch the text, name flag and selection in the other window. Use the avatar to find your collaborator. Settings → Cobalt Sync controls pause and cursor privacy.
2. On one side run **Field Study → Insert a coastal study** in the command palette once. This independent test plugin inserts an embed and then writes the PNG. Leave both editors open and watch it appear across the pair.
3. Pause one device. Edit the note on both sides, then resume. The queued changes should appear on both devices.
4. Create a Markdown note under **Trips/Day one**. Add two paragraphs, let it sync, then open it in both windows. Pause one device, change different paragraphs, and resume. Both changes should appear automatically with both editors still open. Check **Settings → Cobalt Sync → File history** for earlier edits.
5. Click the **clock** in the file header to open [File history in the right sidebar](evidence/file-history.png). Expand an edit and switch between **Changes** and **Version**. **Save a copy** writes a new file without overwriting the open one. The tab follows the active file, including images. Use the archive icon to find deleted files across the vault.
6. Delete that note on one side. Open **File history** to bring it back or confirm deletion across devices. Search the other device’s history to restore the saved version.
7. Close both windows normally to stop the demo. Each run creates a new pair. Generated profiles, local client key material and temporary vaults are under the ignored `.lab/` directory. Keep them private and disposable. The automated Docker tests remove their own temporary Docker volumes after the run.

For a local Docker server use `npm run demo:docker` with Docker Compose available. If Docker runs in Ubuntu under WSL, use the following in PowerShell.

~~~powershell
$env:COBALT_SYNC_WSL = 'Ubuntu'
npm run demo:docker
~~~

The interactive Docker demo also uses a disposable project. Closing both windows removes that test container and volume. No login or external server is required. Use only a trusted local Docker engine. The profiles contain intentionally readable fixture credentials. Never publish the generated profiles, debugging ports, or test server.

## Try a phone layout

`npm run e2e:mobile` runs the **full plugin** in [Obsidian's mobile emulation](https://docs.obsidian.md/plugins/mobile) against the real server, alongside a normal desktop client. The test profile uses a fixture `device.json` beside the plugin. Paired devices use Obsidian SecretStorage. The test uses the mobile code path throughout: no Node modules, portable crypto (`@noble/*`), encrypted state kept in `.obsidian/plugins/cobalt-sync/state` through Obsidian's adapter, and vault writes through the Vault API. It checks live typing both ways, remote selections, a nested note and binary attachment, a phone-created note, an offline phone edit merging with a desktop edit, a phone cold restart, and that the phone's stored state contains no plaintext. Screenshots: [phone](evidence/mobile-phone.png), [desktop](evidence/mobile-desktop.png).

On macOS the launcher uses `/Applications/Obsidian.app/Contents/MacOS/Obsidian` (override with `OBSIDIAN_EXE`) and starts each test profile with a mock keychain, because the throwaway `HOME` has no login keychain.

`npm run e2e:phone` is the older editor-only fixture that passes edits between two emulated phones without the server.

Emulation is not iOS. WebKit, iOS networking (ATS, local-network permission), background suspension and touch input still need a real iPhone. [Obsidian distributes its iOS app through the App Store](https://obsidian.md/download), and [Apple excludes App Store installation from Xcode Simulator](https://developer.apple.com/library/archive/documentation/IDEs/Conceptual/iOS_Simulator_Guide/InteractingwiththeiOSSimulator/InteractingwiththeiOSSimulator.html).

## Automated verification

The [conflict testing guide](TESTING.md) lists what each test proves, which plugin formats have fixtures and how to replay a failing schedule.

| Command | Coverage |
| --- | --- |
| `npm test` | All conflict cases plus provider checks, encrypted messages, device proof, Yjs anchors, path safety, interrupted transfers, history continuity and a three-replica test with 2,048 notes. |
| `npm run test:conflicts` | File and plugin examples, three-device races, interrupted saves, archive checks and six repeatable delivery schedules. |
| `npm run test:schedules` | Only the generated schedules. Set `COBALT_SYNC_SEED` and `COBALT_SYNC_CASES` to repeat a failure or increase the workload. |
| `npm run build` | Type-check and build the installable plugin in `dist/`. |
| `npm run build:fixtures` | Build a separate plugin under `.lab/plugin/` for synthetic device files. Never distribute it. |
| `npm run e2e` | Two isolated Obsidian editors plus a fresh recovery profile. Exercises the plugin, real typing and selection, another plugin's image, offline edits, app and server restarts, nested moves, multipart files, deletion review, automatic live and on-disk merging, sidebar previews, copy recovery, server marker scans and an empty replacement server. |
| `npm run e2e:setup` | First run with no preloaded keys. Test the setup link and QR in the server log, connecting through Obsidian settings, the recovery kit, dashboard sign-in from Obsidian, adding a WebAuthn passkey (Chromium virtual authenticator) and an authenticator app, a phone joining after both devices show the same eight digits, passkey approval in the browser, two-way sync, dashboard removal with a fresh passkey, offline catch-up, recovery with the replacement kit and removal through Obsidian Settings. Checks the vault key is absent from both vault folders, the server log and server data. |
| `npm run e2e:mobile` | Full plugin in Obsidian's phone emulation with mobile storage, synced through the server with a desktop client, including offline merge and phone restart. |
| `npm run e2e:docker` | Same collaboration and recovery suite using Compose and a persistent test volume across container restart. The empty replacement server test runs only with the local server. Set `COBALT_SYNC_WSL` as above if Docker is in WSL. |

[Editor](evidence/editor.png) · [Remote image and live selection](evidence/image-embed.png) · [Native settings](evidence/settings.png) · [File history](evidence/history.png) · [Automatic merge history](evidence/versions.png) · [Merged itinerary in Obsidian](evidence/merged-note.png)

The latest Docker run also simulated an enabled LiveSync ID in the test profile after synchronization. The plugin held its own connection and left the setting untouched. No third-party sync engine was installed. The script restores the original test list afterwards.

## What is and isn't implemented

- In [Settings](evidence/settings.png), choose a photo or switch back to initials. Older thumbnails remain in encrypted history.
- **Ordinary Markdown** supports live Yjs editing, viewing, selections and cursors. An offline device edits its own replica. On reconnect both editors apply the missing updates automatically. The first import must be plain UTF-8 Markdown up to **256 KiB**. Some plugin-generated documents, larger imports, and structured and binary files use whole-file history. See [automatic merge rules](RECOVERY.md).
- Nested files up to **64 MiB each**. Large attachment chunks and queued uploads stay on disk. Data kept in memory for editing and indexing has a separate 64 MiB budget. The client scans at startup, watches vault events, chunks attachments, tracks renames, syncs confirmed single-file deletions, asks about unexpected disappearances and keeps concurrent saved versions. **File history** can restore deleted files, save earlier copies and inspect automatically merged versions. See [scope, limits and recovery](RECOVERY.md).
- Signed device challenge, encrypted and signed updates and ephemeral presence. The server knows public identifiers, traffic patterns, ciphertext lengths and message class. Unencrypted local files, client-only fixture keys and other plugins sit inside the endpoint trust boundary. The encryption experiment has no independent security review.
- The walkthrough uses actual desktop screenshots for the editor and settings. Its passkey, membership, setup and migration choices are simulated. The plugin supports mobile layouts and uses the same storage adapter on all platforms. The automated phone tests run in desktop emulation. See the [physical device checklist](TESTING.md#physical-device-checklist).
