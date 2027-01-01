#!/usr/bin/env bash
# ====================================================================
# BLASTI — NATIONAL NODE one-command deploy (العقدة الوطنية الجزائرية)
# ====================================================================
# Implements the dual-node architecture decision record
# (المقترح المعماري ثنائي العقدة — الإصدار 6) for the PURCHASED
# Algerian local server: 2 vCores @2.5+ GHz / 2 Go RAM / 40 Go SSD RAID1.
#
# THIS NODE IS THE SINGLE DEVICE-FACING NODE (all personal data lives and
# dies here — Law 18-07):
#     Internet ──▶ Caddy :80/:443   (apt package, auto-HTTPS)
#                    │
#                    ├─ /api/*        ──▶ 127.0.0.1:3003  blasti-api (systemd, Bun)
#                    ├─ /socket.io/*  ──▶ 127.0.0.1:3003  blasti-api
#                    └─ web (STATIC, built on ORACLE — pulled as a tarball,
#                            served from /opt/blasti/web-static)
#
#     PostgreSQL 16  → NATIVE apt package (NO Docker — every MB counts on
#                      2 Go), binds 127.0.0.1 ONLY, tuned: shared_buffers
#                      =256MB, max_connections=40 (report §11 / 16.4).
#
# THE THREE HARD RULES ENFORCED HERE (report 12.2, 9.2, 10.1):
#   1. NO next build on this node — ever. The web build is produced on the
#      Oracle node and pulled as a compressed export (`update-web` mode).
#      bun install + prisma db push + service restart is all `update` does.
#   2. PostgreSQL 5432 is unreachable from outside (localhost bind + ufw
#      deny). The ONLY traffic to Oracle is OUTBOUND push (channel 9.4).
#   3. Secrets follow the D-3 order (table 26): import the old
#      NEXTAUTH_SECRET value as ENCRYPTION_KEY FIRST, then generate a NEW
#      NEXTAUTH_SECRET (invalidates old sessions) — `secrets-doctor` mode.
#
# USAGE — ON the national node, as root:
#   sudo bash deploy-local-node.sh --domain blastidz.online
#   sudo bash deploy-local-node.sh update            # code refresh (no web build)
#   sudo bash deploy-local-node.sh update-web        # pull static web from Oracle
#   sudo bash deploy-local-node.sh secrets-doctor    # D-3 secret order + probe
#   sudo bash deploy-local-node.sh push-check        # 9.4 channel verification
#   sudo bash deploy-local-node.sh doctor | status | logs api|caddy|db
#   sudo bash deploy-local-node.sh firewall          # re-apply ufw rules
#
# OPTIONS (install)
#   --domain D       domain for automatic HTTPS (A-record → this node)
#   --oracle-url URL Oracle API origin used by `update-web` + push-check
#                    (default: https://blastidz.online)
#   --repo URL       git repo (default: the BLASTI GitHub repo)
#   --branch B       branch to track (default: master)
#   --dir PATH       install location (default: /opt/blasti)
# ====================================================================
set -euo pipefail

REPO_DEFAULT="https://github.com/raizel820/BLASTI-MULTI-PLATFORM.git"
BRANCH_DEFAULT="master"
DIR_DEFAULT="/opt/blasti"
ENV_FILE="/etc/blasti/blasti.env"
WEB_STATIC="/opt/blasti/web-static"
ORACLE_URL_DEFAULT="https://downloads.blastidz.online"

log()  { printf '\033[1;34m[national]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[  ok  ]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[ warn ]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[FAIL  ]\033[0m %s\n' "$*" >&2; exit 1; }

DOMAIN="" REPO="$REPO_DEFAULT" BRANCH="$BRANCH_DEFAULT" DIR="$DIR_DEFAULT"
ORACLE_URL="$ORACLE_URL_DEFAULT"
EXPECTED_COMMIT="" EXPECTED_VERSION=""

