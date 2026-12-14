import { productName, commandName } from "../shared/product.mjs";
import { renderUnicodeCompact } from "uqr";
import { setupLink } from "../shared/pairing.mjs";

// What the server prints when it has no owner yet. The code only lets
// someone become owner of this empty server; it carries no keys, works once,
// and expires. Anyone who can read these logs could already control the
// server, so this adds no new access. Set SETUP_LOG=0 to keep codes out of
// logs and use `docker exec cobalt-sync cobalt-sync setup` instead.
export function setupMessage({ code, expires, publicUrl, port = 8787 }) {
  const minutes = Math.round((expires - Date.now()) / 60000);
  const lines = [
    "",
    "  Set up " + productName,
    "  Keep this code private. The first device becomes the owner.",
    "",
    "  Server: " + (publicUrl || "http://localhost:" + port),
    "  Setup code: " + code,
    "  Use once within " + minutes + " minutes.",
    "",
  ];
  if (publicUrl) {
    const link = setupLink(publicUrl, code);
    lines.push(
      "  Enable " +
        productName +
        " in Obsidian. Scan this code or open the link.",
      "",
      ...renderUnicodeCompact(link, { border: 1 })
        .split("\n")
        .map((l) => "     " + l),
      "",
      "     " + link,
      "",
    );
  } else
    lines.push(
      "  Open the server address in a browser and enter the setup code.",
      "  Set PUBLIC_URL to include a QR code in this log.",
      "",
    );
  lines.push(
    "  For a new code, run docker exec " +
      commandName +
      " " +
      commandName +
      " setup",
    "",
  );
  return lines.join("\n");
}
