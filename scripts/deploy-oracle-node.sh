#!/usr/bin/env bash
# ====================================================================
# BLASTI — ORACLE PUBLIC-ONLY NODE deploy (العقدة العمومية — أوراكل)
# ====================================================================
# Implements the dual-node architecture target state (v6 §9, §10.1, §12.2, §13):
#
#   THIS NODE IS STRICTLY NON-PERSONAL (ZERO personal data stored, processed,
#   or proxied here once cutover completes — Law 18-07 Art. 44):
#     • Builds the static web export (`NEXT_PUBLIC_API_URL=https://blastidz.online`)
#       and exposes `/exports/web-static.tar.gz` + `.sha256` (DEPLOY_TOKEN-gated)
#       for the Algerian national node to pull.
#     • Hosts binary installers & delta patches under `downloads.blastidz.online`.
#     • Runs a read-only public mirror endpoint (`BLASTI_ROLE=oracle`) fed ONLY
#       via outbound Channel 9.4 from the Algerian national node (`k >= 5`).
#     • NO PostgreSQL personal DB, NO NEXTAUTH_SECRET, NO ENCRYPTION_KEY,
#       NO Caddy access logs with visitor IPs.
#
# TEST / TRANSITION NOTE:
#   Keeps `blastidz.online` (.online) as requested for the test/transition phase.
#   For full commercial e-commerce compliance (Law 18-05 Art. 8), migrate the
#   public domain to a `.dz` domain hosted inside Algeria.
#
# USAGE (on Oracle VPS, as root):
#   sudo bash scripts/deploy-oracle-node.sh install --domain downloads.blastidz.online --api-origin https://blastidz.online
#   sudo bash scripts/deploy-oracle-node.sh build-web    # rebuild static web export + sha256
#   sudo bash scripts/deploy-oracle-node.sh status
# ====================================================================
set -euo pipefail

REPO_DEFAULT="https://github.com/raizel820/BLASTI-MULTI-PLATFORM.git"
BRANCH_DEFAULT="master"
DIR_DEFAULT="/opt/blasti"
ENV_FILE="/etc/blasti/oracle.env"
EXPORTS_DIR="/var/lib/blasti/exports"
DOWNLOADS_DIR="/var/lib/blasti/downloads"
MIRROR_DIR="/var/lib/blasti/public-mirror"

log()  { printf '\033[1;36m[oracle]\033[0m %s\n' "$*"; }
ok()   { printf '\033[1;32m[  ok  ]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[ warn ]\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m[FAIL  ]\033[0m %s\n' "$*" >&2; exit 1; }

DOMAIN="downloads.blastidz.online"
API_ORIGIN="https://blastidz.online"
REPO="$REPO_DEFAULT"
BRANCH="$BRANCH_DEFAULT"
DIR="$DIR_DEFAULT"
TARGET_COMMIT=""
MODE="${1:-install}"
shift 2>/dev/null || true

while [ $# -gt 0 ]; do
  case "$1" in
    --domain)     DOMAIN="${2:?}"; shift 2 ;;
    --api-origin) API_ORIGIN="${2:?}"; shift 2 ;;
    --repo)       REPO="${2:?}"; shift 2 ;;
    --branch)     BRANCH="${2:?}"; shift 2 ;;
    --dir)        DIR="${2:?}"; shift 2 ;;
    --commit)     TARGET_COMMIT="${2:?}"; shift 2 ;;
    *) die "unknown argument: $1" ;;
  esac
done

[ "$(id -u)" = "0" ] || die "run as root (sudo)"

# Note: ensure Bun is installed on Oracle before running `install` (`curl -fsSL https://bun.sh/install | bash`).
write_oracle_env() {
  mkdir -p /etc/blasti "$EXPORTS_DIR" "$DOWNLOADS_DIR" "$MIRROR_DIR"
  if [ -f "$ENV_FILE" ]; then
    warn "$ENV_FILE exists — keeping existing secrets"
    return 0
  fi
  local deploy_tok push_tok
  deploy_tok="$(openssl rand -hex 32)"
  push_tok="$(openssl rand -hex 32)"
  cat > "$ENV_FILE" <<ENVEOF
# BLASTI — ORACLE PUBLIC-ONLY NODE (/etc/blasti/oracle.env)
# ZERO personal data secrets allowed here (NO DATABASE_URL to Algeria,
# NO NEXTAUTH_SECRET, NO ENCRYPTION_KEY, NO SMS/Email user credentials).
NODE_ENV=production
BLASTI_ROLE=oracle
HOST=127.0.0.1
API_PORT=3004
NEXT_PUBLIC_API_URL=$API_ORIGIN
BLASTI_PUBLIC_MIRROR_DIR=$MIRROR_DIR
DEPLOY_TOKEN=$deploy_tok
DUAL_NODE_PUSH_TOKEN=$push_tok
ENVEOF
  chmod 600 "$ENV_FILE"
  ok "$ENV_FILE created — copy DEPLOY_TOKEN and DUAL_NODE_PUSH_TOKEN to National Node /etc/blasti/blasti.env"
}

