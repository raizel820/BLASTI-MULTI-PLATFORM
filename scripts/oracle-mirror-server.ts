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
import {
  resolveJavaHome,
  resolveAndroidSdk,
  resolveKeytool,
  resolveApksignerArgv,
  resolveVendoredApksignerJar,
  jdkMajorVersion,
} from '../apps/api/src/lib/android-env'
import {
  readSigningConfig,
  resolveSigningSource,
  verifyKeystore,
  updateVerificationState,
  signingKeyDir,
  signingSecurityStatus,
} from '../apps/api/src/lib/signing-config'
import { verifyAndroidArtifactSignature } from '../apps/api/src/lib/apk-signature'
import os from 'os'

const HOST = process.env.HOST || '127.0.0.1'
const PORT = Number.parseInt(process.env.API_PORT || '3004', 10) || 3004
const MIRROR_DIR = path.resolve(process.env.BLASTI_PUBLIC_MIRROR_DIR || '/var/lib/blasti/public-mirror')
const SNAPSHOT_FILE = path.join(MIRROR_DIR, 'snapshot.json')
const EXPORTS_DIR = path.resolve(process.env.BLASTI_EXPORTS_DIR || '/var/lib/blasti/exports')
const DEPLOY_STATUS_FILE = path.join(EXPORTS_DIR, 'deploy-status.json')
const EXPORT_META_FILE = path.join(EXPORTS_DIR, 'web-static.tar.gz.meta.json')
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
  requestedCommit: string | null
  version: string | null
  appDir: string | null
} = {
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  source: null,
  commit: null,
  requestedCommit: null,
  version: null,
  appDir: null,
}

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

/**
 * 0.8.10 — Resolve the directory holding `blasti-release-signing.json` and
 * `.android-env.json` on Oracle. Verified live on 2026-12-30: both live in
 * `/opt/blasti` (while `/opt/blasti-v0.8` holds the v0.8 build tree), and the
 * keystore + master key live under `/root/.blasti/`.
 */
function resolveOracleSigningAndroidDir(appDir: string): string {
  const override = (process.env.BLASTI_ANDROID_DIR || '').trim()
  if (override && fs.existsSync(path.join(override, 'blasti-release-signing.json'))) return override
  const primary = path.join(appDir, 'apps', 'mobile', 'android')
  if (fs.existsSync(path.join(primary, 'blasti-release-signing.json'))) return primary
  const legacy = '/opt/blasti/apps/mobile/android'
  if (fs.existsSync(path.join(legacy, 'blasti-release-signing.json'))) return legacy
  return primary
}

function resolveOracleToolchainRoot(appDir: string): string {
  if (fs.existsSync(path.join(appDir, '.android-env.json'))) return appDir
  if (fs.existsSync('/opt/blasti/.android-env.json')) return '/opt/blasti'
  return appDir
}

