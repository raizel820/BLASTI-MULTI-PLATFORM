#!/usr/bin/env bash
# ====================================================================
# BLASTI — Oracle Cloud VPS one-command deploy (Ubuntu image)
# ====================================================================
# For: Oracle Cloud (OCI) instances — Ampere A1 (ARM, e.g. 2 OCPU /
#      12 GB RAM) or any Intel/AMD shape — running an UBUNTU 22.04 /
#      24.04 image. A fresh instance needs NOTHING pre-installed.
#
# ARCHITECTURE (the proven single-VPS pipeline):
#
#     Internet ──▶ Caddy  :80/:443   (native apt package, auto-HTTPS)
#                    │
#                    ├─ /api/*       ──▶ 127.0.0.1:3003  blasti-api (systemd, Bun)
#                    ├─ /socket.io/* ──▶ 127.0.0.1:3003  blasti-api (systemd, Bun)
#                    └─ everything   ──▶ 127.0.0.1:3000  blasti-web (systemd, Node)
#
#     Docker runs EXACTLY ONE container:
#         blasti-db  →  PostgreSQL 16   (published on 127.0.0.1:5432 ONLY)
#
#     Code comes from GITHUB (this repo) — the VPS clones it itself.
#
# ORACLE-SPECIFIC (the ONE deploy script — no legacy pipeline):
#   • Oracle Ubuntu images ship REJECT-all iptables rules that block
#     80/443 even with ufw "inactive" — this script inserts ACCEPT
#     rules at the top of INPUT and persists them across reboots.
#   • The public IP is 1:1-NAT'd — the OS only sees a private IP, so
#     the script reads the real public IP from the OCI metadata
#     service (or take --ip <PUBLIC_IP>).
#   • ARM64 (aarch64) is fully supported: Docker, Bun, Node 22,
#     Caddy and postgres:16-alpine all ship arm64 builds.
#   • ⚠ The OCI *Security List* (cloud-level firewall) can ONLY be
#     opened in the Oracle web console — see the warning this script
#     prints. Until it is done the site stays unreachable from the
#     internet, no matter what the server-side firewall says.
#
# USAGE — ON the VPS, as root (Oracle's default user is "ubuntu"):
#   ssh ubuntu@YOUR_ORACLE_IP
#   curl -fsSL https://raw.githubusercontent.com/raizel820/BLASTI-MULTI-PLATFORM/master/scripts/deploy-oracle-vps.sh -o deploy-oracle-vps.sh
#   sudo bash deploy-oracle-vps.sh                       # HTTP on the raw IP
#   sudo bash deploy-oracle-vps.sh --domain blastidz.online    # + automatic HTTPS
#
# MODES
#   install  (default)  First-time install on a fresh instance.
#   update              Pull latest code + rebuild + restart (alias: server-update).
#   doctor              Full health report (alias: server-doctor).
#   watch-enable        Arm the GitHub auto-updater (alias: server-watch-install).
#   watch-disable       Disarm it (alias: server-watch-disable).
#   watch-status        Timer + pending commit + last deploys (server-watch-status).
#   status              Quick services overview.
#   logs [svc] [-f]     Show service logs (api | web | db | caddy).
#   firewall            Re-apply the Oracle iptables fix + show the
#                       Security-List instructions.
#
# OPTIONS (install)
#   --domain D   domain for automatic HTTPS (A-record must point here).
#                www.D is aliased automatically: Caddy obtains its own
#                certificate for www.D and 308-redirects every request
#                (pages, /api, /socket.io) to the canonical https://D —
#                add an A-record for www.D too, pointing at the same IP.
#   --https-only serve ONLY https://D — close the legacy raw-IP cleartext door
#                (update mode forwards it; install mode bakes a domain-only site)
#   --ip IP      public IP override (default: OCI metadata → ifconfig.me)
#   --repo URL   git repo (default: the BLASTI GitHub repo)
#   --branch B   branch to track (default: master)
#   --dir PATH   install location (default: /opt/blasti)
#   --token T    GitHub token (private repos only)
# ====================================================================
set -euo pipefail

REPO_DEFAULT="https://github.com/raizel820/BLASTI-MULTI-PLATFORM.git"
BRANCH_DEFAULT="master"
DIR_DEFAULT="/opt/blasti"
ENV_FILE="/etc/blasti/blasti.env"

log()  { printf '\033[1;34m[deploy]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[  ok  ]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[ warn ]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[FAIL  ]\033[0m %s\n' "$*" >&2; exit 1; }

usage() { sed -n '2,65p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

require_root() {
  [ "$(id -u)" -eq 0 ] || die "must run as root — Oracle's default user is 'ubuntu':
  ssh ubuntu@YOUR_ORACLE_IP
  sudo bash $0 $1"
}

# --------------------------------------------------------------------
# Oracle public IP: the OS only knows its PRIVATE address (the public
# one is 1:1-NAT'd by Oracle). Detection order:
#   --ip flag  →  OCI metadata service  →  ifconfig.me  →  hostname -I
# --------------------------------------------------------------------
detect_public_ip() {
  local ip=""
  # 1) OCI instance metadata — authoritative on Oracle Cloud
  ip="$(curl -fsS -m 4 -H 'Authorization: Bearer Oracle' \
        http://169.254.169.254/opc/v2/instance/ 2>/dev/null \
        | grep -o '"publicIp"[[:space:]]*:[[:space:]]*"[0-9.]*"' | head -n1 \
        | grep -o '[0-9.]\+"' | tr -d '"' || true)"
  # 2) external echo service
  case "$ip" in ''|null) ip="$(curl -4 -fsS -m 6 https://ifconfig.me 2>/dev/null || true)" ;; esac
  # 3) last resort — often the PRIVATE ip on Oracle, so warn loudly
  if [ -z "$ip" ]; then
    ip="$(hostname -I 2>/dev/null | awk '{print $1}')"
    case "$ip" in
      10.*|172.1[6-9].*|172.2[0-9].*|172.3[01].*|192.168.*)
        warn "detected PRIVATE ip '$ip' — Oracle NATs the public ip; pass --ip <PUBLIC_IP>" ;;
    esac
  fi
  printf '%s' "$ip"
}

# --------------------------------------------------------------------
# THE Oracle gotcha: Ubuntu images on OCI boot with iptables rules that
# REJECT everything except ssh (22) — even though `ufw status` says
# inactive. Insert ACCEPT rules for 80/443 at the TOP of INPUT (they
# are then evaluated before Oracle's catch-all REJECT) and persist the
# ruleset so it survives reboots. ufw is deliberately NOT used here —
# stacking it on Oracle's pre-loaded rules only creates confusion.
# --------------------------------------------------------------------
fix_oracle_firewall() {
  log "Oracle host firewall: opening 80/443 in iptables (Oracle ships REJECT-all rules)..."
  if ! iptables -C INPUT -p tcp --dport 80 -j ACCEPT 2>/dev/null; then
    iptables -I INPUT 1 -p tcp --dport 80 -j ACCEPT
  fi
  if ! iptables -C INPUT -p tcp --dport 443 -j ACCEPT 2>/dev/null; then
    iptables -I INPUT 1 -p tcp --dport 443 -j ACCEPT
  fi
  # same for IPv6 (Oracle blocks that stack too)
  if command -v ip6tables >/dev/null 2>&1; then
    ip6tables -C INPUT -p tcp --dport 80  -j ACCEPT 2>/dev/null || ip6tables -I INPUT 1 -p tcp --dport 80  -j ACCEPT
    ip6tables -C INPUT -p tcp --dport 443 -j ACCEPT 2>/dev/null || ip6tables -I INPUT 1 -p tcp --dport 443 -j ACCEPT
  fi
  # persist across reboots (Oracle images normally have iptables-persistent)
  if command -v netfilter-persistent >/dev/null 2>&1; then
    netfilter-persistent save >/dev/null 2>&1 || true
  else
    DEBIAN_FRONTEND=noninteractive apt-get install -y -qq iptables-persistent >/dev/null 2>&1 || true
    if command -v netfilter-persistent >/dev/null 2>&1; then
      netfilter-persistent save >/dev/null 2>&1 || true
    elif [ -d /etc/iptables ]; then
      iptables-save > /etc/iptables/rules.v4 2>/dev/null || true
      ip6tables-save > /etc/iptables/rules.v6 2>/dev/null || true
    fi
  fi
  ok "host firewall: 22 (ssh) + 80 + 443 accepted, rules persisted"
}

# --------------------------------------------------------------------
# The cloud-level firewall — the ONLY thing this script cannot do for
# you. Printed at install start (so you can click along while the
# build runs) and again in the final summary.
# --------------------------------------------------------------------
security_list_notice() {
  cat <<'EOF'

  ┌──────────────────────────────────────────────────────────────┐
  │  ⚠  ORACLE CLOUD SECURITY LIST — YOU must open 80/443  ⚠     │
  │                                                              │
  │  Oracle blocks every port except 22 at the CLOUD level by    │
  │  default. The server-side firewall is already handled by     │
  │  this script, but the Security List lives in the Oracle web  │
  │  console only:                                               │
  │                                                              │
  │   1. https://cloud.oracle.com → Networking → Virtual Cloud   │
  │      Networks → your VCN → Subnets → your subnet → its       │
  │      Security List                                           │
  │   2. "Add Ingress Rules":                                    │
  │        Source CIDR 0.0.0.0/0 · IP Protocol TCP · Port 80     │
  │        Source CIDR 0.0.0.0/0 · IP Protocol TCP · Port 443    │
  │   3. Save — the site is reachable within seconds (no         │
  │      server restart needed).                                 │
  │                                                              │
  │  Until this is done, the site will NOT load in your browser, │
  │  even while every service on the server is healthy.          │
  └──────────────────────────────────────────────────────────────┘
EOF
}

# --------------------------------------------------------------------
# ON-VPS helpers
# --------------------------------------------------------------------
env_get_last() { # env_get_last <file> <KEY> -> value of the LAST KEY= line
  grep "^${2}=" "$1" 2>/dev/null | tail -1 | cut -d= -f2- || true
}

env_dedupe() { # env_dedupe <file> — collapse duplicate KEY= lines (LAST wins)
  # 0.6.146 production incident (2026-12-03): a duplicated KEY= line made
  # `grep KEY=` return two values joined by a newline; the multiline value
  # aborted the Caddy render mid-update with "unterminated `s' command" and
  # left the update half-applied. Later occurrences win (same semantics as
  # env_get_last), non-key lines (comments/blank) keep their order.
  local file="$1" tmp
  [ -f "$file" ] || return 0
  tmp="$(mktemp)"
  if tac "$file" | awk -F= '
      /^[A-Za-z_][A-Za-z0-9_]*=/ { key=$1; if (seen[key]++) next }
      { print }
    ' | tac > "$tmp"; then
    mv "$tmp" "$file"   # mktemp file is 0600 — the env file keeps its perms
  else
    rm -f "$tmp"
    die "env_dedupe: could not rewrite $file"
  fi
}

