# Development

Use made-up notes only. Never point a test at a real vault.

## Code

| Folder    | Contents                                                                                                                                                                                   |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `plugin/` | The Obsidian plugin. It starts in `paired-only.ts`. `snapshot-session.ts` decides when to sync, `live-editor.ts` shows typing at once, `io.ts` and `native-vault.ts` read and write files. |
| `shared/` | Used by the plugin and the server: encryption, the sync engine (`current-replica.mjs`), merging, pairing, recovery.                                                                        |
| `server/` | The server, one process and one SQLite file. It starts in `main.mjs`.                                                                                                                      |
| `test/`   | Tests. `test/obsidian/` runs the real app.                                                                                                                                                 |
| `docs/`   | The guides. The website shows the same files.                                                                                                                                              |
| `site/`   | The website and the icons.                                                                                                                                                                 |

[Security](docs/security.md) describes how the parts trust each other.

## Build and test

Needs Node 22.20 or newer.

```sh
npm ci
npm run lint
npm run build         # types, server file list, dist/
npm test              # engine, server, and the plugin’s sync loop with simulated files
npm run test:release  # the built plugin and the dashboard in a browser
```

`npm run test:release` needs `npx playwright install chromium` once.

A new server file, or a new shared file the server uses, must be added to `.dockerignore`. The build checks that the list is exact.

Check the image with Docker:

```sh
docker build -t cobalt-sync:local .
bash scripts/smoke-image.sh cobalt-sync:local
docker build --platform linux/amd64 -t cobalt-sync:amd64 .
bash scripts/check-unraid.sh cobalt-sync:amd64
```

## Website

```sh
npm run site       # site/ and docs/ into dist/site
npm run test:site  # opens every page and checks the links, needs Chromium
```

The host must run `npm ci && npm run site` and publish `dist/site`, not `site/`. A new guide must be added to the list in `scripts/build-site.mjs`.

## Real Obsidian

These start two real apps, a Mac and a phone layout, with a real server. They run in Docker, so no window opens.

1. Download the Linux build of Obsidian for your processor from the [Obsidian releases](https://github.com/obsidianmd/obsidian-releases/releases) (`obsidian-<version>.tar.gz`, or `-arm64` on Apple silicon) and unpack it to `.lab/obsidian`, or set `OBSIDIAN_DIR`.
2. Build the plugin, then run one or more scenarios:

```sh
bash test/obsidian/run.sh first live offline restore launch status
OLD=path/to/an/older/dist bash test/obsidian/run.sh update
```

| Scenario  | Covers                                                               |
| --------- | -------------------------------------------------------------------- |
| `first`   | Two vaults with notes, folders, settings, pause, disconnect, pairing |
| `live`    | Two people in one note, undo, crashes, a lost and a slow connection  |
| `offline` | Edits on both sides while the phone has no connection                |
| `launch`  | How long a launch takes and what it reads, with a 115 MB vault       |
| `status`  | The phone's sync button and the status in settings                   |
| `restore` | An older backup on the server while the devices have newer notes     |
| `update`  | An updated Mac with a phone on an older version                      |

Use the newest Obsidian release, because its phone layout changes. This is a phone layout, not a phone. Before a stable release, also check on a real iPhone and Android phone: pairing by camera, switching apps while typing, a day in the background, airplane mode.

## Branches

Work happens on `develop`. A push there runs all checks. `main` holds what was last released, and the guides and the website are published from it.

## Release

1. Put the new version, such as `0.1.1-beta.30`, in `manifest.json`, `package.json`, `package-lock.json` and `versions.json`. Update the [release notes](.github/plugin-notes.md), including the version in their links.
2. Have someone who did not write the change review it. Run the scenarios above, with `OLD` set to the previous release.
3. Push to `develop` and wait for the checks. Then push the same commit to `main`, which refuses commits that did not pass.
4. Run **Actions → Draft Obsidian release** on `main` with that version. It attaches `main.js`, `manifest.json`, `styles.css` and their checksums to a draft. Compare them with your own build.
5. Publish the draft with a tag equal to the version. A beta is already marked as a pre-release; leave that on. BRAT finds it from there. **Server image** then tests and publishes `ghcr.io/cobalt-sync/cobalt-sync` for Intel, AMD and ARM, tagged with the version and `beta`. A stable release also gets `latest`. To repeat it, run that workflow with the tag. Then pull the image on a computer that is not signed in.
6. Update the server as described in [self-hosting](docs/self-hosting.md#update). Make a backup first.

Devices and servers of neighbouring versions must work together, in any order of updating.
