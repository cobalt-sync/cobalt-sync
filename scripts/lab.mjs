import { join } from "node:path";
import { setup } from "./fixtures.mjs";
import { launch } from "./desktop.mjs";
import { startSyncServer } from "../server/sync-server.mjs";
import { container } from "../test/container.mjs";

const lab = setup();
console.log("New synthetic lab:", lab.dir);
if (process.argv.includes("--prepare")) {
  lab.prepare(8787, { fixtures: true });
  console.log(
    "Prepared local profiles and the server’s public device list for Docker.",
  );
} else {
  const docker = process.argv.includes("--docker") ? container(lab) : null;
  let serverHost;
  const apps = [];
  try {
    serverHost = docker
      ? await docker.start()
      : await startSyncServer({
          roster: lab.roster,
          dir: lab.serverDir,
        });
    const clients = lab.prepare(serverHost.port, { fixtures: true });
    for (const client of clients) apps.push(await launch(client, false));
    console.log("Both test vaults open. Close them to end the lab.");
    await Promise.all(
      apps.map(({ app }) => app.waitForEvent("close", { timeout: 0 })),
    );
  } finally {
    await Promise.all(apps.map(({ app }) => app.close().catch(() => {})));
    if (docker) docker.remove();
    else await serverHost?.close();
  }
}
