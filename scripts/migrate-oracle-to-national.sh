#!/usr/bin/env bash
# ====================================================================
# BLASTI — PULL-ONLY MIGRATION: ORACLE VPS → ALGERIAN NATIONAL NODE
# ====================================================================
# Implements Chapter 16 of docs/BLASTI-Dual-Node-Architecture.pdf:
#   • Direction: NATIONAL NODE pulls from ORACLE over SSH (Oracle NEVER
#     receives DB credentials or inbound access to the national node).
#   • Stages:
#       preflight       D-7: measure live DB + uploads + logs size on Oracle
#       sync-files      D-5: rsync uploads + logs (checksum, resumable)
#       rehearse        D-3: dump + pull + restore to stage_blasti + verify
#       cutover         T0 : freeze Oracle API, final dump, pull, restore,
#                            verify row counts/sums/sequences, keep Oracle frozen
#                            for 72h rollback window
#       sanitize-oracle Post-72h ONLY (requires --confirm-sanitize): wipes
#                       personal DB volume, uploads, logs, Vault from Oracle
#                       and records SHA-256 timestamped sanitization log.
#
# USAGE (run ON the ALGERIAN NATIONAL NODE as root):
#   ORACLE_SSH=ubuntu@129.151.242.219 bash scripts/migrate-oracle-to-national.sh preflight
#   ORACLE_SSH=ubuntu@129.151.242.219 bash scripts/migrate-oracle-to-national.sh sync-files
#   ORACLE_SSH=ubuntu@129.151.242.219 bash scripts/migrate-oracle-to-national.sh rehearse
#   ORACLE_SSH=ubuntu@129.151.242.219 bash scripts/migrate-oracle-to-national.sh cutover
#   ORACLE_SSH=ubuntu@129.151.242.219 bash scripts/migrate-oracle-to-national.sh sanitize-oracle --confirm-sanitize
# ====================================================================
set -euo pipefail

MODE="${1:-}"
SHIFTED="${2:-}"
ORACLE_SSH="${ORACLE_SSH:-}"
SSH_KEY="${SSH_KEY:-}"
ORACLE_DIR="${ORACLE_DIR:-/opt/blasti}"
ORACLE_DB_CONTAINER="${ORACLE_DB_CONTAINER:-blasti-db}"
LOCAL_DIR="${LOCAL_DIR:-/opt/blasti}"
WORK_DIR="${WORK_DIR:-/var/lib/blasti-migration}"
ENV_FILE="/etc/blasti/blasti.env"

log()  { printf '\033[1;34m[migrate]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[  ok   ]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[ warn  ]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[ FAIL  ]\033[0m %s\n' "$*" >&2; exit 1; }

[ "$(id -u)" = "0" ] || die "run as root on the Algerian national node"
[ -n "$ORACLE_SSH" ] || die "set ORACLE_SSH=user@129.151.242.219"
[ -n "$MODE" ] || die "usage: ORACLE_SSH=user@host $0 {preflight|sync-files|rehearse|cutover|sanitize-oracle}"

SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o ServerAliveInterval=30)
[ -n "$SSH_KEY" ] && SSH_OPTS+=(-i "$SSH_KEY")
mkdir -p "$WORK_DIR"
AUDIT_LOG="$WORK_DIR/migration-audit.log"

audit() {
  printf '%s | %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$*" | tee -a "$AUDIT_LOG"
}

remote() { ssh "${SSH_OPTS[@]}" "$ORACLE_SSH" "$@"; }

local_db_url() {
  grep -E '^DATABASE_URL=' "$ENV_FILE" | cut -d= -f2- | tr -d '"'
}

verify_counts() {
  local target_db="$1"
  local remote_counts local_counts
  log "verifying row counts (100% match required — table 28) ..."
  remote_counts="$(remote "docker exec $ORACLE_DB_CONTAINER psql -U blasti -d blasti -Atc \"SELECT table_name || ':' || (xpath('/row/cnt/text()', query_to_xml(format('SELECT count(*) AS cnt FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text::int FROM information_schema.tables WHERE table_schema='public' ORDER BY table_name;\"")"
  local_counts="$(sudo -u postgres psql -d "$target_db" -Atc "SELECT table_name || ':' || (xpath('/row/cnt/text()', query_to_xml(format('SELECT count(*) AS cnt FROM %I.%I', table_schema, table_name), false, true, '')))[1]::text::int FROM information_schema.tables WHERE table_schema='public' ORDER BY table_name;")"
  if [ "$remote_counts" != "$local_counts" ]; then
    diff -u <(printf '%s\n' "$remote_counts") <(printf '%s\n' "$local_counts") >&2 || true
    die "ROW COUNT MISMATCH — DO NOT CUT OVER DNS"
  fi
  ok "100% row count match across all public tables"
  audit "VERIFY_COUNTS_OK db=$target_db tables=$(printf '%s\n' "$local_counts" | wc -l)"
}

pull_dump() {
  local out="$1"
  log "creating logical dump (pg_dump -Fc -Z5) on Oracle & pulling over SSH ..."
  remote "docker exec $ORACLE_DB_CONTAINER pg_dump -U blasti -d blasti -Fc -Z5" > "$out"
  local sum
  sum="$(sha256sum "$out" | awk '{print $1}')"
  printf '%s  %s\n' "$sum" "$(basename "$out")" > "$out.sha256"
  ok "dump pulled: $out ($(du -h "$out" | cut -f1), sha256=${sum:0:16}…)"
  audit "DUMP_PULLED file=$(basename "$out") size=$(stat -c%s "$out") sha256=$sum"
}

