#!/usr/bin/env bash
set -euo pipefail

args=()
maps=''
if [[ ${UPLOAD_SOURCE:-false} == true ]]; then
  file="$RUNNER_TEMP/scwrap.map"
  maps=$(sha256sum < "$file" | cut -d' ' -f1)
  args+=(--source-map "$file")
fi

expected=$(jq -ce --arg maps "$maps" '[[.bundles[] | [.path, .artifact.revision, .artifact.digest]] | sort, $maps]' scwrap.scwrap)
installed() {
  pnpm -s scwrap deployments | jq -ce --arg maps "$maps" '
    select(.pendingDeploymentId == null) |
    [([.releases[] | select(.id | startswith("scwrap/")) | [.id, .revision, .digest]] | sort),
     (if $maps == "" then "" else .sourceMapsDigests.scwrap end)]'
}

current=$(installed)
if [[ $current != "$expected" ]]; then
  pnpm scwrap install scwrap.scwrap --name scwrap "${args[@]}"
  current=$(installed)
  test "$current" = "$expected"
fi
