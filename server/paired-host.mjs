import { existsSync } from "node:fs";
import { join } from "node:path";
import { prepareSetup } from "./snapshot-setup.mjs";
import { dashboardPage, dashboardRequest } from "./snapshot-dashboard.mjs";
import { pairedRecovery } from "./paired-recovery.mjs";
import { createServer } from "node:http";
import { openVault } from "./snapshot-vault.mjs";
import { pairedHandler } from "./current-relay.mjs";

export async function startPairedServer({
  dir,
  host = "127.0.0.1",
  port = 0,
  setup = false,
}) {
  let handler, recover;
  async function open() {
    const vault = openVault(dir);
    handler = await pairedHandler(vault);
    recover = pairedRecovery(vault, handler);
  }
  try {
    const claim =
      setup && !existsSync(join(dir, "vault.sqlite"))
        ? prepareSetup(dir)
        : null;
    if (!claim) await open();
    const http = createServer((req, res) => {
      res.setHeader("Cache-Control", "no-store");
      if (req.method === "GET" && req.url === "/health")
        return res.writeHead(204).end();
      if (dashboardPage(req, res, !handler)) return;
      if (!handler) {
        if (
          req.method === "POST" &&
          req.url === "/v1/setup" &&
          claim &&
          (!req.headers.origin ||
            [
              "app://obsidian.md",
              "capacitor://localhost",
              "http://localhost",
            ].includes(req.headers.origin))
        )
          return void claim(req, res, open);
        return res.writeHead(404).end();
      }
      if (req.method === "POST" && req.url === "/v1/dashboard")
        return void dashboardRequest(req, res, handler);
      void recover(req, res);
    });
    http.on("upgrade", (req, socket, head) => {
      const origin = req.headers.origin;
      if (
        !handler ||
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
      ready: () => !!handler,
      async close() {
        const closing = new Promise((resolve) => http.close(resolve));
        await handler?.close();
        await closing;
      },
    };
  } catch (error) {
    await handler?.close();

    throw error;
  }
}
