#!/usr/bin/env bash
# Prepares the developer's local stack, then runs the given command with the
# live e2e environment (make e2e-live, make e2e-live-published, the pre-push
# hook). Live tests never use production: they run against the local backend
# from the sibling tembuilder-be checkout.
#
#   scripts/prepare-local-stack.sh ./e2e/run.sh all local
#
#   1. loads the git-ignored .env.smoke (see .env.smoke.example);
#   2. makes the local public API reachable, starting the stack if needed
#      (tembuilder-be/script/local-public-api.sh ensure);
#   3. resets the key's workspace render quota in the local database, so the
#      runs never need a bigger local plan;
#   4. checks the smoke template is published. The parameter template is
#      optional: when it is not imported, the parameter scenarios are skipped
#      with a warning instead of blocking the push.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
BE_DIR="${BE_DIR:-$root/../tembuilder-be}"
stack="$BE_DIR/script/local-public-api.sh"

# Git hooks inherit the shell's default Node; use the repository's .nvmrc.
if [ -s "${NVM_DIR:-$HOME/.nvm}/nvm.sh" ]; then
  set +u; . "${NVM_DIR:-$HOME/.nvm}/nvm.sh" --no-use; nvm use --silent "$(cat "$root/.nvmrc")" >/dev/null; set -u
fi

[ -f "$root/.env.smoke" ] || { echo ".env.smoke is missing: copy .env.smoke.example and fill in a local API key (see CONTRIBUTING.md)." >&2; exit 1; }
set -a; . "$root/.env.smoke"; set +a
for name in TEMBUILDER_API_KEY TEMBUILDER_BASE_URL TEMBUILDER_SMOKE_TEMPLATE; do
  [ -n "${!name:-}" ] || { echo "$name is not set in .env.smoke" >&2; exit 1; }
done
case "$TEMBUILDER_BASE_URL" in
  http://localhost:*|http://127.0.0.1:*) ;;
  *) echo "TEMBUILDER_BASE_URL must be the local stack (http://localhost:<port>), not $TEMBUILDER_BASE_URL" >&2; exit 1 ;;
esac
[ -x "$stack" ] || { echo "tembuilder-be not found at $BE_DIR: set BE_DIR." >&2; exit 1; }
# The parameter scenarios read the rendered PDF's text to prove it shows the
# request's version, variant and parameters.
command -v pdftotext >/dev/null || { echo "pdftotext is missing: brew install poppler (or apt-get install poppler-utils)." >&2; exit 1; }

LOCAL_API_URL="$TEMBUILDER_BASE_URL" "$stack" ensure

api() { curl --silent --show-error --fail --max-time 15 -H "ApiKey: $TEMBUILDER_API_KEY" "$TEMBUILDER_BASE_URL$1"; }

workspace_id="$(api /v1/me | python3 -c 'import json, sys; print(json.load(sys.stdin)["workspace_id"])')" \
  || { echo "The local API rejected TEMBUILDER_API_KEY: create a key in the local app (Settings → API keys) and update .env.smoke." >&2; exit 1; }
"$stack" reset-quota "$workspace_id"

published() {
  api "/v1/templates/$1" 2>/dev/null | python3 -c 'import json, sys; sys.exit(0 if json.load(sys.stdin)["published_versions"] else 1)' 2>/dev/null
}
published "$TEMBUILDER_SMOKE_TEMPLATE" \
  || { echo "Template '$TEMBUILDER_SMOKE_TEMPLATE' is not published in the local project of this API key." >&2; exit 1; }
if [ -z "${TEMBUILDER_PARAMETER_TEMPLATE:-}" ] || ! published "$TEMBUILDER_PARAMETER_TEMPLATE"; then
  echo "WARNING: parameter template '${TEMBUILDER_PARAMETER_TEMPLATE:-}' is not published locally; parameter scenarios are skipped." >&2
  echo "         To cover them: ./e2e/build-parameter-template.sh, then Templates → Import and Publish." >&2
  unset TEMBUILDER_PARAMETER_TEMPLATE
fi
echo "-> local stack ready for the live e2e"

export REQUIRE_LIVE=1
[ "$#" -eq 0 ] || exec "$@"
