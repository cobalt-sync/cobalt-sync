// Exclusive host for an already activated vault. No legacy write socket,
// generic file serving, migration commands or access to device credentials.
import { pairedRecovery } from "./paired-recovery.mjs";
import { createServer } from "node:http";
import { resumeMigration } from "./migration.mjs";
import { pairedHandler } from "./current-relay.mjs";
import { check } from "../shared/current-wire.mjs";

export async function startPairedServer({ dir, host = "127.0.0.1", port = 0 }) {
  const migration = resumeMigration(dir);
  let handler;
  try {
    check(migration.phase === "active", "Snapshot writer is not active");
    handler = await pairedHandler(migration);
    const recover = pairedRecovery(migration, handler);
    const http = createServer((req, res) => {
      res.setHeader("Cache-Control", "no-store");
      if (req.method === "GET" && req.url === "/health")
        return res.writeHead(migration.phase === "active" ? 204 : 503).end();
      void recover(req, res);
    });
    http.on("upgrade", (req, socket, head) => {
      const origin = req.headers.origin;
      if (
        migration.phase !== "active" ||
        req.url !== "/v1/current" ||
        (origin &&
          ![
            "app://obsidian.md",
            "capacitor://localhost",
            "http://localhost",
          ].includes(origin))
      )
        return socket.destroy();
      handler.upgrade(req, socket, head);
    });
    await new Promise((resolve, reject) =>
      http.once("error", reject).listen(port, host, resolve),
    );
    return {
      port: http.address().port,
      async close() {
        const closing = new Promise((resolve) => http.close(resolve));
        await handler.close();
        await closing;
        migration.close();
      },
    };
  } catch (error) {
    await handler?.close();
    migration.close();
    throw error;
  }
}
