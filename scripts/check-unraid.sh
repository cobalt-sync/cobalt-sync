#!/usr/bin/env bash
# Run the snapshot smoke checks with the actual Unraid user and sandbox flags.
set -euo pipefail
image=${1:-cobalt-sync:local}
template=${2:-templates/cobalt-sync.xml}
test "$(docker image inspect "$image" --format '{{.Architecture}}')" = amd64
grep -q 'Default="/mnt/cache/appdata/cobalt-sync-snapshot".*>/mnt/cache/appdata/cobalt-sync-snapshot</Config>' "$template"
grep -q 'Target="COBALT_SETUP" Default="0"' "$template"
opts=$(sed -n 's|.*<ExtraParams>\(.*\)</ExtraParams>.*|\1|p' "$template")
[[ "$opts" == *"--user=99:100"* && "$opts" == *"--read-only"* && "$opts" == *"--cap-drop=ALL"* ]]
read -r -a flags <<< "$opts"
bash scripts/smoke-image.sh "$image" "${flags[@]}"
