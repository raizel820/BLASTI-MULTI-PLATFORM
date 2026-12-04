#!/bin/bash
# BLASTI web dev server spawn — THE single authority (0.6.149).
# ─────────────────────────────────────────────────────────────────────────────
# Root cause of the "preview refused to connect" incident: FOUR independent
# supervisors each probed :3000 and spawned their own web dev server —
#   1. scripts/sandbox-keeper.sh (20s loop)
#   2. start.sh
#   3. daemon-start.sh
#   4. API endpoint /api/dev-tools/web (dev-only)
# Two overlapping spawns produced the classic `Error: listen EADDRINUSE :
# 3000` crash (see dev.log) and left the preview dead until a manual retry.
#
# Every supervisor now calls THIS script instead. Guarantees:
#   - flock: only one spawn/restart runs at a time; the others exit cleanly.
#   - post-lock re-probe: whoever held the lock may have just revived :3000,
#     so the loser never double-spawns.
#   - TCP liveness probe (NOT an HTTP GET): a Next dev server busy compiling
#     still owns the port — the old 8s HTTP probe killed healthy-but-slow
#     servers mid-compile (first compile measured at 39.9s in dev.log).
#   - stale-process cleanup happens UNDER the lock, before spawning.
LOG="${WEB_SPAWN_LOG:-/home/z/my-project/dev.log}"
LOCK=/home/z/my-project/.web-spawn.lock
PORT="${WEB_SPAWN_PORT:-3000}"

log() { echo "$(date +%T) [web-spawn] $*" >> "$LOG"; }

# ── Lock (flock; mkdir fallback for images without util-linux) ──────────────
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK"
  if ! flock -n 9; then
    log "another spawn/restart already holds the lock — skipping (idempotent)"
    exit 0
  fi
else
  if ! mkdir "$LOCK.dir" 2>/dev/null; then
    log "another spawn/restart already holds the lock (mkdir fallback) — skipping"
    exit 0
  fi
  trap 'rmdir "$LOCK.dir" 2>/dev/null' EXIT
fi

# ── Post-lock liveness probe: TCP connect, never a full HTTP GET ────────────
tcp_alive() {
  (exec 3<>"/dev/tcp/127.0.0.1/$PORT") 2>/dev/null || return 1
  exec 3>&- 3<&- 2>/dev/null
  return 0
}
if tcp_alive; then
  log ":$PORT has a live listener — no spawn needed"
  exit 0
fi

log ":$PORT is down — (re)starting the web dev server"

# ── 0.6.150 — MEMORY GATE before spawning ──────────────────────────────
# Measured on the 4GB sandbox: the dev server's cold '/' compile peaks at
# ~2.2GB RSS (the SPA entry graph compiles ALL 55 views in SSR + client
# passes) and its idle floor stays there. Spawning that compile while the box
# is already under pressure is exactly how the host OOM reaper got triggered
# in a loop ("preview refused to connect" incidents). Wait — bounded — for
# the box to calm down before paying the compile. Override/disable via
# BLASTI_SPAWN_MIN_AVAIL_MB (0 = no gate).
MIN_AVAIL_MB="${BLASTI_SPAWN_MIN_AVAIL_MB:-2200}"
if [ "$MIN_AVAIL_MB" -gt 0 ] 2>/dev/null; then
  waited=0
  while [ $waited -lt 240 ]; do
    avail_kb=$(awk '/MemAvailable/{print int($2)}' /proc/meminfo 2>/dev/null || echo 999999999)
    if [ $(( avail_kb / 1024 )) -ge "$MIN_AVAIL_MB" ]; then break; fi
    if [ $waited -eq 0 ]; then
      log "memory gate: MemAvailable $(( avail_kb / 1024 ))MB < ${MIN_AVAIL_MB}MB — waiting before the ~2.2GB compile (max 4 min)"
    fi
    sleep 10
    waited=$(( waited + 10 ))
  done
  if [ $waited -ge 240 ]; then
    log "memory gate: still under pressure after 4 min — spawning anyway (preview needs the server up)"
  fi
fi

# Stale holders (crashed wrapper, zombie next-server) must go BEFORE the spawn.
pkill -f 'dev-web.cjs' 2>/dev/null
pkill -f 'dev-web.mjs' 2>/dev/null
pkill -f 'next dev' 2>/dev/null
pkill -f 'next-server' 2>/dev/null
sleep 1

if tcp_alive; then
  log ":$PORT came back during cleanup — aborting spawn (something else owns the port now)"
  exit 0
fi

( cd /home/z/my-project/apps/web \
  && BLASTI_WEB_MAX_HEAP_MB="${WEB_SPAWN_HEAP_MB:-900}" \
     BLASTI_WEB_DEV_ENGINE="${WEB_SPAWN_DEV_ENGINE:-turbopack}" \
     nohup node ../../scripts/dev-web.cjs -p "$PORT" >> "$LOG" 2>&1 & )
log "spawn issued (dev-web.cjs on :$PORT)"
exit 0
