#!/usr/bin/env bash
# Smoke-test an already built image without ever printing a setup code.
set -euo pipefail
image=${1:?pass a local image tag}
id=$(docker run -d --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges \
  -e SETUP_LOG=0 -v /data -p 127.0.0.1::8787 "$image")
trap 'docker rm -fv "$id" >/dev/null' EXIT
check() {
  local port
  port=$(docker port "$id" 8787/tcp | cut -d: -f2)
  for attempt in {1..60}; do
    if [[ "$(curl -s --max-time 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$port/health" || true)" == 204 ]]; then
      docker exec "$id" cobalt-sync status | grep -F 'Not set up yet'
      return 0
    fi
    sleep 1
  done
  echo "The server never became ready." >&2
  exit 1
}
check
docker restart "$id" >/dev/null
check
echo "Passed health, CLI and restart checks for $image"
