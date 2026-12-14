#!/usr/bin/env node
import { commandName } from "../shared/product.mjs";
import { config } from "./config.mjs";
import { openLog } from "./storage/index.mjs";
import { openVault } from "./core/vault.mjs";
import { setupMessage } from "./announce.mjs";

// Run inside the container: docker exec cobalt-sync cobalt-sync <command>
// Having a shell on the server is what authorizes these.
const usage = `Usage: ${commandName} <command>
  setup    Print a new one-time setup link (only while the server has no owner)
  login    Print a one-time dashboard sign-in link (valid 2 minutes)
  status   Show whether this server is set up and how many devices it has
  reset-security   Remove all passkeys and authenticator codes (lost them all)`;

const command = process.argv[2];
if (!["setup", "login", "status", "reset-security"].includes(command)) {
  console.log(usage);
  process.exit(command ? 64 : 0);
}
const settings = config();
const log = await openLog({
  dir: settings.data,
  databaseUrl: settings.databaseUrl,
});
try {
  const vault = await openVault({ records: log.records });
  const setup = settings.tailscaleSetup
    ? "open " + settings.publicUrl + " with the configured Tailscale account"
    : "run: " + commandName + " setup";
  if (command === "setup") {
    if (vault.claimed)
      throw Error("This server is already set up. Add devices from Obsidian.");
    if (settings.tailscaleSetup) throw Error("To set up this server, " + setup);
    const { code, expires } = await vault.newSetupCode();
    console.log(
      setupMessage({
        code,
        expires,
        publicUrl: settings.publicUrl,
        port: settings.port,
      }),
    );
  } else if (command === "login") {
    if (!vault.claimed) throw Error(`Set up the server first: ${setup}`);
    const token = await vault.loginLink("operator");
    const base = settings.publicUrl ?? "http://<this server>:" + settings.port;
    console.log(
      `\n  Open within 2 minutes. Works once.\n\n  ${base}/dashboard#${token}\n`,
    );
  } else if (command === "reset-security") {
    await vault.factors.reset();
    console.log(
      "Sign-in methods reset. Run " +
        commandName +
        " login to set up a new method before approving devices.",
    );
  } else {
    const devices = (vault.roster() ?? []).filter((m) => !m.removed);
    console.log(
      vault.claimed
        ? `Set up · ${devices.length} device${devices.length === 1 ? "" : "s"} · ${await log.head()} changes stored`
        : `Not set up yet · ${setup}`,
    );
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  await log.close();
}
