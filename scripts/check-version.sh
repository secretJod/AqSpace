#!/usr/bin/env bash
# Fails when the app version differs between the three places that carry it:
# package.json, apps/api/package.json and apps/worker/pyproject.toml.
# CI runs it on every push; bump all three together on the release branch.
#
#   scripts/check-version.sh
#
# Prints the version on success, for example: version 0.5.0 (in sync)
set -euo pipefail
cd "$(dirname "$0")/.."

json_version() {
  node -e 'process.stdout.write(String(require(require("path").resolve(process.argv[1])).version || ""))' "$1"
}

root=$(json_version package.json)
api=$(json_version apps/api/package.json)
worker=$(sed -n 's/^version *= *"\(.*\)"/\1/p' apps/worker/pyproject.toml | head -n 1)

semver='^[0-9]+\.[0-9]+\.[0-9]+$'
status=0
for pair in "package.json=$root" "apps/api/package.json=$api" "apps/worker/pyproject.toml=$worker"; do
  value=${pair#*=}
  if ! [[ $value =~ $semver ]]; then
    echo "error: ${pair%%=*} has version '$value', expected MAJOR.MINOR.PATCH" >&2
    status=1
  fi
done

if [ "$root" != "$api" ] || [ "$root" != "$worker" ]; then
  echo "error: versions differ: package.json=$root apps/api/package.json=$api apps/worker/pyproject.toml=$worker" >&2
  status=1
fi

[ "$status" -eq 0 ] && echo "version $root (in sync)"
exit "$status"
