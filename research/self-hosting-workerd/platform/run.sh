#!/usr/bin/env bash
# Runs scwrap's unmodified release Worker on workerd with one Release installed
# by hand, then starts a Run. From the repository root, after `pnpm install`:
#   research/self-hosting-workerd/platform/run.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
workerd="pnpm dlx workerd@1.20261203.1"
token=spike-run-token-0123456789abcdef0123456789 # its SHA-256 is RUN_TOKEN_SHA256 in config.capnp

cd "$root"
pnpm turbo run build --filter=@scwrap/platform-cloudflare... --filter=@scwrap/deploy...
node "$here/../build-platform.mjs" "$here"            # main.mjs, scwrap-sdk.mjs
node "$here/../build-release.mjs" apps/infra/fresh-instance/releases/throughput.ts "$here/release.mjs"

release=$(sha256sum "$here/release.mjs" | cut -d' ' -f1)
sdk=$(sha256sum "$here/scwrap-sdk.mjs" | cut -d' ' -f1)
# What the controller generates on a deploy.
printf 'export const installed={"fresh-throughput":{isolated:true,identity:{"digest":"%s","id":"fresh-throughput","revision":"spike"},deployedAt:null}};\nexport const runtimeGeneration="spike";\n' \
  "$release" > "$here/installed-releases.mjs"

mkdir -p /tmp/scwrap-spike-platform
cd "$here"
$workerd serve --experimental config.capnp &
trap 'kill $!' EXIT
until curl -s -o /dev/null 127.0.0.1:8798; do sleep 1; done

# Artifacts must go in through an R2 binding (the uploader), not straight into the store.
curl -sS -X PUT --data-binary @release.mjs "127.0.0.1:8797/releases/$release.mjs"; echo
curl -sS -X PUT --data-binary @scwrap-sdk.mjs "127.0.0.1:8797/sdk/$sdk.mjs"; echo

auth="authorization: Bearer $token"
curl -sS -H "$auth" 127.0.0.1:8798/scrapers; echo
id=$(curl -sS -H "$auth" -H 'content-type: application/json' \
  -d '{"concurrency":4,"fetchEvery":100,"fetchUrl":"https://example.com/","items":2000,"via":"direct"}' \
  127.0.0.1:8798/scrapers/fresh-throughput/run | jq -r .resultId)
sleep 5
curl -sS -H "$auth" "127.0.0.1:8798/results/$id" | jq -c '{status,count,failure}'
