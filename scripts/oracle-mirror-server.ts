/**
 * Standalone ZERO-DB, ZERO-PII Oracle Public Mirror server (Channel 9.4 receiver).
 *
 * Runs on Oracle VPS (127.0.0.1:3004) as `blasti-oracle-mirror.service`:
 *   - ZERO PostgreSQL connection, ZERO personal secrets, ~25 MB RAM.
 *   - Receives outbound one-way allowlisted snapshots from the Algerian
 *     national node (`POST /api/dual-node/ingest`).
 *   - Serves read-only mirror at `GET /api/dual-node/public-mirror`.
 *   - Exposes machine-token-authenticated node telemetry & safe Debian package
 *     management for the Admin Server Info page (ZERO personal data):
 *       GET  /api/dual-node/node-info
 *       GET  /api/dual-node/packages
 *       POST /api/dual-node/packages/update
 *       POST /api/dual-node/packages/uninstall
 */

import { createHash, timingSafeEqual } from 'crypto'
import { spawn, spawnSync } from 'child_process'
import fs from 'fs'
import path from 'path'
import {
  collectNodeSnapshot,
  listInstalledPackages,
  updateSystemPackage,
  uninstallSystemPackage,
} from '../apps/api/src/lib/node-packages'

const HOST = process.env.HOST || '127.0.0.1'
const PORT = Number.parseInt(process.env.API_PORT || '3004', 10) || 3004
const MIRROR_DIR = path.resolve(process.env.BLASTI_PUBLIC_MIRROR_DIR || '/var/lib/blasti/public-mirror')
const SNAPSHOT_FILE = path.join(MIRROR_DIR, 'snapshot.json')
const EXPORTS_DIR = path.resolve(process.env.BLASTI_EXPORTS_DIR || '/var/lib/blasti/exports')
const DEPLOY_STATUS_FILE = path.join(EXPORTS_DIR, 'deploy-status.json')
const DEPLOY_LOG_FILE = '/var/log/blasti-oracle-deploy.log'
const DEPLOY_UNIT = 'blasti-oracle-web-build'

let deployRunning = false
let lastDeployTriggerAt = 0
let lastDeployMeta: {
  startedAt: string | null
  finishedAt: string | null
  exitCode: number | null
  source: string | null
  commit: string | null
  appDir: string | null
} = { startedAt: null, finishedAt: null, exitCode: null, source: null, commit: null, appDir: null }

const FORBIDDEN_PII_KEYS = new Set([
  'userid', 'ownerid', 'email', 'phonenumber', 'phone', 'passwordhash',
  'fcmtoken', 'devicetoken', 'devicefingerprint', 'ipaddress', 'requestip',
  'walkincustomername', 'fullname', 'fullnamear', 'fullnamefr',
  'nif', 'nis', 'rib', 'rc', 'taxid', 'nrc',
])

function sha256Hex(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex')
}

function verifyToken(received: string | null): boolean {
  const expected = (process.env.DUAL_NODE_PUSH_TOKEN || '').trim()
  if (!expected || !received) return false
  const a = Buffer.from(received.trim(), 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function verifyDeployToken(received: string | null): boolean {
  const expected = (process.env.BLASTI_DEPLOY_TOKEN || process.env.DEPLOY_TOKEN || '').trim()
  if (!expected || !received) return false
  const a = Buffer.from(received.trim(), 'utf8')
  const b = Buffer.from(expected, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

function resolveOracleAppDir(): string {
  const override = (process.env.ORACLE_APP_DIR || '').trim()
  if (override && fs.existsSync(path.join(override, 'scripts', 'deploy-oracle-node.sh'))) return override
  if (fs.existsSync('/opt/blasti-v0.8/scripts/deploy-oracle-node.sh')) return '/opt/blasti-v0.8'
  return '/opt/blasti'
}

function isDeployUnitActive(): boolean {
  try {
    const r = spawnSync('systemctl', ['is-active', '--quiet', DEPLOY_UNIT], { timeout: 3000 })
    return r.status === 0
  } catch {
    return false
  }
}

function readCurrentExportSha(): string | null {
  try {
    const txt = fs.readFileSync(path.join(EXPORTS_DIR, 'web-static.tar.gz.sha256'), 'utf8').trim()
    const sha = txt.split(/\s+/)[0] || ''
    return /^[0-9a-f]{64}$/i.test(sha) ? sha.toLowerCase() : null
  } catch {
    return null
  }
}

function readDeployStatus() {
  let fileStatus: Record<string, unknown> = {}
  try {
    fileStatus = JSON.parse(fs.readFileSync(DEPLOY_STATUS_FILE, 'utf8'))
  } catch { /* no status file yet */ }
  const active = deployRunning || isDeployUnitActive() || Boolean(fileStatus.running === true && isDeployUnitActive())
  return {
    running: active,
    startedAt: (fileStatus.startedAt as string | null) ?? lastDeployMeta.startedAt,
    finishedAt: (fileStatus.finishedAt as string | null) ?? lastDeployMeta.finishedAt,
    exitCode: (typeof fileStatus.exitCode === 'number' ? fileStatus.exitCode : lastDeployMeta.exitCode),
    source: (fileStatus.source as string | null) ?? lastDeployMeta.source,
    commit: (fileStatus.commit as string | null) ?? lastDeployMeta.commit,
    appDir: (fileStatus.appDir as string | null) ?? lastDeployMeta.appDir ?? resolveOracleAppDir(),
    sha256: readCurrentExportSha(),
    logFile: DEPLOY_LOG_FILE,
  }
}

function findForbiddenKey(value: unknown, trail = ''): string | null {
  if (!value || typeof value !== 'object') return null
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const hit = findForbiddenKey(value[i], `${trail}[${i}]`)
      if (hit) return hit
    }
    return null
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_PII_KEYS.has(k.toLowerCase())) return trail ? `${trail}.${k}` : k
    const hit = findForbiddenKey(v, trail ? `${trail}.${k}` : k)
    if (hit) return hit
  }
  return null
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
    },
  })
}