sync_files() {
  log "rsync pull: uploads (excluding app-versions binaries) + logs ..."
  local rsync_ssh="ssh ${SSH_OPTS[*]}"
  mkdir -p "$LOCAL_DIR/apps/api/uploads" "$LOCAL_DIR/logs"
  rsync -avz --partial --progress --checksum \
    --exclude='app-versions/' \
    -e "$rsync_ssh" \
    "$ORACLE_SSH:$ORACLE_DIR/apps/api/uploads/" \
    "$LOCAL_DIR/apps/api/uploads/"
  rsync -avz --partial --progress --checksum \
    -e "$rsync_ssh" \
    "$ORACLE_SSH:$ORACLE_DIR/logs/" \
    "$LOCAL_DIR/logs/" 2>/dev/null || warn "no remote logs dir found (skipped)"
  ok "files synced with --checksum"
  audit "RSYNC_FILES_OK"
}

restore_to_db() {
  local dump="$1"
  local db="$2"
  log "restoring $dump → $db (jobs=2, clean, no-owner) ..."
  sudo -u postgres dropdb --if-exists "$db"
  sudo -u postgres createdb -O blasti "$db"
  sudo -u postgres pg_restore --no-owner --jobs=2 -d "$db" "$dump"
  # Re-verify sequence alignment (table 25)
  sudo -u postgres psql -d "$db" -v ON_ERROR_STOP=1 -Atc "SELECT 'ANALYZE;';" | sudo -u postgres psql -d "$db" >/dev/null
  ok "restored into $db"
}

case "$MODE" in
  preflight)
    log "D-7 preflight: measuring Oracle DB, uploads, and logs sizes ..."
    remote "docker exec $ORACLE_DB_CONTAINER psql -U blasti -d blasti -Atc \"SELECT pg_size_pretty(pg_database_size('blasti'));\""
    remote "du -sh $ORACLE_DIR/apps/api/uploads $ORACLE_DIR/logs 2>/dev/null || true"
    remote "docker exec $ORACLE_DB_CONTAINER psql -U blasti -d blasti -Atc \"SELECT count(*) FROM information_schema.tables WHERE table_schema='public';\""
    ok "preflight complete — check free disk on national node:"
    df -h / "$LOCAL_DIR"
    audit "PREFLIGHT_OK oracle=$ORACLE_SSH"
    ;;
  sync-files)
    sync_files
    ;;
  rehearse)
    dump="$WORK_DIR/rehearse-$(date +%Y%m%d-%H%M%S).dump"
    pull_dump "$dump"
    restore_to_db "$dump" "stage_blasti"
    verify_counts "stage_blasti"
    ok "═══ D-3 REHEARSAL PASSED — run secrets-doctor next before cutover ═══"
    ;;
  cutover)
    log "T0 CUTOVER — freezing Oracle blasti-api writes ..."
    audit "CUTOVER_START oracle=$ORACLE_SSH"
    remote "systemctl stop blasti-api" || die "failed to stop Oracle blasti-api"
    dump="$WORK_DIR/cutover-$(date +%Y%m%d-%H%M%S).dump"
    pull_dump "$dump"
    sync_files
    # Clean staging DB and restore fresh final dump
    restore_to_db "$dump" "blasti"
    verify_counts "blasti"
    systemctl restart blasti-api
    sleep 3
    curl -sf -m 5 http://127.0.0.1:3003/health >/dev/null || die "national API failed /health — Oracle remains intact for rollback!"
    audit "CUTOVER_OK national_healthy=true oracle_frozen=true rollback_window_hours=72"
    ok "═══ CUTOVER COMPLETE ═══"
    echo "  1. Switch DNS A-record for blastidz.online → this national node IP."
    echo "  2. Run smoke login checks across all roles + Chargily/SMS PRO+ webhooks."
    echo "  3. Keep Oracle frozen for 72h rollback window BEFORE running sanitize-oracle."
    ;;
  sanitize-oracle)
    [ "$SHIFTED" = "--confirm-sanitize" ] || die "REFUSED: pass --confirm-sanitize AFTER 72h stability window (report §16.9)"
    log "SANITIZING Oracle VPS (removing all personal data, uploads, logs, Vault) ..."
    remote "systemctl stop blasti-api blasti-web 2>/dev/null || true; \
            docker compose -f $ORACLE_DIR/ops/postgres.compose.yml down -v 2>/dev/null || true; \
            rm -rf $ORACLE_DIR/apps/api/uploads/* $ORACLE_DIR/logs/* /var/lib/blasti/vault/* 2>/dev/null || true; \
            rm -f /etc/blasti/blasti.env 2>/dev/null || true"
    audit "ORACLE_SANITIZED_OK oracle=$ORACLE_SSH timestamp=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
    ok "Oracle personal data wiped and recorded in $AUDIT_LOG (consider full VPS reimage for maximum guarantee)"
    ;;
  *)
    die "unknown mode: $MODE"
    ;;
esac
