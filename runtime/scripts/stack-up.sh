#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export STACK_DIR="${STACK_DIR:-$PWD/.local/stack}"
mkdir -p "$STACK_DIR/secrets" "$STACK_DIR/storage" "$STACK_DIR/dlq"
chmod 700 "$STACK_DIR/secrets"
export RUNTIME_IMAGE="${RUNTIME_IMAGE:-ratio-runtime:local}"
docker build -q -t "$RUNTIME_IMAGE" . >/dev/null
if [ ! -f "$STACK_DIR/secrets/platform-secrets.json" ]; then
  docker run --rm --user "$(id -u):$(id -g)" \
    -v "$STACK_DIR/secrets:/out" "$RUNTIME_IMAGE" platform-api dev-secrets /out
fi
chmod 644 "$STACK_DIR/secrets/"*-secrets.json
docker compose -f deploy/compose.yml up -d --wait --remove-orphans
echo "stack up: http://127.0.0.1:${HTTP_PORT:-8080} (gateway via nginx), storefront config at /cdn/<app>/<mid>/config.json"
