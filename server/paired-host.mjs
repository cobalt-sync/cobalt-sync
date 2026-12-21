import { pairedRecovery } from "./paired-recovery.mjs";
import { createServer } from "node:http";
import { openVault } from "./snapshot-vault.mjs";
import { pairedHandler } from "./current-relay.mjs";

export async function startPairedServer({ dir, host = "127.0.0.1", port = 0 }) {
  const vault = openVault(dir);
  let handler;
  try {
    handler = await pairedHandler(vault);
    const recover = pairedRecovery(vault, handler);
    const http = createServer((req, res) => {
      res.setHeader("Cache-Control", "no-store");
      if (req.method === "GET" && req.url === "/health")
        return res.writeHead(204).end();
      void recover(req, res);
    });
    http.on("upgrade", (req, socket, head) => {
      const origin = req.headers.origin;
      if (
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
      },
    };
  } catch (error) {
    await handler?.close();

    throw error;
  }
}
