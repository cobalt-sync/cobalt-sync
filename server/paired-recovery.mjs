// Preserve the recovery-kit flow without reopening the old history service.
// No setup codes, invitations, administrative actions or beta writes.
export function pairedRecovery(migration, handler) {
  let start = 0,
    attempts = 0;
  return async function recovery(req, res) {
    res.setHeader("Content-Type", "application/json");
    const respond = (code, value) =>
      res.writeHead(code).end(JSON.stringify(value));
    if (
      req.method !== "POST" ||
      !["/v1/vault", "/v1/recover"].includes(req.url)
    )
      return respond(404, {});
    if (migration.phase !== "active") return respond(503, {});
    const origin = req.headers.origin;
    if (
      origin &&
      ![
        "app://obsidian.md",
        "capacitor://localhost",
        "http://localhost",
      ].includes(origin)
    )
      return respond(403, {});
    if (Date.now() - start >= 60000) {
      start = Date.now();
      attempts = 0;
    }
    if (++attempts > 24)
      return respond(429, { error: "Wait a minute before trying again." });
    try {
      let n = 0;
      const parts = [];
      for await (const chunk of req) {
        if ((n += chunk.length) > 65536) return respond(413, {});
        parts.push(chunk);
      }
      const data = JSON.parse(Buffer.concat(parts).toString("utf8"));
      if (
        data.ticket !== undefined ||
        data.lookup !== undefined ||
        data.passkey
      )
        return respond(400, { error: "Use the current recovery kit." });
      if (req.url === "/v1/vault")
        return respond(200, {
          space: migration.plan.space,
          epoch: migration.plan.epoch,
          paired: true,
        });
      return respond(200, handler.enroll(data.auth, data.member));
    } catch {
      return respond(403, {
        error: "Could not enroll this device. Check your latest recovery kit.",
      });
    }
  };
}
