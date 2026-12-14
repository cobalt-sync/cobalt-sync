// Only the separate desktop test build includes the loopback WebAuthn helper.
export const localPasskey:
  typeof import("./local-passkey.mjs").localPasskey | undefined =
  __DESKTOP_RECOVERY__
    ? (require("./local-passkey.mjs") as typeof import("./local-passkey.mjs"))
        .localPasskey
    : undefined;
