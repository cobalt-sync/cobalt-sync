#!/usr/bin/env bash
# Run scenarios against the real Obsidian app, each in its own container.
# No window opens on this computer. See DEVELOPMENT.md.
#   bash test/obsidian/run.sh first live offline restore
#   OLD=path/to/older/build bash test/obsidian/run.sh update
set -euo pipefail
cd "$(dirname "$0")/../.."
app=$(cd "${OBSIDIAN_DIR:-.lab/obsidian}" && pwd)
modules=$(cd "$(dirname "$(node -p 'require.resolve("ws/package.json")')")/.." && pwd)
(($#)) || { echo "Name a scenario, such as first or live." >&2; exit 1; }
old=$(cd "${OLD:-dist}" && pwd)
if [[ " $* " == *" update "* ]] && cmp -s "$old/main.js" dist/main.js; then
  echo "Set OLD to the build of an earlier version." >&2
  exit 1
fi
[[ -x $app/obsidian ]] || { echo "Set OBSIDIAN_DIR to the unpacked Linux app." >&2; exit 1; }
test -s dist/main.js
docker build -q -t cobalt-test-obsidian test/obsidian >/dev/null
for name in "$@"; do
  echo "== $name"
  docker run --rm --shm-size=1g \
    -v "$PWD:/src:ro" -v "$old:/old:ro" -v "$app:/obsidian:ro" \
    -v "$modules:/work/node_modules:ro" cobalt-test-obsidian bash -c '
      cd /src && cp -r dist manifest.json package.json plugin server shared test /work/
      cd /work
      Xvfb :9 -screen 0 1600x1200x24 >/dev/null 2>&1 &
      sleep 1
      DISPLAY=:9 exec node "test/obsidian/$1.mjs"' _ "$name"
done
