#!/bin/bash
# BLASTI sandbox keeper — persistent supervisor (0.6.150 rewrite).
# ─────────────────────────────────────────────────────────────────────────────
# Keeps pg / api / web alive and bounds MEMORY so the host OOM reaper never
# strikes first. The 0.6.143–0.6.149 incidents were all one failure chain:
#   next-server RSS grew past ~1.9GB on the 4GB no-swap sandbox box → the
#   host OOM reaper killed it mid-request → preview "refused to connect" +
#   open tabs stuck on the loading splash → keeper respawned it → worked for
#   a few minutes → ballooned again → killed again. Root cause measured in
#   0.6.150: the SPA entry graph compiles ALL 55 views (SSR + client passes
#   ≈ 230MB of JS) so the '/' cold compile peaks at ~2.2GB and the idle floor
#   stays there. Web restarts are therefore RARE, GATED and COOLED DOWN, and
#   the spawn itself waits for MemAvailable before paying the compile.
#
# Guarantees:
#   - SINGLE instance via flock — running `bun run dev` alongside never
#     stacks duplicate keepers (the 100% CPU/RAM freeze cause).
#   - IMMORTAL by default (KEEP_MAX_MINUTES=0): the old 120-minute lifetime
#     silently left the stack unsupervised afterwards.
#   - Web restarts go through the SINGLE authority dev-web-spawn.sh
#     (flock + TCP re-probe + stale cleanup) — this script never spawns the
#     web server directly.
#   - RSS GUARD fires only ABOVE the measured idle floor (2700MB) — a healthy
#     idle server at its 2.2GB floor is NEVER restarted (that would just pay
#     another 2.2GB compile). Mid-compiles are always deferred, and restarts
#     are cooldown-limited to one per 5 minutes.
#   - API: restarted only when :3003 is down, or via RSS guard above
#     API_RSS_RESTART_MB (default 1100) — bun --hot accumulates memory.
LOG=/home/z/my-project/dev.log
KLOG=/home/z/my-project/keeper.log
KEEP_INTERVAL="${KEEP_INTERVAL:-20}"
# 0.6.150 — 0 = run until the sandbox dies. Override to re-enable expiry.
KEEP_MAX_MINUTES="${KEEP_MAX_MINUTES:-0}"
WEB_RSS_RESTART_MB="${WEB_RSS_RESTART_MB:-2700}"
API_RSS_RESTART_MB="${API_RSS_RESTART_MB:-1100}"
LOCK=/home/z/my-project/.sandbox-keeper.lock
# 0.6.150 — bundletool moved out of the repo (31MB payload diet). Point the
# API at the machine-local copy; aab-convert.ts auto-downloads when missing.
BLASTI_BUNDLETOOL_JAR="${BLASTI_BUNDLETOOL_JAR:-/home/z/blasti-tools/bundletool-all-1.17.0.jar}"

klog() { echo "$(date +%T) [keeper] $*" >> "$KLOG"; }

# ── Single instance ──────────────────────────────────────────────────────
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK"
  if ! flock -n 9; then
    klog "another keeper already holds the lock — exiting (idempotent)"
    exit 0
  fi
fi

if [ "$KEEP_MAX_MINUTES" -gt 0 ] 2>/dev/null; then
  END=$(( $(date +%s) + KEEP_MAX_MINUTES * 60 ))
else
  END=$(( $(date +%s) + 2147483647 ))
fi

# ── Helpers ──────────────────────────────────────────────────────────────
proc_rss_kb() {
  local pid="$1"
  [ -n "$pid" ] && [ -r "/proc/$pid/statm" ] || return 1
  awk '{print int($2 * 4)}' "/proc/$pid/statm" 2>/dev/null
}

next_server_pid() {
  ss -tlnp 2>/dev/null | grep ':3000 ' | grep -oP 'pid=\K[0-9]+' | head -1
}

api_pid() {
  ss -tlnp 2>/dev/null | grep ':3003 ' | grep -oP 'pid=\K[0-9]+' | head -1
}

# TRUE when the web dev server is mid-compile: the LAST compile line in
# dev.log is a "Compiling" without a matching "✓ Compiled" after it.
web_mid_compile() {
  local last
  last=$(grep -E '○ Compiling|✓ Compiled|✗ Compile' "$LOG" 2>/dev/null | tail -1)
  case "$last" in
    *Compiling*) return 0 ;;
    *) return 1 ;;
  esac
}