function withOracleSigningEnv<T>(appDir: string, fn: () => T): T {
  const prevAndroidDir = process.env.BLASTI_ANDROID_DIR
  const prevRepoRoot = process.env.BLASTI_REPO_ROOT
  process.env.BLASTI_ANDROID_DIR = resolveOracleSigningAndroidDir(appDir)
  process.env.BLASTI_REPO_ROOT = resolveOracleToolchainRoot(appDir)
  try {
    return fn()
  } finally {
    if (prevAndroidDir === undefined) delete process.env.BLASTI_ANDROID_DIR
    else process.env.BLASTI_ANDROID_DIR = prevAndroidDir
    if (prevRepoRoot === undefined) delete process.env.BLASTI_REPO_ROOT
    else process.env.BLASTI_REPO_ROOT = prevRepoRoot
  }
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

function readExportMeta(): { commit: string | null; version: string | null; builtAt: string | null } {
  try {
    const j = JSON.parse(fs.readFileSync(EXPORT_META_FILE, 'utf8')) as Record<string, unknown>
    return {
      commit: typeof j.commit === 'string' && j.commit ? j.commit : null,
      version: typeof j.version === 'string' && j.version ? j.version : null,
      builtAt: typeof j.builtAt === 'string' && j.builtAt ? j.builtAt : null,
    }
  } catch {
    return { commit: null, version: null, builtAt: null }
  }
}

function readDeployStatus() {
  let fileStatus: Record<string, unknown> = {}
  try {
    fileStatus = JSON.parse(fs.readFileSync(DEPLOY_STATUS_FILE, 'utf8'))
  } catch { /* no status file yet */ }
  const exportMeta = readExportMeta()
  const active = deployRunning || isDeployUnitActive() || Boolean(fileStatus.running === true && isDeployUnitActive())
  return {
    running: active,
    startedAt: (fileStatus.startedAt as string | null) ?? lastDeployMeta.startedAt,
    finishedAt: (fileStatus.finishedAt as string | null) ?? lastDeployMeta.finishedAt,
    exitCode: (typeof fileStatus.exitCode === 'number' ? fileStatus.exitCode : lastDeployMeta.exitCode),
    source: (fileStatus.source as string | null) ?? lastDeployMeta.source,
    commit: (fileStatus.commit as string | null) ?? exportMeta.commit ?? lastDeployMeta.commit,
    requestedCommit: (fileStatus.requestedCommit as string | null) ?? lastDeployMeta.requestedCommit,
    version: (fileStatus.version as string | null) ?? exportMeta.version ?? lastDeployMeta.version,
    exportBuiltAt: exportMeta.builtAt,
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
      lastDeployMeta = {
        startedAt,
        finishedAt: null,
        exitCode: null,
        source,
        commit: null,
        requestedCommit: commit,
        version: null,
        appDir,
      }
      await fs.promises.mkdir(EXPORTS_DIR, { recursive: true })
      await fs.promises.writeFile(
        DEPLOY_STATUS_FILE,
        JSON.stringify({ running: true, startedAt, finishedAt: null, exitCode: null, source, commit: null, requestedCommit: commit, version: null, appDir }, null, 2) + '\n',
        'utf8',
      )

      const commitArg = commit ? ` --commit "${commit}"` : ''
      const runner = [
        `set -uo pipefail`,
        `exec >>"${DEPLOY_LOG_FILE}" 2>&1`,
        `echo "=== [${startedAt}] Oracle build-web started (source=${source} requestedCommit=${commit || 'HEAD'} dir=${appDir}) ==="`,
        `export PATH="/root/.bun/bin:/usr/local/bin:/usr/bin:/bin:$PATH"`,
        `rc=0`,
        `bash "${scriptPath}" build-web --dir "${appDir}"${commitArg} || rc=$?`,
        `fin="$(date -u +%Y-%m-%dT%H:%M:%SZ)"`,
        `sha="$(awk '{print $1}' "${EXPORTS_DIR}/web-static.tar.gz.sha256" 2>/dev/null || true)"`,
        `ST_STARTED="${startedAt}" ST_FIN="$fin" ST_RC="$rc" ST_SRC="${source}" ST_REQ="${commit || ''}" ST_DIR="${appDir}" ST_SHA="$sha" ST_META="${EXPORT_META_FILE}" ST_OUT="${DEPLOY_STATUS_FILE}" node -e '`,
        `  const fs = require("fs");`,
        `  let meta = {};`,
        `  try { meta = JSON.parse(fs.readFileSync(process.env.ST_META, "utf8")); } catch {}`,
        `  const rc = Number.parseInt(process.env.ST_RC || "1", 10);`,
        `  const status = {`,
        `    running: false,`,
        `    startedAt: process.env.ST_STARTED,`,
        `    finishedAt: process.env.ST_FIN,`,
        `    exitCode: Number.isFinite(rc) ? rc : 1,`,
        `    source: process.env.ST_SRC,`,
        `    requestedCommit: process.env.ST_REQ || null,`,
        `    commit: typeof meta.commit === "string" && meta.commit ? meta.commit : null,`,
        `    version: typeof meta.version === "string" && meta.version ? meta.version : null,`,
        `    appDir: process.env.ST_DIR,`,
        `    sha256: process.env.ST_SHA || null,`,
        `  };`,
        `  fs.writeFileSync(process.env.ST_OUT + ".tmp", JSON.stringify(status, null, 2) + "\\n", "utf8");`,
        `  fs.renameSync(process.env.ST_OUT + ".tmp", process.env.ST_OUT);`,
        `'`,
        `echo "=== [$fin] Oracle build-web finished rc=$rc ==="`,
        `exit "$rc"`,
      ].join('\n')

      // MUST run in a separate transient systemd unit so `next build` is NOT capped by
      // blasti-oracle-mirror.service's memory limit.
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

    // ── Oracle-native Android signing endpoints (0.8.10 — x-deploy-token ONLY) ──
    if (url.pathname === '/api/dual-node/signing/status' && req.method === 'GET') {
      if (!verifyDeployToken(req.headers.get('x-deploy-token'))) {
        return json({ success: false, error: 'Unauthorized deploy token' }, 401)
      }
      const appDir = resolveOracleAppDir()
      const toolchainRoot = resolveOracleToolchainRoot(appDir)
      const androidDir = resolveOracleSigningAndroidDir(appDir)
      const javaHome = resolveJavaHome(toolchainRoot)
      const jdkMajor = jdkMajorVersion(javaHome)
      const sdkDir = resolveAndroidSdk(androidDir, toolchainRoot)
      const keytoolPath = resolveKeytool(toolchainRoot)
      const jarsignerPath = javaHome && fs.existsSync(path.join(javaHome, 'bin', 'jarsigner'))
        ? path.join(javaHome, 'bin', 'jarsigner')
        : (spawnSync('which', ['jarsigner'], { encoding: 'utf8' }).status === 0 ? 'jarsigner' : null)
      const apksignerArgv = resolveApksignerArgv(androidDir, appDir) || resolveApksignerArgv(androidDir, toolchainRoot)
      const vendoredJar = resolveVendoredApksignerJar(appDir) || resolveVendoredApksignerJar(toolchainRoot)
      const { res, buildSource, security } = withOracleSigningEnv(appDir, () => ({
        res: readSigningConfig(),
        buildSource: resolveSigningSource(),
        security: signingSecurityStatus(),
      }))
      const keyDir = signingKeyDir()
      let rawKeystoreFiles: string[] = []
      try {
        rawKeystoreFiles = fs.readdirSync(keyDir).filter((f) => /\.(jks|keystore|p12)$/i.test(f))
      } catch { /* dir missing */ }

      return json({
        success: true,
        executionNode: 'oracle',
        configured: Boolean(res),
        signing: res
          ? {
              fileName: res.config.originalName || path.basename(res.keystorePath),
              storedAs: path.basename(res.keystorePath),
              fileSize: (() => { try { return fs.statSync(res.keystorePath).size } catch { return null } })(),
              storeType: res.config.storeType,
              keyAlias: res.config.keyAlias,
              storePasswordSet: res.secrets.storePassword.length > 0,
              keyPasswordSet: res.secrets.keyPassword.length > 0,
              sha256: res.config.sha256 || null,
              verified: res.config.verified ?? null,
              updatedAt: res.config.updatedAt || null,
            }
          : null,
        buildSource,
        stableKeyPresent: fs.existsSync(path.join(androidDir, 'app', 'blasti-signing.p12')),
        rawKeystoreFiles,
        security,
        migrationWarnings: res?.warnings ?? [],
        javaAvailable: Boolean(javaHome),
        javaVersion: jdkMajor ? String(jdkMajor) : null,
        sdkAvailable: Boolean(sdkDir),
        keytoolAvailable: Boolean(keytoolPath),
        jarsignerAvailable: Boolean(jarsignerPath),
        apksignerAvailable: Boolean(apksignerArgv),
        apksignerSource: apksignerArgv
          ? (vendoredJar && apksignerArgv.includes(vendoredJar) ? 'vendored-jar' : 'sdk-build-tools')
          : null,
        checkedAt: new Date().toISOString(),
      })
    }

    if (url.pathname === '/api/dual-node/signing/verify' && req.method === 'POST') {
      if (!verifyDeployToken(req.headers.get('x-deploy-token'))) {
        return json({ success: false, error: 'Unauthorized deploy token' }, 401)
      }
      const appDir = resolveOracleAppDir()
      const toolchainRoot = resolveOracleToolchainRoot(appDir)
      const res = withOracleSigningEnv(appDir, () => readSigningConfig())
      if (!res) {
        return json({
          success: false,
          error: 'No signing config (blasti-release-signing.json) is configured on Oracle yet — upload the key in Admin → App Signing.',
        }, 400)
      }
      if (!resolveKeytool(toolchainRoot)) {
        return json({ success: false, error: 'keytool is not available on Oracle node.' }, 400)
      }
      const tmp = path.join(path.dirname(res.keystorePath), `.verify-${Date.now()}${path.extname(res.keystorePath) || '.jks'}`)
      fs.writeFileSync(tmp, fs.readFileSync(res.keystorePath), { mode: 0o600 })
      try {
        const v = withOracleSigningEnv(appDir, () => verifyKeystore(
          tmp,
          res.config.storeType,
          res.secrets.storePassword,
          res.config.keyAlias,
          res.secrets.keyPassword || res.secrets.storePassword,
        ))
        if (!v.ok) {
          withOracleSigningEnv(appDir, () => updateVerificationState(false))
          return json({ success: false, error: v.error || 'Keystore verification failed on Oracle.' }, 400)
        }
        withOracleSigningEnv(appDir, () => updateVerificationState(true, v.sha256))
        return json({
          success: true,
          message: 'Signing key verified on Oracle node.',
          sha256: v.sha256 || null,
          executionNode: 'oracle',
        })
      } finally {
        try { fs.rmSync(tmp, { force: true }) } catch { /* cleanup best-effort */ }
      }
    }

    if (url.pathname === '/api/dual-node/signing/verify-artifact' && req.method === 'POST') {
      if (!verifyDeployToken(req.headers.get('x-deploy-token'))) {
        return json({ success: false, error: 'Unauthorized deploy token' }, 401)
      }
      const appDir = resolveOracleAppDir()
      const toolchainRoot = resolveOracleToolchainRoot(appDir)
      const form = await req.formData().catch(() => null)
      const file = form?.get('file') as File | null
      const kind = String(form?.get('kind') ?? '').trim()
      if (!file || (kind !== 'apk' && kind !== 'aab')) {
        return json({ success: false, error: 'Expected multipart fields: file and kind (apk|aab)' }, 400)
      }
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blasti-oracle-verify-'))
      try {
        const artifactPath = path.join(workDir, `artifact.${kind}`)
        fs.writeFileSync(artifactPath, Buffer.from(await file.arrayBuffer()))
        const sigCheck = withOracleSigningEnv(appDir, () =>
          verifyAndroidArtifactSignature(kind, artifactPath, toolchainRoot),
        )
        return json({
          success: true,
          executionNode: 'oracle',
          result: sigCheck,
        })
      } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }) } catch { /* cleanup best-effort */ }
      }
    }

    if (url.pathname === '/api/dual-node/signing/sign-artifact' && req.method === 'POST') {
      if (!verifyDeployToken(req.headers.get('x-deploy-token'))) {
        return json({ success: false, error: 'Unauthorized deploy token' }, 401)
      }
      const appDir = resolveOracleAppDir()
      const toolchainRoot = resolveOracleToolchainRoot(appDir)
      const androidDir = resolveOracleSigningAndroidDir(appDir)
      const res = withOracleSigningEnv(appDir, () => readSigningConfig())
      if (!res || !fs.existsSync(res.keystorePath) || !res.secrets.storePassword) {
        return json({
          success: false,
          error: 'No hardened signing config/keystore resolves on Oracle node (upload key + password config first).',
        }, 400)
      }
      const form = await req.formData().catch(() => null)
      const file = form?.get('file') as File | null
      const kind = String(form?.get('kind') ?? '').trim()
      if (!file || (kind !== 'release-apk' && kind !== 'release-aab')) {
        return json({ success: false, error: 'Expected multipart fields: file and kind (release-apk|release-aab)' }, 400)
      }
      const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blasti-oracle-sign-'))
      try {
        const ext = kind === 'release-aab' ? '.aab' : '.apk'
        const inputPath = path.join(workDir, `unsigned${ext}`)
        const signedPath = path.join(workDir, `signed${ext}`)
        fs.writeFileSync(inputPath, Buffer.from(await file.arrayBuffer()))
        const keyPass = res.secrets.keyPassword || res.secrets.storePassword

        if (kind === 'release-aab') {
          const javaHome = resolveJavaHome(toolchainRoot)
          const jarsigner = javaHome && fs.existsSync(path.join(javaHome, 'bin', 'jarsigner'))
            ? path.join(javaHome, 'bin', 'jarsigner')
            : 'jarsigner'
          fs.copyFileSync(inputPath, signedPath)
          const sr = spawnSync('nice', [
            '-n', '19', jarsigner,
            '-J-Xmx512m',
            '-keystore', res.keystorePath,
            '-storepass', res.secrets.storePassword,
            '-keypass', keyPass,
            signedPath,
            res.config.keyAlias,
          ], { timeout: 10 * 60_000, encoding: 'utf8' })
          if (sr.status !== 0) {
            return json({ success: false, error: `Oracle jarsigner failed (exit ${sr.status})` }, 500)
          }
        } else {
          const apksignerArgv = resolveApksignerArgv(androidDir, appDir) || resolveApksignerArgv(androidDir, toolchainRoot)
          if (!apksignerArgv) {
            return json({ success: false, error: 'apksigner not found on Oracle node.' }, 500)
          }
          const sr = spawnSync('nice', [
            '-n', '19',
            ...apksignerArgv,
            'sign',
            '--ks', res.keystorePath,
            '--ks-key-alias', res.config.keyAlias,
            '--ks-pass', `pass:${res.secrets.storePassword}`,
            '--key-pass', `pass:${keyPass}`,
            '--out', signedPath,
            inputPath,
          ], { timeout: 10 * 60_000, encoding: 'utf8' })
          if (sr.status !== 0) {
            return json({ success: false, error: `Oracle apksigner failed (exit ${sr.status})` }, 500)
          }
        }

        const sigCheck = withOracleSigningEnv(appDir, () =>
          verifyAndroidArtifactSignature(kind === 'release-aab' ? 'aab' : 'apk', signedPath, toolchainRoot),
        )
        if (!sigCheck.ok) {
          return json({ success: false, error: `Oracle signature verification failed: ${sigCheck.reason || sigCheck.status}` }, 500)
        }
        const signedBytes = fs.readFileSync(signedPath)
        const artifactSha = createHash('sha256').update(signedBytes).digest('hex')
        return new Response(signedBytes, {
          status: 200,
          headers: {
            'Content-Type': 'application/octet-stream',
            'x-artifact-sha256': artifactSha,
            'x-signature-status': sigCheck.status || 'signed',
            'x-signature-tool': sigCheck.tool || (kind === 'release-aab' ? 'jarsigner' : 'apksigner'),
            'x-signing-key-source': 'oracle-uploaded',
            'x-signing-key-alias': res.config.keyAlias || '',
            'x-signing-key-sha256': res.config.sha256 || '',
          },
        })
      } finally {
        try { fs.rmSync(workDir, { recursive: true, force: true }) } catch { /* cleanup best-effort */ }
      }
    }

    return json({ success: false, error: 'Not found' }, 404)
  },
})

console.log(`[oracle-mirror] listening on http://${HOST}:${PORT} (ZERO-DB, ZERO-PII)`)
