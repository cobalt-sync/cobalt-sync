#!/usr/bin/env bash
# Validate the private template against an amd64 image with a disposable pool.
set -euo pipefail
image=${1:-cobalt-sync:local}
template=${2:-templates/cobalt-sync.xml}
test "$(docker image inspect "$image" --format '{{.Architecture}}')" = amd64
grep -q 'Default="/mnt/cache/appdata/cobalt-sync-pq".*>/mnt/cache/appdata/cobalt-sync-pq</Config>' "$template"
vol=$(docker volume create)
id=""
cleanup() {
  if [[ -n "$id" ]]; then docker rm -f "$id" >/dev/null; fi
  docker volume rm "$vol" >/dev/null
}
trap cleanup EXIT
docker run --rm --network none --user 0 -v "$vol:/data" "$image" sh -c 'chown 99:100 /data && touch /data/.prepared'
opts=$(sed -n 's|.*<ExtraParams>\(.*\)</ExtraParams>.*|\1|p' "$template")
test -n "$opts"
read -r -a flags <<< "$opts"
id=$(docker run -d "${flags[@]}" -e SETUP_LOG=0 -v "$vol:/data" -p 127.0.0.1::8787 "$image")
for stage in start restart; do
  if [[ "$stage" == restart ]]; then docker restart "$id" >/dev/null; fi
  port=$(docker port "$id" 8787/tcp | cut -d: -f2) || { docker logs "$id" --tail 12; exit 1; }
  for attempt in {1..45}; do
    if [[ "$(curl --silent --max-time 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/health" || true)" == 204 ]]; then break; fi
    sleep 1
  done
  curl --fail --silent --show-error "http://127.0.0.1:$port/health" >/dev/null
  docker exec "$id" cobalt-sync status | grep -F 'Not set up yet'
  docker exec "$id" sh -c 'test "$(id -u)" = 99 && test "$(id -g)" = 100 && test -f /data/events.sqlite'
  if [[ "$stage" == start ]]; then docker exec "$id" touch /data/.trial; fi
  docker exec "$id" test -f /data/.trial
  echo "Template options passed $stage"
done
