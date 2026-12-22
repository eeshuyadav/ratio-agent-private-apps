#!/usr/bin/env bash
cd "$(dirname "$0")/.."
for s in platform gateway runner; do [ -f ".local/$s.pid" ] && kill "$(cat ".local/$s.pid")" 2>/dev/null; rm -f ".local/$s.pid"; done
[ "${1:-}" = "--db" ] && docker compose down
echo stopped
