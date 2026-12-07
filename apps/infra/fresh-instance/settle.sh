# Sourced by run.sh. A redeploy reaches the edge unevenly, so one answer from
# the new version does not mean the next request reaches it too.

# settle <tries> <expected> <command...>: runs the command until it prints
# <expected> five times in a row; fails after <tries> runs without that.
settle() {
  local tries=$1 expected=$2 streak=0
  shift 2
  for _ in $(seq 1 "$tries"); do
    if [ "$("$@" || true)" = "$expected" ]; then streak=$((streak + 1)); else streak=0; fi
    [ "$streak" -ge 5 ] && return 0
    sleep "${settle_seconds:-2}"
  done
  return 1
}
