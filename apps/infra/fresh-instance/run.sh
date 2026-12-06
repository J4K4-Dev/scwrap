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

for name in CLOUDFLARE_API_TOKEN SCWRAP_INSTANCE_URL SCWRAP_INSTANCE_DEPLOY_TOKEN; do
  if [ -z "${!name:-}" ]; then
    echo "Missing $name" >&2
    exit 2
  fi
done

export SCWRAP_CREDENTIAL_SOURCE=env CI=1
env_file="$repo/.env.$stage"
if [ -e "$env_file" ]; then
  echo "$env_file already exists; choose a new fresh-<name>." >&2
  exit 2
fi
trap 'rm -f "$env_file" "$repo/.amp-fresh-access-$stage.json"' EXIT
(cd "$repo" && pnpm -s infra:instance:setup --stage "$stage" </dev/null)
set -a
# shellcheck source=/dev/null
. "$env_file"
set +a
team_token=$(openssl rand -hex 32)
other_token=$(openssl rand -hex 32)
other_deployer=$(openssl rand -hex 32)
sha() { printf %s "$1" | sha256sum | cut -d' ' -f1; }
access_file="$repo/.amp-fresh-access-$stage.json"
write_access() {
  jq -n --arg team "$(sha "$team_token")" --arg other "$(sha "$other_token")" --arg ci "$(sha "$other_deployer")" \
    '{team: {sha256: $team, rules: [{roles: ["run"], scrapers: ["earth*"]}]},
      "other-ci": {sha256: $ci, rules: [{roles: ["deploy"], scrapers: ["other-scraper"]}]}}
    + (if $ARGS.positional[0] == "with-other" then {other: {sha256: $other, rules: [{roles: ["run"], scrapers: ["other-scraper"]}]}} else {} end)' \
    --args "$1" >"$access_file"
}
apply_access() {
  write_access "$1"
  (cd "$repo" && pnpm -s scwrap access apply "$access_file" </dev/null)
}
SCWRAP_INSTANCE_SCRAPER_SETTINGS=$(jq -cn --arg gateway "scwrap-captcha-$stage" \
  '{"fresh-captcha": {CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID, SCWRAP_CAPTCHA_GATEWAY_ID: $gateway}}')
export SCWRAP_INSTANCE_SCRAPER_SETTINGS

url=${SCWRAP_INSTANCE_URL%/}
api="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID"
worker="scwrap-instance-$stage"

step() { printf '\n[%4ss] %s\n' "$(($(date +%s) - started))" "$*" >&2; }

bearer() { printf 'header = "Authorization: Bearer %s"\n' "$1"; }

cloudflare() { curl -sS -K <(bearer "$CLOUDFLARE_API_TOKEN") "$@"; }

instance() { curl -fsS -K <(bearer "$SCWRAP_INSTANCE_RUN_TOKEN") "$@"; }

alchemy() { (cd "$infra" && pnpm -s exec alchemy "$@" --config alchemy.instance.ts --no-input); }

