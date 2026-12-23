#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export STACK_DIR="${STACK_DIR:-$PWD/.local/stack}"
mkdir -p "$STACK_DIR/storage" "$STACK_DIR/dlq"
ENV_FILE="${RUNTIME_ENV_FILE:-$(cd .. && pwd)/.env}"
[ -f "$ENV_FILE" ] || (umask 077 && touch "$ENV_FILE")
export RUNTIME_IMAGE="${RUNTIME_IMAGE:-ratio-runtime:local}"
docker build -q -t "$RUNTIME_IMAGE" . >/dev/null
docker run --rm --user "$(id -u):$(id -g)" -v "$ENV_FILE:/env/.env" "$RUNTIME_IMAGE" platform-api dev-secrets /env/.env
docker compose --env-file "$ENV_FILE" -f deploy/compose.yml up -d --wait --remove-orphans
echo "stack up: http://127.0.0.1:${HTTP_PORT:-8080} (gateway via nginx), storefront config at /cdn/<app>/<mid>/config.json"
