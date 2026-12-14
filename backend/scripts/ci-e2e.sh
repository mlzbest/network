#!/usr/bin/env bash
# 后端 smoke + 适配层 e2e 一键跑（CI 与本机共用同一脚本，口径一致）：
#   PGlite 临时库（55432）→ db:init 建表 → tsx 起后端（4000）→ 等 health
#   → smoke.mjs → e2e-adapter.mjs → 清理进程与临时数据目录。
# 前置：backend 依赖已装（pnpm install）。退出码非 0 = 有失败。
set -euo pipefail
cd "$(dirname "$0")/.."

export PGLITE_DATA_DIR="$(mktemp -d)/pgdata"
export DATABASE_URL="postgres://postgres:postgres@127.0.0.1:55432/postgres"
export JWT_SECRET="ci-e2e-only-secret-0123456789abcdef"
export PORT="4000"
export PUBLIC_BASE_URL="http://localhost:4000"
export STORAGE_DRIVER="local"
export STORAGE_LOCAL_DIR="$(mktemp -d)/uploads"

DB_PID=""
SRV_PID=""
cleanup() {
  [ -n "$SRV_PID" ] && kill "$SRV_PID" 2>/dev/null || true
  [ -n "$DB_PID" ] && kill "$DB_PID" 2>/dev/null || true
  rm -rf "$(dirname "$PGLITE_DATA_DIR")" "$(dirname "$STORAGE_LOCAL_DIR")"
}
trap cleanup EXIT

echo "[ci-e2e] 启动 PGlite (data=$PGLITE_DATA_DIR)"
node scripts/dev-db.mjs > /tmp/ci-e2e-db.log 2>&1 &
DB_PID=$!
for i in $(seq 1 60); do
  grep -q "已监听" /tmp/ci-e2e-db.log && break
  sleep 1
done
grep -q "已监听" /tmp/ci-e2e-db.log || { cat /tmp/ci-e2e-db.log; echo "[ci-e2e] PGlite 启动失败"; exit 1; }

echo "[ci-e2e] 建表"
pnpm db:init

echo "[ci-e2e] 启动后端"
pnpm exec tsx src/launch.ts > /tmp/ci-e2e-server.log 2>&1 &
SRV_PID=$!
for i in $(seq 1 60); do
  curl -sf http://localhost:4000/api/health > /dev/null && break
  sleep 1
done
curl -sf http://localhost:4000/api/health > /dev/null || { cat /tmp/ci-e2e-server.log; echo "[ci-e2e] 后端启动失败"; exit 1; }

echo "[ci-e2e] smoke"
node scripts/smoke.mjs
echo "[ci-e2e] e2e-adapter"
node scripts/e2e-adapter.mjs
echo "[ci-e2e] ✅ smoke + e2e 全过"
