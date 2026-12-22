#!/usr/bin/env bash
# Installs an SDK into a brand-new consumer app outside the repository and runs
# it, exactly as a user would:
#
#   e2e/run.sh <node|python|go|all> local      # the package built from this checkout
#   e2e/run.sh <node|python|go> <X.Y.Z>        # that version from npm / PyPI / the Go proxy
#   e2e/run.sh <node|python|go|all> latest     # the newest published version
#
# Package checks run without API credentials. Use --live via make e2e-live
# or make e2e-live-published to also render PDFs against the local stack.
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
usage="usage: e2e/run.sh <node|python|go|all> <local|latest|X.Y.Z> [--live]"
if (( $# < 2 || $# > 3 )) || [[ $# == 3 && "$3" != --live ]]; then
  echo "$usage" >&2
  exit 2
fi
language="$1"
source="$2"
export WEBHOOK_VECTORS="$root/contract/webhooks.json"
export PARAMETER_CASES="$root/contract/parameters.json"

if [[ "${3:-}" == --live ]]; then
  if [[ ! "${TEMBUILDER_BASE_URL:-}" =~ ^http://(localhost|127\.0\.0\.1):[0-9]+$ ]]; then
    echo 'Live E2E requires TEMBUILDER_BASE_URL on the local stack (http://localhost:<port> or http://127.0.0.1:<port>).' >&2
    exit 2
  fi
  export REQUIRE_LIVE=1
else
  unset REQUIRE_LIVE TEMBUILDER_API_KEY TEMBUILDER_BASE_URL TEMBUILDER_SMOKE_TEMPLATE TEMBUILDER_PARAMETER_TEMPLATE
fi

if [ "$language" = all ]; then
  for each in node python go; do "$0" "$each" "${@:2}"; done
  exit 0
fi

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# A just-published version can take several minutes to become installable
# (npm took over five once): wait up to 15 minutes.
retry() {
  local attempt
  for attempt in $(seq 1 30); do
    "$@" && return 0
    [ "$source" = local ] && return 1
    echo "not available yet (attempt $attempt); retrying in 30s" >&2
    sleep 30
  done
  return 1
}

local_version() {
  sed -nE "s/.*['\"]([0-9]+\.[0-9]+\.[0-9]+[^'\"]*)['\"].*x-release-please-version.*/\1/p" "$1"
}

echo "==> $language SDK ($source) in a fresh app: $work"
case "$language" in
  node)
    cp "$root/e2e/node/app.mjs" "$work/"
    printf '{ "name": "tembuilder-e2e", "private": true, "type": "module" }\n' > "$work/package.json"
    if [ "$source" = local ]; then
      (cd "$root/node" && pnpm build >/dev/null && npm pack --silent --pack-destination "$work" >/dev/null)
      package="$(ls "$work"/tembuilderlabs-sdk-*.tgz)"
      export EXPECTED_VERSION="$(local_version "$root/node/src/version.ts")"
    else
      package="@tembuilderlabs/sdk@$source"
      [ "$source" = latest ] || export EXPECTED_VERSION="$source"
    fi
    (cd "$work" && retry npm install --no-audit --no-fund --silent "$package")
    (cd "$work" && node app.mjs)
    ;;
  python)
    cp "$root/e2e/python/app.py" "$work/"
    uv venv --quiet --python ">=3.11" "$work/venv"
    if [ "$source" = local ]; then
      (cd "$root/python" && uv build --quiet --wheel --out-dir "$work/dist")
      package="$(ls "$work"/dist/tembuilder-*.whl)"
      export EXPECTED_VERSION="$(local_version "$root/python/src/tembuilder/_version.py")"
    elif [ "$source" = latest ]; then
      package="tembuilder"
    else
      package="tembuilder==$source"
      export EXPECTED_VERSION="$source"
    fi
    retry uv pip install --quiet --refresh --python "$work/venv/bin/python" "$package"
    (cd "$work" && venv/bin/python app.py)
    ;;
  go)
    cp "$root/e2e/go/main.go" "$work/"
    module=github.com/tembuilderlabs/tembuilder-sdk/go
    (cd "$work" && go mod init example.com/tembuilder-e2e >/dev/null 2>&1)
    if [ "$source" = local ]; then
      (cd "$work" && go mod edit -require "$module@v0.0.0" -replace "$module=$root/go")
      export EXPECTED_VERSION="$(local_version "$root/go/version.go")"
    else
      version="$source"
      [ "$source" = latest ] || { version="v$source"; export EXPECTED_VERSION="$source"; }
      (cd "$work" && GOPROXY=https://proxy.golang.org,direct retry go get "$module@$version")
    fi
    (cd "$work" && go mod tidy >/dev/null 2>&1 && go run .)
    ;;
  *)
    echo "unknown language: $language" >&2
    exit 2
    ;;
esac
