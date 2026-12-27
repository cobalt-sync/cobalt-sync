import { VaultError } from "./core/error.mjs";

// Obsidian on computers, iPhones and Android. Other web pages are refused.
const apps = ["app://obsidian.md", "capacitor://localhost", "http://localhost"];
export const fromObsidian = ({ headers: { origin } }) =>
  !origin || apps.includes(origin);

export function pairedRecovery(vault, handler) {
  let start = 0,
    attempts = 0,
    scans = 0,
    polls = 0;
  return async function recovery(req, res) {
    res.setHeader("Content-Type", "application/json");
    const respond = (code, value) =>
      res.writeHead(code).end(JSON.stringify(value));
    const pairing = ["/v1/devices/scan", "/v1/devices/join"].includes(req.url);
    if (
      req.method !== "POST" ||
      (!pairing && !["/v1/vault", "/v1/recover"].includes(req.url))
    )
      return respond(404, {});

    if (!fromObsidian(req)) return respond(403, {});
    if (Date.now() - start >= 60000) {
      start = Date.now();
      attempts = scans = polls = 0;
    }
    if (pairing ? ++scans > 180 : ++polls > 180)
      return respond(429, { error: "Wait a minute before trying again." });
    try {
      let n = 0;
      const parts = [];
      for await (const chunk of req) {
        if ((n += chunk.length) > 65536) return respond(413, {});
        parts.push(chunk);
      }
      const data = JSON.parse(Buffer.concat(parts).toString("utf8"));
      if (!pairing && !data.wait && ++attempts > 24)
        return respond(429, { error: "Wait a minute before trying again." });
      if (
        data.ticket !== undefined ||
        data.lookup !== undefined ||
        data.passkey
      )
        return respond(400, { error: "Use the current recovery kit." });
      if (pairing) return respond(200, handler.receivePair(req.url, data));
      if (req.url === "/v1/vault")
        return respond(200, {
          space: vault.plan.space,
          epoch: vault.plan.epoch,
          paired: true,
        });
      if (
        data.wait !== undefined &&
        (typeof data.wait !== "string" || !/^[0-9a-f]{48}$/.test(data.wait))
      )
        return respond(403, {});
      const result = handler.recover(data);
      return respond(result.pending ? 202 : 200, result);
    } catch (error) {
      if (error instanceof VaultError)
        return respond(error.status, { error: error.message });
      return respond(403, {
        error: pairing
          ? "Pairing ended. Create a new code on the other device."
          : "Could not enroll this device. Check your latest recovery kit.",
      });
    }
  };
}
