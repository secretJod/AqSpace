#!/usr/bin/env bash
# push-prod-env.sh - uploads deploy/.env.production to this repo's GitHub "production" environment.
#
# The file is git-ignored and stays on the developer's machine. Lines under "# [secrets]" become
# environment secrets, lines under "# [variables]" become environment variables; empty values are
# skipped. Secret values are passed to gh on stdin so they never appear in the process list.
#
#   scripts/push-prod-env.sh           set every filled-in value
#   scripts/push-prod-env.sh --clean   also delete GitHub secrets that are not set in the file
#
# The deploy workflow reads these on its next run; see deploy/README.md.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FILE="$ROOT/deploy/.env.production"
GH="$ROOT/scripts/gh.sh"
ENV_NAME=production

[ -f "$FILE" ] || { echo "Missing $FILE. Copy deploy/env.production.example to it and fill it in." >&2; exit 1; }
REPO="$(git -C "$ROOT" remote get-url origin | sed -E 's#(git@github.com:|https://github.com/)##; s#\.git$##')"

section=secrets
kept=" "
while IFS= read -r line || [ -n "$line" ]; do
  case "$line" in
    "# [secrets]"*) section=secrets; continue ;;
    "# [variables]"*) section=variables; continue ;;
    "" | "#"*) continue ;;
  esac
  name="${line%%=*}"
  value="${line#*=}"
  if [ -z "$value" ]; then echo "skip  $name (empty)"; continue; fi
  if [ "$section" = variables ]; then
    "$GH" variable set "$name" --repo "$REPO" --env "$ENV_NAME" --body "$value" >/dev/null
    echo "var   $name = $value"
  else
    printf '%s' "$value" | "$GH" secret set "$name" --repo "$REPO" --env "$ENV_NAME" >/dev/null
    echo "set   $name"
    kept="$kept$name "
  fi
done < "$FILE"

if [ "${1:-}" = "--clean" ]; then
  for name in $("$GH" secret list --repo "$REPO" --env "$ENV_NAME" --json name --jq '.[].name'); do
    case "$kept" in
      *" $name "*) ;;
      *) "$GH" secret delete "$name" --repo "$REPO" --env "$ENV_NAME"; echo "del   $name" ;;
    esac
  done
fi

echo "Done for $REPO. Redeploy to apply: scripts/gh.sh workflow run Deploy --repo $REPO --ref main"
