# Security

How Cobalt Sync protects your notes, and what it does not protect. This describes the code in this release. It has not had an independent security review.

## Who can see what

|                                                | Your devices | Your server | Someone on the network |
| ---------------------------------------------- | ------------ | ----------- | ---------------------- |
| Note text, attachments, file names, folders    | Yes          | No          | No                     |
| Vault key, recovery key                        | Yes          | No          | No                     |
| Device names and the owner name                | Yes          | Yes         | No, with HTTPS         |
| Number, size and time of changes, IP addresses | Yes          | Yes         | Size and time          |

Files in your vault are ordinary files. Obsidian, its other plugins and the operating system can read them. Use disk encryption and a device passcode.

## Keys

- **Vault root.** 32 random bytes, made on the first device. The recovery kit contains it. The vault key is derived from it with HKDF-SHA-256.
- **Device keys.** Every device makes its own ML-DSA-87 signing key and ML-KEM-1024 key. The private half never leaves the device. It is kept in Obsidian’s secret storage, which uses the system keychain where one is available.
- There is one fixed set of algorithms and no fallback to weaker ones. The implementations come from the `noble` libraries and are not FIPS validated.

## Files

Each version of a file is one object. The name and the content are encrypted together with AES-256-GCM. Every object has its own key, derived from the vault key with a random salt, and is bound to the vault, the file and the device that wrote it.

A device signs each upload. It also signs the complete list of current files that results from it. Another device accepts a file only if that list, the upload and the content all verify against keys it already trusts. The server cannot invent or alter a file, or swap two files.

Characters you type while a note is open on two devices are encrypted with a key derived from the vault key. The server passes them on and stores nothing. It learns which device is typing and when, not where.

## Adding a device

The QR code or link carries a one-time secret and the fingerprint of the owner device. It works once, for five minutes, and contains no vault key. The new device sends its public key. It then shows eight digits, which depend on that key and the secret. You enter them on the owner device. If they are right, it encrypts the vault root for exactly that new key and signs the approval. A server that swaps keys cannot produce matching digits without the secret from the QR code. Every device you add is a full owner.

Each device entry carries a proof made with the vault key. The server cannot add a device by itself.

## Dashboard and sign-in methods

The dashboard opens only through a private link from a connected owner device. The link works once, within two minutes. A session lasts five minutes.

Add a passkey or an authenticator there. From then on it is also needed to add a device, show the recovery kit and use the recovery kit. Passkeys belong to the host name of your server. If that name changes, they stop working, while an authenticator continues to work. Neither can decrypt notes.

After five wrong authenticator codes during recovery, the wait before the next one starts at a minute and doubles up to an hour. This wait does not affect the dashboard.

## Removing a device

Removal ends the connection at once and refuses that device from then on. The rule is enforced by your server.

Removal does **not** change the vault key. The removed device keeps the notes it already has and the keys it already knows. If it could also obtain a copy of the server’s database, it could decrypt it. For the same reason, keep a sign-in method active: without one, a removed device could use the recovery key it knows. The server refuses the recovery kit while devices are removed and no sign-in method exists, unless someone with a shell on the server allows it once.

If a device was stolen unlocked, or you no longer trust its owner, set up a new server and a new vault from your files.

## What a dishonest server could do

Whoever controls the server can:

- refuse to pass on changes, or delete everything it stores;
- ignore a device removal;
- see the information in the table above;
- present an **older state of the vault** as if a backup had been restored. Everything in it was really written by your devices, but it can be out of date. Devices put back the newer changes they made themselves. For other files, the list of what the backup contained comes from the server and is not signed, so a server that lies about it can make a device replace a newer text with an older one.

It cannot read notes, change their text or add its own. Keep a backup of your vault that does not depend on the server.

## The server

- Before a connection has proved that it belongs to a known device, it can send at most 64 KB and has ten seconds.
- HTTPS is required, except for `127.0.0.1` on the same computer.
- The container needs no root, no capabilities and no writable file system except `/data`.
- The database, the setup code and backups can be read only by the server’s user. The database holds sign-in methods and removed devices, so protect backups like the server.
- Clearing sign-in methods needs a shell on the server. See [recovery](recovery.md#lost-every-sign-in-method).

## The plugin

It connects only to the server you entered. It has no analytics and loads no code at run time. The camera is used only while you scan a QR code, and images are not stored. The recovery kit is refused as a file to sync if it keeps its original name.

Report a problem privately through [GitHub security advisories](https://github.com/cobalt-sync/cobalt-sync/security/advisories) or by email to [contact@cobaltsync.app](mailto:contact@cobaltsync.app).
