import { setup } from "./fixtures.mjs";
import { launch } from "./desktop.mjs";
import { startSyncServer } from "../server/sync-server.mjs";
import { container } from "../test/container.mjs";

const session = setup();
console.log("Temporary test vaults:", session.dir);
if (process.argv.includes("--prepare")) {
  session.prepare(8787, { fixtures: true });
  console.log(
    "Prepared local profiles and the server’s public device list for Docker.",
  );
} else {
  const docker = process.argv.includes("--docker") ? container(session) : null;
  let serverHost;
  const apps = [];
  try {
    serverHost = docker
      ? await docker.start()
      : await startSyncServer({
          roster: session.roster,
          dir: session.serverDir,
        });
    const clients = session.prepare(serverHost.port, { fixtures: true });
    for (const client of clients) apps.push(await launch(client, false));
    console.log("Both test vaults open. Close them to end the demo.");
    await Promise.all(
      apps.map(({ app }) => app.waitForEvent("close", { timeout: 0 })),
    );
  } finally {
    await Promise.all(apps.map(({ app }) => app.close().catch(() => {})));
    if (docker) docker.remove();
    else await serverHost?.close();
  }
}
