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
  SCWRAP_INSTANCE_ZONE_ID SCWRAP_INSTANCE_DEPLOY_TOKEN; do
  if [ -z "${!name:-}" ]; then
    echo "Missing $name" >&2
    exit 2
  fi
done

export SCWRAP_CREDENTIAL_SOURCE=env CI=1
SCWRAP_INSTANCE_RUN_TOKEN=$(openssl rand -hex 32)
SCWRAP_INSTANCE_DEPLOYER_TOKEN=$(openssl rand -hex 32)
export SCWRAP_INSTANCE_RUN_TOKEN SCWRAP_INSTANCE_DEPLOYER_TOKEN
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
SCWRAP_INSTANCE_GRANTS='{"fresh-egress":["proxy:apify"],"fresh-throughput":["proxy:apify"],"fresh-browser-run":["browser:browser-run"],"fresh-browser-use":["browser:browser-use"],"fresh-captcha":["ai:workers-ai"]}'
SCWRAP_INSTANCE_RELEASE_ENV=$(jq -cn --arg gateway "scwrap-captcha-$stage" \
  '{CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID, SCWRAP_CAPTCHA_GATEWAY_ID: $gateway}
  + (env | with_entries(select(.key == "APIFY_PROXY_PASSWORD" or .key == "SCWRAP_PROXY_GROUPS" or .key == "CLOUDFLARE_AI_TOKEN") | select(.value != "")))')
export SCWRAP_INSTANCE_GRANTS SCWRAP_INSTANCE_RELEASE_ENV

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
    jq -r --arg s "-$stage-" '.result[]? | select((.name | startswith("scwrapinstance-")) and (.name | contains($s))) | .id'); do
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
  for _ in $(seq 1 10); do
    record=$(start_run)
    id=$(jq -r .resultId <<<"$record")
    for _ in $(seq 1 120); do
      record=$(instance "$url/results/$id")
      status=$(jq -r .status <<<"$record")
      [ "$status" = running ] || break
      sleep 2
    done
    jq -e '.error // "" | test("replaced before the Run started")' <<<"$record" >/dev/null || break
    echo "The Run owner still ran the previous version; starting the Run again" >&2
    sleep 5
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

install() { (cd "$repo" && pnpm infra:instance:deploy --stage "$stage" --no-input --yes </dev/null); }

step "Installing $stage at $url"
install || { step "Applying the Stack again to resume the install"; install; }

step "Waiting until $url answers five times in a row"
answered=0
for _ in $(seq 1 90); do
  if curl -s --max-time 10 -o /dev/null "$url/"; then answered=$((answered + 1)); else answered=0; fi
  [ "$answered" -ge 5 ] && break
  sleep 2
done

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
expect_status 403 "A scoped deployer token rotating a secret" "$other_deployer" -X PUT --data-binary '{}' "$url/secrets/RELEASE_ENV"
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

probe_ids=(fresh-egress fresh-throughput fresh-browser-run fresh-browser-use fresh-captcha)

step "Deploying the Capability probes: ${probe_ids[*]}"
if ! output=$(cd "$repo" && SCWRAP_CATALOG=apps/infra/fresh-instance/catalog.ts pnpm -s scwrap deploy "${probe_ids[@]}" </dev/null); then
  printf '%s\n' "$output" >&2
  exit 1
fi
for _ in $(seq 1 30); do
  [ "$(instance "$url/scrapers" | jq '[.scrapers[].id | select(startswith("fresh-"))] | length')" = "${#probe_ids[@]}" ] && break
  sleep 2
done

probe() {
  local id=$1 input=$2 polls=${3:-120} record result status
  for _ in $(seq 1 10); do
    record=
    for _ in $(seq 1 30); do
      record=$(instance -X POST -H 'content-type: application/json' -d "$input" "$url/scrapers/$id/run" 2>/dev/null) && break
      sleep 2
    done
    [ -n "$record" ] || { echo "The instance did not accept a $id Run" >&2; return 1; }
    result=$(jq -r .resultId <<<"$record")
    for _ in $(seq 1 "$polls"); do
      record=$(instance "$url/results/$result")
      status=$(jq -r .status <<<"$record")
      [ "$status" = running ] || break
      sleep 5
    done
    jq -e '.error // "" | test("replaced before the Run started")' <<<"$record" >/dev/null || break
    echo "The $id Run owner still ran the previous version; starting the Run again" >&2
    sleep 5
  done
  jq -c '{status, count, error, seconds: (((.endedAt // 0) - (.startedAt // .createdAt // 0)) / 1000)}' <<<"$record" >&2
  [ "$status" = completed ] || { echo "The $id Run ended $status" >&2; return 1; }
  instance "$url/results/$result/items"
}

if [ -n "${APIFY_PROXY_PASSWORD:-}" ]; then
  step "Comparing a Worker release's direct and Apify Proxy egress"
  egress=$(probe fresh-egress '{}')
  direct=$(jq -r 'select(.via == "direct") | .ip' <<<"$egress")
  proxied=$(jq -r 'select(.via == "apify-proxy") | .ip' <<<"$egress")
  echo "direct $direct, through apifyProxy $proxied" >&2
  [ -n "$direct" ] && [ -n "$proxied" ] && [ "$direct" != "$proxied" ] ||
    { echo "apifyProxy did not change the egress address" >&2; exit 1; }
else
  step "Skipping the proxy probes: APIFY_PROXY_PASSWORD is not set"
fi

step "Opening a page with browserRun"
probe fresh-browser-run "$(jq -cn --arg u "$url/" '{url: $u}')" | jq -ce 'select(.status == 200 and .title != "")' >&2

if [ -n "${BROWSER_USE_API_KEY:-}" ]; then
  step "Opening a page with browserUse (one Browser Use session)"
  probe fresh-browser-use "$(jq -cn --arg u "$url/" '{url: $u}')" | jq -ce 'select(.status == 200 and .title != "")' >&2
else
  step "Skipping browserUse: BROWSER_USE_API_KEY is not set"
fi

if [ -n "${CLOUDFLARE_AI_TOKEN:-}" ]; then
  step "Reading a captcha with captcha-templates and Clef through AiGateway"
  probe fresh-captcha "$(jq -cn --rawfile jpeg <(base64 -w0 "$here/fixtures/captcha.jpg") '{jpegBase64: $jpeg, length: 4}')" |
    jq -ce 'select(.solver == "clef" and (.text | length) == 4)' >&2
else
  step "Skipping the captcha probe: CLOUDFLARE_AI_TOKEN is not set"
fi

throughput() {
  local items=$1 fetch_every=$2 via=$3 target=$4 lines
  step "Throughput: $items items, a $via fetch every $fetch_every"
  lines=$(probe fresh-throughput "$(jq -cn --argjson items "$items" --argjson every "$fetch_every" --arg via "$via" --arg target "$target" \
    '{items: $items, fetchEvery: $every, fetchUrl: $target, via: $via, concurrency: 6}')" 180 | wc -l)
  [ "$lines" = "$items" ] || { echo "Stored $lines items of $items" >&2; return 1; }
}

throughput "${SCWRAP_FRESH_ITEMS:-20000}" 0 direct "$url/"
throughput "${SCWRAP_FRESH_FETCHES:-2000}" 1 direct "$url/"
if [ -n "${APIFY_PROXY_PASSWORD:-}" ]; then
  throughput "${SCWRAP_FRESH_PROXIED:-50}" 1 apify-proxy https://api.ipify.org/
fi

step "The Worker release and the Capability probes ran on fresh stage $stage"
