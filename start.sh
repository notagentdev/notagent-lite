#!/usr/bin/env bash
# Runs notagent-lite from the sources of this checkout, without a build.
#
#   ./start.sh [--no-env] [notagent-lite arguments...]
#
# --no-env removes the model providers' credential variables from the environment first, to try
# the program without keys.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# Under this condition the workspace package resolves to its sources, so no stale build is used.
NODE=(node --conditions=notagent-lite-source)

NO_ENV=false
ARGS=()
for arg in "$@"; do
  if [[ "$arg" == "--no-env" ]]; then
    NO_ENV=true
  else
    ARGS+=("$arg")
  fi
done

if [[ "$NO_ENV" == "true" ]]; then
  NAMES="$("${NODE[@]}" "$SCRIPT_DIR/scripts/provider-env.ts")"
  while IFS= read -r name; do
    if [[ "$name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]]; then
      unset "$name"
    fi
  done <<<"$NAMES"
  echo "Running without provider credentials from the environment." >&2
fi

exec "${NODE[@]}" "$SCRIPT_DIR/src/cli.ts" ${ARGS[@]+"${ARGS[@]}"}