env_set() { # env_set <file> <KEY> <value> — leaves exactly ONE KEY= line
  local file="$1" key="$2" value="$3" tmp
  if [ -f "$file" ] && grep -q "^${key}=" "$file" 2>/dev/null; then
    tmp="$(mktemp)"
    if KEY="$key" NEWVAL="$value" awk '
        $0 ~ "^" ENVIRON["KEY"] "=" {
          if (!done) { print ENVIRON["KEY"] "=" ENVIRON["NEWVAL"]; done = 1 }
          next
        }
        { print }
        END { if (!done) print ENVIRON["KEY"] "=" ENVIRON["NEWVAL"] }
      ' "$file" > "$tmp"; then
      mv "$tmp" "$file"   # mktemp file is 0600 — the env file keeps its perms
    else
      rm -f "$tmp"
      die "env_set: could not rewrite $file"
    fi
  else
    printf '%s=%s\n' "$key" "$value" >> "$file"
  fi
}

# Extract the first DNS hostname from a SITE string:
#   "https://d.tld,http://1.2.3.4" -> "d.tld" ; ":80" or a raw IP -> empty.
# Drives the www alias: raw-IP/:80 installs have no hostname to alias.
derive_domain_from_site() { # derive_domain_from_site <site-string>
  local first="${1%%,*}" host
  case "$first" in
    https://* | http://*) host="${first#*://}" ;;
    *) return 0 ;;
  esac
  host="${host%%/*}"
  case "$host" in
    *[[:alpha:]]*) printf '%s' "$host" ;;   # DNS names contain letters, IPs don't
  esac
}

# 0.6.146 — recover a usable public site address when SITE_ADDRESS is missing.
# The watcher-driven server-update used to fall back to ":80" in that case and
# silently re-render the gateway HTTP-only, killing production HTTPS
# (blastidz.online outage 2026-12-03: the env file literally held
# SITE_ADDRESS=:80). Sources, first hit wins:
#   1. https://DNS entries in CORS_ORIGIN / ALLOWED_ORIGINS
#   2. a domain site block in the live Caddyfile or one of its backups
# Prints "https://DOMAIN[,http://PUB_IP]" (install's dual-door default) or "".
# ALWAYS returns 0 — the caller decides to fail loudly when the value is empty.
recover_site_address() { # recover_site_address <env-file>
  local env_file="$1" key origins candidate host found="" cf pub_ip
  for key in CORS_ORIGIN ALLOWED_ORIGINS; do
    origins="$(env_get_last "$env_file" "$key")"
    origins="${origins//,/ }"
    for candidate in $origins; do
      case "$candidate" in
        https://*)
          host="${candidate#https://}"; host="${host%%/*}"
          case "$host" in
            *[[:alpha:]]*) if [ -z "$found" ]; then found="https://$host"; fi ;;
          esac
        ;;
      esac
      if [ -n "$found" ]; then break; fi
    done
    if [ -n "$found" ]; then break; fi
  done
  if [ -z "$found" ]; then
    for cf in /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-*; do
      [ -f "$cf" ] || continue
      host="$(grep -oE '^[[:space:]]*(https://[A-Za-z0-9.-]+|[A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z]{2,}).*\{' "$cf" 2>/dev/null | head -1 | tr -d ' {' || true)"
      case "$host" in
        https://*) found="$host" ;;
        www.*)
          host="${host#www.}"
          if [ -n "$host" ]; then found="https://$host"; fi
        ;;
        *.*[[:alpha:]]) found="https://$host" ;;
      esac
      if [ -n "$found" ]; then break; fi
    done
  fi
  if [ -z "$found" ]; then return 0; fi
  pub_ip="$(detect_public_ip 2>/dev/null || true)"
  case "$pub_ip" in
    '' | 10.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].* | 192.168.*) : ;; # unknown/private — domain only
    *) found="$found,http://$pub_ip" ;;   # keep the legacy cleartext IP door
  esac
  printf '%s' "$found"
}

origin_list_add() { # origin_list_add <csv-list> <entry> -> list with <entry> appended once
  local list="$1" entry="$2"
  [ -n "$entry" ] || { printf '%s' "$list"; return 0; }
  case ",$list," in *",$entry,"*) printf '%s' "$list" ;; *)
    [ -n "$list" ] && printf '%s,%s' "$list" "$entry" || printf '%s' "$entry"
  ;; esac
}

# DNS A-record sanity check (best effort) — shared by apex + www checks
dns_check() { # dns_check <host> <server-ip> <what-depends-on-it>
  local host="$1" ip="$2" what="$3" resolved
  resolved="$(getent hosts "$host" 2>/dev/null | awk '{print $1; exit}' || true)"
  if [ -z "$resolved" ]; then
    warn "DNS: $host does not resolve yet — add an A record -> $ip"
    warn "     ($what retries in the background; it activates once DNS points here)"
    return 1
  elif [ "$resolved" != "$ip" ]; then
    warn "DNS: $host resolves to $resolved but this server is $ip — $what cannot work until it points here"
    return 1
  fi
  ok "DNS check passed: $host -> $ip"
}

resolve_next_bin() { # prints the Next.js CLI path inside bun's layout
  local root="$1" p
  for p in "$root/apps/web/node_modules/next/dist/bin/next" "$root/node_modules/next/dist/bin/next"; do
    [ -f "$p" ] && { printf '%s' "$p"; return 0; }
  done
  for p in "$root/apps/web/node_modules/.bin/next" "$root/node_modules/.bin/next"; do
    [ -e "$p" ] && { printf '%s' "$p"; return 0; }
  done
  return 1
}

run_next() { # run_next <bin> <args...>
  local bin="$1"; shift
  case "$bin" in
    */dist/bin/next) node "$bin" "$@" ;;
    *)               "$bin" "$@" ;;
  esac
}

build_web() { # empty NEXT_PUBLIC_API_URL = same-origin calls through Caddy
  # 0.6.144 — OUT-OF-PLACE BUILD (fixes "web stuck at loading forever").
  # The old flow ran `next build` IN PLACE while the still-running blasti-web
  # served from the very same `.next` directory:
  #   • during every deploy, entering users got mixed 200/500 chunk responses;
  #   • when the build died partway (OOM on the small box), the script exited
  #     BEFORE the restart and the old server kept serving a corrupted chunk
  #     set → permanent 500s → the SSR "جاري التحميل…" spinner forever.
  # Now the build goes into a SEPARATE distDir (.next-next), the live `.next`
  # stays untouched, and swap_smoke_web() does the atomic swap + health gate.
  local root="$1" next_bin
  next_bin="$(resolve_next_bin "$root")" || die "Next.js CLI not found under $root (did bun install run?)"
  rm -rf "$root/apps/web/.next-next" "$root/apps/web/.next-next.tmp"
  log "Building the web app out-of-place (next build on Node — a few minutes on 2 OCPU)..."
  local attempt
  for attempt in 1 2; do
    if ( cd "$root/apps/web" \
        && NEXT_PUBLIC_API_URL="" NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 \
           NEXT_DIST_DIR=".next-next.tmp" \
           run_next "$next_bin" build ); then
      # next build may append/replace inside the distDir; move it to the
      # canonical staging name before the swap.
      [ -d "$root/apps/web/.next-next.tmp" ] || die "next build finished but .next-next.tmp is missing"
      mv "$root/apps/web/.next-next.tmp" "$root/apps/web/.next-next"
      # Sanity gate BEFORE touching the live server: the staged build must
      # contain the pieces `next start` needs (server chunks + static assets).
      [ -f "$root/apps/web/.next-next/BUILD_ID" ] || die "staged build is missing BUILD_ID — build did not complete"
      ok "web app built (staged in .next-next)"
      return 0
    fi
    if [ "$attempt" -eq 1 ]; then
      warn "next build failed — likely a transient OOM on the small instance. Cleaning and retrying once in 15s..."
      rm -rf "$root/apps/web/.next-next.tmp" "$root/apps/web/.next/cache/webpack" "$root/apps/web/.next/cache/turbopack" 2>/dev/null || true
      sleep 15
    fi
  done
  die "next build failed twice — live site left UNTOUCHED (old .next still serving)"
}

swap_smoke_web() { # atomic .next swap + restart + WEB smoke check + rollback
  # Called AFTER the api/web/caddy restart block. Verifies the web app is
  # actually USABLE (HTML 200 + its chunk URLs 200) — the old wait_healthy
  # only ever checked the API, so a broken web build shipped as "success"
  # and users hung on the loading spinner with no way to notice server-side.
  local root="$1"
  local web_dir="$root/apps/web" html chunks i c ok_all
  log "Smoke-checking the web app (HTML + chunk URLs on 127.0.0.1:3000)..."
  ok_all=1
  for i in 1 2 3 4 5 6; do
    html="$(curl -fsS --max-time 6 http://127.0.0.1:3000/ 2>/dev/null || true)"
    if [ -n "$html" ]; then break; fi
    sleep 5
  done
  if [ -z "$html" ]; then
    warn "web smoke check: / did not answer — rolling back"
    ok_all=0
  else
    # Collect up to 6 distinct chunk URLs the served HTML actually references.
    chunks="$(printf '%s\n' "$html" | grep -o '/_next/static/chunks/[A-Za-z0-9._%~-]*\.js' | sort -u | head -6 || true)"
    if [ -z "$chunks" ]; then
      warn "web smoke check: HTML served but no chunk references found — rolling back"
      ok_all=0
    else
      for c in $chunks; do
        if ! curl -fsS -o /dev/null --max-time 6 "http://127.0.0.1:3000$c" 2>/dev/null; then
          warn "web smoke check: chunk $c failed — rolling back"
          ok_all=0
          break
        fi
      done
    fi
  fi
  if [ "$ok_all" -eq 1 ]; then
    ok "web smoke check passed — new build is serving"
    rm -rf "$web_dir/.next.prev"
    return 0
  fi
  # ROLLBACK: bring the previous build back and restart web again.
  if [ -d "$web_dir/.next.prev" ]; then
    warn "rolling back the web app to the previous build..."
    rm -rf "$web_dir/.next.rollback-bad"
    mv "$web_dir/.next" "$web_dir/.next.rollback-bad"
    mv "$web_dir/.next.prev" "$web_dir/.next"
    systemctl restart blasti-web.service
    sleep 6
    if curl -fsS -o /dev/null --max-time 8 http://127.0.0.1:3000/ 2>/dev/null; then
      warn "rollback complete — the previous build is serving again (deploy marked FAILED)"
    else
      warn "rollback restart did not answer yet — inspect 'journalctl -u blasti-web'"
    fi
    rm -rf "$web_dir/.next.rollback-bad"
  else
    warn "no .next.prev backup available — cannot roll back; inspect 'journalctl -u blasti-web'"
  fi
  return 1
}

