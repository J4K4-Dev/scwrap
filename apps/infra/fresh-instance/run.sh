#!/usr/bin/env bash
set -euo pipefail

stage=${2:-}
if [ "${1:-}" != --stage ] || [[ ! $stage =~ ^fresh-[a-z0-9-]+$ ]]; then
  echo "Usage: run.sh --stage fresh-<name>. The stage must not exist yet; it is torn down at the end." >&2
  exit 2
fi

here=$(cd "$(dirname "$0")" && pwd)
infra=$(cd "$here/.." && pwd)
repo=$(cd "$infra/../.." && pwd)
started=$(date +%s)

for name in CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_API_TOKEN SCWRAP_INSTANCE_URL \
  SCWRAP_INSTANCE_ZONE_ID SCWRAP_INSTANCE_DEPLOY_TOKEN \
  SCWRAP_INSTANCE_TRACES_TOKEN SCWRAP_INSTANCE_BROWSER_RUN_TOKEN; do
  if [ -z "${!name:-}" ]; then
    echo "Missing $name" >&2
    exit 2
  fi
done

export SCWRAP_CREDENTIAL_SOURCE=env CI=1
SCWRAP_INSTANCE_RUN_TOKEN=$(openssl rand -hex 32)
SCWRAP_INSTANCE_DEPLOYER_TOKEN=$(openssl rand -hex 32)
SCWRAP_INSTANCE_RUNNER_TOKEN=$(openssl rand -hex 32)
export SCWRAP_INSTANCE_RUN_TOKEN SCWRAP_INSTANCE_DEPLOYER_TOKEN SCWRAP_INSTANCE_RUNNER_TOKEN
team_token=$(openssl rand -hex 32)
other_token=$(openssl rand -hex 32)
other_deployer=$(openssl rand -hex 32)
named_run_tokens() {
  jq -cn --arg team "$team_token" --arg other "$other_token" \
    '{team: {token: $team, scrapers: ["earthquakes"]}} + (if $ARGS.positional[0] == "with-other" then {other: {token: $other, scrapers: ["other-scraper"]}} else {} end)' \
    --args "$1"
}
SCWRAP_INSTANCE_RUN_TOKENS=$(named_run_tokens with-other)
SCWRAP_INSTANCE_DEPLOYER_TOKENS=$(jq -cn --arg t "$other_deployer" '{other: {token: $t, scrapers: ["other-scraper"]}}')
export SCWRAP_INSTANCE_RUN_TOKENS SCWRAP_INSTANCE_DEPLOYER_TOKENS

url=${SCWRAP_INSTANCE_URL%/}
api="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID"
worker="scwrap-instance-$stage"

step() { printf '\n[%4ss] %s\n' "$(($(date +%s) - started))" "$*" >&2; }

bearer() { printf 'header = "Authorization: Bearer %s"\n' "$1"; }

cloudflare() { curl -sS -K <(bearer "$CLOUDFLARE_API_TOKEN") "$@"; }

instance() { curl -fsS -K <(bearer "$SCWRAP_INSTANCE_RUN_TOKEN") "$@"; }

alchemy() { (cd "$infra" && pnpm -s exec alchemy "$@" --config alchemy.instance.ts --no-input); }

delete_object() {
  cloudflare -o /dev/null -X DELETE "$api/r2/buckets/$1/objects/$(jq -rn --arg k "$2" '$k|@uri')"
}

empty_bucket() {
  local bucket=$1 keys
  while :; do
    keys=$(cloudflare "$api/r2/buckets/$bucket/objects?per_page=1000" | jq -r '.result[]?.key')
    [ -n "$keys" ] || return 0
    while IFS= read -r key; do
      delete_object "$bucket" "$key" &
      while [ "$(jobs -rp | wc -l)" -ge 16 ]; do wait -n; done
    done <<<"$keys"
    wait
  done
}

