#!/usr/bin/env bash
# Exercise the exact image against a disposable local volume. Never print codes.
set -euo pipefail
image=${1:?pass a local image tag}
shift
flags=(--read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true --init)
if (($#)); then flags=("$@"); fi
platform="linux/$(docker image inspect "$image" --format '{{.Architecture}}')"
vol=$(docker volume create)
id=""
cleanup() {
  if [[ -n "$id" ]]; then docker rm -fv "$id" >/dev/null; fi
  docker volume rm "$vol" >/dev/null
}
trap cleanup EXIT
mount="type=volume,src=$vol,dst=/data"
if [[ " ${flags[*]} " == *" --user=99:100 "* ]]; then
  # Preserve the prepared pool owner on an empty volume, like an Unraid bind mount.
  mount+=",volume-nocopy"
  docker run --platform "$platform" --rm --network none --user 0 -v "$vol:/data" "$image" chown 99:100 /data
fi
start() {
  id=$(docker run --platform "$platform" -d "${flags[@]}" -e "COBALT_SETUP=$1" \
    --mount "$mount" -p 127.0.0.1::8787 "$image")
  port=$(docker port "$id" 8787/tcp | cut -d: -f2)
  origin="http://127.0.0.1:$port"
  for _ in {1..60}; do
    if [[ "$(curl -s --max-time 2 -o /dev/null -w '%{http_code}' "$origin/health" || true)" == 204 ]]; then
      return 0
    fi
    if [[ "$(docker inspect --format '{{.State.Running}}' "$id")" != true ]]; then break; fi
    sleep 1
  done
  echo "The snapshot server never became ready." >&2
  exit 1
}
start 1
docker exec "$id" sh -ec 'test "$(id -u)" != 0; test ! -e node_modules/pg; test ! -e node_modules/aws4fetch; test -s server/LICENSE; test -s shared/LICENSE'
if [[ " ${flags[*]} " == *" --user=99:100 "* ]]; then
  docker exec "$id" sh -ec 'test "$(id -u)" = 99; test "$(id -g)" = 100'
fi
diff -u <(sed -n 's|^!\(.*\.mjs\)$|\1|p' .dockerignore | LC_ALL=C sort) \
  <(docker exec "$id" find server shared -name '*.mjs' | LC_ALL=C sort)
curl -fsS "$origin/dashboard" | grep -Fq 'Connect your first device'
docker exec "$id" cat /data/setup-code.txt | node scripts/smoke-owner.mjs "$port"
docker exec "$id" sh -ec 'test -s /data/vault.sqlite; test ! -e /data/setup-code.txt'
docker rm -f "$id" >/dev/null
id=""
start 0
curl -fsS "$origin/dashboard" | grep -Fq 'Open your dashboard'
docker exec "$id" node --input-type=module -e '
  import { backupPaired, inspectCopy } from "./server/paired-backup.mjs";
  const copy = backupPaired("/data", "/tmp/disposable");
  if (inspectCopy("/tmp/disposable").root !== copy.root) throw Error("Backup mismatch");'
echo "Passed setup, enrollment, restart and backup checks for $image ($platform)"