ensure_pg() {
  ss -tln 2>/dev/null | grep -q ':5432' && return 0
  klog "restarting pg"
  ( cd /home/z/pg-embedded && nohup bun boot-pg.mjs >> /tmp/pg-embedded.log 2>&1 & )
  return 0
}

ensure_api() {
  curl -s -o /dev/null --max-time 5 http://localhost:3003/api/health && return 0
  # Port listening but health not ready = still booting, leave it alone.
  ss -ltn 2>/dev/null | grep -q ':3003 ' && return 0
  klog "restarting api"
  pkill -f "bun --hot src/index.ts" 2>/dev/null; sleep 1
  ( cd /home/z/my-project/apps/api && DATABASE_URL="postgresql://blasti:blasti@127.0.0.1:5432/blasti?schema=public" BLASTI_BUNDLETOOL_JAR="$BLASTI_BUNDLETOOL_JAR" nohup bun --hot src/index.ts >> $LOG 2>&1 & )
  return 0
}

ensure_web() {
  # Port listening = process alive (even if mid-compile and not answering).
  ss -ltn 2>/dev/null | grep -q ':3000 ' && return 0
  klog "web down — delegating to dev-web-spawn.sh (memory gate inside)"
  bash /home/z/my-project/scripts/dev-web-spawn.sh
  return 0
}

# ── RSS guard: graceful restart BEFORE the OOM reaper acts ─────────────
# Fires ONLY above the measured healthy idle floor (2.2GB): a restart is a
# fresh 2.2GB compile, so restarting a healthy server at its floor buys
# nothing and risks a storm. Cooldown-limited to one per 5 minutes.
rss_guard_web() {
  local pid rss_mb
  pid=$(next_server_pid) || return 0
  rss_mb=$(( $(proc_rss_kb "$pid" || echo 0) / 1024 ))
  [ "$rss_mb" -ge "$WEB_RSS_RESTART_MB" ] || return 0
  if web_mid_compile; then
    klog "web RSS ${rss_mb}MB ≥ ${WEB_RSS_RESTART_MB}MB — mid-compile, deferring restart to the next sweep"
    return 0
  fi
  local now last
  now=$(date +%s)
  last=$(cat /tmp/keeper-last-web-restart 2>/dev/null || echo 0)
  if [ $(( now - last )) -lt 300 ]; then
    klog "web RSS ${rss_mb}MB ≥ ${WEB_RSS_RESTART_MB}MB — restart skipped, cooldown (< 5 min since the last one)"
    return 0
  fi
  klog "web RSS ${rss_mb}MB ≥ ${WEB_RSS_RESTART_MB}MB — graceful idle restart (OOM-reaper prevention)"
  echo "$now" > /tmp/keeper-last-web-restart
  # Clear the stale holder FIRST (dev-web-spawn.sh exits when the port is
  # alive), then delegate the spawn to the single authority. Safe: the
  # mid-compile check above proved the server is idle, and the spawn script
  # re-probes the port under its own flock before spawning.
  pkill -f 'next-server' 2>/dev/null
  pkill -f 'dev-web.cjs' 2>/dev/null
  sleep 1
  bash /home/z/my-project/scripts/dev-web-spawn.sh
}

rss_guard_api() {
  local pid rss_mb
  pid=$(api_pid) || return 0
  rss_mb=$(( $(proc_rss_kb "$pid" || echo 0) / 1024 ))
  [ "$rss_mb" -ge "$API_RSS_RESTART_MB" ] || return 0
  klog "api RSS ${rss_mb}MB ≥ ${API_RSS_RESTART_MB}MB — restarting (bun --hot memory accumulation)"
  pkill -f "bun --hot src/index.ts" 2>/dev/null; sleep 1
  ( cd /home/z/my-project/apps/api && DATABASE_URL="postgresql://blasti:blasti@127.0.0.1:5432/blasti?schema=public" BLASTI_BUNDLETOOL_JAR="$BLASTI_BUNDLETOOL_JAR" nohup bun --hot src/index.ts >> $LOG 2>&1 & )
  return 0
}

klog "started (interval=${KEEP_INTERVAL}s, lifetime=${KEEP_MAX_MINUTES:-unlimited}min, web RSS guard=${WEB_RSS_RESTART_MB}MB, api RSS guard=${API_RSS_RESTART_MB}MB)"
while [ $(date +%s) -lt $END ]; do
  ensure_pg
  sleep 1
  ensure_api
  sleep 1
  ensure_web
  rss_guard_web
  rss_guard_api
  sleep "$KEEP_INTERVAL"
done
klog "lifetime expired"
