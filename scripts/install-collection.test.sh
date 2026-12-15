#!/usr/bin/env bash
set -euo pipefail

script=$(realpath "$(dirname "$0")/install-collection.sh")
export RUNNER_TEMP
RUNNER_TEMP=$(mktemp -d)
trap 'rm -rf "$RUNNER_TEMP"' EXIT
cd "$RUNNER_TEMP"
echo '{"bundles":[{"path":"scwrap/news","artifact":{"revision":"v1","digest":"js"}}]}' > scwrap.scwrap
echo '{"releases":[{"id":"other/news"},{"id":"scwrap/news","revision":"v1","digest":"js"}]}' > catalog

pnpm() {
  if [[ $* == '-s scwrap deployments' ]]; then
    cat catalog
    return
  fi
  [[ $* == "scwrap install scwrap.scwrap --name scwrap --source-map $RUNNER_TEMP/scwrap.map" ]]
  sha256sum < scwrap.map | cut -d' ' -f1 >> uploads
  jq --arg hash "$(tail -1 uploads)" '.sourceMapsDigests.scwrap = $hash' catalog > updated
  mv updated catalog
}
export -f pnpm

echo first > scwrap.map
UPLOAD_SOURCE=false bash "$script"
test ! -e uploads
UPLOAD_SOURCE=true bash "$script"
UPLOAD_SOURCE=true bash "$script"
test "$(wc -l < uploads)" = 1
echo second > scwrap.map
UPLOAD_SOURCE=false bash "$script"
test "$(wc -l < uploads)" = 1
UPLOAD_SOURCE=true bash "$script"
test "$(sort -u uploads | wc -l)" = 2
