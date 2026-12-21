# Onboarding and plugin compatibility

> For the snapshot release, see [setup and access](docs/SNAPSHOT-ACCESS.md) and [server operation](SELF-HOSTING.md). The following material includes the earlier engine and experimental tools.

These are proposed flows. See [the setup guide](SELF-HOSTING.md) for the current release.

[Product plan](PLAN.md) · [Key exchange](SECURITY-DESIGN.md) · [Live image test](evidence/image-embed.png)

## Remove setup questions that have a safe answer

**Hosted entry.** Keep the cloud action hidden until a verified HTTPS origin is configured in `shared/product.mjs`. “Continue with Cobalt Cloud” opens `/connect` on that origin. The service should handle account sign-in there, offering a vault picker only for multiple vaults. Return a short-lived setup or device link for the selected vault on its own stable origin. Keep account tokens out of the link. Obsidian still requires approval from a trusted device or a recovery method. Never give a self-hosted server the cloud label based on its display name. The managed service is not deployed.

**Invitation is the signup form.** The host sends an invitation from People. The recipient opens it, sees the verified server hostname, membership scope and inviter identity when verified, then chooses **Continue with a passkey**. The browser signs them in or creates an invitation-bound account. The server can assign a random handle. Let people pick how their name appears later. No separate sign-up versus sign-in choice, password rules, API token, vault password, email verification or server field on the invite route. Never put vault names or decryption material in the URL. Until the grant is verified, show generic copy such as “You’ve been invited to a shared vault” and the authenticating hostname.

