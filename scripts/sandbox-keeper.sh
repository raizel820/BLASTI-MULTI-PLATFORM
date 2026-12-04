#!/bin/bash
# Temporary sandbox keeper (R-12): the host OOM reaper kills BLASTI dev
# processes under external memory pressure. This loop restarts whatever
# died every KEEP_INTERVAL seconds. Bounded lifetime via KEEP_MAX_MINUTES.
#
# WEB RESTART-LOOP FIX: the old check was `curl --max-time 8 /` — during the
# first Turbopack compile of "/" the server accepts the request but does not
# answer within 8s, so the keeper pkill'ed a HEALTHY, COMPILING server and
# restarted the cold compile every 30s forever (the web app never came up and
# the sandbox preview showed "refused to connect"). The health check is now
# PORT-LISTENING based (ss): a listening socket means the process is alive —
# never kill it, no matter how long the compile takes. A compile-time grace
# window (WEB_GRACE_MINUTES) suppresses even the port check right after a
# restart, so a freshly spawned server can never be killed mid-compile.
LOG=/home/z/my-project/dev.log
KEEP_INTERVAL="${KEEP_INTERVAL:-20}"
KEEP_MAX_MINUTES="${KEEP_MAX_MINUTES:-120}"
END=$(( $(date +%s) + KEEP_MAX_MINUTES * 60 ))

ensure_api() {
  curl -s -o /dev/null --max-time 5 http://localhost:3003/api/health && return 0
  # Port listening but health not ready = still booting, leave it alone.
  ss -ltn 2>/dev/null | grep -q ':3003 ' && return 0
  echo "$(date +%T) [keeper] restarting api" >> /home/z/my-project/keeper.log
  pkill -f "bun --hot src/index.ts" 2>/dev/null; sleep 1
  ( cd /home/z/my-project/apps/api && DATABASE_URL="postgresql://blasti:blasti@127.0.0.1:5432/blasti?schema=public" nohup bun --hot src/index.ts >> $LOG 2>&1 & )
  return 0
}

# Grace window: seconds after the last web spawn during which we never kill.
WEB_SPAWN_TS=0
web_in_grace() {
  [ $(( $(date +%s) - WEB_SPAWN_TS )) -lt $(( ${WEB_GRACE_MINUTES:-6} * 60 )) ]
}

ensure_web() {
  # Port listening = process alive (even if mid-compile and not answering).
  ss -ltn 2>/dev/null | grep -q ':3000 ' && return 0
  web_in_grace && return 0   # freshly spawned — give the cold compile time
  echo "$(date +%T) [keeper] web down — delegating to dev-web-spawn.sh" >> /home/z/my-project/keeper.log
  WEB_SPAWN_TS=$(date +%s)
  # 0.6.149 — the spawn/restart goes through the SINGLE web authority
  # (flock + TCP re-probe + stale cleanup). The keeper must never pkill/spawn
  # on its own: overlapping supervisors caused the EADDRINUSE crash loop that
  # kept the preview on "refused to connect".
  bash /home/z/my-project/scripts/dev-web-spawn.sh
  return 0
}

ensure_pg() {
  ss -tln 2>/dev/null | grep -q ':5432' && return 0
  echo "$(date +%T) [keeper] restarting pg" >> /home/z/my-project/keeper.log
  ( cd /home/z/pg-embedded && nohup bun boot-pg.mjs >> /tmp/pg-embedded.log 2>&1 & )
  return 0
}

echo "$(date +%T) [keeper] started (interval=${KEEP_INTERVAL}s, max=${KEEP_MAX_MINUTES}min)" >> /home/z/my-project/keeper.log
while [ $(date +%s) -lt $END ]; do
  ensure_pg; sleep 1; ensure_api; sleep 1; ensure_web
  sleep "$KEEP_INTERVAL"
done
echo "$(date +%T) [keeper] lifetime expired" >> /home/z/my-project/keeper.log
