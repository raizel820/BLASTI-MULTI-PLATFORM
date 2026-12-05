#!/bin/bash
# BLASTI sandbox/session entry — IDEMPOTENT + resource-safe.
# Health-gates every service so running it twice (or alongside `bun run dev`)
# never stacks duplicate stacks (the 100% CPU/RAM machine-freeze cause).
# Web dev server runs on the Node.js runtime with a capped heap
# (never `bun --bun` — see WEB_DEV_CRASH_AUDIT.md).

export DATABASE_URL="${DATABASE_URL:-postgresql://blasti:blasti@127.0.0.1:5432/blasti?schema=public}"
# SECURITY (0.6.126 audit): no dev-secret default here anymore — dev uses the
# in-code dev fallback; production MUST set a real generated secret
# (fail-closed boot check in apps/api/src/index.ts).
export NEXTAUTH_SECRET="${NEXTAUTH_SECRET:-}"
export CORS_ORIGIN="${CORS_ORIGIN:-*}"
export INTERNAL_SECRET="${INTERNAL_SECRET:-blast1-internal-secret-dev}"
# 0.6.150 — bundletool jar moved out of the repo (31MB payload diet); point
# the API at the machine-local copy (aab-convert.ts auto-downloads if absent)
export BLASTI_BUNDLETOOL_JAR="${BLASTI_BUNDLETOOL_JAR:-/home/z/blasti-tools/bundletool-all-1.17.0.jar}"
export NEXTAUTH_URL="${NEXTAUTH_URL:-http://localhost:3000/}"

if curl -sf -m 2 http://127.0.0.1:3003/health >/dev/null 2>&1; then
  echo "[start.sh] API already healthy on :3003 — skipping (no duplicate)"
else
  cd /home/z/my-project/apps/api
  bun src/index.ts > /tmp/api.log 2>&1 &
fi

if (exec 3<>/dev/tcp/127.0.0.1/3000) 2>/dev/null; then
  exec 3>&- 3<&- 2>/dev/null || true
  echo "[start.sh] Web already has a listener on :3000 — skipping (no duplicate)"
else
  # 0.6.149 — single web authority (flock + TCP probe + stale cleanup); a bare
  # HTTP GET here raced the first compile and killed healthy servers mid-compile.
  bash /home/z/my-project/scripts/dev-web-spawn.sh
fi

# wait forever to keep the script alive
wait
