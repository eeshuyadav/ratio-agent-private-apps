#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .local/logs
ENV_FILE="${RUNTIME_ENV_FILE:-$(cd .. && pwd)/.env}"
GATEWAY_PORT="${GATEWAY_PORT:-4000}" PLATFORM_PORT="${PLATFORM_PORT:-4100}" RUNNER_PORT="${RUNNER_PORT:-4200}"
export DYNAMODB_PORT="${DYNAMODB_PORT:-8010}" APPS_DIR=apps
export DYNAMODB_ENDPOINT="http://127.0.0.1:${DYNAMODB_PORT}" AWS_REGION="${AWS_REGION:-us-east-1}"
cargo build --quiet
./target/debug/platform-api dev-secrets "$ENV_FILE"
envval() { grep -E "^(export )?$1=" "$ENV_FILE" | tail -n 1 | sed -E "s/^(export )?$1=//; s/^[\"']//; s/[\"']\$//"; }
for k in RUNTIME_TICKET_SIGNING_SEED RUNTIME_TICKET_PUBLIC_KEY RUNTIME_SESSION_KEY RUNTIME_INTERNAL_KEY RUNTIME_TOKEN_KEY; do
  [ -n "${!k:-}" ] || printf -v "$k" '%s' "$(envval "$k")"
done
docker compose up -d dynamodb
./target/debug/platform-api provision

stop() { [ -f ".local/$1.pid" ] && kill "$(cat ".local/$1.pid")" 2>/dev/null || true; }
for s in platform gateway runner; do stop "$s"; done
sleep 1

DEV_INSTALL_ROUTE=1 PUBLIC_GATEWAY_URL="${PUBLIC_BASE_URL:-}" PLATFORM_ADDR="127.0.0.1:${PLATFORM_PORT}" GATEWAY_INTERNAL_URL="http://127.0.0.1:${GATEWAY_PORT}" STORAGE_DIR=.local/storage \
  DB_READ_RPS="${DB_READ_RPS:-50}" DB_WRITE_RPS="${DB_WRITE_RPS:-25}" \
  DB_QUOTA_ITEMS="${DB_QUOTA_ITEMS:-1000000}" DB_QUOTA_BYTES="${DB_QUOTA_BYTES:-1073741824}" \
  DB_QUOTA_OVERRIDES="${DB_QUOTA_OVERRIDES:-evil-loop=1000:100000}" \
  RATIO_API_BASE_URL="${RATIO_API_BASE_URL:-}" \
  env -u RUNTIME_TICKET_SIGNING_SEED -u RUNTIME_SESSION_KEY RUNTIME_TICKET_PUBLIC_KEY="$RUNTIME_TICKET_PUBLIC_KEY" RUNTIME_INTERNAL_KEY="$RUNTIME_INTERNAL_KEY" RUNTIME_TOKEN_KEY="$RUNTIME_TOKEN_KEY" \
  ./target/debug/platform-api > .local/logs/platform.log 2>&1 &
echo $! > .local/platform.pid
DEV_SESSION_TOKENS="${DEV_SESSION_TOKENS:-true}" GATEWAY_ADDR="127.0.0.1:${GATEWAY_PORT}" PLATFORM_URL="http://127.0.0.1:${PLATFORM_PORT}" RUNNER_URL="http://127.0.0.1:${RUNNER_PORT}" \
  env -u RUNTIME_TICKET_PUBLIC_KEY -u RUNTIME_TOKEN_KEY RUNTIME_TICKET_SIGNING_SEED="$RUNTIME_TICKET_SIGNING_SEED" RUNTIME_SESSION_KEY="$RUNTIME_SESSION_KEY" RUNTIME_INTERNAL_KEY="$RUNTIME_INTERNAL_KEY" \
  ./target/debug/gateway > .local/logs/gateway.log 2>&1 &
echo $! > .local/gateway.pid
env -u RUNTIME_TICKET_SIGNING_SEED -u RUNTIME_TICKET_PUBLIC_KEY -u RUNTIME_SESSION_KEY -u RUNTIME_INTERNAL_KEY -u RUNTIME_TOKEN_KEY \
  PLATFORM_URL="http://127.0.0.1:${PLATFORM_PORT}" RUNNER_PORT="${RUNNER_PORT}" node shim/src/runner.ts > .local/logs/runner.log 2>&1 &
echo $! > .local/runner.pid

for url in "http://127.0.0.1:${PLATFORM_PORT}/healthz" "http://127.0.0.1:${GATEWAY_PORT}/healthz"; do
  for _ in $(seq 1 30); do curl -sf "$url" >/dev/null && break; sleep 0.5; done
done
echo "gateway :${GATEWAY_PORT}, platform api :${PLATFORM_PORT}, runner :${RUNNER_PORT}, dynamodb local :${DYNAMODB_PORT}. Logs in .local/logs"
