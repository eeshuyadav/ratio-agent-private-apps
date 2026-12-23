#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export STACK_DIR="${STACK_DIR:-$PWD/.local/stack}"
for k in RUNTIME_TICKET_SIGNING_SEED RUNTIME_TICKET_PUBLIC_KEY RUNTIME_INTERNAL_KEY RUNTIME_TOKEN_KEY; do export "$k=${!k:-unused}"; done
docker compose -f deploy/compose.yml down "$@"
