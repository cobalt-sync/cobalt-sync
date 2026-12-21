import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { relative } from "node:path";
// The published 0.1.1-beta.6 commit. Pin its object ID so a moved tag cannot change the fixture.
const beta6 = "e82558b561b2d2b3711297ee7a4f769a96b093ec";

// Build both sync engines independently, including every shared module.
export async function engine(old) {
  const bundle = await build({
    stdin: {
      contents: 'export {VaultSync} from "./shared/vault.mjs";',
      resolveDir: process.cwd(),
    },
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    plugins: [
      {
        name: "packages",
        setup(b) {
          b.onResolve({ filter: /^[a-z@]/ }, ({ path }) => ({
            path: import.meta.resolve(path),
            external: true,
          }));
        },
      },
      ...(old
        ? [
            {
              name: "beta6",
              setup(b) {
                b.onLoad(
                  { filter: /[\\/](plugin|shared)[\\/][^\\/]+\.(ts|mjs)$/ },
                  ({ path }) => {
                    const name = relative(process.cwd(), path).replaceAll(
                      "\\",
                      "/",
                    );
                    if (!/^(plugin|shared)\//.test(name)) return;
                    return {
                      contents: execFileSync("git", [
                        "show",
                        beta6 + ":" + name,
                      ]),
                      loader: path.endsWith(".ts") ? "ts" : "js",
                    };
                  },
                );
              },
            },
          ]
        : []),
    ],
  });
  return import(
    "data:text/javascript;base64," +
      Buffer.from(bundle.outputFiles[0].contents).toString("base64")
  );
}