dedupe_pre_unique_constraints() { # 0.7.22 — keep db push green on legacy duplicate rows
  # The ETA audit added @@unique([agencyId,serviceId,staffId], nullsNotDistinct)
  # to ServiceDurationStats. Servers upgraded from <=0.7.08 carry duplicates
  # from the old findFirst->create race (the E12 bug), and the deploy dies twice
  # without this step:
  #   1) prisma db push refuses non-interactive runs whenever it predicts data
  #      loss ("A unique constraint ... If there are existing duplicate values,
  #      this will fail." — the exact blasti-watcher failure of 2026-12-23), and
  #   2) even with --accept-data-loss, PostgreSQL itself rejects
  #      CREATE UNIQUE INDEX while duplicate rows remain.
  # migrate_db therefore dedupes BEFORE the push, keeping the NEWEST row per
  # (agencyId, serviceId, staffId-with-nulls-merged). Idempotent — safe on every
  # update, and a no-op once the unique index keeps the table clean.
  local pg_user="${POSTGRES_USER:-postgres}" pg_db="${POSTGRES_DB:-blasti}" have deleted
  have="$(docker exec blasti-db psql -U "$pg_user" -d "$pg_db" -Atc \
    "SELECT to_regclass('public.\"ServiceDurationStats\"') IS NOT NULL" 2>/dev/null || echo f)"
  [ "$have" = "t" ] || return 0 # fresh install (no table yet) or DB container down — let db push speak
  deleted="$(docker exec blasti-db psql -U "$pg_user" -d "$pg_db" -Atc \
    "WITH ranked AS (
       SELECT id, row_number() OVER (
         PARTITION BY \"agencyId\", \"serviceId\", COALESCE(\"staffId\", '')
         ORDER BY \"updatedAt\" DESC, id DESC) AS rn
       FROM \"ServiceDurationStats\")
     DELETE FROM \"ServiceDurationStats\" WHERE id IN (SELECT id FROM ranked WHERE rn > 1)
     RETURNING id" 2>/dev/null | grep -c . || true)"
  if [ "${deleted:-0}" -gt 0 ]; then
    log "deduped $deleted legacy ServiceDurationStats row(s) — the unique index can now be created"
  fi
}

migrate_db() { # prisma generate + db push + seed-if-empty (seed skips when users exist)
  local root="$1"
  log "Applying database schema (prisma generate + db push + seed-if-empty)..."
  set -a; . "$ENV_FILE"; set +a
  # 0.7.22 — dedupe BEFORE the push (see dedupe_pre_unique_constraints) so the
  # new ServiceDurationStats unique index cannot abort the deploy. db push gets
  # --accept-data-loss: a non-interactive deploy must never hang or die on the
  # "might be data loss" prompt — real destructive pushes are still gated by
  # this repo's schema being authoritative + the dedupe above keeping data.
  dedupe_pre_unique_constraints
  ( cd "$root/packages/db" \
      && bun run db:generate \
      && bun scripts/db-cli.mjs prisma db push --accept-data-loss \
      && bun run db:seed-if-empty )
  # 0.7.22 — E12 finish: upgrade the just-pushed plain unique index to NULLS
  # NOT DISTINCT with raw SQL (Prisma 6.19.3's DSL cannot express the flag).
  # Idempotent + drift-free: a following db push sees the same unique index
  # and stays "already in sync" (proven in scripts/deploy-dedupe-regression.mjs).
  upgrade_service_duration_index
  ok "database ready"
}

upgrade_service_duration_index() { # plain unique → NULLS NOT DISTINCT (E12 service tier)
  # The recorder's service-level rows (staffId NULL) only become race-free when
  # the unique index treats NULLs as NOT DISTINCT (PostgreSQL 15+; the prod
  # container is postgres:16). Prisma's DSL has no argument for it in 6.19.3 —
  # verified against the installed CLI — so the deploy does what the dead
  # migrations/20260101000000_eta_e12_sds_unique file intended, AFTER the push.
  local pg_user="${POSTGRES_USER:-postgres}" pg_db="${POSTGRES_DB:-blasti}" pgver distinct_state
  [ "$(docker exec blasti-db psql -U "$pg_user" -d "$pg_db" -Atc \
      "SELECT to_regclass('public.\"ServiceDurationStats\"') IS NOT NULL" 2>/dev/null)" = "t" ] || return 0
  pgver="$(docker exec blasti-db psql -U "$pg_user" -d "$pg_db" -Atc "SHOW server_version_num" 2>/dev/null || echo 0)"
  case "$pgver" in '' | *[!0-9]*) pgver=0 ;; esac
  if [ "$pgver" -lt 150000 ]; then
    log "PostgreSQL $pgver < 15 — ServiceDurationStats keeps a NULLS DISTINCT unique index (service-tier dedupe rides the serialized path)"
    return 0
  fi
  distinct_state="$(docker exec blasti-db psql -U "$pg_user" -d "$pg_db" -Atc \
    "SELECT i.indnullsnotdistinct FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
     WHERE c.relname = 'ServiceDurationStats_agencyId_serviceId_staffId_key' AND i.indisunique" 2>/dev/null || true)"
  if [ "$distinct_state" = "t" ]; then
    return 0 # already upgraded on a previous deploy — nothing to do
  fi
  if [ "$distinct_state" != "f" ]; then
    return 0 # index missing entirely — schema drift; let the NEXT db push create it
  fi
  docker exec blasti-db psql -U "$pg_user" -d "$pg_db" -q -c \
    'DROP INDEX "ServiceDurationStats_agencyId_serviceId_staffId_key"' >/dev/null 2>&1 || true
  if docker exec blasti-db psql -U "$pg_user" -d "$pg_db" -v ON_ERROR_STOP=1 -q -c \
    'CREATE UNIQUE INDEX "ServiceDurationStats_agencyId_serviceId_staffId_key"
       ON "ServiceDurationStats" ("agencyId", "serviceId", "staffId")
       NULLS NOT DISTINCT' >/dev/null 2>&1; then
    ok "ServiceDurationStats unique index is NULLS NOT DISTINCT — E12 service-tier race closed"
  else
    warn "could not upgrade ServiceDurationStats to NULLS NOT DISTINCT — plain unique kept, deploy continues"
  fi
  return 0
}

render_caddyfile() { # repo template → /etc/caddy/Caddyfile with localhost upstreams
  local root="$1" site="$2" domain site_render pub_ip ip_esc
  [ -f "$root/ops/Caddyfile" ] || die "ops/Caddyfile missing in $root"
  mkdir -p /etc/caddy
  # 0.6.146 — guard the exact production failure of 2026-12-03: a multiline
  # site value (from duplicate KEY= env lines) aborted the sed below with
  # "unterminated `s' command" mid-update.
  case "$site" in
    *$'\n'*) die "site address spans multiple lines — duplicate SITE_ADDRESS= lines in $ENV_FILE? keep exactly one" ;;
  esac
  # Caddyfile site-address lists need a SPACE after each comma
  # ("https://d, http://ip") — a bare comma reads as one invalid address.
  site_render="${site//,/, }"
  # 0.6.146 — validate FIRST, swap SECOND: render to a temp file, validate it,
  # back up the live config, then atomically move it in. A broken render must
  # never leave /etc/caddy/Caddyfile without a working gateway config (the old
  # flow wrote the live file directly and only validated afterwards).
  local tmp_cf="/etc/caddy/Caddyfile.render"
  sed -e "s|{\$SITE_ADDRESS}|${site_render}|g" \
      -e 's|reverse_proxy api:3003|reverse_proxy 127.0.0.1:3003|g' \
      -e 's|reverse_proxy web:3000|reverse_proxy 127.0.0.1:3000|g' \
      "$root/ops/Caddyfile" > "$tmp_cf"

  # ── www alias: own auto-TLS certificate + 308 redirect to the apex ──────
  # Domain installs get a second site block so www.DOMAIN is a real,
  # certificate-carrying hostname that bounces EVERY path (pages, /api,
  # /socket.io) to the canonical https://DOMAIN origin — one canonical
  # host for cookies, SEO and the URLs baked into the apps. Caddy handles
  # issuance + renewal for both names by itself (HTTP-01 on port 80).
  domain="$(derive_domain_from_site "$site")"
  case "$domain" in
    '' | www.*) : ;;   # :80 / raw-IP site, or the domain already IS a www host
    *)
      dom_esc="$(printf '%s' "$domain" | sed 's/\./\\./g')"
      if grep -q "www\.${dom_esc}" "$tmp_cf"; then
        : # www is already a serving door inside the SITE_ADDRESS list — a
          # second site block for the same host would make the whole
          # config invalid (same guard as the raw-IP block below)
      else
        log "www alias: www.$domain -> https://$domain (own auto-TLS cert + 308 redirect)"
        cat >> "$tmp_cf" <<EOF

# www -> apex canonical redirect (appended by deploy-oracle-vps.sh).
# Caddy obtains and renews a separate certificate for www.${domain}.
www.${domain} {
        redir https://${domain}{uri} 308
}
EOF
      fi
    ;;
  esac

  # ── legacy raw-IP rescue (0.6.41, strict-HTTPS) ─────────────────────────
  # A bare IP can never have a TLS certificate, so a client still baked with
  # http://IP used to hit Caddy's automatic http->https redirect and die on a
  # dead TLS handshake. When the IP is NOT a serving door (domain-mode site
  # without the dual-door bridge), give it a REDIRECT-ONLY block to the
  # canonical apex — cleartext never reaches the app, old installs rescue
  # themselves. Skipped for :80/IP-mode installs and whenever the IP appears
  # as a serving door anywhere in the config (broad match — a second block
  # for the same host would make the whole config invalid).
  case "$domain" in
    '' | www.*) : ;;
    *)
      pub_ip="$(detect_public_ip)"
      case "$pub_ip" in
        '' | 10.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].* | 192.168.*) : ;; # unknown/private — skip
        *)
          ip_esc="$(printf '%s' "$pub_ip" | sed 's/\./\\./g')"
          if grep -q "http://$ip_esc" "$tmp_cf"; then
            : # the IP is already a serving door (dual-door bridge) — leave it alone
          else
            log "raw-IP rescue: http://$pub_ip -> https://$domain (308, redirect-only)"
            cat >> "$tmp_cf" <<EOF

