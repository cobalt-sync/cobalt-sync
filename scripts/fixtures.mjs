import { productId } from "../shared/product.mjs";
import { generateKeyPair, randomBytes } from "../shared/crypto.mjs";
import { mkdirSync, writeFileSync, mkdtempSync, copyFileSync } from "node:fs";
import { join, resolve } from "node:path";
import * as Y from "yjs";
import { id } from "../shared/wire.mjs";

export const note = "Field notes.md";
export const initial = [
  "## A morning on the coast",
  "",
  "The ferry leaves at eight. Bring the old film camera and a spare roll.",
  "",
  "Meet at the north pier before the tide turns.",
  "",
  "## Along the way",
  "",
  "- Coffee at the boathouse",
  "- Walk the long way back",
  "",
].join("\n");
export function clients(count = 2) {
  const keys = {},
    space = id(),
    secret = randomBytes(32).toString("base64");
  const doc = new Y.Doc();
  doc.getText("body").insert(0, initial);
  const seed = Buffer.from(Y.encodeStateAsUpdate(doc)).toString("base64");
  const people = {};
  const devices = ["Maya Chen", "Leo Park", "Ada Ross"]
    .slice(0, count)
    .map((name, index) => {
      const device = id();
      const pair = generateKeyPair();
      keys[device] = pair.publicKey;
      people[device] = { name, tone: index ? "jade" : "iris" };
      return {
        space,
        device,
        keys,
        privateKey: pair.privateKey,
        secret,
        seed,
        people,
      };
    });
  return { devices, roster: { space, keys } };
}

const save = (file, data) =>
  writeFileSync(file, JSON.stringify(data), { mode: 0o600, flag: "wx" });
export function setup(count = 2) {
  const parent = resolve(".lab");
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(parent, "session-"));
  const { devices, roster } = clients(count);
  const serverDir = join(dir, "server");
  mkdirSync(serverDir);
  writeFileSync(join(serverDir, "roster.json"), JSON.stringify(roster), {
    flag: "wx",
    mode: 0o644,
  });
  return {
    dir,
    roster,
    serverDir,
    prepare(
      port,
      { fixtures = false, desktopRecovery = [], current = false } = {},
    ) {
      const pluginId = current ? productId + "-current" : productId;
      return devices.map((d, i) => {
        const home = join(dir, "client-" + i);
        const profile = join(home, "profile");
        const root = join(home, ["Maya", "Leo", "Ada"][i] + " • Test vault");
        const vaultId = randomBytes(8).toString("hex");
        const config = join(home, "client.json");
        mkdirSync(profile, { recursive: true });
        mkdirSync(join(root, "Media"), { recursive: true });
        const obs = join(root, ".obsidian");
        const plugin = join(obs, "plugins", pluginId);
        mkdirSync(plugin, { recursive: true });
        for (const file of ["main.js", "styles.css", "manifest.json"])
          copyFileSync(
            resolve(
              current
                ? ".lab/current"
                : fixtures
                  ? ".lab/plugin"
                  : desktopRecovery.includes(i)
                    ? ".lab/desktop-recovery"
                    : "dist",
              file,
            ),
            join(plugin, file),
          );
        const writer = join(obs, "plugins", "field-study");
        mkdirSync(writer, { recursive: true });
        copyFileSync(
          resolve("test/fixture-plugin.cjs"),
          join(writer, "main.js"),
        );
        save(join(writer, "manifest.json"), {
          id: "field-study",
          name: "Field Study",
          version: "0.1.0",
          minAppVersion: "1.13.0",
          description: "Create a local sample image and embed it.",
          author: "Test fixture",
          isDesktopOnly: true,
        });
        save(
          join(obs, "community-plugins.json"),
          current ? [pluginId] : [productId, "field-study"],
        );
        save(join(obs, "app.json"), {
          livePreview: true,
          showInlineTitle: true,
          showLineNumber: false,
          readableLineLength: true,
          attachmentFolderPath: "Media",
        });
        save(join(obs, "appearance.json"), {
          theme: "moonstone",
          accentColor: "#7159c7",
        });
        if (!current) writeFileSync(join(root, note), initial, { flag: "wx" });
        save(config, { ...d, root, note, port });
        if (fixtures)
          save(join(plugin, "device.json"), { ...d, root, note, port });
        save(join(profile, "obsidian.json"), {
          updateDisabled: true,
          vaults: { [vaultId]: { path: root, ts: Date.now(), open: true } },
        });
        return { home, root, profile, vaultId, config };
      });
    },
  };
}
