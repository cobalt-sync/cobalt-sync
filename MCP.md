# Remote access for AI apps

Design proposal only. The alpha has no MCP endpoint, connector role or encrypted folder permissions. The Unraid trial can proceed without these features.

## What the owner sees

1. In the AI app, connect to the Cobalt MCP address. A browser opens the request. Continue in Obsidian or scan the request with an already connected owner device.
2. The plugin shows the requesting app, the connector that will read the notes, and the requested actions. Pick folders in Obsidian. Start with no folders selected and read access only. Show whether subfolders and attachments are included. Keep the folder names local.
3. Confirm the request on the owner device. Show the connector under **Devices** and each app grant under that connector. A user can revoke a single app without removing the connector.

## Who can read notes

The sync server stores encrypted changes. A separate, always-on connector functions as a device, generates its own keys, syncs while Obsidian is closed and decrypts permitted content. The connector can run beside the server on Unraid with separate storage, credentials and permissions. The administrator of that computer can potentially read the connector's data. Keeping the server and connector on different hosts gives stronger isolation.

Remote MCP can use one public address with separate routing to the connector. If the server operator must never see plaintext, terminate TLS at the trusted connector. Avoid logging tool requests or results on the path. For managed hosting, an ordinary MCP server operated by Cobalt that returns readable text would give Cobalt access to that text. Use a customer-controlled connector or a compatible client that decrypts locally. Browser authorization alone provides no continuing decryption after the tab closes.

A third-party AI app and its model provider may retain the results they receive. Disclose this on the approval screen. A closed computer cannot upload edits it hasn't synced yet. Show the connector's last successful sync time with results.

## Two independent grants

- **Vault to connector.** Pair the connector as a distinct device with no owner root, membership management or write authority. Bind approval to its device public keys. For folder isolation give the connector only the selected collection keys. A filter over a vault-wide key still allows the process to decrypt the entire vault. Use a separate vault until cryptographic separation exists.
- **Connector to app.** Use [MCP authorization](https://modelcontextprotocol.io/specification/latest/basic/authorization) for the [remote HTTP transport](https://modelcontextprotocol.io/specification/latest/basic/transports). Validate the client, redirect URI, PKCE, audience, expiration and permitted scopes. Bind the browser transaction to a short-lived single-use request approved by the plugin. Use opaque collection IDs and enforce app, vault, device and collection grants for every request. Keep authorization codes, tokens, PRF results and vault keys out of prompts and tool parameters. Revoking a grant must invalidate ongoing access.

## Minimum release tests

- Start with search and read only. Keep attachments, edits, deletion, sharing and bulk export off. [Tool descriptions](https://modelcontextprotocol.io/specification/latest/server/tools) and [prompts](https://modelcontextprotocol.io/specification/latest/server/prompts) guide use. The connector enforces access. Treat instructions inside notes as untrusted data.
- Test search snippets, filenames, backlinks, cached results, links, moved files, indexes, revisions and embedded content across allowed and excluded collections. Fail closed when the connector is stale or grant status is unknown.
- Verify that revoking one AI app leaves the others working. Removing a connector revokes its app grants and rotates the affected encryption keys. Other trusted devices get the new keys, including after reconnecting. Previous downloads and AI provider copies cannot be recalled.
- Review collection key distribution, revocation, folder moves, history policy, OAuth consent and client update trust independently before shipping.
