import { request } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startSyncServer } from "../server/sync-server.mjs";
import { config } from "../server/config.mjs";
import { sha256Hex } from "../shared/crypto.mjs";

export const env = {
  TRUST_PROXY: "1",
  PUBLIC_URL: "https://setup.example.test:8788",
  TAILSCALE_SETUP_OWNER_SHA256: sha256Hex("owner@example.test"),
};
export async function fixture(t, ip = "127.0.0.1") {
  const settings = config({ ...env, TAILSCALE_SETUP_PROXY_IP: ip });
  const dir = mkdtempSync(join(tmpdir(), "cobalt-setup-"));
  const start = () =>
    startSyncServer({
      dir,
      publicUrl: settings.publicUrl,
      trustProxy: true,
      tailscaleSetup: settings.tailscaleSetup,
    });
  let server;
  t.after(async () => {
    await server?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const old = await startSyncServer({ dir });
  const legacy = await old.vault.newSetupCode();
  await old.close();
  server = await start();
  function send(path, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: "127.0.0.1",
          port: server.port,
          path,
          method: body === undefined ? "GET" : "POST",
          headers: {
            host: new URL(env.PUBLIC_URL).host,
            origin: env.PUBLIC_URL,
            "x-forwarded-proto": "https",
            "tailscale-user-login": "Owner@example.test",
            "x-cobalt-sync": "1",
            "content-type": "application/json",
            ...headers,
          },
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => (text += chunk));
          res.on("end", () =>
            resolve({
              status: res.statusCode,
              headers: res.headers,
              text,
              json: res.headers["content-type"]?.startsWith("application/json")
                ? JSON.parse(text)
                : null,
            }),
          );
        },
      );
      req.on("error", reject);
      req.end(body === undefined ? undefined : JSON.stringify(body));
    });
  }
  return {
    send,
    legacy,
    loginLink: (device) => server.vault.loginLink(device),
    restart: async () => {
      await server.close();
      server = await start();
    },
  };
}
