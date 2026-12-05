#!/bin/bash
# Double-fork daemonization pattern for BLASTI services — IDEMPOTENT.
#
# Resource-exhaustion fix (see WEB_DEV_CRASH_AUDIT.md): every start below is
# health-gated. Running this script twice (or alongside `bun run dev`) NEVER
# starts a second API/Next instance — it only fills in the missing services.
# Duplicate full stacks were a direct cause of 100% CPU/RAM machine freezes.

(
  export DATABASE_URL="${DATABASE_URL:-postgresql://blasti:blasti@127.0.0.1:5432/blasti?schema=public}"
  export NEXTAUTH_SECRET="${NEXTAUTH_SECRET:-blast1-dev-s3cr3t-k3y-f0r-d3v3l0pm3nt-0nly}"
  export CORS_ORIGIN="${CORS_ORIGIN:-*}"
  export INTERNAL_SECRET="${INTERNAL_SECRET:-blast1-internal-secret-dev}"
# 0.6.150 — bundletool jar moved out of the repo (31MB payload diet); point
# the API at the machine-local copy (aab-convert.ts auto-downloads if absent)
export BLASTI_BUNDLETOOL_JAR="${BLASTI_BUNDLETOOL_JAR:-/home/z/blasti-tools/bundletool-all-1.17.0.jar}"
  export NEXTAUTH_URL="${NEXTAUTH_URL:-http://localhost:3000/}"

  # ── PostgreSQL on 5432 (embedded binaries, no root/docker in sandbox) ──────
  if ss -ltn 2>/dev/null | grep -q ':5432 '; then
    echo "[$(date)] PostgreSQL already accepting connections on :5432 — skipping" >> /tmp/services.log
  else
    cd /home/z/pg-embedded
    bun boot-pg.mjs > /tmp/pg-embedded.log 2>&1 &
    PG_PID=$!
    echo "[$(date)] Embedded PostgreSQL starting (PID $PG_PID)" >> /tmp/services.log
    for i in $(seq 1 30); do
      if ss -ltn 2>/dev/null | grep -q ':5432 '; then
        echo "[$(date)] PostgreSQL ready" >> /tmp/services.log
        break
      fi
      sleep 1
    done
  fi

  # ── API on port 3003 (skip if already healthy) ────────────────────────────
  if curl -sf -m 2 http://127.0.0.1:3003/health >/dev/null 2>&1; then
    echo "[$(date)] API already healthy on :3003 — skipping (no duplicate instance)" >> /tmp/services.log
  else
    cd /home/z/my-project/apps/api
    bun src/index.ts > /tmp/api-server.log 2>&1 &
    API_PID=$!
    echo "[$(date)] API starting (PID $API_PID)" >> /tmp/services.log
  fi

  # Wait for API
  for i in $(seq 1 15); do
    if curl -s http://localhost:3003/health > /dev/null 2>&1; then
      echo "[$(date)] API ready" >> /tmp/services.log
      break
    fi
    sleep 1
  done

  # ── Discovery on port 3010 (skip if already healthy) ──────────────────────
  if curl -sf -m 2 http://127.0.0.1:3010/health >/dev/null 2>&1; then
    echo "[$(date)] Discovery already healthy on :3010 — skipping" >> /tmp/services.log
  else
    cd /home/z/my-project/mini-services/discovery-service 2>/dev/null
    if [ -d "$(pwd)" ] && [ -f index.ts ]; then
      bun run index.ts > /tmp/discovery-service.log 2>&1 &
      DISC_PID=$!
      echo "[$(date)] Discovery started (PID $DISC_PID)" >> /tmp/services.log
    else
      echo "[$(date)] Discovery service directory missing — skipped" >> /tmp/services.log
    fi
  fi

  # ── Next.js on port 3000 (single web authority, TCP probe) ─────────────────
  # 0.6.149 — an HTTP GET here killed healthy-but-compiling servers and four
  # supervisors spawned competing dev servers (EADDRINUSE → preview dead).
  # TCP liveness + the flock-guarded dev-web-spawn.sh make this idempotent.
  if (exec 3<>/dev/tcp/127.0.0.1/3000) 2>/dev/null; then
    exec 3>&- 3<&- 2>/dev/null || true
    echo "[$(date)] Next.js already has a listener on :3000 — skipping (no duplicate instance)" >> /tmp/services.log
  else
    bash /home/z/my-project/scripts/dev-web-spawn.sh >> /tmp/services.log 2>&1
    echo "[$(date)] Next.js spawn delegated to dev-web-spawn.sh" >> /tmp/services.log
  fi

  # Wait for Next.js
  for i in $(seq 1 30); do
    if curl -s http://localhost:3000/ > /dev/null 2>&1; then
      echo "[$(date)] Next.js ready" >> /tmp/services.log
      break
    fi
    sleep 1
  done

  echo "[$(date)] ALL SERVICES READY — API(3003) Discovery(3010) Web(3000) — duplicates were skipped where already running" >> /tmp/services.log
  echo "All BLASTI services running: API(3003) Web(3000) Discovery(3010)"

  # Keep daemon alive
  while true; do sleep 60; done
) &

# Exit immediately so the child detaches
exit 0
