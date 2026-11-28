#!/usr/bin/env bash
set -euo pipefail

here=$(cd "$(dirname "$0")" && pwd)
cd "$here/.."

cloudflared_version=2026.10.2
cloudflared_sha256=35fbdd2beb378436c7da377d7358cea8e33f9c94a6705d1d8036bf9b0d6d8005
cloudflared=${XDG_CACHE_HOME:-$HOME/.cache}/scwrap/cloudflared-$cloudflared_version
if [ ! -x "$cloudflared" ]; then
  mkdir -p "$(dirname "$cloudflared")"
  curl -fsSL -o "$cloudflared.download" \
    "https://github.com/cloudflare/cloudflared/releases/download/$cloudflared_version/cloudflared-linux-amd64"
  echo "$cloudflared_sha256  $cloudflared.download" | sha256sum -c --quiet
  chmod +x "$cloudflared.download"
  mv "$cloudflared.download" "$cloudflared"
fi

state() {
  pnpm exec alchemy state read "ScwrapDatabase/dev/$1" --config alchemy.database.ts 2>/dev/null |
    sed -n '/^{/,$p'
}
redacted() { jq -r "$1.__redacted__ // $1"; }

s=$(state HyperdriveToken)
TUNNEL_SERVICE_TOKEN_ID=$(jq -r .attr.clientId <<<"$s")
TUNNEL_SERVICE_TOKEN_SECRET=$(redacted .attr.clientSecret <<<"$s")
export TUNNEL_SERVICE_TOKEN_ID TUNNEL_SERVICE_TOKEN_SECRET

s=$(state ScwrapRole)
PS_HOST=$(jq -r .attr.host <<<"$s")
PS_DB=$(jq -r .attr.databaseName <<<"$s")
PS_SCWRAP_USER=$(jq -r .attr.username <<<"$s")
ps_scwrap_password=$(redacted .attr.password <<<"$s")
s=$(state BidCbfOwner)
PS_OWNER_USER=$(jq -r .attr.username <<<"$s")
ps_owner_password=$(redacted .attr.password <<<"$s")
unset s
export PS_HOST PS_DB PS_SCWRAP_USER PS_OWNER_USER
export PS_SCWRAP_ROLE=${PS_SCWRAP_USER%%.*} PS_OWNER_ROLE=${PS_OWNER_USER%%.*}

"$cloudflared" access tcp --hostname scwrap-db.j4k4.dev --url 127.0.0.1:15432 --loglevel warn &
tunnel=$!
trap 'kill $tunnel 2>/dev/null' EXIT
for _ in $(seq 1 60); do
  (echo >/dev/tcp/127.0.0.1/15432) 2>/dev/null && break
  sleep 0.5
done

export RW="host=127.0.0.1 port=15432 dbname=railway user=scwrap password=$SCWRAP_DATABASE_PASSWORD sslmode=prefer options='-c default_transaction_read_only=on'"
export PSO="host=$PS_HOST port=5432 dbname=$PS_DB user=$PS_OWNER_USER password=$ps_owner_password sslmode=verify-full sslrootcert=system"
export PSS="host=$PS_HOST port=5432 dbname=$PS_DB user=$PS_SCWRAP_USER password=$ps_scwrap_password sslmode=verify-full sslrootcert=system"
unset ps_owner_password ps_scwrap_password

bash "$@"
