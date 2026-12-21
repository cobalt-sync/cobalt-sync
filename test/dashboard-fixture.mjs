import { defer } from "./cleanup.mjs";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startPairedServer } from "../server/paired-host.mjs";
import { prepareVault } from "../shared/snapshot-setup.mjs";
import { openDevices } from "../shared/snapshot-pair.mjs";
export const temp = (t) => {
  const d = mkdtempSync(join(tmpdir(), "cobalt-dashboard-"));
  defer(t, () => rmSync(d, { recursive: true, force: true }));
  return d;
};
export const post = async (origin, path, q) => {
  const r = await fetch(origin + path, {
    method: "POST",
    body: JSON.stringify(q),
    headers: { "Content-Type": "application/json" },
  });
  return { status: r.status, json: await r.json().catch(() => null) };
};
export async function fresh(t) {
  const dir = temp(t);
  const host = await startPairedServer({ dir, setup: true });
  defer(t, () => host.close());
  const origin = "http://127.0.0.1:" + host.port;
  const code = readFileSync(join(dir, "setup-code.txt"), "utf8").trim();
  const setup = prepareVault(origin, code, "Test owner", "Mac");
  const raw = await setup.create(post);
  const c = { ...raw, activation: raw.recovered };
  const ch = await openDevices(c);
  defer(t, () => ch.close());
  const api = async (action, data = {}, session = "", headers = {}) => {
    const r = await fetch(origin + "/v1/dashboard", {
      method: "POST",
      headers: {
        origin,
        "Content-Type": "application/json",
        "X-Cobalt-Sync": "1",
        ...headers,
      },
      body: JSON.stringify({ action, ...data, session }),
    });
    return { status: r.status, ...(await r.json()) };
  };
  const browser = async (channel = ch, purpose = "dashboard") => {
    const ticket = await channel.authorize(purpose);
    return { link: new URL(ticket.url).hash.slice(1), wait: ticket.wait };
  };
  return { dir, host, origin, setup, c, ch, api, browser, code };
}