# legacy raw-IP clients -> canonical apex (appended by deploy-oracle-vps.sh).
# Cleartext door is redirect-only: no app or API is served over plain HTTP.
http://${pub_ip} {
        redir https://${domain}{uri} 308
}
EOF
          fi
        ;;
      esac
    ;;
  esac

  # 0.6.146 — gate: the rendered file must validate BEFORE it becomes live
  if ! caddy validate --adapter caddyfile --config "$tmp_cf" >/dev/null 2>&1; then
    caddy validate --adapter caddyfile --config "$tmp_cf" 2>&1 | grep -v '"level":"info"' | tail -15 >&2 || true
    rm -f "$tmp_cf"
    die "rendered Caddyfile failed validation — live /etc/caddy/Caddyfile left untouched"
  fi
  # timestamped backup of the live config (keep the last 10), then atomic swap
  if [ -f /etc/caddy/Caddyfile ]; then
    cp -a /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak-$(date +%F-%H%M%S)"
    ls -1t /etc/caddy/Caddyfile.bak-* 2>/dev/null | tail -n +11 | xargs -r rm -f --
  fi
  mv "$tmp_cf" /etc/caddy/Caddyfile
  chmod 644 /etc/caddy/Caddyfile
}

wait_healthy() {
  local i
  log "Waiting for the API health check (up to 3 minutes)..."
  for ((i = 1; i <= 36; i++)); do
    if curl -fsS --max-time 4 http://127.0.0.1:3003/api/health 2>/dev/null | grep -q 'status'; then
      ok "API is healthy"; return 0
    fi
    sleep 5
  done
  return 1
}

write_systemd_units() {
  local root="$1"
  local NEXT_BIN WEB_START
  NEXT_BIN="$(resolve_next_bin "$root")" || die "Next.js CLI not found after bun install"
  case "$NEXT_BIN" in
    */dist/bin/next) WEB_START="/usr/bin/node $NEXT_BIN start -H 127.0.0.1 -p 3000" ;;
    *)               WEB_START="$NEXT_BIN start -H 127.0.0.1 -p 3000" ;;
  esac

  # ReadWritePaths target must exist or systemd fails the unit
  mkdir -p "$root/apps/api/uploads"

  cat > /etc/systemd/system/blasti-api.service <<EOF
[Unit]
Description=BLASTI API (Bun - Hono + Socket.IO on 127.0.0.1:3003)
After=network-online.target docker.service
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$ENV_FILE
WorkingDirectory=$root/apps/api
ExecStart=/usr/local/bin/bun src/index.ts
Restart=always
RestartSec=3
TimeoutStopSec=15
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ReadWritePaths=-$root/apps/api/uploads

[Install]
WantedBy=multi-user.target
EOF

  cat > /etc/systemd/system/blasti-web.service <<EOF
[Unit]
Description=BLASTI Web (Next.js on 127.0.0.1:3000)
After=network-online.target blasti-api.service
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$ENV_FILE
Environment=NODE_ENV=production
Environment=NEXT_TELEMETRY_DISABLED=1
# 0.6.150 — bounded V8 heap for `next start`. The recurring "works for a few
# minutes, then stuck on the loading screen" incident on small VPS boxes is a
# memory-growth death: with no ceiling the server GCs lazily, RSS climbs, the
# host OOM reaper (or swap thrash) freezes the box. The cap forces aggressive
# GC inside the process; if a true leak exceeds 1024MB the unit dies with a
# clear "heap out of memory" in the journal and systemd's Restart=always
# brings it back in 3s — a 3-second blip beats a frozen box.
Environment=NODE_OPTIONS=--max-old-space-size=1024
WorkingDirectory=$root/apps/web
ExecStart=$WEB_START
Restart=always
RestartSec=3
TimeoutStopSec=15
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full

[Install]
WantedBy=multi-user.target
EOF
}

# 0.6.150 — MEMORY GUARD (blasti-memguard.timer, every 10 min).
# The "works for a few minutes, then stuck at the loading screen" VPS
# incident is memory growth in the long-running Node/Bun processes. The API
# runtime-watchdog only LOGS its own trend; nothing acted on it. This guard
# reads each unit's cgroup memory.current and GRACEFULLY restarts a service
# whose RSS crossed its threshold on two consecutive sweeps (20 minutes of
# sustained bloat — never a transient spike). Restarting a busy-but-alive
# server (3s RestartSec blip) beats the host OOM reaper freezing the whole
# box, which is what actually traps browsers on the loading splash.
#   BLASTI_MEMGUARD_WEB_MB (default 1400) / BLASTI_MEMGUARD_API_MB (1200)
#   override the thresholds from the env file. 0 disables a guard.
write_memguard_units() {
  local envf="$1"
  cat > /usr/local/bin/blasti-memguard <<'MGEOF'
#!/bin/bash
# blasti-memguard — RSS-guard restarts for blasti-web / blasti-api.
# State dir holds one file per unit; two consecutive over-threshold readings
# (files created 10 min apart by the timer) trigger ONE try-restart.
STATE=/var/lib/blasti-memguard
mkdir -p "$STATE" 2>/dev/null || exit 0

threshold() {  # unit → MB (0 = disabled); env file value wins when valid
  local unit="$1" envkey="$2" default="$3" val=""
  if [ -r /etc/blasti/blasti.env ]; then
    val="$(grep -E "^${envkey}=" /etc/blasti/blasti.env | tail -1 | cut -d= -f2- | tr -d '[:space:]')"
  fi
  case "$val" in ''|*[!0-9]*) echo "$default" ;; *) echo "$val" ;; esac
}

guard() {  # unit envkey default
  local unit="$1" envkey="$2" default="$3"
  local limit mark
  limit="$(threshold "$unit" "$envkey" "$default")"
  [ "$limit" -gt 0 ] 2>/dev/null || { rm -f "$STATE/$unit"; return 0; }
  systemctl is-active --quiet "$unit" || { rm -f "$STATE/$unit"; return 0; }
  local cur
  cur="$(cat "/sys/fs/cgroup/system.slice/$unit/memory.current" 2>/dev/null)" || { rm -f "$STATE/$unit"; return 0; }
  cur=$(( cur / 1024 / 1024 ))
  if [ "$cur" -lt "$limit" ]; then
    rm -f "$STATE/$unit"
    return 0
  fi
  mark="$STATE/$unit"
  if [ -f "$mark" ]; then
    logger -t blasti-memguard "$unit RSS ${cur}MB ≥ ${limit}MB on two consecutive sweeps — graceful try-restart"
    rm -f "$mark"
    systemctl try-restart "$unit" || true
  else
    logger -t blasti-memguard "$unit RSS ${cur}MB ≥ ${limit}MB — first strike (restart on the next sweep if it persists)"
    touch "$mark"
  fi
}

guard blasti-web BLASTI_MEMGUARD_WEB_MB 1400
guard blasti-api BLASTI_MEMGUARD_API_MB 1200
exit 0
MGEOF
  chmod +x /usr/local/bin/blasti-memguard

  cat > /etc/systemd/system/blasti-memguard.service <<EOF
[Unit]
Description=BLASTI memory guard (one RSS sweep)

[Service]
Type=oneshot
ExecStart=/usr/local/bin/blasti-memguard
EOF

  cat > /etc/systemd/system/blasti-memguard.timer <<EOF
[Unit]
Description=Run blasti-memguard every 10 minutes

[Timer]
OnBootSec=5min
OnUnitActiveSec=10min
Persistent=true

[Install]
WantedBy=timers.target
EOF
}

# GitHub auto-updater: systemd timer → repo's watch-and-deploy.sh →
# deploy-oracle-vps.sh server-update (git pull + rebuild + restart).
# Fully self-contained in THIS script.
install_auto_update_watcher() {
  local root="$1"
  if [ ! -f "$root/scripts/watch-and-deploy.sh" ]; then
    warn "scripts/watch-and-deploy.sh not found — GitHub auto-updater NOT installed"
    return 0
  fi
  # PRODUCTION FIX (blasti-watcher.service: status=203/EXEC Permission denied):
  # systemd's step EXEC spawns ExecStart DIRECTLY, so the script needs the exec
  # bit — but the scripts are tracked 100644 in git, so every `git reset --hard`
  # (each deploy) silently WIPED any manual chmod +x and the watcher died every
  # 2 minutes until the bit was restored by hand. Always re-arm the exec bit
  # here (and again after the git reset in cmd_update) so the watcher can never
  # be left non-executable by a code update again.
  chmod 755 "$root/scripts/watch-and-deploy.sh" "$root/scripts/deploy-oracle-vps.sh" 2>/dev/null || true
  log "Arming the GitHub auto-updater (checks for new commits every 2 minutes)..."

  cat > /etc/systemd/system/blasti-watcher.service <<EOF
[Unit]
Description=BLASTI auto-update check (new GitHub commits -> git pull + rebuild + restart)
After=network-online.target
Wants=network-online.target

[Service]
Type=oneshot
Environment=HOME=/root
Environment=BLASTI_WATCH_STATE_DIR=/root/.blasti-watch
EnvironmentFile=$ENV_FILE
WorkingDirectory=$root
ExecStart=$root/scripts/watch-and-deploy.sh watch --on-server --once --dir $root
# a full rebuild can take a while on small instances — never kill it mid-build
TimeoutStartSec=3600
EOF

  cat > /etc/systemd/system/blasti-watcher.timer <<EOF
[Unit]
Description=Run the BLASTI GitHub auto-update check every 2 minutes

[Timer]
OnBootSec=2min
OnUnitActiveSec=2min
AccuracySec=20s

[Install]
WantedBy=timers.target
EOF

  systemctl daemon-reload
  systemctl enable --now blasti-watcher.timer >/dev/null 2>&1 || true
  ok "auto-updater armed — push to GitHub and this VPS updates itself"
  ok "turn it off with:  systemctl disable --now blasti-watcher.timer"
}

print_summary() { # <site-url> <ip> <domain>
  local url="$1" ip="$2" domain="$3"
  cat <<EOF

  ============================================================
   BLASTI is UP on this Oracle VPS.

   Web app      :  $url
   API health   :  $url/api/health
   Server IP    :  $ip
  ============================================================
EOF
  case "$domain" in www.*) : ;; '') : ;; *)
    printf '   WWW alias    :  https://www.%s  ->  %s  (308 redirect, own auto-TLS cert)\n' "$domain" "$url"
  ;; esac
  security_list_notice
  cat <<EOF
   NEXT STEPS:
   1. Open the web app, log in and CHANGE the default passwords:
        admin / admin123        (platform super-admin)
        owner / owner123        (demo agency owner)
   2. Desktop / phone apps point at the bare origin (no /api!):
        BLASTI_CLOUD_URL="$url"
      (desktop: apps/desktop/.env in dev, or
       %LOCALAPPDATA%\\Programs\\BLASTI\\resources\\.env when installed)
   3. With a domain: point the DNS A-record -> $ip, then re-run
      this script with --domain to switch on automatic HTTPS.
   4. Useful commands (on this server):
        systemctl status blasti-api blasti-web caddy
        journalctl -u blasti-api -n 50 --no-pager
        docker logs --tail 50 blasti-db
        cat $ENV_FILE        (all .env configuration lives here)
        bash $0 doctor       (full health report in one paste)
   5. AUTO-UPDATES are ON: pushing to GitHub deploys itself within
      ~2 minutes (blasti-watcher.timer). Turn off with:
        systemctl disable --now blasti-watcher.timer
  ============================================================
