#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${ACTIONS_ID_TOKEN_REQUEST_URL:-}" || -z "${ACTIONS_ID_TOKEN_REQUEST_TOKEN:-}" ]]; then
  echo 'Hirsel publish requires id-token: write on the calling GitHub Actions job.' >&2
  exit 1
fi

args=(publish --json)
case "$HIRSEL_PUBLISH_DRY_RUN" in
  true) args+=(--dry-run) ;;
  false) ;;
  *) echo 'dry-run must be true or false.' >&2; exit 2 ;;
esac
case "$HIRSEL_PUBLISH_WORKSPACE" in
  true) args+=(--workspace) ;;
  false) ;;
  *) echo 'workspace must be true or false.' >&2; exit 2 ;;
esac

if [[ -n "$HIRSEL_PUBLISH_ROUTE" ]]; then
  workspace=$(cd -P -- "$GITHUB_WORKSPACE" && pwd -P)
  route="$workspace/$HIRSEL_PUBLISH_ROUTE"
  if [[ "$HIRSEL_PUBLISH_ROUTE" = /* || ! -f "$route" || -L "$route" ]] ||
    ! route_dir=$(cd -P -- "${route%/*}" && pwd -P) ||
    [[ "$route_dir" != "$workspace" && "$route_dir" != "$workspace/"* ]]; then
    echo 'route must name a regular Hirsel user config file within the checkout.' >&2
    exit 2
  fi
  route_home=$(mktemp -d "$RUNNER_TEMP/hirsel-publish.XXXXXXXX")
  trap 'rm -rf -- "$route_home"' EXIT
  export XDG_CONFIG_HOME="$route_home"
  mkdir "$route_home/hirsel"
  cp -- "$route_dir/${route##*/}" "$route_home/hirsel/config.hcfg"
fi

source_commit=$(git -C "$GITHUB_WORKSPACE" rev-parse --verify HEAD)
args+=(--source-commit "$source_commit")

status=0
receipt=$("$HIRSEL_PUBLISH_BIN" "${args[@]}" </dev/null) || status=$?
if [[ -n "$receipt" ]]; then
  {
    printf '### Hirsel publish\n\n'
    printf '%s\n' "$receipt" | sed 's/^/    /'
    printf '\n'
  } >> "$GITHUB_STEP_SUMMARY"
fi
exit "$status"
