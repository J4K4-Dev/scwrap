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
# shellcheck source=settle.sh
. "$here/settle.sh"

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
trap 'rm -f "$env_file" "$repo/.amp-fresh-users-$stage.json"' EXIT
(cd "$repo" && pnpm -s infra:instance:setup --stage "$stage" </dev/null)
set -a
# shellcheck source=/dev/null
. "$env_file"
set +a
anna_token=$(openssl rand -hex 32)
bob_token=$(openssl rand -hex 32)
sha() { printf %s "$1" | sha256sum | cut -d' ' -f1; }
users_file="$repo/.amp-fresh-users-$stage.json"
apply_users() {
  jq -n --arg anna "$(sha "$anna_token")" --arg bob "$(sha "$bob_token")" --arg admin "$(sha "$SCWRAP_INSTANCE_TOKEN")" \
    '{jakob: {admin: true, tokens: {default: $admin}}, anna: {tokens: {default: $anna}}}
    + (if $ARGS.positional[0] == "with-bob" then {bob: {tokens: {default: $bob}}} else {} end)' \
    --args "$1" >"$users_file"
  (cd "$repo" && pnpm -s scwrap users apply "$users_file" </dev/null)
}
export SCWRAP_OWNER=scwrap
SCWRAP_INSTANCE_SCRAPER_SETTINGS=$(jq -cn --arg gateway "scwrap-captcha-$stage" \
  '{"fresh-captcha": {CLOUDFLARE_ACCOUNT_ID: env.CLOUDFLARE_ACCOUNT_ID, SCWRAP_CAPTCHA_GATEWAY_ID: $gateway}}')
export SCWRAP_INSTANCE_SCRAPER_SETTINGS

url=${SCWRAP_INSTANCE_URL%/}
api="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID"
worker="scwrap-instance-$stage"

step() { printf '\n[%4ss] %s\n' "$(($(date +%s) - started))" "$*" >&2; }

bearer() { printf 'header = "Authorization: Bearer %s"\n' "$1"; }

cloudflare() { curl -sS -K <(bearer "$CLOUDFLARE_API_TOKEN") "$@"; }

instance() { curl -fsS -K <(bearer "$SCWRAP_INSTANCE_TOKEN") "$@"; }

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
  rm -f "$env_file" "$users_file"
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
      -d '{"minMagnitude":"2.5","period":"day"}' "$url/scrapers/scwrap/earthquakes/run" 2>/dev/null; then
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
    [ "$(instance "$url/scrapers" | jq -r --arg f "$field" '.scrapers[] | select(.id == "scwrap/earthquakes") | .[$f] // empty')" = "$expected" ] && break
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
  (cd "$repo" && pnpm -s scwrap deployments </dev/null) | jq -r '.releases[] | select(.id == "scwrap/earthquakes") | .digest'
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

quake='{"minMagnitude":"significant","period":"week"}'
as_user() { local token=$1; shift; (cd "$repo" && SCWRAP_INSTANCE_TOKEN=$token SCWRAP_OWNER= pnpm -s scwrap "$@" </dev/null); }

step "Applying users: jakob (admin), anna and bob"
apply_users with-bob
settle 45 200 as_token "$bob_token" "$url/scrapers" ||
  { echo "bob's token did not answer 200 five times in a row after applying the users" >&2; exit 1; }
[ "$(as_user "$anna_token" users list | jq -r .user)" = anna ] || { echo "anna's token is not anna" >&2; exit 1; }
expect_status 403 "anna adding a user" "$anna_token" -X POST -H 'content-type: application/json' -d '{"name":"eve"}' "$url/users"
expect_status 403 "anna rotating a secret" "$anna_token" -X PUT --data-binary '{}' "$url/secrets/SCRAPER_SETTINGS"
expect_status 403 "anna sharing a connection" "$anna_token" -X POST -H 'content-type: application/json' \
  -d '{"provider":"browser-run","secret":{},"shared":true}' "$url/connections"