EOF
}

# --------------------------------------------------------------------
# watcher/CI shared token (DEPLOY_TOKEN in $ENV_FILE) — the shared
# secret used by the GitHub watcher + CI to authenticate heartbeats
# and installer uploads against the API. Older installs get it
# automatically on the next server-update — never overwrites.
# --------------------------------------------------------------------
ensure_deploy_token() {
  [ -f "$ENV_FILE" ] || return 0
  if ! grep -q '^DEPLOY_TOKEN=' "$ENV_FILE" 2>/dev/null; then
    printf '\n# Shared token: GitHub auto-updater heartbeats + CI installer uploads\nDEPLOY_TOKEN=%s\n' "$(openssl rand -hex 24)" >> "$ENV_FILE"
    ok "DEPLOY_TOKEN added to $ENV_FILE (watcher/CI auth)"
  fi
}

# --------------------------------------------------------------------
# ON-VPS: report a deploy result to the API (deploy-status card in the
# admin panel). Best-effort: if the API is down (failed deploy) the
# POST is silently skipped.
# --------------------------------------------------------------------
post_deploy_heartbeat() { # <status:success|failure> <commit> <duration_sec> <message>
  local status="$1" commit="$2" duration="$3" message="$4"
  local api_url token
  case "$duration" in '' | *[!0-9]*) duration=0 ;; esac
  api_url="$(grep '^INTERNAL_API_URL=' "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"')"
  api_url="${api_url:-http://127.0.0.1:3003}"
  token="$(grep '^DEPLOY_TOKEN=' "$ENV_FILE" 2>/dev/null | tail -1 | cut -d= -f2- | tr -d '"')"
  [ -n "$token" ] || return 0
  curl -fsS -m 5 -X POST "$api_url/api/system/deploy-heartbeat" \
    -H 'Content-Type: application/json' -H "x-deploy-token: $token" \
    -d "{\"kind\":\"deploy-result\",\"status\":\"$status\",\"commit\":\"$commit\",\"durationSec\":$duration,\"message\":\"$message\"}" \
    >/dev/null 2>&1 || true
}

# --------------------------------------------------------------------
# MODE: install (default) — runs ON the VPS, as root
# --------------------------------------------------------------------
cmd_install() {
  local DOMAIN="" HTTPS_ONLY="" REPO="$REPO_DEFAULT" BRANCH="$BRANCH_DEFAULT" DIR="$DIR_DEFAULT" TOKEN="" IP_OVERRIDE=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --domain) DOMAIN="$2"; shift 2 ;;
      --https-only) HTTPS_ONLY=1; shift ;;
      --ip)     IP_OVERRIDE="$2"; shift 2 ;;
      --repo)   REPO="$2";   shift 2 ;;
      --branch) BRANCH="$2"; shift 2 ;;
      --dir)    DIR="$2";    shift 2 ;;
      --token)  TOKEN="$2";  shift 2 ;;
      --help|-h) usage; exit 0 ;;
      *) die "install: unknown argument: $1 (try --help)" ;;
    esac
  done
  require_root "install"
  export DEBIAN_FRONTEND=noninteractive

  # serialize with the auto-updater — two builds at once would thrash a small instance
  mkdir -p /run/lock
  exec 8>/run/lock/blasti-update.lock
  flock -n 8 || die "another install/update is already running (auto-updater busy?) — try again in a few minutes"

  command -v apt-get >/dev/null 2>&1 \
    || die "this script targets Oracle UBUNTU images (apt-based). Oracle Linux (dnf) is NOT supported — recreate the instance from the Canonical Ubuntu 22.04/24.04 image and re-run."

  local arch cpu mem_mb
  arch="$(uname -m)"
  cpu="$(nproc)"
  mem_mb="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)"
  log "BLASTI Oracle install starting on $(hostname) — arch=$arch, ${cpu} CPU, ${mem_mb} MB RAM"
  case "$arch" in
    aarch64) ok "ARM64 (Ampere) detected — Docker, Bun, Node 22, Caddy and Postgres all ship arm64 builds" ;;
    x86_64)  ok "x86_64 detected" ;;
    *)       warn "unusual arch '$arch' — attempting anyway" ;;
  esac

  # do the console clicks NOW while the install runs (~10 min)
  security_list_notice

  # -- 1. swap on small instances (Next.js build needs headroom) --------
  local swap_lines
  swap_lines="$(swapon --noheadings --show 2>/dev/null | grep -c . || true)"
  if [ "${mem_mb:-0}" -lt 4000 ] && [ "${swap_lines:-0}" -eq 0 ] && [ ! -f /swapfile ]; then
    log "Small instance (${mem_mb} MB RAM) — adding 2 GB swap..."
    fallocate -l 2G /swapfile && chmod 600 /swapfile && mkswap -q /swapfile && swapon /swapfile
    grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
    ok "swap enabled"
  fi

  # -- 2. base packages --------------------------------------------------
  log "Installing base packages (curl git unzip openssl gnupg iptables)..."
  apt-get update -qq
  apt-get install -y -qq ca-certificates curl git unzip openssl gnupg iptables \
    debian-keyring debian-archive-keyring apt-transport-https >/dev/null
  ok "base packages ready"

  # -- 3. Docker (used ONLY for the PostgreSQL container) ----------------
  if ! command -v docker >/dev/null 2>&1; then
    log "Installing Docker (runs ONLY the PostgreSQL container)..."
    curl -fsSL https://get.docker.com | sh >/dev/null 2>&1
  fi
  docker compose version >/dev/null 2>&1 \
    || die "docker compose plugin missing — run: apt-get install -y docker-compose-plugin"
  ok "Docker $(docker --version | awk '{print $3}' | tr -d ,) ready (postgres-only duty)"

  # -- 4. Bun (API runtime) ------------------------------------------------
  if ! command -v bun >/dev/null 2>&1; then
    log "Installing Bun -> /usr/local/bin/bun ..."
    curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash >/dev/null 2>&1
  fi
  command -v bun >/dev/null 2>&1 || die "bun not found after install — check network and re-run"
  ok "Bun $(bun --version) ready"

  # -- 5. Node 22 (web runtime: next build / next start) -------------------
  if ! command -v node >/dev/null 2>&1 \
     || [ "$(node -p 'process.versions.node.split(".")[0]' 2>/dev/null || echo 0)" -lt 20 ]; then
    log "Installing Node.js 22 (NodeSource)..."
    curl -fsSL https://deb.nodesource.com/setup_22.x | bash - >/dev/null 2>&1
    apt-get install -y -qq nodejs >/dev/null
  fi
  command -v node >/dev/null 2>&1 || die "node not found after install"
  ok "Node $(node --version) ready"

  # -- 6. Caddy (HTTPS gateway, official apt repo) --------------------------
  if ! command -v caddy >/dev/null 2>&1; then
    log "Installing Caddy (official repository)..."
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' \
      | gpg --batch --yes --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' \
      > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -qq && apt-get install -y -qq caddy >/dev/null
  fi
  command -v caddy >/dev/null 2>&1 || die "caddy not found after install"
  ok "Caddy $(caddy version | awk '{print $1}') ready"

  # -- 7. THE Oracle fix: host iptables (REJECT-all rules ship with OCI) ----
  fix_oracle_firewall

  # -- 8. public IP + /etc/blasti/blasti.env (the ONE .env config) ---------
  local PUB_IP="$IP_OVERRIDE"
  if [ -z "$PUB_IP" ]; then
    PUB_IP="$(detect_public_ip)"
  fi
  [ -n "$PUB_IP" ] || PUB_IP="$(hostname -I 2>/dev/null | awk '{print $1}')"

  mkdir -p /etc/blasti
  if [ ! -f "$ENV_FILE" ]; then
    log "Creating $ENV_FILE with RANDOM secrets..."
    local PG_PW
    PG_PW="$(openssl rand -hex 16)"
    cat > "$ENV_FILE" <<EOF
# ══════════════════════════════════════════════════════════════
# BLASTI VPS environment — generated by deploy-oracle-vps.sh
# Full documentation: DEPLOY-GUIDE.md  ->  ".env configurations"
# Edit with:  nano $ENV_FILE   then:  systemctl restart blasti-api blasti-web
# Secrets below are random — NEVER commit this file, never share it.
# ══════════════════════════════════════════════════════════════

# ── PostgreSQL (the ONLY Docker container) ─────────────────────
POSTGRES_USER=blasti
POSTGRES_PASSWORD=$PG_PW
POSTGRES_DB=blasti

# ── Database URL used by the API + Prisma CLI ──────────────────
DATABASE_URL=postgresql://blasti:$PG_PW@127.0.0.1:5432/blasti?schema=public

# ── Security secrets ───────────────────────────────────────────
NEXTAUTH_SECRET=$(openssl rand -hex 32)
INTERNAL_SECRET=$(openssl rand -hex 32)
CRON_SECRET=$(openssl rand -hex 16)
DEPLOY_TOKEN=$(openssl rand -hex 24)