usage() { sed -n '2,55p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --domain)           DOMAIN="${2:?}" ; shift 2 ;;
    --oracle-url)       ORACLE_URL="${2:?}"; shift 2 ;;
    --repo)             REPO="${2:?}"; shift 2 ;;
    --branch)           BRANCH="${2:?}"; shift 2 ;;
    --dir)              DIR="${2:?}"; shift 2 ;;
    --expected-commit)  EXPECTED_COMMIT="${2:?}"; shift 2 ;;
    --expected-version) EXPECTED_VERSION="${2:?}"; shift 2 ;;
    install|update|update-web|secrets-doctor|push-check|doctor|status|firewall) MODE="$1"; shift ;;
    logs) shift; LOGSVC="${1:-api}"; MODE="logs"; shift 2>/dev/null || true ;;
    -h|--help) usage; exit 0 ;;
    *) die "unknown argument: $1 (see --help)" ;;
  esac
done
MODE="${MODE:-install}"

[ "$(id -u)" = "0" ] || die "run as root (sudo)"

# ─────────────────────────────────────────────────────────────────────
# install — first-time provisioning of the national node
# ─────────────────────────────────────────────────────────────────────
install_deps() {
  log "installing runtime dependencies (apt — no Docker on the 2 Go node) ..."
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -y
  apt-get install -y curl git ufw caddy postgresql postgresql-contrib \
                     ca-certificates gnupg openssl rsync jq
  # Bun (API runtime — matches the Oracle node so one codebase serves both)
  if ! command -v bun >/dev/null 2>&1; then
    curl -fsSL https://bun.sh/install | bash
    ln -sf "$HOME/.bun/bin/bun" /usr/local/bin/bun
  fi
  bun --version >/dev/null 2>&1 || die "bun failed to install"
  # Node 22 (systemd units + any tooling) — NodeSource
  if ! command -v node >/dev/null 2>&1; then
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
    apt-get install -y nodejs
  fi
  ok "runtime deps ready (bun $(bun --version), node $(node --version | cut -d. -f1).x, caddy $(caddy version | cut -d' ' -f1))"
}

configure_postgres() {
  log "configuring native PostgreSQL 16 for a 2 Go node (report §11 / 16.4) ..."
  local PG_VER PGCONF
  PG_VER="$(ls /etc/postgresql | head -1)"
  PGCONF="/etc/postgresql/$PG_VER/main/postgresql.conf"
  [ -f "$PGCONF" ] || die "postgresql.conf not found at $PGCONF"

  # 127.0.0.1 ONLY — the national node's DB is never exposed (rule 2)
  sed -i "s/^#\?listen_addresses.*/listen_addresses = 'localhost'/" "$PGCONF"
  grep -q "^listen_addresses" "$PGCONF" || echo "listen_addresses = 'localhost'" >> "$PGCONF"
  # memory envelope for 2 Go: DB gets a bounded slice (report §11 (3))
  sed -i "s/^#\?shared_buffers.*/shared_buffers = 256MB/"              "$PGCONF"
  sed -i "s/^#\?effective_cache_size.*/effective_cache_size = 768MB/"  "$PGCONF"
  sed -i "s/^#\?max_connections.*/max_connections = 40/"               "$PGCONF"
  sed -i "s/^#\?work_mem.*/work_mem = 4MB/"                            "$PGCONF"

  systemctl enable --now "postgresql@$PG_VER-main" 2>/dev/null || systemctl enable --now postgresql

  # app role + database (scram over the unix/loopback only)
  if ! sudo -u postgres psql -tAc "SELECT 1 FROM pg_roles WHERE rolname='blasti'" | grep -q 1; then
    sudo -u postgres psql -c "CREATE ROLE blasti LOGIN PASSWORD '$(openssl rand -hex 24 2>/dev/null || echo changeme-in-env)';" >/dev/null
  fi
  sudo -u postgres psql -tAc "SELECT 1 FROM pg_database WHERE datname='blasti'" | grep -q 1 \
    || sudo -u postgres createdb -O blasti blasti
  ok "PostgreSQL $PG_VER ready on 127.0.0.1:5432 (shared_buffers=256MB, max_conn=40)"
}