step "Checking that an instance Scraper is runnable by everyone and editable by admins only"
scoped=$(curl -fsS -K <(bearer "$bob_token") -X POST -H 'content-type: application/json' -d "$quake" "$url/scrapers/scwrap/earthquakes/run")
scoped_id=$(jq -r .resultId <<<"$scoped")
[ "$(jq -r .tokenName <<<"$scoped")" = bob/default ] || { echo "The Run record does not name bob/default" >&2; exit 1; }
expect_status 200 "The old bare ID during the transition" "$bob_token" -X POST -H 'content-type: application/json' -d "$quake" "$url/scrapers/earthquakes/run"
expect_status 403 "bob removing scwrap/earthquakes" "$bob_token" -X POST -H 'content-type: application/json' \
  -d '{"deploymentId":"bob-removal","expectedGeneration":null,"remove":"scwrap/earthquakes"}' "$url/deployments"

step "Deploying anna's private Scraper and checking bob cannot see it"
as_user "$anna_token" deploy --catalog apps/infra/src/instance-scrapers.ts earthquakes >&2
settle 45 200 as_token "$anna_token" "$url/scrapers/anna/earthquakes" || { echo "anna cannot read anna/earthquakes" >&2; exit 1; }
[ "$(curl -fsS -K <(bearer "$bob_token") "$url/scrapers" | jq '[.scrapers[].id | select(. == "anna/earthquakes")] | length')" = 0 ] ||
  { echo "bob sees anna's private Scraper" >&2; exit 1; }
expect_status 404 "bob running anna's private Scraper" "$bob_token" -X POST -H 'content-type: application/json' -d "$quake" "$url/scrapers/anna/earthquakes/run"
expect_status 404 "bob reading anna's result" "$bob_token" "$url/results/$(curl -fsS -K <(bearer "$anna_token") -X POST -H 'content-type: application/json' -d "$quake" "$url/scrapers/anna/earthquakes/run" | jq -r .resultId)"

step "Sharing anna/earthquakes as run, then edit"
as_user "$anna_token" share anna/earthquakes run >&2
settle 45 202 as_token "$bob_token" -X POST -H 'content-type: application/json' -d "$quake" "$url/scrapers/anna/earthquakes/run" ||
  { echo "bob cannot run anna's shared Scraper" >&2; exit 1; }
if as_user "$bob_token" deploy --owner anna --catalog apps/infra/src/instance-scrapers.ts earthquakes >/dev/null 2>&1; then
  echo "bob deployed anna's run-only Scraper" >&2; exit 1
fi
as_user "$anna_token" share anna/earthquakes edit >&2
as_user "$bob_token" deploy --owner anna --catalog apps/infra/src/instance-scrapers.ts earthquakes >&2

step "Revoking bob at runtime"
apply_users without-bob
settle 45 401 as_token "$bob_token" "$url/scrapers" || true
expect_status 401 "bob's revoked token" "$bob_token" "$url/scrapers"
expect_status 200 "anna after revoking bob" "$anna_token" "$url/scrapers/anna/earthquakes"
expect_status 200 "The admin token after revoking bob" "$SCWRAP_INSTANCE_TOKEN" "$url/results/$scoped_id"
echo "Users see only their own and shared Scrapers; sharing as run and edit works; revoking one at runtime left the others working" >&2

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
  [ "$(instance "$url/scrapers" | jq '[.scrapers[].id | select(startswith("scwrap/fresh-"))] | length')" = "${#probe_ids[@]}" ] && break
  sleep 2
done

probe() {
  local id=$1 input=$2 polls=${3:-120} record result status
  record=
  for _ in $(seq 1 30); do
    record=$(instance -X POST -H 'content-type: application/json' -d "$input" "$url/scrapers/scwrap/$id/run" 2>/dev/null) && break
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