# ── Networking (all app ports bind to localhost only) ─────────
API_PORT=3003
HOST=127.0.0.1
WEB_PORT=3000
INTERNAL_API_URL=http://127.0.0.1:3003
API_PROXY_URL=http://127.0.0.1:3003
EOF
    chmod 600 "$ENV_FILE"
    ok "$ENV_FILE created (random secrets)"
  else
    warn "$ENV_FILE already exists — keeping your secrets untouched"
  fi

  # public address (CORS + Caddy site). --domain wins on every run.
  # DOMAIN mode serves BOTH doors: https://DOMAIN (Let's Encrypt TLS) AND the
  # raw IP over cleartext HTTP — installs still baked with http://IP (old APKs,
  # desktop build-stamps) keep working until they migrate to the domain.
  # --https-only completes the migration: domain-only, IP door closed.
  # CORS keeps BOTH hosts (apex + www) even though Caddy redirects www —
  # a browser following the 308 replays on the apex, but tools that don't
  # follow redirects still preflight against www and must not break.
  local SITE ORIGIN WWW_ALIAS
  if [ -n "$DOMAIN" ]; then
    case "$DOMAIN" in www.*) WWW_ALIAS="" ;; *) WWW_ALIAS="www.$DOMAIN" ;; esac
    [ -n "$PUB_IP" ] || PUB_IP="$(curl -4 -s --max-time 6 https://ifconfig.me || hostname -I 2>/dev/null | awk '{print $1}')"
    if [ -n "$PUB_IP" ] && [ -z "$HTTPS_ONLY" ]; then
      SITE="https://$DOMAIN,http://$PUB_IP"
      ORIGIN="$(origin_list_add "$(origin_list_add "https://$DOMAIN" "https://$WWW_ALIAS")" "http://$PUB_IP")"
    else
      [ -n "$HTTPS_ONLY" ] && ok "https-only: the raw-IP cleartext door (http://$PUB_IP) stays CLOSED"
      SITE="https://$DOMAIN"; ORIGIN="$(origin_list_add "https://$DOMAIN" "https://$WWW_ALIAS")"
    fi
  else
    # 0.6.146 — re-running install WITHOUT --domain used to reset the gateway
    # to HTTP-only :80 even on domain installs (env_set then overwrote the
    # SITE_ADDRESS line). Inherit the existing public address instead; only a
    # genuinely fresh install falls back to :80.
    SITE="$(env_get_last "$ENV_FILE" SITE_ADDRESS)"
    if [ -n "$SITE" ] && [ "$SITE" != ":80" ]; then
      warn "no --domain passed — keeping the existing SITE_ADDRESS=$SITE from $ENV_FILE"
      ORIGIN="$(env_get_last "$ENV_FILE" CORS_ORIGIN)"
      [ -n "$ORIGIN" ] || ORIGIN="$SITE"
    else
      [ -n "$PUB_IP" ] || die "could not detect the public IP — pass --ip <PUBLIC_IP> or --domain"
      SITE=":80"; ORIGIN="http://$PUB_IP"
    fi
  fi
  env_set "$ENV_FILE" SITE_ADDRESS "$SITE"
  env_set "$ENV_FILE" CORS_ORIGIN "$ORIGIN"
  env_set "$ENV_FILE" ALLOWED_ORIGINS "$ORIGIN"

  # -- 9. DNS sanity check (domain mode, best effort) ------------------------
  if [ -n "$DOMAIN" ] && [ -n "$PUB_IP" ]; then
    dns_check "$DOMAIN" "$PUB_IP" "the apex HTTPS site"
    case "$DOMAIN" in
      www.*) : ;;
      *) dns_check "www.$DOMAIN" "$PUB_IP" "the www redirect + its certificate" ;;
    esac
  fi

  # -- 10. the code: clone (or refresh) from GitHub ---------------------------
  local clone_url="$REPO"
  [ -n "$TOKEN" ] && clone_url="https://${TOKEN}@github.com/${REPO#*github.com/}"
  if [ -d "$DIR/.git" ]; then
    log "Repo already at $DIR — fetching latest $BRANCH from GitHub..."
    git -C "$DIR" remote set-url origin "$clone_url"
    git -C "$DIR" fetch origin "$BRANCH"
    git -C "$DIR" reset --hard FETCH_HEAD
  elif [ -d "$DIR" ] && [ -n "$(ls -A "$DIR" 2>/dev/null)" ]; then
    die "$DIR exists and is not empty (and not a git repo) — move it away or pass --dir PATH"
  else
    log "Cloning $REPO ($BRANCH) -> $DIR ..."
    mkdir -p "$DIR"
    git clone --depth 1 --branch "$BRANCH" "$clone_url" "$DIR" \
      || die "git clone failed — check the repo URL/branch${TOKEN:+ and token}"
  fi
  [ -n "$TOKEN" ] && warn "note: the GitHub token is stored in $DIR/.git/config (needed for future pulls)"
  ok "code ready at $DIR ($(git -C "$DIR" rev-parse --short HEAD))"

  # -- 11. PostgreSQL container (the ONLY Docker container) -------------------
  log "Starting the PostgreSQL container (127.0.0.1:5432 only)..."
  docker compose -f "$DIR/ops/postgres.compose.yml" --env-file "$ENV_FILE" up -d
  local i state=""
  for ((i = 1; i <= 30; i++)); do
    state="$(docker inspect -f '{{.State.Health.Status}}' blasti-db 2>/dev/null || true)"
    [ "$state" = "healthy" ] && break
    sleep 2
  done
  [ "$state" = "healthy" ] || die "postgres container did not become healthy — run: docker logs blasti-db"
  ok "PostgreSQL healthy (blasti-db on 127.0.0.1:5432)"

  # -- 12. dependencies + database schema --------------------------------------
  log "Installing JS dependencies (bun install — a few minutes on first run)..."
  ( cd "$DIR" && bun install )
  ok "dependencies installed"
  migrate_db "$DIR"

  # -- 13. build the web app -----------------------------------------------------
  build_web "$DIR"

  # -- 14. systemd services (auto-start + auto-restart on boot/crash) ------------
  log "Installing systemd services (blasti-api, blasti-web)..."
  write_systemd_units "$DIR"
  write_memguard_units "$ENV_FILE"
  systemctl daemon-reload
  systemctl enable --now blasti-api.service blasti-web.service >/dev/null 2>&1 || true
  systemctl restart blasti-api.service blasti-web.service
  systemctl enable --now blasti-memguard.timer >/dev/null 2>&1 || true
  ok "services enabled (start automatically on boot)"

  # -- 15. Caddy gateway ------------------------------------------------------------
  log "Configuring Caddy ($SITE)..."
  render_caddyfile "$DIR" "$SITE"
  if ! caddy_out="$(caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile 2>&1)"; then
    printf '%s\n' "$caddy_out" | grep -v '"level":"info"' | tail -15 >&2 || true
    die "generated Caddyfile is invalid — inspect /etc/caddy/Caddyfile (caddy error printed above)"
  fi
  systemctl enable --now caddy >/dev/null 2>&1 || true
  systemctl restart caddy
  ok "Caddy running on 80/443"

  # -- 15b. GitHub auto-updater (deploys new commits automatically) ------------
  install_auto_update_watcher "$DIR"

  # -- 16. health check + summary ----------------------------------------------------
  if wait_healthy; then
    local URL
    if [ -n "$DOMAIN" ]; then URL="https://$DOMAIN"; else URL="http://$PUB_IP"; fi
    print_summary "$URL" "${PUB_IP:-?}" "$DOMAIN"
  else
    warn "API did not become healthy within 3 minutes. Diagnose with:"
    warn "  bash $0 doctor"
    warn "  systemctl status blasti-api blasti-web"
    warn "  journalctl -u blasti-api -n 50 --no-pager"
    exit 1
  fi
}