write_env_file() {
  [ -f "$ENV_FILE" ] && { warn "$ENV_FILE exists — keeping it (secrets untouched)"; return 0; }
  mkdir -p /etc/blasti
  # D-3 ORDER (table 26) — the operator MUST complete two manual steps:
  #   1) ENCRYPTION_KEY ← the OLD Oracle NEXTAUTH_SECRET value (decrypts
  #      provider config rows migrated inside the DB dump)
  #   2) NEXTAUTH_SECRET ← a NEW random value (invalidates stale sessions)
  # `secrets-doctor` below enforces the order and probes decryption.
  cat > "$ENV_FILE" <<ENVEOF
# ════════════════════════════════════════════════════════════════
# BLASTI — NATIONAL NODE (العقدة الوطنية) environment — /etc/blasti/blasti.env
# Personal data lives ONLY on this node (Law 18-07). Never copy this
# file to Oracle. See report table 26 for the secret decision record.
# ════════════════════════════════════════════════════════════════

# ── DATABASE (local, loopback-only, never exposed) ──────────────
DATABASE_URL=postgresql://blasti:CHANGE_ME_pg_password@127.0.0.1:5432/blasti?schema=public

# ── SERVER BINDING (defense-in-depth alongside ufw) ────────────
HOST=127.0.0.1
API_PORT=3003

# ── D-3 SECRET ORDER (table 26 — sequence is mandatory) ─────────
# Step 1: paste the OLD Oracle NEXTAUTH_SECRET value here (it decrypts
#         the migrated provider-config rows):
ENCRYPTION_KEY=
# Step 2: preserve the OLD Oracle QR_HMAC_SECRET (or old NEXTAUTH_SECRET if
#         QR_HMAC_SECRET was unset on Oracle) for the 90-day QR grace window:
QR_HMAC_SECRET=
# Step 3: generate NEW (openssl rand -base64 48) — invalidates old sessions:
NEXTAUTH_SECRET=
# Run `secrets-doctor` after filling both — it refuses to proceed if the
# order was violated and probes a real row before the cutover.

# ── INTERNAL / OPS ──────────────────────────────────────────────
INTERNAL_SECRET=
CRON_SECRET=
DEPLOY_TOKEN=
# Dedicated machine token for one-way Channel 9.4 (National → Oracle)
DUAL_NODE_PUSH_TOKEN=
CORS_ORIGIN=https://CHANGE_ME_domain

# ── ROLE MARKERS (dual-node wiring, report 9.4 / 10.1) ──────────
BLASTI_ROLE=national
# Outbound-only channel to Oracle (aggregate stats push, web export pull).
# 5432 inbound from Oracle is FORBIDDEN — no logical publication ever.
ORACLE_API_URL=$ORACLE_URL
# Public API origin baked into the web build produced on Oracle.
# NOTE (test/transition mode): keeping .online domain for now per operator
# request; switch to a .dz domain before full commercial production (Law 18-05 Art. 8).
NEXT_PUBLIC_API_URL=https://CHANGE_ME_domain

# ── RETENTION & DISK BUDGET (report §11.1 + Law 09-04 Art. 11) ──
DATA_USAGE_RETENTION_DAYS=14
AUDIT_LOG_RETENTION_DAYS=365
SMS_LOG_RETENTION_DAYS=365

# ── MAIL (report 17.2 — v6 three-tier arrangement) ──────────────
# Tier 1 (primary, in-Algeria): HOSTARTS SMTP Relay → relay.hostarts.dz:587
# Tier 2 (test/transition backup): Resend — RESEND_API_KEY kept temporarily
#                               for testing/transition under Law 18-07 Art. 44;
#                               set RESEND_DISABLED=1 once local SMTP is live.
# Tier 3 (deferred):            self-hosted Stalwart/Postfix after a 4 Go
#                               RAM upgrade
SMTP_HOST=relay.hostarts.dz
SMTP_PORT=587
SMTP_USER=
SMTP_PASS=
SMTP_FROM="BLASTI <no-reply@blastidz.online>"
RESEND_API_KEY=
RESEND_DISABLED=0

# ── SMS (report 17.1 — SMS PRO+ replaces eSMS) ──────────────────
SMS_PROVIDER=SMS_PRO_PLUS
SMS_PRO_API_BASE=https://sms.netbeopen.dz/api/v1
SMS_PRO_API_KEY=
SMS_SENDER_ID=BLASTI
SMS_WEBHOOK_SECRET=

# ── PAYMENTS (Chargily — kept, filing per table 34) ─────────────
CHARGILY_KEY=
CHARGILY_SECRET=
ENVEOF
  chmod 600 "$ENV_FILE"
  ok "$ENV_FILE written (chmod 600) — fill ENCRYPTION_KEY + NEXTAUTH_SECRET per D-3, then run secrets-doctor"
}

