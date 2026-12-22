#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export STACK_DIR="${STACK_DIR:-$PWD/.local/stack}"
docker compose -f deploy/compose.yml down "$@"