build_web_export() {
  log "building static web export (NEXT_PUBLIC_API_URL=$API_ORIGIN) ..."
  if [ -d "$DIR/.git" ]; then
    git -C "$DIR" fetch origin "$BRANCH"
    if [ -n "$TARGET_COMMIT" ]; then
      if ! git -C "$DIR" cat-file -e "${TARGET_COMMIT}^{commit}" 2>/dev/null; then
        git -C "$DIR" fetch origin "$TARGET_COMMIT" || die "requested commit $TARGET_COMMIT not reachable on origin"
      fi
      git -C "$DIR" reset --hard "$TARGET_COMMIT"
    else
      git -C "$DIR" reset --hard "origin/$BRANCH"
    fi
  elif [ "${ALLOW_NON_GIT_BUILD:-0}" = "1" ] && [ -d "$DIR/apps/web" ]; then
    warn "$DIR is not a git checkout — proceeding ONLY because ALLOW_NON_GIT_BUILD=1"
  elif [ ! -d "$DIR/apps/web" ]; then
    git clone --depth 1 --branch "$BRANCH" "$REPO" "$DIR"
    if [ -n "$TARGET_COMMIT" ]; then
      git -C "$DIR" fetch origin "$TARGET_COMMIT" || true
      git -C "$DIR" reset --hard "$TARGET_COMMIT"
    fi
  else
    die "$DIR is not a git checkout — refusing to build stale source tree (convert $DIR to a git clone of $REPO or pass ALLOW_NON_GIT_BUILD=1 for local testing)"
  fi

  local built_commit="" built_version="" built_at
  built_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  if [ -d "$DIR/.git" ]; then
    built_commit="$(git -C "$DIR" rev-parse HEAD)"
    if [ -n "$TARGET_COMMIT" ]; then
      case "$built_commit" in
        "$TARGET_COMMIT"*) ;;
        *) die "built commit ($built_commit) does not match requested --commit ($TARGET_COMMIT)" ;;
      esac
    fi
  fi
  built_version="$(node -e "
    const fs = require('fs');
    const p = process.argv[1];
    try {
      const m = fs.readFileSync(p + '/apps/web/src/lib/version.ts', 'utf8').match(/APP_VERSION\\s*=\\s*['\"]([^'\"]+)['\"]/);
      if (m) { console.log(m[1]); process.exit(0); }
    } catch {}
    try {
      console.log(JSON.parse(fs.readFileSync(p + '/apps/web/package.json', 'utf8')).version || '');
    } catch { console.log(''); }
  " "$DIR")"
  log "source verified: commit=${built_commit:-non-git} version=${built_version:-unknown}"

  ( cd "$DIR" && bun install --frozen-lockfile )
  ( cd "$DIR" && BLASTI_EDITION=direct NEXT_PUBLIC_API_URL="$API_ORIGIN" NEXT_TELEMETRY_DISABLED=1 bun run build:export )

  mkdir -p "$EXPORTS_DIR"
  node -e "
    const fs = require('fs');
    const [outFile, metaFile, commit, version, builtAt, branch] = process.argv.slice(1);
    const meta = JSON.stringify({ commit: commit || null, version: version || null, builtAt, branch, edition: 'direct' }, null, 2) + '\n';
    fs.writeFileSync(outFile, meta, 'utf8');
    fs.writeFileSync(metaFile, meta, 'utf8');
  " "$DIR/apps/web/out/blasti-build-info.json" "$EXPORTS_DIR/web-static.tar.gz.meta.json.tmp" "$built_commit" "$built_version" "$built_at" "$BRANCH"
  mv "$EXPORTS_DIR/web-static.tar.gz.meta.json.tmp" "$EXPORTS_DIR/web-static.tar.gz.meta.json"

  tar -czf "$EXPORTS_DIR/web-static.tar.gz.tmp" -C "$DIR/apps/web/out" .
  mv "$EXPORTS_DIR/web-static.tar.gz.tmp" "$EXPORTS_DIR/web-static.tar.gz"
  ( cd "$EXPORTS_DIR" && sha256sum web-static.tar.gz > web-static.tar.gz.sha256 )
  ok "static web export ready at $EXPORTS_DIR/web-static.tar.gz (commit=${built_commit:-non-git} version=${built_version:-unknown})"
}

render_oracle_caddy() {
  log "rendering Oracle Caddyfile (ZERO access logs, public exports & downloads only) ..."
  local deploy_tok
  deploy_tok="$(grep -E '^DEPLOY_TOKEN=' "$ENV_FILE" | cut -d= -f2-)"
  [ -n "$deploy_tok" ] || die "DEPLOY_TOKEN empty in $ENV_FILE"
  cat > /etc/caddy/Caddyfile <<CADDYEOF
{
\t# Law 18-07: Oracle holds NO personal access logs (no visitor IPs on disk).
\tadmin 127.0.0.1:2019
}

$DOMAIN {
\tencode zstd gzip

\theader {
\t\tX-Content-Type-Options "nosniff"
\t\tX-Frame-Options "DENY"
\t\tReferrer-Policy "strict-origin-when-cross-origin"
\t\tStrict-Transport-Security "max-age=31536000; includeSubDomains"
\t\tdefer
\t}

\t# One-way Channel 9.4 ingest endpoint (machine-token authenticated)
\thandle /api/dual-node/* {
\t\treverse_proxy 127.0.0.1:3004
\t}

\t# Token-protected static web export for the Algerian national node
\thandle /exports/* {
\t\t@authed header x-deploy-token $deploy_tok
\t\thandle @authed {
\t\t\turi strip_prefix /exports
\t\t\troot * $EXPORTS_DIR
\t\t\tfile_server
\t\t}
\t\trespond 401
\t}

\t# Public installer & delta patch downloads (non-personal binaries)
\thandle {
\t\troot * $DOWNLOADS_DIR
\t\tfile_server
\t}
}
CADDYEOF
  caddy validate --adapter caddyfile --config /etc/caddy/Caddyfile >/dev/null
  systemctl reload caddy || systemctl restart caddy
  ok "Oracle Caddy live for $DOMAIN (no access logs)"
}

write_oracle_mirror_unit() {
  log "writing blasti-oracle-mirror.service (ZERO-DB, ZERO-PII Channel 9.4 receiver on 127.0.0.1:3004) ..."
  cat > /etc/systemd/system/blasti-oracle-mirror.service <<EOF
[Unit]
Description=BLASTI Oracle Public Mirror (Channel 9.4 receiver — ZERO-DB, ZERO-PII)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=$ENV_FILE
WorkingDirectory=$DIR
ExecStart=/usr/local/bin/bun scripts/oracle-mirror-server.ts
Restart=always
RestartSec=3
NoNewPrivileges=true
PrivateTmp=true
# Note: ProtectSystem=full omitted so machine-token package update/uninstall API can run apt-get.
MemoryMax=1G

[Install]
WantedBy=multi-user.target
EOF
  systemctl daemon-reload
  systemctl enable --now blasti-oracle-mirror.service
  sleep 1
  curl -sf -m 3 http://127.0.0.1:3004/health >/dev/null && ok "oracle mirror healthy on 127.0.0.1:3004" \
    || die "blasti-oracle-mirror.service failed /health check"
}

case "$MODE" in
  install)
    write_oracle_env
    build_web_export
    write_oracle_mirror_unit
    render_oracle_caddy
    ok "═══ ORACLE PUBLIC-ONLY NODE (0.8.00) READY ═══"
    echo "  Next: copy DEPLOY_TOKEN & DUAL_NODE_PUSH_TOKEN into National Node /etc/blasti/blasti.env"
    ;;
  build-web)
    build_web_export
    ;;
  status)
    ls -lh "$EXPORTS_DIR" "$MIRROR_DIR" "$DOWNLOADS_DIR" 2>/dev/null || true
    systemctl is-active blasti-oracle-mirror.service caddy || true
    ;;
  *)
    die "usage: $0 {install|build-web|status} [--domain ...] [--api-origin ...]"
    ;;
esac
