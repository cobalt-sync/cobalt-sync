import { execFileSync, spawn } from "node:child_process";
import { randomInt, randomBytes } from "node:crypto";
import { join } from "node:path";

export function container(lab) {
  const wsl = process.env.COBALT_SYNC_WSL;
  const project = "cobalt-sync-test-" + randomBytes(6).toString("hex");
  const port = randomInt(29000, 39000);
  let roster = join(lab.serverDir, "roster.json");
  const prefix = wsl ? ["-d", wsl, "--exec"] : [];
  if (wsl)
    roster = execFileSync("wsl.exe", [...prefix, "wslpath", "-a", roster], {
      encoding: "utf8",
      windowsHide: true,
    }).trim();
  // COBALT_SYNC_STORAGE=external runs the server on PostgreSQL + S3 instead.
  const external = process.env.COBALT_SYNC_STORAGE === "external";
  const files = ["-f", "compose.yaml", "-f", "compose.test.yaml"];
  if (external) files.push("-f", "compose.external.yaml");
  const minio = external && process.env.COBALT_SYNC_TEST_MINIO_IMAGE;
  if (minio) files.push("-f", "compose.minio-test.yaml");
  const env = {
    ...(minio && { COBALT_SYNC_TEST_MINIO_IMAGE: minio }),
    // Keep test cleanup isolated from self-hosting settings in .env.
    COBALT_SYNC_VOLUME: project + "_cobalt-sync-data",
    COBALT_SYNC_DATA: "cobalt-sync-data",
    COBALT_SYNC_ROSTER: roster,
    COBALT_SYNC_PORT: String(port),
    ...(external && {
      COBALT_SYNC_DB_USER: "cobalt_sync",
      COBALT_SYNC_DB_NAME: "cobalt_sync",
      COBALT_SYNC_BUCKET: "cobalt-sync-pieces",
      COBALT_SYNC_DB_PASSWORD: randomBytes(12).toString("hex"),
      COBALT_SYNC_S3_KEY: "cobalt-sync" + randomBytes(4).toString("hex"),
      COBALT_SYNC_S3_SECRET: randomBytes(16).toString("hex"),
    }),
  };
  function run(...args) {
    const cmd = ["compose", "-p", project, ...files, ...args];
    try {
      return execFileSync(
        wsl ? "wsl.exe" : "docker",
        wsl
          ? [
              ...prefix,
              "env",
              ...Object.entries(env).map(([k, v]) => k + "=" + v),
              "docker",
              "-H",
              "unix:///var/run/docker.sock",
              ...cmd,
            ]
          : cmd,
        {
          env: { ...process.env, ...env },
          windowsHide: true,
          timeout: 180000,
          maxBuffer: 96 * 1024 * 1024,
          stdio: ["ignore", "pipe", "inherit"],
        },
      );
    } catch (error) {
      // WSL arguments include disposable service secrets. Never print the command.
      throw Error(
        "Docker Compose " +
          args[0] +
          " failed (" +
          (error.code ?? error.status ?? "unknown") +
          ").",
      );
    }
  }
  // WSL can stop an idle distro even while systemd runs Docker. Keep one
  // foreground process until cleanup. EOF also releases it if Node exits.
  const keepAlive =
    wsl &&
    spawn("wsl.exe", [...prefix, "cat"], {
      stdio: ["pipe", "ignore", "ignore"],
      windowsHide: true,
    });
  let built = false;
  return {
    async start() {
      try {
        run(
          "up",
          "-d",
          "--wait",
          "--wait-timeout",
          "40",
          built ? "--no-build" : "--build",
        );
        built = true;
        const res = await fetch("http://127.0.0.1:" + port + "/health", {
          signal: AbortSignal.timeout(4000),
        });
        if (res.status !== 204) throw Error("Docker health probe failed");
        return {
          port,
          close: async () => {
            run("stop", "-t", "4");
          },
        };
      } catch (error) {
        run("logs", "--tail", "12");
        throw error;
      }
    },
    dump() {
      const parts = [];
      if (external) {
        const db = run(
          "exec",
          "-T",
          "db",
          "pg_dump",
          "-U",
          "cobalt_sync",
          "cobalt_sync",
        );
        if (!/COPY public\.tandem_events [^\n]*\n[0-9]/.test(db.toString()))
          throw Error("expected events in PostgreSQL");
        parts.push(db);
        parts.push(
          run(
            "exec",
            "-T",
            "s3",
            "sh",
            "-c",
            "find /data -type f -exec cat {} +",
          ),
        );
      }
      return Buffer.concat([...parts, this.serverFiles()]);
    },
    serverFiles() {
      return run(
        "exec",
        "-T",
        "cobalt-sync",
        "node",
        "-e",
        "const fs=require('fs'),p=require('path'); for(const f of fs.readdirSync('/data',{recursive:true})){const x=p.join('/data',f); if(fs.statSync(x).isFile())process.stdout.write(fs.readFileSync(x))}",
      );
    },
    // This random Compose project and its volume exist exclusively for this test.
    remove() {
      try {
        run("down", "-v", "--rmi", "local");
      } finally {
        if (keepAlive) keepAlive.stdin.end();
      }
    },
  };
}
