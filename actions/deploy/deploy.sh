set -euo pipefail

fail() { echo "::error::$1" >&2; exit 1; }

case "$RELEASE:$DEPLOY" in
  true:true|true:false|false:true) ;;
  *) fail 'Set release and deploy to true or false and enable at least one.' ;;
esac
UPLOAD_SOURCE=${UPLOAD_SOURCE-false}
case "$UPLOAD_SOURCE" in
  true) [[ $DEPLOY == true ]] || fail 'upload-source requires deploy.' ;;
  false) ;;
  *) fail 'Set upload-source to true or false.' ;;
esac
[[ $GITHUB_SHA =~ ^[0-9a-fA-F]{40}$ ]] || fail 'Expected a full commit SHA.'
[[ -n $GITHUB_REPOSITORY ]] || fail 'Missing repository.'
if [[ $RELEASE == true ]]; then
  [[ -n ${GH_TOKEN:-} ]] || fail 'Missing GitHub token.'
fi

export -n GH_TOKEN DEPLOY_TOKEN
dir=$(mktemp -d)
trap 'rm -rf "$dir"' EXIT
bundle="$dir/bundle.scwrap"

request() {
  local method=$1 status
  shift
  status=$(curl -q --globoff --request "$method" --silent --show-error --output "$dir/response" --write-out '%{http_code}' \
    --header @- --header "X-Scwrap-Repository: $GITHUB_REPOSITORY" \
    "$@" --url "${INSTANCE%/}/installations/deploy" <<<"Authorization: Bearer $DEPLOY_TOKEN")
  [[ $status == 2?? ]] || fail "$method /installations/deploy: HTTP $status"
}

if [[ $DEPLOY == true ]]; then
  [[ -n ${INSTANCE:-} && -n ${DEPLOY_TOKEN:-} ]] || fail 'Deploy requires instance and deploy-token.'
  loopback='^http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?(/|$)'
  [[ $INSTANCE == https://* || $INSTANCE =~ $loopback ]] || fail 'Instance requires HTTPS except on loopback.'
  request GET
  generation=$(jq -er 'if has("generation") and .generation == null then "null"
    elif .generation | strings | test("^[^[:cntrl:]]+\\z") then .generation
    else error("Invalid generation") end' "$dir/response")
fi

build=(./node_modules/.bin/scwrap build --out "$bundle")
if [[ $UPLOAD_SOURCE == true ]]; then
  build+=(--source-map-out "$dir/maps.json")
fi
"${build[@]}"

if [[ $RELEASE == true ]]; then
  tag="scwrap-$GITHUB_SHA"
  export GH_REPO="$GITHUB_REPOSITORY" GH_TOKEN
  if ! gh release create "$tag" "$bundle" --target "$GITHUB_SHA" --latest=false --notes "$tag"; then
    [[ $(gh release view "$tag" --json isDraft --jq .isDraft) == false ]] || fail 'Release not published.'
    gh release download "$tag" --pattern bundle.scwrap --output "$dir/existing"
    cmp -s "$bundle" "$dir/existing" || fail 'Published bundle differs for this commit.'
    echo "$tag already contains this bundle."
  fi
  export -n GH_TOKEN
fi

if [[ $DEPLOY == true ]]; then
  body=$bundle
  if [[ $UPLOAD_SOURCE == true ]]; then
    body="$dir/deploy.json"
    jq -cen --slurpfile bundle "$bundle" --slurpfile maps "$dir/maps.json" '
      select(($bundle | length) == 1 and ($maps | length) == 1)
      | {package: $bundle[0], sourceMaps: $maps[0]}' > "$body"
  fi
  request POST --header 'Content-Type: application/json' \
    --header "X-Scwrap-Commit: $GITHUB_SHA" --header "X-Scwrap-Generation: $generation" \
    --data-binary "@$body"
  jq -se 'length == 1 and .[0].status == "active"' "$dir/response" >/dev/null ||
    fail 'POST /installations/deploy did not confirm an active installation.'
fi
