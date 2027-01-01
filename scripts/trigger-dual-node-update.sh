#!/usr/bin/env bash
# ====================================================================
# BLASTI — Dual-Node Auto-Deploy Orchestrator (runs on National Node)
# ====================================================================
# Triggered by POST /api/system/deploy-trigger (x-deploy-token) when
# BLASTI_ROLE=national. Eliminates ALL SSH keys from GitHub Secrets:
# GitHub only needs BLASTI_API_URL + BLASTI_DEPLOY_TOKEN.
#
# Rules enforced:
#   1. ZERO `next build` on the 2 GB National Node.
#   2. 100% outbound National -> Oracle (Law 18-07 safe).
#   3. Mandatory SHA-256 verification before atomic web-static swap.
# ====================================================================
set -euo pipefail

ENV_FILE="${BLASTI_ENV_FILE:-/etc/blasti/blasti.env}"
DEPLOY_LOCAL="${DEPLOY_LOCAL_SCRIPT:-/opt/blasti/docs/deploy-local-node.sh}"
ORACLE_URL="${ORACLE_DEPLOY_URL:-https://downloads.blastidz.online}"
SOURCE="${DEPLOY_SOURCE:-external}"
COMMIT="${DEPLOY_COMMIT:-}"
DO_ORACLE="${DEPLOY_ORACLE:-1}"
DO_NATIONAL="${DEPLOY_NATIONAL:-1}"
DO_MIRROR="${DEPLOY_PUSH_MIRROR:-1}"