teardown() {
  local status=$?
  trap - EXIT
  if [ "${SCWRAP_FRESH_KEEP:-}" = 1 ]; then
    step "Keeping stage $stage (SCWRAP_FRESH_KEEP=1)"
    exit "$status"
  fi
  step "Tearing down $stage"
  (cd "$repo" && pnpm -s infra:instance:destroy --stage "$stage" --yes </dev/null) || status=1
  rm -f "$env_file" "$access_file"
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
  local output
  if ! output=$(cd "$repo" && env "$@" pnpm -s scwrap deploy earthquakes </dev/null); then
    printf '%s\n' "$output" >&2
    return 1
  fi
  (cd "$repo" && pnpm -s scwrap deployments </dev/null) | jq -r '.releases[] | select(.id == "earthquakes") | .digest'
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

step "Building the example Scraper, the Capability probes and the scwrap CLI"
(cd "$repo" && pnpm --filter "@scwrap/infra^..." build >/dev/null)

step "Deploying the Worker release"
digest=$(deploy_release SCWRAP_CATALOG=apps/infra/src/instance-scrapers.ts)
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

step "Applying the access table"
apply_access with-other
for _ in $(seq 1 45); do
  [ "$(as_token "$team_token" "$url/scrapers")" = 200 ] && break
  sleep 2
done
expect_status 403 "A deploy-only entry reading the access table" "$other_deployer" "$url/platform-deployments/access"
[ "$(cd "$repo" && pnpm -s scwrap access show </dev/null | jq -r '.team.rules[0].scrapers[0]')" = 'earth*' ] ||
  { echo "scwrap access show does not print the applied table" >&2; exit 1; }

step "Checking access entries, their roles and a prefix"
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
expect_status 403 "A scoped deployer token rotating a secret" "$other_deployer" -X PUT --data-binary '{}' "$url/secrets/SCRAPER_SETTINGS"
expect_status 403 "A scoped deployer token sharing a connection" "$other_deployer" -X POST -H 'content-type: application/json' \
  -d '{"provider":"browser-run","secret":{},"shared":true}' "$url/connections"
expect_status 403 "A scoped deployer token removing earthquakes" "$other_deployer" -X POST -H 'content-type: application/json' \
  -d '{"deploymentId":"scoped-removal","expectedGeneration":null,"remove":"earthquakes"}' "$url/deployments"
expect_status 200 "A scoped deployer token reading the catalog" "$other_deployer" "$url/deployments"
[ "$(curl -fsS -K <(bearer "$other_deployer") "$url/deployments" | jq '.releases | length')" = 0 ] ||
  { echo "A deployer entry sees Scrapers it may not deploy" >&2; exit 1; }
expect_status 404 "A deploy-only entry listing Scrapers to run" "$other_deployer" -X POST -H 'content-type: application/json' \
  -d '{}' "$url/scrapers/earthquakes/run"

step "Revoking the other entry at runtime"
apply_access without-other
refused=0
for _ in $(seq 1 45); do
  if [ "$(as_token "$other_token" "$url/scrapers")" = 401 ]; then refused=$((refused + 1)); else refused=0; fi
  [ "$refused" -ge 5 ] && break
  sleep 2
done
expect_status 401 "The revoked token" "$other_token" "$url/scrapers"
expect_status 200 "The team token after revoking another" "$team_token" "$url/results/$scoped_id"
expect_status 200 "The default run token after revoking another" "$SCWRAP_INSTANCE_RUN_TOKEN" "$url/results/$scoped_id"
echo "Access entries see only their Scrapers and roles; revoking one at runtime left the others working" >&2

step "Connecting the providers as shared default connections"
connect() { (cd "$repo" && pnpm -s scwrap connect "$@" --share); }
connect browser-run </dev/null
[ -z "${APIFY_PROXY_PASSWORD:-}" ] || printf %s "$APIFY_PROXY_PASSWORD" | connect apify-proxy ${SCWRAP_PROXY_GROUPS:+--set "groups=$SCWRAP_PROXY_GROUPS"}
[ -z "${BROWSER_USE_API_KEY:-}" ] || printf %s "$BROWSER_USE_API_KEY" | connect browser-use
[ -z "${CLOUDFLARE_AI_TOKEN:-}" ] || printf %s "$CLOUDFLARE_AI_TOKEN" | connect workers-ai --set "account=$CLOUDFLARE_ACCOUNT_ID"
(cd "$repo" && pnpm -s scwrap connections) >&2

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
  jq -c '{status, count, error, seconds: (((.endedAt // 0) - (.startedAt // .createdAt // 0)) / 1000)}' <<<"$record" >&2
  [ "$status" = completed ] || { echo "The $id Run ended $status" >&2; return 1; }
  local reading=$SECONDS
  instance "$url/results/$result/items"
  echo "Read the $id items in $((SECONDS - reading)) seconds" >&2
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
probe fresh-browser-run "$(jq -cn --arg u "https://scwrap.dev/" '{url: $u}')" | jq -ce 'select(.status == 200 and .title != "")' >&2

if [ -n "${BROWSER_USE_API_KEY:-}" ]; then
  step "Opening a page with browserUse (one Browser Use session)"
  probe fresh-browser-use "$(jq -cn --arg u "https://scwrap.dev/" '{url: $u}')" | jq -ce 'select(.status == 200 and .title != "")' >&2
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

throughput "${SCWRAP_FRESH_ITEMS:-20000}" 0 direct https://scwrap.dev/
throughput "${SCWRAP_FRESH_FETCHES:-2000}" 1 direct https://scwrap.dev/
if [ -n "${APIFY_PROXY_PASSWORD:-}" ]; then
  throughput "${SCWRAP_FRESH_PROXIED:-50}" 1 apify-proxy https://api.ipify.org/
fi

step "The Worker release and the Capability probes ran on fresh stage $stage"
