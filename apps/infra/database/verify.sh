#!/usr/bin/env bash
set -uo pipefail

here=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp -d)
trap 'rm -rf "$out"' EXIT
status=0

schema() {
  pg_dump "$1" --schema-only --no-owner --no-privileges --schema=bid_cbf --schema=scwrap |
    grep -v -e '^\\restrict' -e '^\\unrestrict' -e '^-- Dumped from database version'
}
schema "$RW" >"$out/railway.schema"
schema "$PSO" >"$out/planetscale.schema"
echo "schema: $(wc -l <"$out/railway.schema") lines"
diff "$out/railway.schema" "$out/planetscale.schema" && echo "schema identical" || status=1

psql "$RW" -XAt -f "$here/privileges.sql" >"$out/railway.privileges"
psql "$PSS" -XAt -f "$here/privileges.sql" |
  sed -e "s/\"\{0,1\}$PS_SCWRAP_ROLE\"\{0,1\}/scwrap/g" -e "s/\"\{0,1\}$PS_OWNER_ROLE\"\{0,1\}/postgres/g" >"$out/planetscale.privileges"
diff "$out/railway.privileges" "$out/planetscale.privileges" && echo "privileges identical" || status=1
grep 'scwrap rights' "$out/planetscale.privileges"

psql "$RW" -XAtq -F' ' -f "$here/fingerprint.sql" >"$out/railway.fingerprint" &
psql "$PSO" -XAtq -F' ' -f "$here/fingerprint.sql" >"$out/planetscale.fingerprint"
wait
cat "$out/planetscale.fingerprint"
diff "$out/railway.fingerprint" "$out/planetscale.fingerprint" && echo "data identical" || status=1

psql "$PSS" -XAt -c "SELECT 'Europe/Berlin', ('2024-07-01 12:00'::timestamp AT TIME ZONE 'Europe/Berlin') AT TIME ZONE 'UTC', ('2024-01-01 12:00'::timestamp AT TIME ZONE 'Europe/Berlin') AT TIME ZONE 'UTC'"
exit $status