log()  { printf '[dual-deploy] %s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*"; }
warn() { printf '[dual-deploy] %s WARN: %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" >&2; }

if [ -f "$ENV_FILE" ]; then
  # Read only the two needed keys cleanly without evaluating arbitrary shell
  ENV_ORACLE="$(grep -m1 '^ORACLE_DEPLOY_URL=' "$ENV_FILE" | cut -d= -f2- | tr -d '\r\n"'\''' || true)"
  [ -n "$ENV_ORACLE" ] && ORACLE_URL="$ENV_ORACLE"
  DEPLOY_TOKEN="$(grep -m1 '^DEPLOY_TOKEN=' "$ENV_FILE" | cut -d= -f2- | tr -d '\r\n"'\''' || true)"
fi
ORACLE_URL="${ORACLE_URL%/}"
DEPLOY_TOKEN="${DEPLOY_TOKEN:-${BLASTI_DEPLOY_TOKEN:-}}"

log "starting dual-node update (source=${SOURCE} commit=${COMMIT:-HEAD} oracle=${DO_ORACLE} national=${DO_NATIONAL} mirror=${DO_MIRROR})"

# Step 1: Trigger static web export build on Oracle (NO next build here!)
ORACLE_TRIGGERED=0
if [ "$DO_ORACLE" = "1" ]; then
  if [ -z "$DEPLOY_TOKEN" ]; then
    warn "DEPLOY_TOKEN missing in $ENV_FILE — cannot trigger Oracle web build"
  else
    payload="{\"source\":\"${SOURCE}\""
    [ -n "$COMMIT" ] && payload="${payload},\"commit\":\"${COMMIT}\""
    payload="${payload}}"
    resp="$(curl -sS -m 30 -w '\n%{http_code}' -X POST "${ORACLE_URL}/api/dual-node/deploy-trigger" \
      -H 'Content-Type: application/json' \
      -H "x-deploy-token: ${DEPLOY_TOKEN}" \
      -d "$payload" 2>&1 || true)"
    code="$(printf '%s\n' "$resp" | tail -n1)"
    log "Oracle deploy-trigger HTTP=${code}"
    if [ "$code" = "200" ]; then
      ORACLE_TRIGGERED=1
    else
      warn "Oracle deploy-trigger returned HTTP ${code} — continuing with national update"
    fi
  fi
fi

# Step 2: Update National Node API in parallel while Oracle builds (NO next build!)
if [ "$DO_NATIONAL" = "1" ]; then
  if [ -f "$DEPLOY_LOCAL" ]; then
    log "running deploy-local-node.sh update (API only, no next build) ..."
    bash "$DEPLOY_LOCAL" update || warn "deploy-local-node.sh update exited non-zero"
  else
    warn "missing $DEPLOY_LOCAL — skipping API update"
  fi
fi

# Step 3: Wait for Oracle build-web to finish, then pull verified SHA-256 export
if [ "$ORACLE_TRIGGERED" = "1" ] && [ -n "$DEPLOY_TOKEN" ]; then
  log "polling Oracle build status (${ORACLE_URL}/api/dual-node/deploy-status) ..."
  deadline=$(( $(date +%s) + 600 ))
  sleep 4
  oracle_ok=0
  while [ "$(date +%s)" -lt "$deadline" ]; do
    st="$(curl -fsS -m 15 -H "x-deploy-token: ${DEPLOY_TOKEN}" "${ORACLE_URL}/api/dual-node/deploy-status" 2>/dev/null || echo '')"
    if [ -n "$st" ]; then
      parsed="$(printf '%s' "$st" | node -e "try{const j=JSON.parse(require('fs').readFileSync(0,'utf8'));console.log([j.running===true?'true':'false',j.exitCode==null?'null':String(j.exitCode),String(j.commit||''),String(j.version||'')].join('\t'))}catch{console.log('unknown\tnull\t\t')}" 2>/dev/null || echo $'unknown\tnull\t\t')"
      IFS=$'\t' read -r running rc built_commit built_version <<< "$parsed"
      if [ "$running" = "false" ]; then
        log "Oracle build finished (exitCode=${rc} commit=${built_commit:-none} version=${built_version:-unknown})"
        if [ "$rc" = "0" ]; then
          if [ -n "$COMMIT" ] && [ -n "$built_commit" ]; then
            case "$built_commit" in
              "$COMMIT"*) oracle_ok=1 ;;
              *)
                case "$COMMIT" in
                  "$built_commit"*) oracle_ok=1 ;;
                  *) warn "Oracle built stale/mismatched commit=${built_commit} (expected=${COMMIT}) — refusing web-static swap" ;;
                esac
                ;;
            esac
          elif [ -n "$COMMIT" ] && [ -z "$built_commit" ]; then
            warn "Oracle did not report a built commit (expected=${COMMIT}) — refusing web-static swap"
          else
            oracle_ok=1
          fi
        fi
        break
      fi
    fi
    sleep 10
  done

  if [ "$oracle_ok" = "1" ] && [ -f "$DEPLOY_LOCAL" ]; then
    log "pulling SHA-256 verified static web export from Oracle ..."
    update_web_args=(--oracle-url "$ORACLE_URL")
    [ -n "$COMMIT" ] && update_web_args+=(--expected-commit "$COMMIT")
    local_ver="$(node -e "try{console.log(JSON.parse(require('fs').readFileSync('/opt/blasti/package.json','utf8')).version||'')}catch{console.log('')}" 2>/dev/null || true)"
    [ -n "$local_ver" ] && update_web_args+=(--expected-version "$local_ver")
    bash "$DEPLOY_LOCAL" update-web "${update_web_args[@]}" || warn "update-web failed"
  elif [ "$oracle_ok" != "1" ]; then
    warn "Oracle web build did not complete with a matching verified commit — keeping existing web-static"
  fi
fi

# Step 4: One-way Channel 9.4 public mirror push (National -> Oracle)
if [ "$DO_MIRROR" = "1" ]; then
  if [ -n "$DEPLOY_TOKEN" ]; then
    log "pushing Channel 9.4 zero-PII public mirror snapshot (National -> Oracle) ..."
    push_code="$(curl -sS -m 30 -o /tmp/blasti-mirror-push.json -w '%{http_code}' \
      -X POST "http://127.0.0.1:3003/api/dual-node/push" \
      -H "x-deploy-token: ${DEPLOY_TOKEN}" 2>/dev/null || echo '000')"
    log "mirror push HTTP=${push_code}"
    if [ "$push_code" != "200" ]; then
      warn "mirror push failed (HTTP ${push_code}): $(head -c 200 /tmp/blasti-mirror-push.json 2>/dev/null || true)"
    fi
    rm -f /tmp/blasti-mirror-push.json
  fi
  if [ -f "$DEPLOY_LOCAL" ]; then
    log "verifying Channel 9.4 posture ..."
    bash "$DEPLOY_LOCAL" push-check || warn "push-check exited non-zero"
  fi
fi

log "dual-node update complete"