teardown() {
  local status=$?
  trap - EXIT
  if [ "${SCWRAP_FRESH_KEEP:-}" = 1 ]; then
    step "Keeping stage $stage (SCWRAP_FRESH_KEEP=1)"
    exit "$status"
  fi
  step "Tearing down $stage"
  local app
  for app in $(cloudflare "$api/containers/applications" |
    jq -r --arg s "-$stage-" '.result[]? | select((.name | startswith("scwrapinstance-runner")) and (.name | contains($s))) | .id'); do
    cloudflare -o /dev/null -X DELETE "$api/containers/applications/$app"
  done
  for script in "$worker-controller" "$worker"; do
    cloudflare -o /dev/null -X DELETE "$api/workers/scripts/$script?force=true"
  done
  local store
  store=$(cloudflare "$api/secrets_store/stores" | jq -r '.result[0].id // empty')
  if [ -n "$store" ]; then
    for secret in $(cloudflare "$api/secrets_store/stores/$store/secrets?per_page=100" |
      jq -r --arg w "$worker-" '.result[]? | select(.name | startswith($w)) | .id'); do
      cloudflare -o /dev/null -X DELETE "$api/secrets_store/stores/$store/secrets/$secret"
    done
  fi
  for bucket in $(cloudflare "$api/r2/buckets?per_page=1000" |
    jq -r --arg s "-$stage-" '.result.buckets[]? | select((.name | startswith("scwrapinstance-")) and (.name | contains($s))) | .name'); do
    empty_bucket "$bucket"
    cloudflare -o /dev/null -X DELETE "$api/r2/buckets/$bucket"
  done
  cloudflare -o /dev/null -X DELETE "$api/ai-gateway/gateways/scwrap-captcha-$stage"
  alchemy state delete --recursive "ScwrapInstance/$stage" >/dev/null 2>&1 || true
  local left
  left=$(cloudflare "$api/workers/scripts" | jq -r --arg w "$worker" '[.result[]? | select(.id | startswith($w))] | length')
  if [ "$left" != 0 ]; then
    echo "Teardown left $left Worker(s) named $worker*" >&2
    status=1
  fi
  step "Done, exit $status"
  exit "$status"
}

if alchemy state list ScwrapInstance 2>/dev/null | grep -qx "ScwrapInstance/$stage/"; then
  echo "Stage $stage already has Alchemy state; choose a new fresh-<name>." >&2
  exit 2
fi

if [ "$(cloudflare -o /dev/null -w '%{http_code}' "$api/workers/scripts/$worker/settings")" != 404 ]; then
  echo "Worker $worker already exists; choose a new fresh-<name>." >&2
  exit 2
fi

trap teardown EXIT

start_run() {
  local attempt
  for attempt in $(seq 1 30); do
    if instance -X POST -H 'content-type: application/json' \
      -d '{"minMagnitude":"2.5","period":"day"}' "$url/scrapers/earthquakes/run" 2>/dev/null; then
      return 0
    fi
    sleep 2
  done
  echo "The instance did not accept a Run within a minute of activating the release" >&2
  return 1
}

run_once() {
  local kind=$1 expected=$2 field=$3 record id status
  step "Waiting until the edge serves the $kind release"
  for _ in $(seq 1 30); do
    [ "$(instance "$url/scrapers" | jq -r --arg f "$field" '.scrapers[] | select(.id == "earthquakes") | .[$f] // empty')" = "$expected" ] && break
    sleep 2
  done
  step "Running the $kind release"
  record=$(start_run)
  id=$(jq -r .resultId <<<"$record")
  for _ in $(seq 1 120); do
    record=$(instance "$url/results/$id")
    status=$(jq -r .status <<<"$record")
    [ "$status" = running ] || break
    sleep 2
  done
  jq -c '{status, count, implementationDigest, error}' <<<"$record" >&2
  [ "$status" = completed ] || { echo "The $kind Run ended $status" >&2; return 1; }
  [ "$(jq -r .implementationDigest <<<"$record")" = "$expected" ] ||
    { echo "The $kind Run did not run the deployed $kind release" >&2; return 1; }
  local items
  items=$(instance "$url/results/$id/items" | wc -l)
  [ "$items" -gt 0 ] && [ "$items" = "$(jq -r .count <<<"$record")" ] ||
    { echo "The $kind Run stored $items items for count $(jq -r .count <<<"$record")" >&2; return 1; }
  echo "$items items stored" >&2
}

deploy_release() {
  local field=$1 output
  shift
  if ! output=$(cd "$repo" && env "$@" pnpm -s scwrap deploy earthquakes </dev/null); then
    printf '%s\n' "$output" >&2
    return 1
  fi
  jq -r --arg f "$field" 'select(.id == "earthquakes") | .[$f]' <<<"$output" | tail -n1
}

step "Installing $stage at $url"
(cd "$repo" && pnpm infra:instance:deploy --stage "$stage" --no-input --yes </dev/null)

step "Building the example Scraper and the scwrap CLI"
(cd "$repo" && pnpm --filter "@scwrap/earthquakes..." --filter "@scwrap/deploy..." build >/dev/null)

step "Deploying the Worker release"
digest=$(deploy_release digest SCWRAP_CATALOG=apps/infra/src/instance-scrapers.ts)
run_once worker "$digest" digest

as_token() {
  local token=$1
  shift
  curl -sS -o /dev/null -w '%{http_code}' -K <(bearer "$token") "$@"
}

expect_status() {
  local expected=$1 what=$2 got
  shift 2
  got=$(as_token "$@")
  [ "$got" = "$expected" ] || { echo "$what answered $got, expected $expected" >&2; return 1; }
}

