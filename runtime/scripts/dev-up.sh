#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
mkdir -p .local/logs .local/secrets
chmod 700 .local/secrets
export DB_HOST=127.0.0.1 DB_PORT=3310 APPS_DIR=apps
if [ ! -f .local/secrets/db-root-password ]; then
  (umask 077; LC_ALL=C tr -dc 'A-Za-z0-9' </dev/urandom | head -c 32 > .local/secrets/db-root-password)
fi
export RUNTIME_DB_ROOT_PASSWORD="$(cat .local/secrets/db-root-password)"
cargo build --quiet
[ -f .local/secrets/platform-secrets.json ] || ./target/debug/platform-api dev-secrets .local/secrets
docker compose up -d --wait mysql
for i in $(seq 1 30); do
  ADMIN_DB_URL="mysql://root:${RUNTIME_DB_ROOT_PASSWORD}@127.0.0.1:3310/mysql" ./target/debug/platform-api provision && break
  [ "$i" = 30 ] && exit 1
  sleep 2
done

stop() { [ -f ".local/$1.pid" ] && kill "$(cat ".local/$1.pid")" 2>/dev/null || true; }
for s in platform gateway runner; do stop "$s"; done
sleep 1

DEV_INSTALL_ROUTE=1 PLATFORM_ADDR=127.0.0.1:4100 GATEWAY_INTERNAL_URL=http://127.0.0.1:4000 STORAGE_DIR=.local/storage \
  RATIO_API_BASE_URL="${RATIO_API_BASE_URL:-}" ./target/debug/platform-api > .local/logs/platform.log 2>&1 &
echo $! > .local/platform.pid
GATEWAY_ADDR=127.0.0.1:4000 PLATFORM_URL=http://127.0.0.1:4100 RUNNER_URL=http://127.0.0.1:4200 \
  ./target/debug/gateway > .local/logs/gateway.log 2>&1 &
echo $! > .local/gateway.pid
PLATFORM_URL=http://127.0.0.1:4100 RUNNER_PORT=4200 node shim/src/runner.ts > .local/logs/runner.log 2>&1 &
echo $! > .local/runner.pid

for url in http://127.0.0.1:4100/healthz http://127.0.0.1:4000/healthz; do
  for _ in $(seq 1 30); do curl -sf "$url" >/dev/null && break; sleep 0.5; done
done
echo "gateway :4000, platform api :4100, runner :4200. Logs in .local/logs"