Bun.serve({
  hostname: HOST,
  port: PORT,
  async fetch(req) {
    const url = new URL(req.url)

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/api/dual-node/status')) {
      return json({
        status: 'ok',
        role: 'oracle',
        mirrorSnapshotPresent: fs.existsSync(SNAPSHOT_FILE),
        kAnonymityThreshold: 5,
      })
    }

    if (req.method === 'POST' && url.pathname === '/api/dual-node/ingest') {
      if (!verifyToken(req.headers.get('x-dual-node-token'))) {
        return json({ success: false, error: 'Unauthorized machine token' }, 401)
      }
      const raw = await req.text()
      const digest = sha256Hex(raw)
      const expected = (req.headers.get('x-payload-sha256') || '').trim().toLowerCase()
      if (expected && expected !== digest) {
        return json({ success: false, error: 'SHA-256 mismatch' }, 400)
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(raw)
      } catch {
        return json({ success: false, error: 'Invalid JSON payload' }, 400)
      }
      const leak = findForbiddenKey(parsed)
      if (leak) {
        console.error(`[oracle-mirror] REJECTED forbidden PII key="${leak}" sha256=${digest}`)
        return json({ success: false, error: `Rejected by PII guard: ${leak}` }, 422)
      }
      await fs.promises.mkdir(MIRROR_DIR, { recursive: true })
      const tmp = `${SNAPSHOT_FILE}.tmp`
      await fs.promises.writeFile(tmp, raw, 'utf8')
      await fs.promises.rename(tmp, SNAPSHOT_FILE)
      console.log(`[oracle-mirror] ingest ok bytes=${Buffer.byteLength(raw, 'utf8')} sha256=${digest}`)
      return json({ success: true, bytes: Buffer.byteLength(raw, 'utf8'), sha256: digest })
    }

    if (req.method === 'GET' && url.pathname === '/api/dual-node/public-mirror') {
      if (!fs.existsSync(SNAPSHOT_FILE)) {
        return json({ success: false, error: 'No public snapshot ingested yet' }, 404)
      }
      const raw = await fs.promises.readFile(SNAPSHOT_FILE, 'utf8')
      return new Response(raw, {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Cache-Control': 'public, max-age=60',
          'X-Content-Type-Options': 'nosniff',
        },
      })
    }

    // ── Machine-token-protected node telemetry & safe package ops ──
    if (url.pathname === '/api/dual-node/node-info' && req.method === 'GET') {
      if (!verifyToken(req.headers.get('x-dual-node-token'))) {
        return json({ success: false, error: 'Unauthorized machine token' }, 401)
      }
      const snapshot = await collectNodeSnapshot('oracle')
      return json({ success: true, node: snapshot })
    }

    if (url.pathname === '/api/dual-node/packages' && req.method === 'GET') {
      if (!verifyToken(req.headers.get('x-dual-node-token'))) {
        return json({ success: false, error: 'Unauthorized machine token' }, 401)
      }
      const packages = await listInstalledPackages()
      return json({ success: true, node: 'oracle', packages })
    }

    if (url.pathname === '/api/dual-node/packages/update' && req.method === 'POST') {
      if (!verifyToken(req.headers.get('x-dual-node-token'))) {
        return json({ success: false, error: 'Unauthorized machine token' }, 401)
      }
      const body = (await req.json().catch(() => ({}))) as { packageName?: string }
      const result = await updateSystemPackage(String(body.packageName || ''))
      return json(result, result.success ? 200 : (result.statusCode || 500))
    }

    if (url.pathname === '/api/dual-node/packages/uninstall' && req.method === 'POST') {
      if (!verifyToken(req.headers.get('x-dual-node-token'))) {
        return json({ success: false, error: 'Unauthorized machine token' }, 401)
      }
      const body = (await req.json().catch(() => ({}))) as { packageName?: string }
      const result = await uninstallSystemPackage(String(body.packageName || ''))
      return json(result, result.success ? 200 : (result.statusCode || 500))
    }

    // ── CI / Dual-Node web-export deploy trigger (x-deploy-token ONLY — NO SSH keys in GitHub) ──
    if (url.pathname === '/api/dual-node/deploy-status' && req.method === 'GET') {
      if (!verifyDeployToken(req.headers.get('x-deploy-token'))) {
        return json({ success: false, error: 'Unauthorized deploy token' }, 401)
      }
      return json({ success: true, ...readDeployStatus() })
    }

    if (url.pathname === '/api/dual-node/deploy-trigger' && req.method === 'POST') {
      if (!verifyDeployToken(req.headers.get('x-deploy-token'))) {
        return json({ success: false, error: 'Unauthorized deploy token' }, 401)
      }
      const body = (await req.json().catch(() => ({}))) as { source?: string; commit?: string }
      const source = typeof body.source === 'string' && /^[A-Za-z0-9._-]{1,64}$/.test(body.source) ? body.source : 'external'
      const commit = typeof body.commit === 'string' && /^[0-9a-f]{7,64}$/i.test(body.commit) ? body.commit : null
      const appDir = resolveOracleAppDir()
      const scriptPath = path.join(appDir, 'scripts', 'deploy-oracle-node.sh')
      if (!fs.existsSync(scriptPath)) {
        return json({ success: false, error: `Missing ${scriptPath}` }, 500)
      }
      if (deployRunning || isDeployUnitActive()) {
        return json({ success: true, started: false, reason: 'deploy_in_progress', appDir })
      }
      if (Date.now() - lastDeployTriggerAt < 20_000) {
        return json({ success: true, started: false, reason: 'recent_trigger', appDir })
      }

      const startedAt = new Date().toISOString()
      lastDeployTriggerAt = Date.now()
      lastDeployMeta = { startedAt, finishedAt: null, exitCode: null, source, commit, appDir }
      await fs.promises.mkdir(EXPORTS_DIR, { recursive: true })
      await fs.promises.writeFile(
        DEPLOY_STATUS_FILE,
        JSON.stringify({ running: true, startedAt, finishedAt: null, exitCode: null, source, commit, appDir }, null, 2) + '\n',
        'utf8',
      )

      const runner = [
        `set -uo pipefail`,
        `exec >>"${DEPLOY_LOG_FILE}" 2>&1`,
        `echo "=== [${startedAt}] Oracle build-web started (source=${source} commit=${commit || 'HEAD'} dir=${appDir}) ==="`,
        `export PATH="/root/.bun/bin:/usr/local/bin:/usr/bin:/bin:$PATH"`,
        `rc=0`,
        `bash "${scriptPath}" build-web --dir "${appDir}" || rc=$?`,
        `fin="$(date -u +%Y-%m-%dT%H:%M:%SZ)"`,
        `sha="$(awk '{print $1}' "${EXPORTS_DIR}/web-static.tar.gz.sha256" 2>/dev/null || true)"`,
        `printf '{"running":false,"startedAt":"%s","finishedAt":"%s","exitCode":%d,"source":"%s","commit":%s,"appDir":"%s","sha256":%s}\n' "${startedAt}" "$fin" "$rc" "${source}" '${commit ? `"${commit}"` : 'null'}' "${appDir}" "$( [ -n "$sha" ] && printf '"%s"' "$sha" || printf 'null' )" > "${DEPLOY_STATUS_FILE}.tmp"`,
        `mv "${DEPLOY_STATUS_FILE}.tmp" "${DEPLOY_STATUS_FILE}"`,
        `echo "=== [$fin] Oracle build-web finished rc=$rc ==="`,
        `exit "$rc"`,
      ].join('\n')

      // MUST run in a separate transient systemd unit so `next build` is NOT capped by
      // blasti-oracle-mirror.service's MemoryMax=160M cgroup limit.
      const sr = spawnSync('systemd-run', [
        '--collect',
        `--unit=${DEPLOY_UNIT}`,
        `--description=BLASTI Oracle web-export build (${source})`,
        'bash', '-c', runner,
      ], { timeout: 15_000, encoding: 'utf8' })

      if (sr.status !== 0) {
        const stderr = String(sr.stderr || '').trim()
        if (/already loaded|already exists/i.test(stderr)) {
          return json({ success: true, started: false, reason: 'deploy_in_progress', appDir })
        }
        // Fallback detached spawn
        const child = spawn('bash', ['-c', runner], { detached: true, stdio: 'ignore' })
        child.unref()
      }

      console.log(`[oracle-mirror] deploy-trigger started unit=${DEPLOY_UNIT} source=${source} dir=${appDir}`)
      return json({ success: true, started: true, status: 'running', appDir, logFile: DEPLOY_LOG_FILE })
    }

    return json({ success: false, error: 'Not found' }, 404)
  },
})

console.log(`[oracle-mirror] listening on http://${HOST}:${PORT} (ZERO-DB, ZERO-PII)`)