step "Checking named, scoped run and deployer tokens"
scoped=$(curl -fsS -K <(bearer "$team_token") -X POST -H 'content-type: application/json' \
  -d '{"minMagnitude":"significant","period":"week"}' "$url/scrapers/earthquakes/run")
scoped_id=$(jq -r .resultId <<<"$scoped")
[ "$(jq -r .tokenName <<<"$scoped")" = team ] || { echo "The Run record does not name the team token" >&2; exit 1; }
[ "$(instance "$url/results/$scoped_id" | jq -r .tokenName)" = team ] || { echo "The stored record does not name the team token" >&2; exit 1; }
[ "$(curl -fsS -K <(bearer "$other_token") "$url/scrapers" | jq '.scrapers | length')" = 0 ] ||
  { echo "A token scoped to another Scraper sees earthquakes" >&2; exit 1; }
expect_status 404 "Another Scraper's token running earthquakes" "$other_token" -X POST -H 'content-type: application/json' \
  -d '{"minMagnitude":"significant","period":"week"}' "$url/scrapers/earthquakes/run"
expect_status 404 "Another Scraper's token listing earthquakes runs" "$other_token" "$url/scrapers/earthquakes/runs"
expect_status 404 "Another Scraper's token reading the result" "$other_token" "$url/results/$scoped_id"
expect_status 404 "Another Scraper's token reading the items" "$other_token" "$url/results/$scoped_id/items"
expect_status 200 "The team token reading its result" "$team_token" "$url/results/$scoped_id"
expect_status 403 "A scoped deployer token rotating a secret" "$other_deployer" -X PUT --data-binary x "$url/secrets/RUNNER_ENV"
expect_status 403 "A scoped deployer token removing earthquakes" "$other_deployer" -X POST -H 'content-type: application/json' \
  -d '{"deploymentId":"scoped-removal","expectedGeneration":null,"remove":"earthquakes"}' "$url/deployments"
expect_status 200 "A scoped deployer token reading the catalog" "$other_deployer" "$url/deployments"

step "Revoking the other run token"
SCWRAP_INSTANCE_RUN_TOKENS=$(named_run_tokens without-other)
(cd "$repo" && pnpm infra:instance:deploy --stage "$stage" --no-input --yes </dev/null)
for _ in $(seq 1 30); do
  [ "$(as_token "$other_token" "$url/scrapers")" = 401 ] && break
  sleep 2
done
expect_status 401 "The revoked token" "$other_token" "$url/scrapers"
expect_status 200 "The team token after revoking another" "$team_token" "$url/results/$scoped_id"
expect_status 200 "The default run token after revoking another" "$SCWRAP_INSTANCE_RUN_TOKEN" "$url/results/$scoped_id"
echo "Scoped tokens see only their Scrapers; revoking one left the others working" >&2

step "Deploying the Node release"
digest=$(deploy_release nodeDigest SCWRAP_CATALOG=apps/infra/src/fresh-instance/node-catalog.ts)
run_once node "$digest" nodeDigest

runtime_status() {
  curl -sS -o /dev/null -w '%{http_code}' -K <(bearer "$1") "$url/internal/runtime/$runtime"
}

step "Rotating RUNNER_TOKEN through the controller"
platform=$(cd "$repo" && pnpm -s scwrap deployments </dev/null | jq -r .platformDigest)
artifacts=$(cloudflare "$api/r2/buckets?per_page=1000" |
  jq -r --arg p "scwrapinstance-results-$stage-" '.result.buckets[] | select(.name | startswith($p)) | .name')
runtime=$(cloudflare "$api/r2/buckets/$artifacts/objects/platform%2F$platform.json" | jq -r '.assets[0].digest')
old_token=$SCWRAP_INSTANCE_RUNNER_TOKEN
new_token=$(openssl rand -hex 32)
[ "$(runtime_status "$old_token")" = 200 ] || { echo "The Runner token did not open the runtime archive before rotation" >&2; exit 1; }
printf '%s' "$new_token" | (cd "$repo" && pnpm -s scwrap secrets set RUNNER_TOKEN) >&2
for _ in $(seq 1 30); do
  [ "$(runtime_status "$old_token")" = 401 ] && [ "$(runtime_status "$new_token")" = 200 ] && break
  sleep 2
done
[ "$(runtime_status "$old_token")" = 401 ] || { echo "The old Runner token still works after rotation" >&2; exit 1; }
[ "$(runtime_status "$new_token")" = 200 ] || { echo "The new Runner token does not work after rotation" >&2; exit 1; }
echo "Old Runner token refused, new one accepted" >&2
for attempt in 1 2 3 4 5 6; do
  run_once node "$digest" nodeDigest && break
  [ "$attempt" -lt 6 ] || exit 1
  step "Node Run $attempt after rotation failed; retrying in 15 s"
  sleep 15
done

step "Worker and Node releases ran on fresh stage $stage"
