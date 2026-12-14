// Public identifiers stay independent of versioned wire and storage formats.
export const productName = "Cobalt Sync";
export const productId = "cobalt-sync";
export const commandName = productId;

// Set this to the exact HTTPS origin only after the managed service has a
// verified deployment. Never trust a brand or display name from a QR code.
const cloudOrigin = "";
export function cloudConnectUrl() {
  return cloudOrigin ? new URL("/connect", cloudOrigin).href : "";
}
export function destination(server) {
  const url = new URL(server);
  return cloudOrigin && url.protocol === "https:" && url.origin === cloudOrigin
    ? "Cobalt Cloud"
    : url.host;
}