# --------------------------------------------------------------------
# MODE: update (alias: server-update) — runs ON the VPS, as root.
# git pull → bun install → schema → web build → (domain switch) →
# systemd units → auto-updater → deploy token → Caddy re-render →
# restart → health check → deploy heartbeat. Fully self-contained.
# --------------------------------------------------------------------
cmd_update() {
  local DOMAIN="" HTTPS_ONLY="" DIR="$DIR_DEFAULT"
  local deploy_started deployed_commit
  deploy_started="$(date +%s)"
  while [ $# -gt 0 ]; do
    case "$1" in
      --domain) DOMAIN="$2"; shift 2 ;;
      --https-only) HTTPS_ONLY=1; shift ;;
      --dir)    DIR="$2";    shift 2 ;;
      --help|-h) usage; exit 0 ;;
      *) die "update: unknown argument: $1 (try --help)" ;;
    esac
  done
  require_root "update"
  [ -d "$DIR/.git" ] || die "no git repo at $DIR — run install first (or pass --dir)"
  [ -f "$ENV_FILE" ] || die "$ENV_FILE missing — run install first"
  # serialize with the auto-updater / other manual runs — two builds at
  # once would OOM a small instance
  mkdir -p /run/lock
  exec 8>/run/lock/blasti-update.lock
  flock -n 8 || die "another install/update is already running (auto-updater busy?) — try again in a few minutes"

  local branch
  branch="$(git -C "$DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || echo master)"
  [ "$branch" = "HEAD" ] && branch="master"
  log "BLASTI server-update starting (branch: $branch)..."

  # -- 1. latest code from GitHub (untracked files like uploads survive) ------
  git -C "$DIR" fetch origin "$branch"
  git -C "$DIR" reset --hard FETCH_HEAD
  # PRODUCTION FIX (watcher Permission denied): `git reset --hard` rewrites the
  # tree with git's tracked mode 100644, wiping the exec bit the watcher's
  # systemd ExecStart depends on. Restore it immediately after every reset —
  # this runs BEFORE install_auto_update_watcher re-arms the timer.
  chmod 755 "$DIR/scripts/watch-and-deploy.sh" "$DIR/scripts/deploy-oracle-vps.sh" 2>/dev/null || true
  ok "code updated to $(git -C "$DIR" rev-parse --short HEAD)"
  deployed_commit="$(git -C "$DIR" rev-parse HEAD 2>/dev/null || echo "")"

  # -- 2. dependencies + schema + build ----------------------------------------
  ( cd "$DIR" && bun install )
  migrate_db "$DIR"
  build_web "$DIR"

  # -- 3. optional domain switch (updates CORS + Caddy site) --------------------
  # Default: serves BOTH doors — https://DOMAIN (TLS) AND the raw IP over
  # cleartext HTTP so installs still baked with http://IP keep working during
  # the migration. Pass --https-only to COMPLETE the migration: closes the IP
  # door (Caddy keeps port 80 only for the ACME challenge + https redirect).
  if [ -n "$DOMAIN" ]; then
    local MIG_IP MIG_SITE MIG_ORIGIN
    MIG_IP="$(detect_public_ip)"
    [ -n "$MIG_IP" ] || MIG_IP="$(curl -4 -s --max-time 6 https://ifconfig.me || hostname -I 2>/dev/null | awk '{print $1}')"
    MIG_SITE="https://$DOMAIN"
    MIG_ORIGIN="https://$DOMAIN"
    case "$DOMAIN" in www.*) ;; *) MIG_ORIGIN="$(origin_list_add "$MIG_ORIGIN" "https://www.$DOMAIN")" ;; esac
    if [ -z "$HTTPS_ONLY" ]; then
      if [ -n "$MIG_IP" ]; then
        MIG_SITE="https://$DOMAIN,http://$MIG_IP"
        MIG_ORIGIN="$(origin_list_add "$MIG_ORIGIN" "http://$MIG_IP")"
      fi
    else
      ok "https-only: the raw-IP cleartext door (http://$MIG_IP) stays CLOSED"
    fi
    env_set "$ENV_FILE" SITE_ADDRESS "$MIG_SITE"
    env_set "$ENV_FILE" CORS_ORIGIN "$MIG_ORIGIN"
    env_set "$ENV_FILE" ALLOWED_ORIGINS "$MIG_ORIGIN"
    warn "domain set to $DOMAIN — make sure the DNS A-records (apex AND www) point at this server"
  fi

  # -- 4. refresh systemd units (ships unit changes to existing installs) -------
  write_systemd_units "$DIR"
  # 0.6.150 — ships the memory guard to existing installs too (idempotent)
  write_memguard_units "$ENV_FILE"
  systemctl daemon-reload
  systemctl enable --now blasti-memguard.timer >/dev/null 2>&1 || true

  # -- 4b. keep the GitHub auto-updater armed + its unit fresh (idempotent) ------
  install_auto_update_watcher "$DIR"

  # -- 4c. watcher/CI shared token (idempotent; must exist BEFORE restart so
  #        the API can authenticate heartbeats and CI installer uploads) --------
  ensure_deploy_token

  # -- 5. restart services + re-render Caddy (ships ops/Caddyfile changes) -------
  # 0.6.146 — production HTTPS outage fix (blastidz.online, 2026-12-03): the
  # watcher runs server-update on EVERY push and the old code fell back to
  # SITE=":80" whenever SITE_ADDRESS was missing — silently re-rendering the
  # gateway HTTP-only. Now: (a) duplicate KEY= lines are collapsed (a dup made
  # grep return two values joined by a newline → sed "unterminated `s'
  # command"); (b) a missing SITE_ADDRESS is RECOVERED from CORS/ALLOWED_ORIGINS
  # or a Caddyfile backup; (c) if nothing is recoverable the update FAILS
  # LOUDLY instead of downgrading a production box to HTTP-only.
  local SITE UPD_DOMAIN UPD_CORS key
  env_dedupe "$ENV_FILE"
  SITE="$(env_get_last "$ENV_FILE" SITE_ADDRESS)"
  if [ -z "$SITE" ]; then
    SITE="$(recover_site_address "$ENV_FILE")"
    if [ -n "$SITE" ]; then
      env_set "$ENV_FILE" SITE_ADDRESS "$SITE"
      ok "SITE_ADDRESS was missing — recovered the public site from CORS/Caddyfile: $SITE"
    fi
  fi
  if [ -z "$SITE" ]; then
    die "SITE_ADDRESS missing in $ENV_FILE and no domain recoverable — refusing to render an HTTP-only gateway on a public server. Fix with: echo 'SITE_ADDRESS=https://YOUR_DOMAIN' | sudo tee -a $ENV_FILE && bash $0 update  (or: bash $0 update --domain YOUR_DOMAIN)"
  fi
  case "$SITE" in
    *$'\n'*) die "SITE_ADDRESS in $ENV_FILE spans multiple lines — keep exactly one 'SITE_ADDRESS=...' line, then re-run the update" ;;
  esac
  env_set "$ENV_FILE" SITE_ADDRESS "$SITE"   # normalize: exactly one line

  # apex + www in CORS — idempotent, also on watcher-driven updates that
  # carry no --domain: a domain-mode install gets BOTH https://DOMAIN and
  # https://www.DOMAIN added to both origin lists exactly once.
  UPD_DOMAIN="$(derive_domain_from_site "$SITE")"
  case "$UPD_DOMAIN" in
    '' | www.*) : ;;
    *)
      for key in CORS_ORIGIN ALLOWED_ORIGINS; do
        UPD_CORS="$(env_get_last "$ENV_FILE" "$key")"
        [ -n "$UPD_CORS" ] || UPD_CORS="https://$UPD_DOMAIN"
        UPD_CORS="$(origin_list_add "$(origin_list_add "$UPD_CORS" "https://$UPD_DOMAIN")" "https://www.$UPD_DOMAIN")"
        env_set "$ENV_FILE" "$key" "$UPD_CORS"
      done
    ;;
  esac

  render_caddyfile "$DIR" "$SITE"
  if ! caddy_out="$(caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile 2>&1)"; then
    printf '%s\n' "$caddy_out" | grep -v '"level":"info"' | tail -15 >&2 || true
    die "generated Caddyfile is invalid — inspect /etc/caddy/Caddyfile (caddy error printed above)"
  fi

  # 0.6.144 — atomic web build swap (out-of-place build landed in .next-next).
  # The old server is stopped AFTER the staged build is fully in place, so the
  # "which chunks exist on disk" window that used to 500 mid-deploy is gone.
  #
  # 0.6.151 — STUCK-LOADING ROOT CAUSE (log evidence 2026-12-01/02): every
  # deploy invalidates the OLD build's content-hashed chunk URLs while tabs
  # and native shells still reference them → ChunkLoadError → the boot gate
  # never releases → "تعذّر تحميل التطبيق" retry screens. Fix: before the
  # restart, COPY the previous build's hashed static assets (chunks/css/media)
  # into the new .next WITHOUT overwriting — old URLs keep resolving (they are
  # content-hashed, so a same-name file IS the same content), and the new HTML
  # references only the new hashes. Disk cost is a few MB per deploy.
  local web_dir="$DIR/apps/web"
  if [ -d "$web_dir/.next-next" ]; then
    rm -rf "$web_dir/.next.prev"
    [ -d "$web_dir/.next" ] && mv "$web_dir/.next" "$web_dir/.next.prev"
    mv "$web_dir/.next-next" "$web_dir/.next"
    if [ -d "$web_dir/.next.prev/static" ]; then
      # cp -n never overwrites a new-build file (same-name = same content for
      # hashed assets). Count how many old paths now exist in the new build —
      # those are exactly the URLs open tabs will keep requesting.
      for asset_dir in chunks css media; do
        [ -d "$web_dir/.next.prev/static/$asset_dir" ] || continue
        mkdir -p "$web_dir/.next/static/$asset_dir"
        cp -rn "$web_dir/.next.prev/static/$asset_dir/." "$web_dir/.next/static/$asset_dir/" 2>/dev/null || true
      done
      local rescued
      rescued="$(comm -12 <(cd "$web_dir/.next.prev/static" 2>/dev/null && find . -type f | sort) <(cd "$web_dir/.next/static" 2>/dev/null && find . -type f | sort) 2>/dev/null | wc -l || true)"
      ok "old chunk assets preserved into the new build (rescued ~${rescued:-0} hashed file paths for open tabs)"
    fi
    ok "staged web build swapped in (previous build kept at .next.prev)"
  elif [ ! -d "$web_dir/.next" ]; then
    die "no staged web build (.next-next) and no existing build (.next) — run the build first"
  fi

  systemctl restart blasti-api.service blasti-web.service caddy
  ok "services restarted (api, web, caddy)"

  local web_ok=1
  wait_healthy || web_ok=0
  # 0.6.144 — the WEB app itself is now smoke-checked (HTML + chunk URLs);
  # on failure swap_smoke_web rolls back to .next.prev and returns 1.
  if [ "$web_ok" -eq 1 ]; then
    swap_smoke_web "$DIR" || web_ok=0
  fi

  if [ "$web_ok" -eq 1 ]; then
    local PUB_IP ORIGIN_URL
    PUB_IP="$(detect_public_ip)"
    case "$SITE" in
      https://*) ORIGIN_URL="${SITE%%,*}" ;;
      *)         ORIGIN_URL="http://${PUB_IP:-<server-ip>}" ;;
    esac
    print_summary "$ORIGIN_URL" "${PUB_IP:-?}" "$DOMAIN"
    post_deploy_heartbeat success "$deployed_commit" "$(( $(date +%s) - deploy_started ))" \
      "server-update ok (git pull + rebuild + restart + web smoke check)"
  else
    warn "API or web health check failed after update. Diagnose with:"
    warn "  bash $0 doctor    (or: bash $0 server-doctor)"
    warn "  journalctl -u blasti-api -n 50 --no-pager && systemctl status blasti-api"
    warn "  journalctl -u blasti-web -n 50 --no-pager && systemctl status blasti-web"
    post_deploy_heartbeat failure "$deployed_commit" "$(( $(date +%s) - deploy_started ))" \
      "server-update finished but API/web health check failed (web rolled back if smoke check failed)"
    exit 1
  fi
}