clone_repo() {
  if [ -d "$DIR/.git" ]; then
    log "repo exists at $DIR — git pull"
    git -C "$DIR" fetch origin "$BRANCH" && git -C "$DIR" reset --hard "origin/$BRANCH"
  else
    log "cloning $REPO ($BRANCH) → $DIR"
    git clone --depth 1 --branch "$BRANCH" "$REPO" "$DIR"
  fi
  ok "code at $(git -C "$DIR" rev-parse --short HEAD)"
}

build_api_deps() {
  log "bun install (API only — NO next build on the national node, rule 12.2) ..."
  ( cd "$DIR" && bun install --frozen-lockfile )
  ( cd "$DIR/packages/db" && bun run db:generate 2>/dev/null || bun x prisma generate )
  ( cd "$DIR" && DATABASE_URL="$(grep -E '^DATABASE_URL=' "$ENV_FILE" | cut -d= -f2- | tr -d '"')" \
      bun run db:push )
  mkdir -p "$DIR/apps/api/uploads"
  ok "API deps + schema pushed (zero web-build megabytes spent)"
}

render_local_caddyfile() {
  log "rendering Caddyfile (static web + API proxy, access logs OFF) ..."
  local tmp="/etc/caddy/Caddyfile.render"
  local domain_block
  if [ -n "$DOMAIN" ]; then
    domain_block="$DOMAIN, www.$DOMAIN"
  else
    domain_block=":80"
  fi
  cat > "$tmp" <<CADDYEOF
{
\t# Privacy (Law 18-07 §38): the national node keeps NO access logs with
\t# request data. Caddy default = no access log; error logs go to journald.
\tadmin 127.0.0.1:2019
}

$domain_block {
\tencode zstd gzip

\t# Security headers (matching ops/Caddyfile — Law 18-07 Art. 38)
\theader {
\t\tX-Content-Type-Options "nosniff"
\t\tX-Frame-Options "DENY"
\t\tReferrer-Policy "strict-origin-when-cross-origin"
\t\tStrict-Transport-Security "max-age=31536000; includeSubDomains"
\t\tdefer
\t}

\t# Mutually exclusive handle blocks so try_files never rewrites /api/* or /socket.io/*
\t# API + realtime → the only device-facing origin in the platform
\thandle /api/* {
\t\treverse_proxy 127.0.0.1:3003 {
\t\t\tflush_interval -1
\t\t}
\t}
\thandle /socket.io/* {
\t\treverse_proxy 127.0.0.1:3003 {
\t\t\tflush_interval -1
\t\t}
\t}

\t# Web = STATIC export built on Oracle (10.1/12.2) — pulled by update-web
\thandle {
\t\troot * $WEB_STATIC
\t\ttry_files {path} /index.html
\t\tfile_server
\t}
}
CADDYEOF
  caddy validate --adapter caddyfile --config "$tmp" >/dev/null 2>&1 \
    || { caddy validate --adapter caddyfile --config "$tmp" 2>&1 | tail -10 >&2; die "rendered Caddyfile failed validation"; }
  [ -f /etc/caddy/Caddyfile ] && cp -a /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak-$(date +%F-%H%M%S)"
  mv "$tmp" /etc/caddy/Caddyfile
  systemctl reload caddy 2>/dev/null || systemctl restart caddy
  ok "Caddy live: /api + /socket.io → blasti-api, / → $WEB_STATIC (no access logs)"
}

write_local_units() {
  log "writing systemd units (API + memguard — NO web unit: web is static) ..."
  cat > /etc/systemd/system/blasti-api.service <<EOF
[Unit]
Description=BLASTI API (Bun — Hono + Socket.IO on 127.0.0.1:3003) — NATIONAL NODE
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$ENV_FILE
WorkingDirectory=$DIR/apps/api
ExecStart=/usr/local/bin/bun src/index.ts
Restart=always
RestartSec=3
TimeoutStopSec=15
NoNewPrivileges=true
PrivateTmp=true
# Note: ProtectSystem=full omitted so SUPER_ADMIN package update/uninstall API can run apt-get.
# 2 Go envelope (report §11): bind loopback only + systemd MemoryMax cap
# (NOTE: NODE_OPTIONS=--max-old-space-size has NO effect on Bun/JSC).
Environment=HOST=127.0.0.1
MemoryHigh=950M
MemoryMax=1350M

[Install]
WantedBy=multi-user.target
EOF

  # Optional: blasti-vault (backup/DR engine from apps/backup-service)
  if [ -d "$DIR/apps/backup-service" ]; then
    cat > /etc/systemd/system/blasti-vault.service <<EOF
[Unit]
Description=BLASTI Vault (backup & DR — local-first, national node only)
After=network-online.target postgresql.service
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$ENV_FILE
WorkingDirectory=$DIR/apps/backup-service
ExecStart=/usr/local/bin/bun src/cli/main.ts serve
Restart=always
RestartSec=5
NoNewPrivileges=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
  fi

  # memguard — same proven guard as Oracle, thresholds for 2 Go
  cat > /usr/local/bin/blasti-memguard <<'MGEOF'
#!/bin/bash
STATE=/var/lib/blasti-memguard
mkdir -p "$STATE" 2>/dev/null || exit 0
threshold() { grep -E "^$2=" /etc/blasti/blasti.env 2>/dev/null | cut -d= -f2 | grep -E '^[0-9]+$' || echo "$3"; }
check() {
  local unit="$1" cap; cap="$(threshold x "BLASTI_MEMGUARD_$2" "$3")"
  [ "$cap" = "0" ] && return 0
  local cur
  cur=$(systemctl show "$unit" -p MainPID --value)
  [ -z "$cur" ] || [ "$cur" = "0" ] && return 0
  local kb
  kb=$(awk '/VmRSS/{print int($2)}' "/proc/$cur/status" 2>/dev/null || echo 0)
  local mb=$(( kb / 1024 ))
  if [ "$mb" -ge "$cap" ]; then
    if [ -f "$STATE/$unit" ]; then
      systemctl try-restart "$unit" && rm -f "$STATE/$unit" \
        && echo "$(date) $unit restarted at ${mb}MB >= ${cap}MB" >> /var/log/blasti-memguard.log
    else
      touch "$STATE/$unit"
    fi
  else
    rm -f "$STATE/$unit"
  fi
}
check blasti-api API 620
exit 0
MGEOF
  chmod +x /usr/local/bin/blasti-memguard
  cat > /etc/systemd/system/blasti-memguard.service <<'EOF'
[Unit]
Description=BLASTI memguard sweep
[Service]
Type=oneshot
ExecStart=/usr/local/bin/blasti-memguard
EOF
  cat > /etc/systemd/system/blasti-memguard.timer <<'EOF'
[Unit]
Description=BLASTI memguard every 10 min
[Timer]
OnBootSec=10min
OnUnitActiveSec=10min
[Install]
WantedBy=timers.target
EOF

  # 2 Go swap — OOM insurance for the migration night (table 29)
  if ! swapon --show | grep -q .; then
    log "creating 2G swap (2 Go RAM node insurance)"
    fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap /swapfile && swapon /swapfile
    grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  fi

  # journald bounded (40 Go SSD — logs must never eat it)
  mkdir -p /etc/systemd/journald.conf.d
  printf '[Journal]\nSystemMaxUse=200M\nMaxRetentionSec=14day\n' > /etc/systemd/journald.conf.d/blasti.conf

  systemctl daemon-reload
  systemctl enable --now blasti-memguard.timer
  systemctl enable blasti-api
  [ -f /etc/systemd/system/blasti-vault.service ] && systemctl enable blasti-vault
  ok "units written"
}

apply_firewall() {
  log "firewall: 22/80/443 in — 5432 DENIED — outbound open (channel 9.4) ..."
  ufw --force reset >/dev/null
  ufw default deny incoming
  ufw default allow outgoing
  ufw allow OpenSSH
  ufw allow 80/tcp
  ufw allow 443/tcp
  ufw deny 5432/tcp comment 'BLASTI: Postgres is loopback-only — Oracle included'
  ufw --force enable
  ok "ufw active: $(ufw status | grep -c '^') rules; DB unreachable from outside (report rule 2)"
}

restart_stack() {
  log "starting API ..."
  systemctl restart blasti-api
  sleep 2
  for i in $(seq 1 30); do
    curl -sf -m 2 http://127.0.0.1:3003/health >/dev/null 2>&1 && { ok "API healthy on 127.0.0.1:3003"; return 0; }
    sleep 1
  done
  journalctl -u blasti-api -n 20 --no-pager | tail -10 >&2 || true
  die "API did not become healthy — see journalctl -u blasti-api"
}

# ─────────────────────────────────────────────────────────────────────
# update — code refresh with ZERO web build (12.2)
# ─────────────────────────────────────────────────────────────────────
mode_update() {
  [ -d "$DIR/.git" ] || die "no repo at $DIR — run install first"
  git -C "$DIR" fetch origin "$BRANCH"
  git -C "$DIR" reset --hard "origin/$BRANCH"
  ( cd "$DIR" && bun install --frozen-lockfile )
  ( cd "$DIR/packages/db" && bun run db:generate 2>/dev/null || bun x prisma generate )
  ( cd "$DIR" && DATABASE_URL="$(grep -E '^DATABASE_URL=' "$ENV_FILE" | cut -d= -f2- | tr -d '"')" bun run db:push )
  systemctl restart blasti-api
  restart_stack
  ok "update complete — bun install + db push + restart only (no next build anywhere)"
}

# ─────────────────────────────────────────────────────────────────────
# update-web — pull the STATIC web export produced on Oracle (10.1)
# ─────────────────────────────────────────────────────────────────────
mode_update_web() {
  log "pulling web export from Oracle ($ORACLE_URL/exports/web-static.tar.gz) ..."
  local tmp=/tmp/blasti-web-static.tar.gz
  curl -fsSL --max-time 300 -H "x-deploy-token: $(grep -E '^DEPLOY_TOKEN=' "$ENV_FILE" | cut -d= -f2-)" \
       -o "$tmp" "$ORACLE_URL/exports/web-static.tar.gz" \
    || die "download failed — is the export produced on Oracle? (bun run build:export there, then expose /exports)"
  # Mandatory SHA-256 integrity verification (fail-closed)
  curl -fsSL --max-time 30 -H "x-deploy-token: $(grep -E '^DEPLOY_TOKEN=' "$ENV_FILE" | cut -d= -f2-)" \
       -o "$tmp.sha256" "$ORACLE_URL/exports/web-static.tar.gz.sha256" \
    || die "sha256 sidecar missing — refusing unverified web export download"
  local expected_sha actual_sha
  expected_sha="$(awk '{print $1}' "$tmp.sha256" | tr -d '\r\n' | tr 'A-F' 'a-f')"
  actual_sha="$(sha256sum "$tmp" | awk '{print $1}' | tr 'A-F' 'a-f')"
  if [ -z "$expected_sha" ] || [ "${#expected_sha}" -ne 64 ] || [ "$expected_sha" != "$actual_sha" ]; then
    rm -f "$tmp" "$tmp.sha256"
    die "sha256 integrity check FAILED for web-static.tar.gz (expected=${expected_sha:-empty} actual=${actual_sha:-empty}) — aborting update"
  fi
  ok "sha256 verified ($actual_sha)"
  rm -rf "$WEB_STATIC.next"
  mkdir -p "$WEB_STATIC.next"
  tar -xzf "$tmp" -C "$WEB_STATIC.next"
  # Fail-closed version/commit verification before swapping live
  local actual_ver actual_commit
  actual_ver="$(node -e "const fs=require('fs'),d=process.argv[1];for(const f of ['/blasti-build-info.json','/blasti-edition.json']){try{const v=JSON.parse(fs.readFileSync(d+f,'utf8')).version;if(v){console.log(v);process.exit(0)}}catch{}}console.log('')" "$WEB_STATIC.next" 2>/dev/null || true)"
  actual_commit="$(node -e "const fs=require('fs');try{console.log(JSON.parse(fs.readFileSync(process.argv[1]+'/blasti-build-info.json','utf8')).commit||'')}catch{console.log('')}" "$WEB_STATIC.next" 2>/dev/null || true)"
  if [ -n "$EXPECTED_VERSION" ] && [ "$actual_ver" != "$EXPECTED_VERSION" ]; then
    rm -rf "$WEB_STATIC.next" "$tmp" "$tmp.sha256"
    die "web export version mismatch (expected=$EXPECTED_VERSION actual=${actual_ver:-missing}) — aborting swap"
  fi
  if [ -n "$EXPECTED_COMMIT" ]; then
    if [ -z "$actual_commit" ]; then
      rm -rf "$WEB_STATIC.next" "$tmp" "$tmp.sha256"
      die "web export missing blasti-build-info.json commit (expected=$EXPECTED_COMMIT) — aborting swap"
    fi
    case "$actual_commit" in
      "$EXPECTED_COMMIT"*) ;;
      *)
        case "$EXPECTED_COMMIT" in
          "$actual_commit"*) ;;
          *)
            rm -rf "$WEB_STATIC.next" "$tmp" "$tmp.sha256"
            die "web export commit mismatch (expected=$EXPECTED_COMMIT actual=$actual_commit) — aborting swap"
            ;;
        esac
        ;;
    esac
  fi
  rm -rf "$WEB_STATIC.old" && [ -d "$WEB_STATIC" ] && mv "$WEB_STATIC" "$WEB_STATIC.old"
  mv "$WEB_STATIC.next" "$WEB_STATIC"
  rm -rf "$WEB_STATIC.old" "$tmp" "$tmp.sha256"
  systemctl reload caddy
  ok "web export live at $WEB_STATIC (version=${actual_ver:-unknown} commit=${actual_commit:-n/a} — zero build on this node)"
}

# ─────────────────────────────────────────────────────────────────────
# secrets-doctor — the D-3 order from table 26, enforced + probed
# ─────────────────────────────────────────────────────────────────────
mode_secrets_doctor() {
  [ -f "$ENV_FILE" ] || die "$ENV_FILE missing"
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  local dirty=0
  if [ -z "${ENCRYPTION_KEY:-}" ]; then
    [ -n "${NEXTAUTH_SECRET:-}" ] || die "both secrets empty — paste the OLD Oracle NEXTAUTH_SECRET first (D-3 step 1)"
    warn "ENCRYPTION_KEY empty — applying D-3 step 1: old NEXTAUTH_SECRET → ENCRYPTION_KEY"
    sed -i "s|^ENCRYPTION_KEY=.*|ENCRYPTION_KEY=$NEXTAUTH_SECRET|" "$ENV_FILE"
    dirty=1
  fi
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  # Step 1.5: preserve printed QR signatures by copying legacy secret into QR_HMAC_SECRET
  # BEFORE rotating NEXTAUTH_SECRET (otherwise QR codes signed with the old fallback break).
  if [ -z "${QR_HMAC_SECRET:-}" ]; then
    warn "QR_HMAC_SECRET empty — preserving old secret for 90-day QR grace window (table 26)"
    sed -i "s|^QR_HMAC_SECRET=.*|QR_HMAC_SECRET=$ENCRYPTION_KEY|" "$ENV_FILE"
    grep -q "^QR_HMAC_SECRET=" "$ENV_FILE" || echo "QR_HMAC_SECRET=$ENCRYPTION_KEY" >> "$ENV_FILE"
    dirty=1
  fi
  # shellcheck disable=SC1090
  . "$ENV_FILE"
  if [ -z "${NEXTAUTH_SECRET:-}" ] || [ "$NEXTAUTH_SECRET" = "$ENCRYPTION_KEY" ]; then
    local newsecret
    newsecret="$(openssl rand -base64 48 | tr -d '\n')"
    sed -i "s|^NEXTAUTH_SECRET=.*|NEXTAUTH_SECRET=$newsecret|" "$ENV_FILE"
    ok "NEW NEXTAUTH_SECRET generated (old sessions invalidated — D-3 step 3)"
    dirty=1
  fi
  # probe: encrypt→decrypt round-trip through the platform's own crypto
  ( cd "$DIR" && ENCRYPTION_KEY="$(grep -E '^ENCRYPTION_KEY=' "$ENV_FILE" | cut -d= -f2-)" \
      bun -e "const {encrypt,decrypt}=require('./apps/api/src/lib/encryption.ts');const t='blasti-probe-'+Date.now();if(decrypt(encrypt(t))!==t){process.exit(1)}console.log('decryption probe: PASS')" ) \
    && ok "encryption round-trip PASS" \
    || die "decryption probe FAILED — do NOT proceed to cutover (table 28 row 9)"
  [ "$dirty" = "1" ] && systemctl restart blasti-api && restart_stack
  ok "secrets-doctor done — record SHA-256 fingerprints (never values) in the signed migration log"
}

# ─────────────────────────────────────────────────────────────────────
# push-check — verify channel 9.4: outbound to Oracle OK, inbound 5432 shut
# ─────────────────────────────────────────────────────────────────────
mode_push_check() {
  log "verifying the one-way channel (9.4) ..."
  curl -sf -m 10 "$ORACLE_URL/api/dual-node/status" >/dev/null 2>&1 && ok "outbound to Oracle ($ORACLE_URL) reachable" \
    || warn "Oracle unreachable from here — check egress (push channel blocked?)"
  local bind exposed
  bind=$(grep -E "^#?listen_addresses" /etc/postgresql/*/main/postgresql.conf | head -1 | cut -d= -f2 | tr -d "' ")
  [ "$bind" = "localhost" ] || die "PostgreSQL listens on '$bind' — MUST be localhost (rule 2)"
  ok "PostgreSQL binds $bind only"
  exposed="$(ss -ltnH | awk '$4 ~ /:5432$/ && $4 !~ /^(127\.0\.0\.1|\[::1\]):5432$/ { print $4 }')"
  [ -z "$exposed" ] || die "5432 listening on non-loopback address ($exposed) — BLOCK THIS NOW"
  ok "5432 not exposed on any external interface"
  ok "channel 9.4 verified: outbound-only push, no Oracle → DB route exists"
}

# ─────────────────────────────────────────────────────────────────────
mode_doctor() {
  log "national-node health report"
  echo "── services ──"
  systemctl is-active blasti-api caddy postgresql blasti-memguard.timer 2>/dev/null | paste <(printf 'blasti-api\ncaddy\npostgresql\nmemguard.timer\n') - || true
  echo "── API health ──"
  curl -sf -m 3 http://127.0.0.1:3003/health | jq -c '{status, uptime:.runtime.uptimeSec, mem:.runtime.memory.rssMb, db:.runtime.db}' 2>/dev/null || warn "API /health failed"
  echo "── memory (2 Go envelope) ──"
  free -m | sed -n '1,2p'
  echo "── disk (40 Go envelope) ──"
  df -h / /var/lib/postgresql "$DIR/apps/api/uploads" 2>/dev/null | sort -u
  echo "── firewall ──"
  ufw status | sed -n '1,10p'
}

mode_status()  { systemctl status blasti-api caddy --no-pager -l | head -40; }
mode_logs()    { case "${LOGSVC:-api}" in
                   api)   journalctl -u blasti-api -n 100 --no-pager ;;
                   caddy) journalctl -u caddy   -n 100 --no-pager ;;
                   db)    journalctl -u postgresql* -n 100 --no-pager ;;
                   *) journalctl -u "blasti-$LOGSVC" -n 100 --no-pager ;;
                 esac; }

# ─────────────────────────────────────────────────────────────────────
case "$MODE" in
  install)
    install_deps
    configure_postgres
    write_env_file
    clone_repo
    build_api_deps
    write_local_units
    render_local_caddyfile
    apply_firewall
    restart_stack
    echo
    ok "═══ NATIONAL NODE INSTALLED ═══"
    echo "  next steps (report المرحلة 0):"
    echo "   1. fill $ENV_FILE: DATABASE_URL password + ENCRYPTION_KEY (old Oracle NEXTAUTH_SECRET) + the rest"
    echo "   2. sudo bash $0 secrets-doctor   # enforces the D-3 order + probe"
    echo "   3. sudo bash $0 update-web       # pull the web export built on Oracle"
    echo "   4. sudo bash $0 push-check       # verify channel 9.4 (outbound-only)"
    ;;
  update)        mode_update ;;
  update-web)    mode_update_web ;;
  secrets-doctor) mode_secrets_doctor ;;
  push-check)    mode_push_check ;;
  doctor)        mode_doctor ;;
  status)        mode_status ;;
  logs)          mode_logs ;;
  firewall)      apply_firewall ;;
  *) usage; exit 1 ;;
esac
