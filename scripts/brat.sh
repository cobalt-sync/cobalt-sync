#!/usr/bin/env bash
# Prepare a private BRAT prerelease from a tested universal CI build.
set -euo pipefail
repo=cobalt-sync/cobalt-sync
version=${1:-}
run=${2:-}
if [[ ! $version =~ ^[0-9]+\.[0-9]+\.[0-9]+-beta\.[1-9][0-9]*$ || ! $run =~ ^[0-9]+$ ]]; then
  echo "Usage: bash scripts/brat.sh 0.1.1-beta.1 PRIVATE_ALPHA_RUN_ID" >&2
  exit 1
fi
export GH_REPO=$repo
if [[ $(gh repo view "$repo" --json visibility --jq .visibility) != PRIVATE ]]; then
  echo "BRAT builds require a private repository." >&2
  exit 1
fi
sha=$(gh run view "$run" --json headSha,headBranch,conclusion,workflowName,event \
  --jq 'select(.workflowName=="Private alpha" and .headBranch=="develop" and .conclusion=="success" and (.event=="push" or .event=="workflow_dispatch")) | .headSha')
if [[ ! $sha =~ ^[0-9a-f]{40}$ ]]; then
  echo "Choose a successful Private alpha run on develop." >&2
  exit 1
fi
if [[ $(gh run list --commit "$sha" --workflow conflicts.yml --limit 1 --json conclusion --jq '.[0].conclusion') != success ]]; then
  echo "Sync correctness must pass on the same commit." >&2
  exit 1
fi
tags=$(gh api "repos/$repo/git/matching-refs/tags/$version" --jq '.[].ref')
if grep -Fxq "refs/tags/$version" <<< "$tags"; then
  echo "Choose an unused beta version." >&2
  exit 1
fi

work=$(mktemp -d)
[[ -d "$work" && "$work" != / ]] || exit 1
trap 'rm -rf -- "$work"' EXIT
cd "$work"
gh run download "$run" --name "cobalt-sync-$sha"
if ! command -v sha256sum >/dev/null; then
  sha256sum() { shasum -a 256 "$@"; }
fi
sha256sum -c SHA256SUMS
unzip -q cobalt-sync.zip cobalt-sync/main.js cobalt-sync/manifest.json cobalt-sync/styles.css
cd cobalt-sync
node --check main.js
test -s main.js && test -s styles.css
node - "$version" <<'JS'
const fs = require("node:fs");
const manifest = require("./manifest.json");
if (manifest.id !== "cobalt-sync" || manifest.isDesktopOnly !== false)
  throw Error("Expected the universal Cobalt Sync plugin.");
manifest.version = process.argv[2];
fs.writeFileSync("manifest.json", JSON.stringify(manifest, null, 2) + "\n");
JS
sha256sum main.js manifest.json styles.css | tee SHA256SUMS
gh release create "$version" --draft --prerelease --target "$sha" \
  --title "Cobalt Sync $version" \
  --notes "Private beta for BRAT. Universal plugin from $sha. Choose Latest version in BRAT to receive updates. Keep your existing vault and pairing. This build excludes experimental desktop recovery passkeys." \
  main.js manifest.json styles.css SHA256SUMS