# --------------------------------------------------------------------
# MODE: doctor (alias: server-doctor) — one-paste health report.
# Prints everything needed to diagnose a stuck deployment.
# NEVER prints secret values from the env file — key names only.
# --------------------------------------------------------------------
cmd_doctor() {
  local DIR="$DIR_DEFAULT"
  [ $# -gt 0 ] && { case "$1" in --dir) DIR="$2"; shift ;; *) die "doctor: unknown argument: $1" ;; esac; }
  require_root "doctor"
  echo "============================================================"
  echo " BLASTI server-doctor report - $(date '+%F %T %Z')"
  echo "============================================================"

  echo; echo "── 1. code version ($DIR) ──────────────────────────"
  if [ -d "$DIR/.git" ]; then
    git -C "$DIR" fetch origin master >/dev/null 2>&1 || true
    echo "local : $(git -C "$DIR" rev-parse --short HEAD 2>/dev/null) $(git -C "$DIR" log -1 --format=%s 2>/dev/null)"
    echo "github: $(git -C "$DIR" rev-parse --short origin/master 2>/dev/null)"
  else
    echo "MISSING: no git repo at $DIR"
  fi

  echo; echo "── 2. services ────────────────────────────────────────"
  for svc in blasti-api blasti-web caddy docker; do
    printf '%-12s %s\n' "$svc" "$(systemctl is-active "$svc" 2>/dev/null)"
  done
  systemctl show blasti-api -p ExecMainStatus -p ExecMainStartTimestamp -p NRestarts 2>/dev/null
  printf '%-12s %s/%s\n' "auto-update" \
    "$(systemctl is-active blasti-watcher.timer 2>/dev/null || echo '?')" \
    "$(systemctl is-enabled blasti-watcher.timer 2>/dev/null || echo '?')"
  systemctl show blasti-watcher.service -p ExecMainStatus -p ExecMainExitTimestamp 2>/dev/null || true

  echo; echo "── 3. blasti-api unit (key lines) ─────────────────"
  grep -E 'ExecStart|WorkingDirectory|ReadWritePaths|EnvironmentFile' /etc/systemd/system/blasti-api.service 2>/dev/null || echo "unit file missing!"

  echo; echo "── 4. uploads directory ───────────────────────────────"
  ls -ld "$DIR/apps/api/uploads" 2>&1 || true

  echo; echo "── 5. ports listening ─────────────────────────────────"
  ss -tlnp 2>/dev/null | grep -E ':(80|443|3000|3003|5432)\b' || netstat -tlnp 2>/dev/null | grep -E ':(80|443|3000|3003|5432)\b' || echo "could not list ports"

  echo; echo "── 6. PostgreSQL container ────────────────────────────"
  docker ps --filter name=blasti-db --format '{{.Names}}  {{.Status}}  {{.Ports}}' 2>/dev/null || true
  docker logs --tail 5 blasti-db 2>&1 | tail -5 || true

  echo; echo "── 7. direct health checks (loopback) ─────────────────"
  printf 'api  :3003 -> '; curl -fsS -m 4 http://127.0.0.1:3003/api/health 2>/dev/null | head -c 200 || echo 'FAILED / no answer'
  echo
  printf 'web  :3000 -> '; curl -fsS -m 4 -o /dev/null -w 'HTTP %{http_code}' http://127.0.0.1:3000/ 2>/dev/null || echo 'FAILED / no answer'
  echo
  printf 'caddy:80   -> '; curl -fsS -m 4 http://127.0.0.1/api/health 2>/dev/null | head -c 200 || echo 'FAILED / no answer'
  echo

  echo; echo "── 7b. gateway HTTPS (public site address) ───────────"
  # 0.6.146 — catches the silent HTTP-only gateway regression (2026-12-03:
  # blastidz.online served :80 only because a watcher update re-rendered the
  # Caddyfile from an env file without a domain SITE_ADDRESS).
  local DOC_SITE DOC_DOMAIN
  DOC_SITE="$(env_get_last "$ENV_FILE" SITE_ADDRESS 2>/dev/null || true)"
  DOC_DOMAIN="$(derive_domain_from_site "$DOC_SITE")"
  if [ -z "$DOC_DOMAIN" ]; then
    echo "site  : HTTP-only (${DOC_SITE:-unset}) — no domain configured, HTTPS checks skipped"
  else
    echo "site  : $DOC_SITE"
    printf 'caddy:443  -> '
    if ss -tln 2>/dev/null | grep -q ':443 '; then echo 'LISTENING'; else echo 'NOT LISTENING — gateway is HTTP-only; check journalctl -u caddy'; fi
    if curl -fsSI -m 8 "https://$DOC_DOMAIN/" >/dev/null 2>&1; then
      echo "https      -> OK (https://$DOC_DOMAIN answers over TLS)"
    else
      echo "https      -> FAILED — check DNS, Oracle VCN ingress TCP 443, cert state: journalctl -u caddy | tail -30"
    fi
    printf 'http->https -> '
    (curl -sSI -m 8 "http://$DOC_DOMAIN/" 2>/dev/null | grep -iE '^(HTTP|location)' | head -2 | tr '\n' ' ' || true)
    echo
  fi

  echo; echo "── 8. blasti-api logs (last 30 lines) ─────────────────"
  journalctl -u blasti-api -n 30 --no-pager 2>/dev/null | tail -30 || true

  echo; echo "── 9. blasti-web logs (last 8 lines) ──────────────────"
  journalctl -u blasti-web -n 8 --no-pager 2>/dev/null | tail -8 || true

  echo; echo "── 10. memory / disk ──────────────────────────────────"
  free -m | head -2
  df -h / | tail -1

  echo; echo "── 11. env file keys (values hidden) ──────────────────"
  [ -f "$ENV_FILE" ] && grep -oE '^[A-Z_]+' "$ENV_FILE" | sort | tr '\n' ' ' || echo "$ENV_FILE missing!"
  echo
  echo "============================================================ end of report ============================================================"
}

# --------------------------------------------------------------------
# MODES: watch-enable / watch-disable / watch-status
#        (aliases: server-watch-install / -disable / -status)
# --------------------------------------------------------------------
cmd_watch_enable() {
  require_root "watch-enable"
  local DIR="$DIR_DEFAULT"
  [ $# -gt 0 ] && { case "$1" in --dir) DIR="$2"; shift ;; *) die "watch-enable: unknown argument: $1" ;; esac; }
  [ -d "$DIR/.git" ] || die "no git repo at $DIR — run install first"
  install_auto_update_watcher "$DIR"
  echo
  systemctl --no-pager --full status blasti-watcher.timer 2>/dev/null | head -8 || true
  echo
  ok "from now on: every 'git push' to the repo deploys itself within ~2 minutes."
  ok "watch it live:   journalctl -u blasti-watcher.service -f"
  ok "turn it off:     bash $0 watch-disable"
}

cmd_watch_disable() {
  require_root "watch-disable"
  systemctl disable --now blasti-watcher.timer 2>/dev/null || true
  systemctl daemon-reload
  ok "GitHub auto-updater is OFF (blasti-watcher.timer disabled)."
  ok "updates are manual again:  bash $0 update"
  ok "re-enable with:            bash $0 watch-enable"
}

# --------------------------------------------------------------------
# MODE: watch-status — answer in one command:
#   1. is the GitHub auto-updater timer alive + when did it last fire?
#   2. is the local checkout behind GitHub (new commit pending)?
#   3. what did the last deploy do (watcher/deploy heartbeats stored
#      by the API in its SystemSetting table)?
# --------------------------------------------------------------------
cmd_watch_status() {
  local DIR="$DIR_DEFAULT"
  echo "============================================================"
  echo " BLASTI auto-update status - $(date '+%F %T %Z')"
  echo "============================================================"

  echo; echo "── 1. systemd timer (blasti-watcher) ──────────────"
  printf 'timer state    : %s / %s\n' \
    "$(systemctl is-active blasti-watcher.timer 2>/dev/null || echo '?')" \
    "$(systemctl is-enabled blasti-watcher.timer 2>/dev/null || echo '?')"
  systemctl show blasti-watcher.timer -p LastTriggerUSec -p NextElapseUSecRealtime 2>/dev/null
  printf 'last check     : exit=%s at %s\n' \
    "$(systemctl show blasti-watcher.service -p ExecMainStatus --value 2>/dev/null || echo '?')" \
    "$(systemctl show blasti-watcher.service -p ExecMainExitTimestamp --value 2>/dev/null || echo '?')"

  echo; echo "── 2. watcher journal (last 12 lines) ───────────────"
  journalctl -u blasti-watcher.service -n 12 --no-pager 2>/dev/null | tail -12 || echo "no journal yet"

  echo; echo "── 3. code version ($DIR) vs GitHub ──────────"
  if [ -d "$DIR/.git" ]; then
    git -C "$DIR" fetch origin master >/dev/null 2>&1 || true
    local local_sha remote_sha
    local_sha="$(git -C "$DIR" rev-parse --short HEAD 2>/dev/null || echo '?')"
    remote_sha="$(git -C "$DIR" rev-parse --short origin/master 2>/dev/null || echo '?')"
    echo "deployed : $local_sha $(git -C "$DIR" log -1 --format=%s 2>/dev/null)"
    echo "github   : $remote_sha"
    if [ "$local_sha" = "$remote_sha" ]; then
      ok "up to date — this VPS already has the latest master"
    else
      warn "BEHIND — a new commit exists; the watcher will deploy it on its next check (or run: bash $0 update)"
    fi
  else
    warn "no git repo at $DIR"
  fi

  echo; echo "── 4. last heartbeats stored by the API ─────────────"
  if docker ps --format '{{.Names}}' 2>/dev/null | grep -q blasti-db; then
    local pg_user pg_db
    pg_user="$(grep '^POSTGRES_USER=' "$ENV_FILE" 2>/dev/null | cut -d= -f2-)"
    pg_db="$(grep '^POSTGRES_DB=' "$ENV_FILE" 2>/dev/null | cut -d= -f2-)"
    pg_user="${pg_user:-blasti}"; pg_db="${pg_db:-blasti}"
    for key in deploy.watcher.lastCheck deploy.last; do
      printf '%s:\n  ' "$key"
      docker exec blasti-db psql -U "$pg_user" -d "$pg_db" -Atc \
        "select value from \"SystemSetting\" where key='$key'" 2>/dev/null \
        || echo '(unavailable)'
      echo
    done
    echo 'recent events:'
    docker exec blasti-db psql -U "$pg_user" -d "$pg_db" -Atc \
      "select value from \"SystemSetting\" where key='deploy.events'" 2>/dev/null \
      | head -c 2000 || true
    echo
  else
    warn "blasti-db container not running — cannot read heartbeats (API still starting?)"
  fi
  echo
  echo "hint: the same status is visible in the web admin panel:"
  echo "      Public Apps Settings -> Auto-Deploy & Watcher Status"
}

# --------------------------------------------------------------------
# MODES: status / logs / firewall
# --------------------------------------------------------------------
cmd_status() {
  echo "── services ──────────────────────────────────────────"
  systemctl is-active blasti-api blasti-web caddy docker 2>/dev/null || true
  echo "── blasti-db container ───────────────────────────────"
  docker ps --filter name=blasti-db --format 'table {{.Names}}\t{{.Status}}\t{{.Ports}}' 2>/dev/null || true
  echo "── health (loopback) ─────────────────────────────────"
  curl -fsS --max-time 4 http://127.0.0.1:3003/api/health 2>/dev/null || echo 'API NOT HEALTHY'
  echo
  echo "── disk / memory ─────────────────────────────────────"
  df -h / | tail -1; free -h | head -2
}

cmd_logs() {
  local SVC="" FOLLOW=""
  while [ $# -gt 0 ]; do
    case "$1" in
      -f|--follow)  FOLLOW="1"; shift ;;
      api|web|db|caddy) SVC="$1"; shift ;;
      *) die "logs: unknown argument: $1 (use: api | web | db | caddy  [-f])" ;;
    esac
  done
  SVC="${SVC:-api}"
  case "$SVC" in
    api)   journalctl -u blasti-api -n 100 --no-pager ${FOLLOW:+-f} ;;
    web)   journalctl -u blasti-web -n 100 --no-pager ${FOLLOW:+-f} ;;
    caddy) journalctl -u caddy -n 100 --no-pager ${FOLLOW:+-f} ;;
    db)    docker logs --tail 100 ${FOLLOW:+-f} blasti-db ;;
  esac
}

cmd_firewall() {
  require_root "firewall"
  fix_oracle_firewall
  echo
  echo "── current INPUT rules (top 10) ──────────────────────"
  iptables -L INPUT -n --line-numbers | head -12
  security_list_notice
}

# --------------------------------------------------------------------
# dispatch (install is the default — bare `sudo bash deploy-oracle-vps.sh`
# and `sudo bash deploy-oracle-vps.sh --domain d.tz` both install)
# --------------------------------------------------------------------
if [ $# -eq 0 ]; then
  MODE="install"
else
  case "$1" in
    install|init|update|deploy|doctor|status|logs|firewall|\
    server-update|server-doctor|server-watch-install|server-watch-disable|server-watch-status|\
    watch-enable|watch-disable|watch-status|help|-h|--help)
      MODE="$1"; shift ;;
    -*) MODE="install" ;;   # options-only invocation → install
    *) die "unknown mode: $1 (try --help)" ;;
  esac
fi

case "$MODE" in
  install|init)  cmd_install "$@" ;;
  update|deploy|server-update) cmd_update "$@" ;;
  doctor|server-doctor)        cmd_doctor "$@" ;;
  watch-enable|server-watch-install)  cmd_watch_enable "$@" ;;
  watch-disable|server-watch-disable) cmd_watch_disable "$@" ;;
  watch-status|server-watch-status)   cmd_watch_status "$@" ;;
  status)        cmd_status "$@" ;;
  logs)          cmd_logs "$@" ;;
  firewall)      cmd_firewall "$@" ;;
  help|-h|--help) usage ;;
esac
