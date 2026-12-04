#!/usr/bin/env bash
set -euo pipefail

stage=
yes=
while [ $# -gt 0 ]; do
  case $1 in
    --stage) stage=${2:-}; shift 2 ;;
    --stage=*) stage=${1#--stage=}; shift ;;
    --yes) yes=1; shift ;;
    *) echo "Unknown argument $1" >&2; exit 2 ;;
  esac
done

if [[ ! $stage =~ ^[a-z0-9-]+$ ]]; then
  echo "Usage: pnpm infra:instance:destroy --stage <stage> [--yes]" >&2
  exit 2
fi

infra=$(cd "$(dirname "$0")/.." && pwd)
api="https://api.cloudflare.com/client/v4/accounts/$CLOUDFLARE_ACCOUNT_ID"
worker="scwrap-instance-$stage"
hostname=${SCWRAP_INSTANCE_URL#https://}
hostname=${hostname%%/*}
physical="^scwrapinstance-(results|runresults|proxyrelay|toolchains|buildbox|builder-containers)-$stage-[a-z0-9]{16}\$"

if [ -z "$yes" ]; then
  if [ ! -t 0 ]; then
    echo "Pass --yes to destroy stage $stage without a prompt." >&2
    exit 2
  fi
  printf 'This deletes %s at https://%s with every Release, Run and item in it. Type the stage name to continue: ' "$stage" "$hostname" >&2
  read -r answer
  [ "$answer" = "$stage" ] || { echo "Nothing deleted." >&2; exit 1; }
fi

bearer() { printf 'header = "Authorization: Bearer %s"\n' "$CLOUDFLARE_API_TOKEN"; }
cloudflare() { curl -sS -K <(bearer) "$@"; }
delete() { cloudflare -o /dev/null -X DELETE "$@"; }

store=$(cloudflare "$api/secrets_store/stores" | jq -r '.result[0].id // empty')

containers() {
  cloudflare "$api/containers/applications" |
    jq -r --arg p "$physical" '.result[]? | select(.name | test($p)) | "\(.id) \(.name)"'
}
workers() {
  cloudflare "$api/workers/scripts" |
    jq -r --arg w "$worker" '.result[]? | select(.id == $w or .id == "\($w)-controller" or .id == "\($w)-builder") | .id'
}
durable_objects() {
  cloudflare "$api/workers/durable_objects/namespaces?per_page=1000" |
    jq -r --arg w "$worker" '.result[]? | select(.script == $w or .script == "\($w)-controller" or .script == "\($w)-builder") | .name'
}
domains() {
  cloudflare "$api/workers/domains?hostname=$hostname" |
    jq -r --arg w "$worker" '.result[]? | select(.service == $w or .service == "\($w)-controller") | "\(.id) \(.hostname)"'
}
secrets() {
  [ -n "$store" ] || return 0
  cloudflare "$api/secrets_store/stores/$store/secrets?per_page=100" |
    jq -r --arg w "$worker" '.result[]? | select(.name == "\($w)-traces-token" or .name == "\($w)-traces-headers") | "\(.id) \(.name)"'
}
buckets() {
  cloudflare "$api/r2/buckets?per_page=1000" |
    jq -r --arg p "$physical" '.result.buckets[]? | select(.name | test($p)) | .name'
}
gateways() {
  cloudflare "$api/ai-gateway/gateways?per_page=100" |
    jq -r --arg g "scwrap-captcha-$stage" '.result[]? | select(.id == $g) | .id'
}

empty_bucket() {
  local bucket=$1 keys
  while :; do
    keys=$(cloudflare "$api/r2/buckets/$bucket/objects?per_page=1000" | jq -r '.result[]?.key')
    [ -n "$keys" ] || return 0
    while IFS= read -r key; do
      delete "$api/r2/buckets/$bucket/objects/$(jq -rn --arg k "$key" '$k|@uri')" &
      while [ "$(jobs -rp | wc -l)" -ge 16 ]; do wait -n; done
    done <<<"$keys"
    wait
  done
}

echo "Destroying stage $stage" >&2
while read -r id _; do [ -n "$id" ] && delete "$api/workers/domains/$id"; done < <(domains)
while read -r id _; do [ -n "$id" ] && delete "$api/containers/applications/$id"; done < <(containers)
for script in $(workers); do delete "$api/workers/scripts/$script?force=true"; done
while read -r id _; do [ -n "$id" ] && delete "$api/secrets_store/stores/$store/secrets/$id"; done < <(secrets)
for bucket in $(buckets); do
  empty_bucket "$bucket"
  delete "$api/r2/buckets/$bucket"
done
for gateway in $(gateways); do delete "$api/ai-gateway/gateways/$gateway"; done
(cd "$infra" && pnpm -s exec alchemy state delete --recursive "ScwrapInstance/$stage" \
  --config alchemy.instance.ts --no-input >/dev/null 2>&1) || true

left=0
for kind in workers durable_objects domains containers secrets buckets gateways; do
  remaining=$($kind)
  if [ -n "$remaining" ]; then
    echo "Left behind ($kind): $(tr '\n' ' ' <<<"$remaining")" >&2
    left=1
  else
    echo "No $kind left" >&2
  fi
done
if (cd "$infra" && pnpm -s exec alchemy state list ScwrapInstance --config alchemy.instance.ts --no-input 2>/dev/null) |
  grep -qx "ScwrapInstance/$stage/"; then
  echo "Left behind: Alchemy state of ScwrapInstance/$stage" >&2
  left=1
else
  echo "No Alchemy state left" >&2
fi
exit "$left"