**First-time install.** The landing page offers **Open in Obsidian** and a fallback to the community plugin listing. A browser cannot silently install the plugin, enable community plugins or grant access to local files. Let Obsidian handle those choices. Preserve the pending request across installation, offer **Return to invitation** plus a short reference if the custom URI fails. Use [Obsidian URI actions](https://obsidian.md/help/uri) and the plugin's registered protocol handler. Deliver every secret through the authenticated flow.

**Trusted device approval.** New members see matching verification words and the owner sees one request with role, account and device. Approve only after independent comparison. A paired user adding a phone can start on the desktop with **Add device**, scan once and approve there. The phone never asks them to type the server URL. Returning devices unlock locally and silently renew their session. A new endpoint still needs a verified device grant or recovery kit. Keep sign-in distinct from decrypting somebody's vault.

**Direct setup for a server owner.** The generated setup link carries a short-lived request reference and the server origin. Open it locally after the host claim, create the first vault and save its recovery kit. A manual address field belongs under **Connect another way**. Require secure transport even at home. The person receiving an invitation never sees Docker or DNS instructions.

**Measure friction.** Track the number of decisions, not only elapsed time. On a fresh invited user with the plugin installed, target one passkey interaction, one device approval by the inviter and one confirmation of the local destination. For an already paired reopening, target zero prompts. Validate with first-time users and no verbal assistance. Track failure categories locally with opt-in redacted reports.

## Names and photos at sign-in

**Profiles.** The device roster supplies names and colors. Initials appear by default. In **Settings → Cobalt Sync → Choose photo**, preview a local PNG, JPEG or WebP and choose **Save photo** or **Cancel**. Use **Change photo** or **Use initials** later. Use sample photos for testing. There is no Google connection, profile lookup or account service yet.

The client center-crops the image to 96 × 96 pixels. Only the raw thumbnail enters the signed, encrypted stream. It carries no source filename, URL or original image metadata. Each device owns its own profile. Other vault members see it beside the note, in settings and on history entries. Using initials hides the active thumbnail. Earlier encrypted updates remain in the append-only archive and can still be read by members with keys. The preview lacks account-wide removal and historical erasure.

**Proposed experience.** Keep passkeys first. A host can also configure Google or another OpenID Connect provider. The verified provider profile may supply a [picture URL](https://openid.net/specs/openid-connect-core-1_0.html#StandardClaims). [Google documents that this field is optional](https://developers.google.com/identity/openid-connect/openid-connect). If available, offer **Use my Google photo** beside the name preview on the existing join screen. A person can keep initials, import a photo or choose a local image without another setup screen. Show who will see the profile. Missing photos, failed imports and offline use must never prevent joining. Authentication alone grants no access to vault keys.

**Vault privacy.** Import on the choosing device only, after consent. Allow only configured provider image hosts over HTTPS, enforce size and decode limits, disallow redirects to other hosts, and re-encode a small raster thumbnail without metadata. Avoid forwarding provider tokens or profile URLs. Encrypt the thumbnail and display name with the vault's current keys, sign the profile update and reuse it for presence, selection labels and the history sidebar. Each peer renders a local copy, without sending the provider a request when someone opens a note. The provider and the account service can still see the sign-in. Account, user and device IDs stay independent of display names and photos.

**Changes.** Allow separate profiles per vault. Offer **Refresh photo**, **Choose another** and **Use initials** under People. A removal replaces the active photo and clears the managed cache on reconnect. Copies that others already saved cannot be recalled. Test missing and expired images, offline caches, simultaneous changes on two devices, removal racing an old profile and joining without an identity provider before shipping.

## Detect competing writers without nagging

The two clean Obsidian 1.15.1 fixtures had the core Sync switch enabled with no account linked. Enabling a plugin does not prove a vault is attached. Obsidian's [setup](https://obsidian.md/help/sync/setup) and [connection states](https://obsidian.md/help/sync/messages) distinguish these cases. There is no reliable universal public connection probe in the [published API](https://github.com/obsidianmd/obsidian-api/blob/master/obsidian.d.ts). Nor can a plugin enumerate every filesystem mirror on every operating system.

| Evidence scoped to this vault | Action |
| --- | --- |
| Newly created and verified isolated target, no detected overlap | Continue quietly. Core Sync being available is expected. |
| Installed but disabled provider, stale config, a backup folder or a Git repo alone | Preserve it and continue. Never display a generic warning based on installation. |
| Known community sync ID enabled | Check for an explicit, supported read-only provider status and overlapping inclusion rules. If unknown, offer **Use a fresh vault** first or **Check connection** once. State the actual provider and scope. A disabled schedule alone is insufficient proof. |
| Existing target with uncertain core connection | One inline question about this vault only. Offer the native Sync settings route and recheck on return. If no supported signal exists, use an explicit confirmation or a separate target. Do not read undocumented account secrets. |
| Confirmed connected provider or active external writer to the same paths | Hold replication for that target. Default to a separate, unmirrored vault. Offer a guided cutover after confirming old writers are stopped and independent copies exist. Never silently disable another service. |
| Folder name suggests a cloud provider, placeholder files or failed reads | A path is a hint. Check availability and ask only if the overlap is unresolved. Offer **Choose another folder**. Never convert inaccessible files into deletions. |
| New risk after setup | Recheck on resume, provider/config change, changed path, mass filesystem churn and first destructive operation. Halt network writes and destructive projections, retain local work, group the reason and recheck on request. No repeating toasts. |

Cache the result locally against the vault identity, canonical root, provider set, relevant configuration fingerprint and policy version. Invalidate on changes, with a backstop recheck. Store no provider tokens or account data. The current [preflight checks](shared/preflight.mjs) checks a short list of enabled community IDs and folder hints. It only runs inside the disposable profiles. The connected-state input is a future integration point. It does **not** detect every real provider. If a check fails, sync pauses until you resolve the issue and reload the plugin. A shipping version needs the inline verification and resume flow.

If a vault already uses LiveSync, pause setup and explain why.

> **LiveSync is enabled here**
>
> We paused before sending changes. You can open a separate local vault and keep this one as it is.
>
> **Use a fresh vault** · Check connection

## Make embedded content feel local

**What was tested.** A second [fixture plugin](test/fixture-plugin.cjs) inserted a Markdown embed and created the PNG later through Obsidian’s binary file API. The other desktop rendered the image in the open editor and produced identical bytes. In a [second case](test/plugin-conflict.mjs) disconnected writers changed a property, a task and the same Canvas. A fresh profile resolved the image and recovered each original note and graph revision. Private plugin settings stayed local. The [test matrix](TESTING.md) also covers representative saved formats. No private vault or third-party community plugin was installed.

**What to implement next.**

1. Discover local embeds using Obsidian's metadata and resolver, including wiki style, Markdown URLs, relative paths, aliases, encoded spaces, subpaths, duplicates and renamed targets. Resolve on the originating client to stable IDs. Keep the dependency map encrypted. Never fetch an arbitrary remote URL or package a local absolute path.
2. When a plugin inserts an embed before writing bytes, hold a pending dependency and observe creation, modification and rename until the export is stable. Validate size and hash again after reading. Capture final bytes only. Reconcile by scanning on resume for delayed events. Prioritize visible images and nested note embeds over unrelated bulk work. Bound recursion and avoid cycles.
3. Ship a verified small attachment before or together with the referencing update when practical. For slower files, deliver the text immediately and reserve the eventual image dimensions. Use a low-contrast placeholder in the decoration layer with **Waiting for original**, **Receiving** or **Unavailable on this device**. Never persist a placeholder to Markdown. Encrypt thumbnails exactly like originals.
4. Verify the signed manifest, decrypt, stage and commit through the vault adapter, then wait for the metadata index and decoded content. Refresh just that embed. Preserve scroll, local selection, remote cursors, folds and undo. A failed attachment gets an inline retry after automatic backoff. Avoid forcing reload or blocking unrelated edits.
5. Revalidate viewer permissions, detect filename conflicts and retain both variants. For a blocked format tell the user who can resolve it. For a missing renderer offer a safe preview or file export. Never automatically install or execute a remote plugin to render a note.

### Compatibility is about the data a plugin produces

| Example | What travels | What still needs validation |
| --- | --- | --- |
| Markdown, properties, tasks, wiki links, callouts, local images | The source text and referenced local files. Standard syntax should render with Obsidian's [native embed support](https://obsidian.md/help/embeds). | Test task edits, frontmatter conflicts, delayed exports and differences in attachment destination. The tests cover live editing in the seeded note and an ordinary nested Markdown note, saved files and an image created by a second plugin. |
| Query plugins such as [Dataview](https://blacksmithgu.github.io/obsidian-dataview/) | The query text and its source notes. Rebuild indexes locally. | Rendering depends on compatible plugin versions and data being present. Never sync cached query output as a new source of truth. |
| Drawing and board plugins, [Excalidraw](https://github.com/zsviczian/obsidian-excalidraw-plugin), Canvas and Bases | Preserve the full structured document, referenced assets and optional exported preview. | A file with a Markdown extension can contain compressed or generated sections. Detect by format. Treat as atomic until a safe adapter exists. File sync alone does not create shared drawing cursors. |
| Template actions, frontmatter automation and generated files | Persisted outputs once stable. | Suppress re-execution loops on remote creation. Test repeated modifications. Never auto-enable scripts. |
| Private databases, local storage, API-backed widgets, credentials and proprietary indexes | Nothing by default. | Explicit import/export adapter or the plugin's own service is required. Report limitations before joining. |
| Settings, plugin binaries, executable Markdown and custom CSS | Default deny for executable configuration. Preserve source notes without opting into code execution. | Shared vault onboarding should recommend a safe plugin profile. Existing plugins can interpret untrusted notes as code. A shared vault cannot sandbox every installed renderer. |

A release compatibility registry should record tested plugin version, device and OS, sample vault, expected source integrity, rendering result and known unsupported features. Never advertise blanket compatibility. The [Vault API](https://docs.obsidian.md/Plugins/Vault) handles visible files and has different behavior for hidden configuration. Verify third-party behavior in isolated test vaults before adding a supported badge.
