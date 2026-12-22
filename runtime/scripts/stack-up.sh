#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export STACK_DIR="${STACK_DIR:-$PWD/.local/stack}"
mkdir -p "$STACK_DIR/secrets" "$STACK_DIR/storage" "$STACK_DIR/dlq"
chmod 700 "$STACK_DIR/secrets"
if [ ! -f "$STACK_DIR/secrets/db-root-password" ]; then
  (umask 077; LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32 > "$STACK_DIR/secrets/db-root-password")
fi
export RUNTIME_DB_ROOT_PASSWORD="$(cat "$STACK_DIR/secrets/db-root-password")"
docker build -q -t ratio-runtime:local . >/dev/null
if [ ! -f "$STACK_DIR/secrets/platform-secrets.json" ]; then
  docker run --rm --user "$(id -u):$(id -g)" -e DB_HOST=mysql -e DB_PORT=3306 \
    -v "$STACK_DIR/secrets:/out" ratio-runtime:local platform-api dev-secrets /out
fi
chmod 644 "$STACK_DIR/secrets/"*-secrets.json
docker compose -f deploy/compose.yml up -d --wait --remove-orphans
echo "stack up: http://127.0.0.1:${HTTP_PORT:-8080} (gateway via nginx), storefront config at /cdn/<app>/<mid>/config.json"
