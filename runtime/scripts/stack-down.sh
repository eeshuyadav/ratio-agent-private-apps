#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export STACK_DIR="${STACK_DIR:-$PWD/.local/stack}" RUNTIME_DB_ROOT_PASSWORD=unused
docker compose -f deploy/compose.yml down "$@"
