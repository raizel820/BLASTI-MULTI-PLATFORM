import { timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import { z } from 'zod'
import { requireAdmin, authErrorResponse } from '../lib/auth'
import { auditLog } from '../lib/audit'
import {
  collectNodeSnapshot,
  listInstalledPackages,
  updateSystemPackage,
  uninstallSystemPackage,
  isValidPackageName,
} from '../lib/node-packages'
import { getConfigJSON, setConfig } from '../lib/config-manager'
import { execFile, spawn } from 'child_process'
import { promisify } from 'util'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { STORAGE_ROOT } from '../lib/storage'
// 0.6.137 — the VPS overview page shows the BUILD TOOLCHAIN state too (JDK,
// keytool, Android SDK + installed packages) resolved through the SAME
// precedence the release builder uses.
import {
  resolveJavaHome,
  resolveAndroidSdk,
  resolveKeytool,
  jdkMajorVersion,
  readAndroidEnvFile,
} from '../lib/android-env'

const execFileAsync = promisify(execFile)

// ====================================================================
// System / deployment status API  (mounted at /api/system)
//
// Answers two operational questions from the admin panel:
//   1. Is the GitHub repo watcher (blasti-watcher.timer) alive?
//   2. Did the droplet pull the latest code and rebuild the API?
//
// The watcher + deploy scripts POST a heartbeat here after every check
// and every deploy (see scripts/watch-and-deploy.sh + deploy-oracle-vps.sh).
// The heartbeat is authenticated with the shared DEPLOY_TOKEN from
// /etc/blasti/blasti.env (systemd exports it to both the API and the
// watcher, so no manual configuration is needed on the VPS).
// ====================================================================

const app = new Hono()

// ─── Storage keys (SystemSetting, category "deployment") ────────────────────

const KEY_WATCHER = 'deploy.watcher.lastCheck'
const KEY_LAST_DEPLOY = 'deploy.last'
const KEY_EVENTS = 'deploy.events'
const CATEGORY = 'deployment'
const MAX_EVENTS = 15

// The on-VPS systemd timer fires every 2 minutes; the long-running loop
// defaults to 300 s. If no heartbeat arrives within this window we call
// the watcher inactive.
const WATCHER_STALE_SEC = 15 * 60

// ─── Repo root resolution (VPS: API cwd = /opt/blasti/apps/api) ───────────

const DEFAULT_REPO_URL = 'https://github.com/raizel820/BLASTI-MULTI-PLATFORM.git'

let cachedRepoRoot: string | null | undefined
function findRepoRoot(): string | null {
  if (cachedRepoRoot !== undefined) return cachedRepoRoot
  const candidates: string[] = []
  if (process.env.BLASTI_REPO_DIR) candidates.push(process.env.BLASTI_REPO_DIR)
  let dir = process.cwd()
  for (let i = 0; i < 4; i++) {
    candidates.push(dir)
    const parent = path.dirname(dir)
    if (parent === dir) break
    dir = parent
  }
  for (const cand of candidates) {
    try {
      if (fs.existsSync(path.join(cand, '.git'))) {
        cachedRepoRoot = cand
        return cand
      }
    } catch {
      // keep walking
    }
  }
  cachedRepoRoot = null
  return null
}

async function git(args: string[], cwd: string, timeoutMs = 30000): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
  })
  return stdout.trim()
}

function parseRepoSlug(url: string): string | null {
  const m = url.match(/github\.com[/:]([^/]+)\/([^/#?]+?)(?:\.git)?\/?$/i)
  return m ? `${m[1]}/${m[2]}` : null
}

function githubToken(): string {
  return process.env.GITHUB_TOKEN || process.env.GH_TOKEN || process.env.BLASTI_GITHUB_TOKEN || ''
}

// ─── VPS resource samplers (CPU / RAM / disk) ──────────────────────────────

interface CpuSample {
  idle: number
  total: number
  at: number
}
let lastCpuSample: CpuSample | null = null
let lastCpuPct: number | null = null

function readProcStatCpu(): CpuSample | null {
  try {
    const firstLine = fs.readFileSync('/proc/stat', 'utf8').split('\n')[0]
    if (!firstLine.startsWith('cpu ')) return null
    const cols = firstLine.trim().split(/\s+/).slice(1).map(Number)
    if (cols.length < 4) return null
    const [user, nice, sys, idle, iowait = 0, irq = 0, softirq = 0, steal = 0] = cols
    const idleAll = idle + iowait
    const total = user + nice + sys + idle + iowait + irq + softirq + steal
    return { idle: idleAll, total, at: Date.now() }
  } catch {
    return null
  }
}

async function getCpuUsagePct(): Promise<number | null> {
  // 0.8.10 — Fix bogus 80% spikes when load is ~0.1 core:
  // Previously this slept 250 ms and sampled /proc/stat while /dual-nodes was
  // simultaneously spawning dpkg-query + systemctl + df + runtime probes.
  // Use the calm rolling 60s collector snapshot first, then a non-blocking
  // rolling delta (>= 5 s window) across requests.
  try {
    const { getLatestCpuSnapshot } = await import('../lib/server-metrics')
    const snap = getLatestCpuSnapshot()
    if (snap && Date.now() - snap.measuredAt < 180_000) {
      return Math.round(snap.usagePct * 10) / 10
    }
  } catch { /* fall through to rolling /proc/stat delta */ }

  const nowSample = readProcStatCpu()
  if (!nowSample) {
    // Non-Linux fallback: load1/cores heuristic.
    const cores = os.cpus()?.length || 1
    return Math.min(100, Math.round((os.loadavg()[0] / cores) * 100))
  }
  if (!lastCpuSample) {
    lastCpuSample = nowSample
    // Safe cold-start estimate from load average until the next rolling tick
    const cores = os.cpus()?.length || 1
    return Math.min(100, Math.round((os.loadavg()[0] / cores) * 100))
  }
  const dt = nowSample.at - lastCpuSample.at
  if (dt < 5000 && lastCpuPct !== null) {
    return lastCpuPct
  }
  const dTotal = nowSample.total - lastCpuSample.total
  const dIdle = nowSample.idle - lastCpuSample.idle
  if (dTotal <= 0) {
    return lastCpuPct
  }
  const pct = Math.max(0, Math.min(100, Math.round(((dTotal - dIdle) / dTotal) * 1000) / 10))
  lastCpuSample = nowSample
  lastCpuPct = pct
  return pct
}

interface MemoryInfo {
  totalMb: number
  usedMb: number
  availableMb: number
  usagePct: number
}

function getMemoryInfo(): MemoryInfo {
  // MemAvailable (includes reclaimable caches) is the honest "free" on Linux.
  try {
    const txt = fs.readFileSync('/proc/meminfo', 'utf8')
    const getKb = (key: string): number | null => {
      const m = txt.match(new RegExp(`^${key}:\\s+(\\d+) kB`, 'm'))
      return m ? parseInt(m[1], 10) : null
    }
    const totalKb = getKb('MemTotal')
    const availKb = getKb('MemAvailable')
    if (totalKb && availKb !== null) {
      const usedKb = Math.max(0, totalKb - availKb)
      return {
        totalMb: Math.round(totalKb / 1024),
        usedMb: Math.round(usedKb / 1024),
        availableMb: Math.round(availKb / 1024),
        usagePct: totalKb > 0 ? Math.round((usedKb / totalKb) * 100) : 0,
      }
    }
  } catch {
    // fall through to os module
  }
  const total = os.totalmem()
  const free = os.freemem()
  const used = Math.max(0, total - free)
  return {
    totalMb: Math.round(total / 1048576),
    usedMb: Math.round(used / 1048576),
    availableMb: Math.round(free / 1048576),
    usagePct: total > 0 ? Math.round((used / total) * 100) : 0,
  }
}

interface DiskInfo {
  totalGb: number
  freeGb: number
  usedGb: number
  usagePct: number
}

function buildDiskInfo(totalBytes: number, freeBytes: number): DiskInfo {
  const usedBytes = Math.max(0, totalBytes - freeBytes)
  const gb = (b: number) => Math.round((b / 1073741824) * 10) / 10
  return {
    totalGb: gb(totalBytes),
    freeGb: gb(freeBytes),
    usedGb: gb(usedBytes),
    usagePct: totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0,
  }
}

function statfsAsync(dir: string): Promise<{ blocks: number; bsize: number; bavail: number } | null> {
  return new Promise((resolve) => {
    const anyFs = fs as unknown as {
      statfs?: (p: string, cb: (err: unknown, s: Record<string, number>) => void) => void
    }
    if (typeof anyFs.statfs !== 'function') return resolve(null)
    try {
      anyFs.statfs(dir, (err, s) => {
        if (err || !s || !s.blocks) return resolve(null)
        resolve({ blocks: s.blocks, bsize: s.bsize, bavail: s.bavail })
      })
    } catch {
      resolve(null)
    }
  })
}

async function getDiskUsage(dir: string): Promise<DiskInfo | null> {
  const s = await statfsAsync(dir)
  if (s) return buildDiskInfo(s.blocks * s.bsize, s.bavail * s.bsize)
  // df -kP fallback (POSIX portable output, 1K blocks)
  try {
    const { stdout } = await execFileAsync('df', ['-kP', dir], { timeout: 5000 })
    const line = stdout.trim().split('\n').pop()
    if (line) {
      const cols = line.split(/\s+/)
      const totalKb = parseInt(cols[1], 10)
      const availKb = parseInt(cols[3], 10)
      if (!Number.isNaN(totalKb) && !Number.isNaN(availKb)) {
        return buildDiskInfo(totalKb * 1024, availKb * 1024)
      }
    }
  } catch {
    // disk info stays null — the panel hides the tile
  }
  return null
}

async function getRepoInfo(repoRoot: string): Promise<Record<string, unknown>> {
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot)
  const sha = await git(['rev-parse', 'HEAD'], repoRoot)
  const subject = await git(['log', '-1', '--pretty=%s'], repoRoot)
  const commitTime = await git(['log', '-1', '--pretty=%cI'], repoRoot)
  let dirtyFiles = 0
  try {
    const st = await git(['status', '--porcelain'], repoRoot)
    dirtyFiles = st ? st.split('\n').filter(Boolean).length : 0
  } catch {
    // ignore
  }
  let remoteUrl = ''
  try {
    remoteUrl = await git(['config', '--get', 'remote.origin.url'], repoRoot)
  } catch {
    // ignore
  }
  return {
    dir: repoRoot,
    branch,
    sha,
    short: sha.slice(0, 7),
    subject,
    commitTime,
    dirtyFiles,
    remoteUrl,
    slug: parseRepoSlug(remoteUrl),
  }
}

// ─── API build info ─────────────────────────────────────────────────────────

let cachedApiVersion = ''
function getApiVersion(): string {
  if (cachedApiVersion) return cachedApiVersion
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const pkg = require('../../package.json') as { version?: string }
    cachedApiVersion = pkg.version || 'unknown'
  } catch {
    cachedApiVersion = 'unknown'
  }
  return cachedApiVersion
}

// ─── Types ──────────────────────────────────────────────────────────────────

interface DeployEvent {
  at: string
  kind: string
  status: string
  commit: string | null
  message: string
}

// ─── Validation ─────────────────────────────────────────────────────────────

const heartbeatSchema = z.object({
  kind: z.enum(['watcher-check', 'deploy-start', 'deploy-result']),
  status: z.enum(['ok', 'success', 'failure', 'error']).default('ok'),
  commit: z.string().max(64).optional(),
  branch: z.string().max(128).optional(),
  repo: z.string().max(256).optional(),
  intervalSec: z.number().int().min(0).max(86400).optional(),
  durationSec: z.number().int().min(0).max(86400).optional(),
  message: z.string().max(500).default(''),
})

// ─── Auth helper ────────────────────────────────────────────────────────────

/**
 * Heartbeat auth: the caller must present the shared deploy token.
 * The token lives in /etc/blasti/blasti.env as DEPLOY_TOKEN and is
 * exported by systemd to both the API and the watcher, so the VPS
 * wires itself up automatically. If no token is configured at all
 * the endpoint is disabled (fail-closed).
 */
function requireDeployToken(c: { req: { header: (name: string) => string | undefined } }): void {
  const expected = process.env.BLASTI_DEPLOY_TOKEN || process.env.DEPLOY_TOKEN
  if (!expected) {
    throw new Error('heartbeat_disabled: set DEPLOY_TOKEN in /etc/blasti/blasti.env')
  }
  const provided = c.req.header('x-deploy-token')
  // P0-3: constant-time compare.
  if (!provided || !safeEqual(provided, expected)) {
    throw new Error('invalid_deploy_token')
  }
}

// P0-3: constant-time string comparison for secrets.
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  if (ab.length !== bb.length) {
    const n = Math.min(ab.length, bb.length) || 1
    timingSafeEqual(ab.subarray(0, n), ab.subarray(0, n))
    return false
  }
  return timingSafeEqual(ab, bb)
}

// ─── Helpers ────────────────────────────────────────────────────────────────

async function recordEvent(event: DeployEvent): Promise<void> {
  const history = await getConfigJSON<DeployEvent[]>(KEY_EVENTS, [])
  const next = [event, ...history].slice(0, MAX_EVENTS)
  await setConfig(KEY_EVENTS, JSON.stringify(next), {
    category: CATEGORY,
    valueType: 'json',
    description: 'Recent watcher/deploy heartbeat events (newest first)',
  })
}

function timeAgo(iso: string | null | undefined, now = Date.now()): number | null {
  if (!iso) return null
  const t = Date.parse(iso)
  if (Number.isNaN(t)) return null
  return Math.max(0, Math.round((now - t) / 1000))
}

// ─── POST /api/system/deploy-heartbeat — watcher + deploy scripts report ────

app.post('/deploy-heartbeat', async (c) => {
  try {
    requireDeployToken(c)

    const body = await c.req.json()
    const parsed = heartbeatSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ success: false, error: 'Invalid heartbeat payload', details: parsed.error.issues }, 400)
    }
    const hb = parsed.data
    const at = new Date().toISOString()

    if (hb.kind === 'watcher-check') {
      // The watcher reports every poll cycle — this is the liveness signal.
      await setConfig(
        KEY_WATCHER,
        JSON.stringify({
          at,
          commit: hb.commit ?? null,
          branch: hb.branch ?? null,
          repo: hb.repo ?? null,
          intervalSec: hb.intervalSec ?? null,
          result: hb.status,
          message: hb.message,
        }),
        { category: CATEGORY, valueType: 'json', description: 'Last GitHub watcher check-in' }
      )
      await recordEvent({ at, kind: 'watcher-check', status: hb.status, commit: hb.commit ?? null, message: hb.message })
    } else {
      // deploy-start / deploy-result
      if (hb.kind === 'deploy-start') {
        await setConfig(
          KEY_LAST_DEPLOY,
          JSON.stringify({
            at,
            commit: hb.commit ?? null,
            branch: hb.branch ?? null,
            status: 'started',
            kind: 'watcher',
            durationSec: null,
            message: hb.message,
          }),
          { category: CATEGORY, valueType: 'json', description: 'Last deploy attempt/result' }
        )
      } else {
        await setConfig(
          KEY_LAST_DEPLOY,
          JSON.stringify({
            at,
            commit: hb.commit ?? null,
            branch: hb.branch ?? null,
            status: hb.status === 'failure' ? 'failure' : 'success',
            kind: 'deploy',
            durationSec: hb.durationSec ?? null,
            message: hb.message,
          }),
          { category: CATEGORY, valueType: 'json', description: 'Last deploy attempt/result' }
        )
      }
      await recordEvent({
        at,
        kind: hb.kind,
        status: hb.status,
        commit: hb.commit ?? null,
        message: hb.message || (hb.kind === 'deploy-start' ? 'deploy started' : 'deploy finished'),
      })
    }

    return c.json({ success: true })
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'heartbeat failed'
    if (msg.includes('deploy_token') || msg.includes('heartbeat_disabled')) {
      return c.json({ success: false, error: msg }, 401)
    }
    return c.json({ success: false, error: 'Heartbeat failed' }, 500)
  }
})

// ─── GET /api/system/vps-status — live server resources + served build ─────

// ── 0.6.137 — Installed packages/kits/tools + OS details + build toolchain ──
// The Platform Settings → VPS Server page renders these directly. Probing
// every tool on each 15 s poll would be wasteful, so the result is cached
// for TOOLS_CACHE_MS (tools rarely change; the admin can press refresh — the
// cache is invalidated after ~5 min anyway).

interface ToolInfo {
  name: string
  installed: boolean
  version: string | null
  path: string | null
}

const TOOLS_CACHE_MS = 5 * 60_000
let toolsCache: { at: number; tools: ToolInfo[] } | null = null

/** The tool list the overview page shows — display order. */
const PROBED_TOOLS: Array<{ name: string; cmd: string; versionArgs: string[] }> = [
  { name: 'bun', cmd: 'bun', versionArgs: ['--version'] },
  { name: 'node', cmd: 'node', versionArgs: ['--version'] },
  { name: 'git', cmd: 'git', versionArgs: ['--version'] },
  { name: 'java (JDK)', cmd: 'java', versionArgs: ['-version'] },
  { name: 'javac', cmd: 'javac', versionArgs: ['-version'] },
  { name: 'keytool', cmd: 'keytool', versionArgs: ['-help'] },
  { name: 'adb', cmd: 'adb', versionArgs: ['version'] },
  { name: 'sdkmanager', cmd: 'sdkmanager', versionArgs: ['--version'] },
  { name: 'ffmpeg', cmd: 'ffmpeg', versionArgs: ['-version'] },
  { name: 'caddy', cmd: 'caddy', versionArgs: ['version'] },
  { name: 'nginx', cmd: 'nginx', versionArgs: ['-v'] },
  { name: 'python3', cmd: 'python3', versionArgs: ['--version'] },
  { name: 'sqlite3', cmd: 'sqlite3', versionArgs: ['--version'] },
  { name: 'openssl', cmd: 'openssl', versionArgs: ['version'] },
  { name: 'zip', cmd: 'zip', versionArgs: ['--version'] },
  { name: 'unzip', cmd: 'unzip', versionArgs: ['-version'] },
  { name: 'curl', cmd: 'curl', versionArgs: ['--version'] },
  { name: 'rsync', cmd: 'rsync', versionArgs: ['--version'] },
]

async function probeTool(tool: { name: string; cmd: string; versionArgs: string[] }): Promise<ToolInfo> {
  // 1. Resolve the binary on PATH.
  let binPath: string | null = null
  try {
    const { stdout } = await execFileAsync('which', [tool.cmd], { timeout: 4000 })
    binPath = stdout.trim().split(/\r?\n/)[0] || null
  } catch {
    return { name: tool.name, installed: false, version: null, path: null }
  }
  // 2. Best-effort version line (java prints its version on stderr).
  let version: string | null = null
  try {
    const res = await execFileAsync(tool.cmd, tool.versionArgs, { timeout: 6000 })
    version = `${res.stdout || ''}\n${res.stderr || ''}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) || null
    if (version) version = version.slice(0, 120)
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string }
    version = `${e.stdout || ''}\n${e.stderr || ''}`
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0)?.slice(0, 120) || null
  }
  return { name: tool.name, installed: true, version, path: binPath }
}

async function collectTools(force = false): Promise<ToolInfo[]> {
  if (!force && toolsCache && Date.now() - toolsCache.at < TOOLS_CACHE_MS) return toolsCache.tools
  const tools = await Promise.all(PROBED_TOOLS.map(probeTool))
  toolsCache = { at: Date.now(), tools }
  return tools
}

interface SdkPackages {
  platforms: string[]
  buildTools: string[]
  platformTools: boolean
  cmdlineTools: boolean
  sources: boolean
}

function readSdkPackages(sdk: string): SdkPackages {
  const safeReaddir = (dir: string): string[] => {
    try {
      return fs.readdirSync(dir).filter((d) => !d.startsWith('.')).sort()
    } catch {
      return []
    }
  }
  return {
    platforms: safeReaddir(path.join(sdk, 'platforms')),
    buildTools: safeReaddir(path.join(sdk, 'build-tools')),
    platformTools: fs.existsSync(path.join(sdk, 'platform-tools', 'adb')) || fs.existsSync(path.join(sdk, 'platform-tools')),
    cmdlineTools: fs.existsSync(path.join(sdk, 'cmdline-tools')),
    sources: fs.existsSync(path.join(sdk, 'sources')),
  }
}

interface BuildToolchain {
  javaHome: string | null
  javaVersion: number | null
  javaVersionFromEnvFile: number | null
  keytoolPath: string | null
  androidSdk: string | null
  sdkPackages: SdkPackages | null
  gradleWrapperVersion: string | null
  /** true when JDK + SDK + keytool all resolve — the release builder can run. */
  ready: boolean
}

function collectBuildToolchain(repoRoot: string | null): BuildToolchain {
  const androidDir = process.env.BLASTI_ANDROID_DIR?.trim()
    ? path.resolve(process.env.BLASTI_ANDROID_DIR.trim())
    : repoRoot
      ? path.join(repoRoot, 'apps', 'mobile', 'android')
      : null
  const javaHome = resolveJavaHome(repoRoot || undefined)
  const keytoolPath = resolveKeytool(repoRoot || undefined)
  const androidSdk = androidDir ? resolveAndroidSdk(androidDir, repoRoot || undefined) : resolveAndroidSdk(undefined, repoRoot || undefined)
  const envFile = readAndroidEnvFile(repoRoot || undefined)
  let gradleWrapperVersion: string | null = null
  try {
    const props = androidDir ? fs.readFileSync(path.join(androidDir, 'gradle', 'wrapper', 'gradle-wrapper.properties'), 'utf8') : ''
    gradleWrapperVersion = /distributionUrl=.*gradle-([\d.]+)-/.exec(props)?.[1] ?? null
  } catch {
    gradleWrapperVersion = null
  }
  return {
    javaHome,
    javaVersion: javaHome ? jdkMajorVersion(javaHome) : null,
    javaVersionFromEnvFile: envFile?.javaVersion ?? null,
    keytoolPath,
    androidSdk: androidSdk,
    sdkPackages: androidSdk ? readSdkPackages(androidSdk) : null,
    gradleWrapperVersion,
    ready: !!(javaHome && keytoolPath && androidSdk),
  }
}

function readDistro(): string | null {
  try {
    const txt = fs.readFileSync('/etc/os-release', 'utf8')
    const pretty = /^PRETTY_NAME="?([^"\n]+)"?/m.exec(txt)?.[1]
    return pretty ?? null
  } catch {
    return null
  }
}

app.get('/vps-status', async (c) => {
  try {
    await requireAdmin(c)

    const cpuPct = await getCpuUsagePct()
    const memory = getMemoryInfo()
    const disk = await getDiskUsage(process.cwd())

    let repo: Record<string, unknown> | null = null
    const repoRoot = findRepoRoot()
    if (repoRoot) {
      try {
        repo = await getRepoInfo(repoRoot)
      } catch {
        repo = { dir: repoRoot, error: 'git info unavailable' }
      }
    }

    const bunGlobal = (globalThis as { Bun?: { version?: string } }).Bun
    const runtime = bunGlobal ? `Bun ${bunGlobal.version ?? ''}`.trim() : `Node ${process.version}`

    // 0.6.137 — richer overview: OS details, installed tools, build toolchain.
    // Tool probing is cached (5 min); everything else is computed in-process.
    const tools = await collectTools()
    const buildEnv = collectBuildToolchain(repoRoot)

    return c.json({
      success: true,
      vps: {
        hostname: os.hostname(),
        platform: `${os.platform()} ${os.arch()}`,
        osRelease: os.release(),
        cpu: {
          model: os.cpus()[0]?.model ?? 'unknown',
          cores: os.cpus()?.length ?? 0,
          usagePct: cpuPct,
          loadAvg: os.loadavg().map((l) => Math.round(l * 100) / 100),
        },
        memory,
        disk,
        uptimeSec: Math.round(os.uptime()),
        processUptimeSec: Math.round(process.uptime()),
        runtime,
        apiVersion: getApiVersion(),
        nodeEnv: process.env.NODE_ENV ?? null,
        repo,
        // ── 0.6.137 — new overview fields ──
        osInfo: {
          distro: readDistro(),
          arch: os.arch(),
          timezone: process.env.TZ || Intl.DateTimeFormat().resolvedOptions().timeZone || null,
          serverTime: new Date().toISOString(),
        },
        tools,
        buildEnv,
        now: new Date().toISOString(),
      },
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── GET /api/system/github-check — manual "is there a new commit?" ────────

app.get('/github-check', async (c) => {
  try {
    await requireAdmin(c)

    const repoRoot = findRepoRoot()
    if (!repoRoot) {
      return c.json({ success: false, error: 'no_repo: this server does not serve from a git checkout' }, 500)
    }
    const branch = process.env.BLASTI_DEPLOY_BRANCH || 'master'
    let remoteUrl = ''
    try {
      remoteUrl = await git(['config', '--get', 'remote.origin.url'], repoRoot)
    } catch {
      // fall through to defaults
    }
    if (!remoteUrl) remoteUrl = process.env.BLASTI_REPO_URL || DEFAULT_REPO_URL

    // Read-only fetch: downloads refs/objects, NEVER touches the working tree.
    try {
      await git(['fetch', 'origin', branch], repoRoot, 45000)
    } catch {
      return c.json(
        { success: false, error: 'fetch_failed: could not reach the git remote (offline or missing credentials)' },
        502
      )
    }

    const localSha = await git(['rev-parse', 'HEAD'], repoRoot)
    const remoteSha = await git(['rev-parse', 'FETCH_HEAD'], repoRoot)
    const behind = parseInt(await git(['rev-list', '--count', 'HEAD..FETCH_HEAD'], repoRoot), 10) || 0
    const ahead = parseInt(await git(['rev-list', '--count', 'FETCH_HEAD..HEAD'], repoRoot), 10) || 0

    let newCommits: Array<{ sha: string; short: string; subject: string; date: string }> = []
    if (behind > 0) {
      const log = await git(['log', 'HEAD..FETCH_HEAD', '--pretty=%H|%s|%cI', '-n', '10'], repoRoot)
      newCommits = log
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          const [sha, subject, date] = line.split('|')
          return { sha, short: (sha || '').slice(0, 7), subject: subject ?? '', date: date ?? '' }
        })
    }

    const subject = await git(['log', '-1', '--pretty=%s'], repoRoot)
    const commitTime = await git(['log', '-1', '--pretty=%cI'], repoRoot)

    await recordEvent({
      at: new Date().toISOString(),
      kind: 'manual-check',
      status: behind > 0 ? 'behind' : 'ok',
      commit: remoteSha,
      message:
        behind > 0
          ? `manual GitHub check: ${behind} new commit(s) on ${branch}`
          : 'manual GitHub check: up to date',
    })

    return c.json({
      success: true,
      check: {
        repo: { url: remoteUrl, slug: parseRepoSlug(remoteUrl), branch },
        local: { sha: localSha, short: localSha.slice(0, 7), subject, commitTime },
        remote: { sha: remoteSha, short: remoteSha.slice(0, 7) },
        upToDate: behind === 0,
        behind,
        ahead,
        newCommits,
        checkedAt: new Date().toISOString(),
      },
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Rebuild pipeline (shared by the manual button + the CI trigger) ────────
//
// Both endpoints run EXACTLY what an operator runs over ssh:
//   bash scripts/deploy-oracle-vps.sh server-update   (git pull → bun install →
//     prisma db push → next build → restart blasti-api/blasti-web/caddy →
//     health check → posts its own deploy heartbeat)
//   bash scripts/deploy-oracle-vps.sh server-doctor   (health report appended)
//
// The pipeline is launched through `systemd-run` as the transient unit
// blasti-rebuild.service so it lives in its OWN cgroup — the blasti-api
// restart in the middle of server-update cannot kill it (a plain detached
// spawn would die with the API's cgroup on `systemctl restart blasti-api`).
// Fallback: detached spawn when systemd-run is unavailable.
// Output: <STORAGE_ROOT>/logs/deploy-<timestamp>.log + journalctl -u blasti-rebuild.
// Serialization: server-update holds /run/lock/blasti-update.lock, so a
// rebuild never races the watcher or another manual run.

const UPDATE_LOCK = '/run/lock/blasti-update.lock'
const REBUILD_UNIT = 'blasti-rebuild'
// systemd-run does NOT inherit the caller's environment — give the unit a
// usable PATH/HOME (bun, git, node live in the standard system paths).
const REBUILD_UNIT_ENV: Array<[string, string]> = [
  ['HOME', '/root'],
  ['PATH', '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'],
  ['GIT_TERMINAL_PROMPT', '0'],
]

const rebuildSchema = z.object({
  force: z.boolean().default(false), // kept for UI compat; server-update always rebuilds
  dryRun: z.boolean().default(false),
})

const deployTriggerSchema = z.object({
  source: z
    .string()
    .max(64)
    .regex(/^[A-Za-z0-9._-]*$/, 'source must be [A-Za-z0-9._-]')
    .default('external'),
  commit: z
    .string()
    .max(64)
    .regex(/^[0-9a-f]{7,64}$/i, 'commit must be a git sha')
    .optional(),
  reason: z
    .string()
    .max(200)
    .regex(/^[^"'\\$`<>;|&]*$/, 'reason must not contain shell/quote characters')
    .optional(),
  deployOracle: z.boolean().optional(),
  deployNational: z.boolean().optional(),
  pushMirror: z.boolean().optional(),
})

/** True when something (watcher / manual / CI rebuild) holds the update lock. */
async function updateLockHeld(): Promise<boolean> {
  try {
    await execFileAsync('flock', ['-n', UPDATE_LOCK, 'true'], { timeout: 5000 })
    return false
  } catch (error: unknown) {
    const err = error as { code?: unknown; message?: unknown }
    if (err.code === 1) return true // flock exit code 1 = lock held by someone
    if (typeof err.code === 'string' && err.code === 'ENOENT') return false // no flock binary
    return false // other spawn errors: assume free (server-update re-checks anyway)
  }
}

function buildRebuildInnerScript(
  scriptPath: string,
  logFile: string,
  source: string,
  commit: string | null
): string {
  return [
    `exec >>"${logFile}" 2>&1`,
    `echo "============================================================"`,
    `echo " BLASTI server-update (source: ${source}) - $(date '+%F %T %Z')"`,
    `echo " target commit: ${commit ?? 'latest on the checked-out branch'}"`,
    `echo "============================================================"`,
    `echo "$ bash scripts/deploy-oracle-vps.sh server-update"`,
    `echo`,
    `bash "${scriptPath}" server-update`,
    `rc=$?`,
    `echo`,
    `echo "============================================================"`,
    `echo " server-doctor health report"`,
    `echo "============================================================"`,
    `bash "${scriptPath}" server-doctor || true`,
    `echo`,
    `echo "=== server-update exit code: $rc ==="`,
    `exit $rc`,
  ].join('\n')
}

interface RebuildStart {
  started: boolean
  reason?: string
  logFile: string
  pid?: number | null
}

/** Spawn server-update + server-doctor detached from the API's cgroup. */
async function startServerUpdate(opts: {
  source: string
  commit: string | null
  dryRun?: boolean
  deployOracle?: boolean
  deployNational?: boolean
  pushMirror?: boolean
}): Promise<RebuildStart> {
  const { source, commit, dryRun } = opts
  const repoRoot = findRepoRoot()
  if (!repoRoot) throw new Error('no_repo: this server does not serve from a git checkout')

  // 0.8.00 — DUAL-NODE MODE (BLASTI_ROLE=national):
  // NEVER run the legacy single-node deploy-oracle-vps.sh (`next build`) on
  // the 2 GB Algeria National Node. Run trigger-dual-node-update.sh instead:
  // triggers Oracle static export build via x-deploy-token, updates API here,
  // pulls verified SHA-256 export, and pushes Channel 9.4 mirror snapshot.
  const isNationalNode = (process.env.BLASTI_ROLE || '').trim().toLowerCase() === 'national'
  const dualScriptPath = path.join(repoRoot, 'scripts', 'trigger-dual-node-update.sh')
  const useDualNode = isNationalNode && fs.existsSync(dualScriptPath)

  const scriptPath = useDualNode
    ? dualScriptPath
    : path.join(repoRoot, 'scripts', 'deploy-oracle-vps.sh')
  if (!fs.existsSync(scriptPath)) {
    throw new Error(`missing_script: ${useDualNode ? 'scripts/trigger-dual-node-update.sh' : 'scripts/deploy-oracle-vps.sh'} not found in the checkout`)
  }

  const logDir = path.join(STORAGE_ROOT, 'logs')
  fs.mkdirSync(logDir, { recursive: true })
  const logFile = path.join(logDir, `deploy-${new Date().toISOString().replace(/[:.]/g, '-')}.log`)

  const inner = useDualNode
    ? [
        `set -euo pipefail`,
        `exec >>"${logFile}" 2>&1`,
        `bash "${scriptPath}"`,
      ].join('\n')
    : buildRebuildInnerScript(scriptPath, logFile, source, commit)

  const extraEnv: Array<[string, string]> = useDualNode
    ? [
        ['DEPLOY_SOURCE', source],
        ['DEPLOY_COMMIT', commit ?? ''],
        ['DEPLOY_ORACLE', opts.deployOracle === false ? '0' : '1'],
        ['DEPLOY_NATIONAL', opts.deployNational === false ? '0' : '1'],
        ['DEPLOY_PUSH_MIRROR', opts.pushMirror === false ? '0' : '1'],
        ['ORACLE_DEPLOY_URL', (process.env.ORACLE_DEPLOY_URL || 'https://downloads.blastidz.online').trim()],
      ]
    : []

  if (dryRun) {
    fs.writeFileSync(logFile, inner + '\n(dry run: nothing was executed)\n')
    return { started: false, reason: 'dry_run', logFile }
  }

  // Preferred launch path: a transient systemd unit in its own cgroup.
  try {
    const args = [
      '--collect',
      `--unit=${REBUILD_UNIT}`,
      `--description=BLASTI ${useDualNode ? 'dual-node' : 'server'}-update (${source})`,
      ...REBUILD_UNIT_ENV.map(([k, v]) => `--setenv=${k}=${v}`),
      ...extraEnv.map(([k, v]) => `--setenv=${k}=${v}`),
      'bash',
      '-c',
      inner,
    ]
    await execFileAsync('systemd-run', args, { timeout: 15_000 })
    return { started: true, logFile, pid: null }
  } catch (error: unknown) {
    const err = error as { code?: unknown; message?: string; stderr?: string }
    const text = `${err.message ?? ''} ${err.stderr ?? ''}`
    if (/already loaded|already exists|unit .* already/i.test(text)) {
      return { started: false, reason: 'already_running', logFile }
    }
    // systemd-run missing (non-systemd host) or refused for another reason —
    // fall through to the detached spawn so the rebuild still happens.
    try {
      fs.appendFileSync(
        logFile,
        `[api] systemd-run unavailable (${text.trim().slice(0, 200) || 'not found'}) — falling back to a detached spawn\n`
      )
    } catch {
      // logging is best-effort
    }
  }

  // Fallback (no systemd): plain detached process. NOTE: it still dies if
  // something restarts the API's service cgroup mid-deploy.
  const out = fs.openSync(logFile, 'a')
  try {
    const env: NodeJS.ProcessEnv = { ...process.env }
    for (const [k, v] of REBUILD_UNIT_ENV) env[k] = v
    const child = spawn('bash', ['-c', inner], {
      cwd: repoRoot,
      detached: true,
      stdio: ['ignore', out, out],
      env,
    })
    child.on('error', () => {
      /* spawn errors (missing bash?) land in the API log via the empty handler;
         nothing else to do — systemd-run path or the watcher is the fallback */
    })
    child.unref()
    return { started: true, logFile, pid: child.pid ?? null }
  } finally {
    fs.closeSync(out)
  }
}

// ─── POST /api/system/rebuild — admin-panel "Rebuild" button ────────────────

app.post('/rebuild', async (c) => {
  try {
    await requireAdmin(c)

    const body = await c.req.json().catch(() => ({}))
    const parsed = rebuildSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ success: false, error: 'Invalid payload' }, 400)
    }
    const { dryRun } = parsed.data

    if (await updateLockHeld()) {
      return c.json(
        {
          success: false,
          error:
            'already_running: a deploy holds /run/lock/blasti-update.lock (auto-updater or another rebuild) — try again in a few minutes',
        },
        409
      )
    }

    const repoRoot = findRepoRoot()
    const localSha = repoRoot ? await git(['rev-parse', 'HEAD'], repoRoot).catch(() => '') : ''

    const result = await startServerUpdate({ source: 'admin-panel', commit: localSha || null, dryRun })

    await recordEvent({
      at: new Date().toISOString(),
      kind: 'rebuild-start',
      status: 'ok',
      commit: localSha || null,
      message: dryRun
        ? 'manual rebuild (dry run) requested from the admin panel'
        : result.started
          ? 'manual rebuild started from the admin panel (server-update + server-doctor)'
          : `manual rebuild NOT started (${result.reason ?? 'unknown'})`,
    })

    return c.json({
      success: true,
      started: result.started,
      reason: result.reason ?? null,
      pid: result.pid ?? null,
      logFile: result.logFile,
      hint: result.started
        ? 'server-update is running in the blasti-rebuild systemd unit (git pull → bun install → db push → next build → service restarts) followed by a server-doctor report. Progress: Auto-Deploy activity, the log file on the server, or journalctl -u blasti-rebuild -f.'
        : result.reason === 'already_running'
          ? 'A deploy is already in progress — nothing was started.'
          : result.reason === 'dry_run'
            ? 'Dry run: the command sequence was written to the log file; nothing was executed.'
            : 'Nothing was started.',
    })
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'rebuild failed'
    if (msg.startsWith('no_repo:') || msg.startsWith('missing_script:')) {
      return c.json({ success: false, error: msg }, 500)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── POST /api/system/deploy-trigger — CI hook ("installers pushed → rebuild")
//
// GitHub Actions (publish-to-vps job) calls this right after uploading the
// freshly built installers, so the VPS pulls the new commit and rebuilds
// immediately instead of waiting for the next blasti-watcher.timer tick.
// Auth: the shared DEPLOY_TOKEN (x-deploy-token header) — same secret the
// watcher and the installer upload use. Always returns 200 for soft-skip
// cases (deploy already running / recently triggered) so CI never fails
// just because the VPS was busy; the watcher remains the safety net.

let lastTriggerAt = 0

app.post('/deploy-trigger', async (c) => {
  try {
    requireDeployToken(c)

    const body = await c.req.json().catch(() => ({}))
    const parsed = deployTriggerSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ success: false, error: 'Invalid payload', details: parsed.error.issues }, 400)
    }
    const { source, commit, reason, deployOracle, deployNational, pushMirror } = parsed.data

    if (await updateLockHeld()) {
      await recordEvent({
        at: new Date().toISOString(),
        kind: 'deploy-trigger',
        status: 'skipped',
        commit: commit ?? null,
        message: `${source} requested a rebuild — skipped, a deploy is already running`,
      })
      return c.json({ success: true, started: false, reason: 'deploy_in_progress' })
    }
    if (Date.now() - lastTriggerAt < 30_000) {
      return c.json({ success: true, started: false, reason: 'recent_trigger' })
    }

    const result = await startServerUpdate({
      source,
      commit: commit ?? null,
      deployOracle,
      deployNational,
      pushMirror,
    })
    lastTriggerAt = Date.now()

    await recordEvent({
      at: new Date().toISOString(),
      kind: 'deploy-trigger',
      status: result.started ? 'ok' : 'skipped',
      commit: commit ?? null,
      message: result.started
        ? `rebuild triggered by ${source}${reason ? ` — ${reason}` : ''} (server-update + server-doctor)`
        : `rebuild trigger from ${source} not started (${result.reason ?? 'unknown'})`,
    })

    return c.json({
      success: true,
      started: result.started,
      reason: result.reason ?? null,
      logFile: result.logFile,
      hint: result.started
        ? 'server-update is running in the blasti-rebuild systemd unit; watch journalctl -u blasti-rebuild -f on the VPS.'
        : 'Nothing was started.',
    })
  } catch (error: unknown) {
    const msg = error instanceof Error ? error.message : 'deploy trigger failed'
    if (msg.includes('deploy_token') || msg.includes('heartbeat_disabled')) {
      return c.json({ success: false, error: msg }, 401)
    }
    if (msg.startsWith('no_repo:') || msg.startsWith('missing_script:')) {
      return c.json({ success: false, error: msg }, 500)
    }
    return c.json({ success: false, error: 'Deploy trigger failed' }, 500)
  }
})

// ─── POST /api/system/installers/generate — manual CI installer build ──────
//
// Triggers the build-releases.yml GitHub Actions workflow for ONE platform
// (or all). For Android, `androidBuild` selects which APK(s) the pipeline
// builds: 'release' (store/keystore build), 'debug' (debug-keystore build,
// installable on any device — published to the android-debug channel) or
// 'both'. Requires GITHUB_TOKEN (Actions: write) in the API environment:
// add GITHUB_TOKEN to /etc/blasti/blasti.env and restart blasti-api.

const generateSchema = z.object({
  platform: z.enum(['all', 'android', 'windows', 'mac', 'linux']).default('all'),
  androidBuild: z.enum(['release', 'debug', 'both']).default('release'),
  upload: z.boolean().default(true),
})

app.post('/installers/generate', async (c) => {
  try {
    await requireAdmin(c)

    const body = await c.req.json().catch(() => ({}))
    const parsed = generateSchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ success: false, error: 'Invalid payload' }, 400)
    }
    const { platform, androidBuild, upload } = parsed.data

    const token = githubToken()
    if (!token) {
      return c.json(
        {
          success: false,
          error:
            'no_github_token: add GITHUB_TOKEN to /etc/blasti/blasti.env (a repository token with Actions: write permission) and restart blasti-api to enable manual installer generation',
        },
        400
      )
    }

    const repoRoot = findRepoRoot()
    let remoteUrl = ''
    if (repoRoot) {
      try {
        remoteUrl = await git(['config', '--get', 'remote.origin.url'], repoRoot)
      } catch {
        // fall through to defaults
      }
    }
    if (!remoteUrl) remoteUrl = process.env.BLASTI_REPO_URL || DEFAULT_REPO_URL
    const slug = parseRepoSlug(remoteUrl)
    if (!slug) {
      return c.json({ success: false, error: `cannot_parse_repo: "${remoteUrl}" is not a github.com remote` }, 400)
    }
    const branch = process.env.BLASTI_DEPLOY_BRANCH || 'master'

    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), 20000)
    let res: Response
    try {
      res = await fetch(`https://api.github.com/repos/${slug}/actions/workflows/build-releases.yml/dispatches`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'blasti-api',
          'X-GitHub-Api-Version': '2022-11-28',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          ref: branch,
          inputs: {
            platform,
            upload: upload ? 'true' : 'false',
            android_build: androidBuild,
          },
        }),
        signal: ac.signal,
      })
    } catch {
      return c.json({ success: false, error: 'github_unreachable: could not reach api.github.com from the server' }, 502)
    } finally {
      clearTimeout(timer)
    }

    if (res.status === 204) {
      await recordEvent({
        at: new Date().toISOString(),
        kind: 'installer-gen',
        status: 'ok',
        commit: null,
        message: `manual installer generation requested (${platform}${
          platform === 'android' ? `, ${androidBuild} APK` : ''
        }, upload=${upload ? 'yes' : 'no'})`,
      })
      return c.json({
        success: true,
        platform,
        androidBuild,
        upload,
        repo: slug,
        branch,
        hint: 'GitHub Actions is building the installer; it will appear here as a DRAFT when the pipeline finishes.',
      })
    }

    const detail = await res.text().catch(() => '')
    if (res.status === 401) {
      return c.json({ success: false, error: 'github_rejected_token (401): check GITHUB_TOKEN on the server' }, 400)
    }
    if (res.status === 404) {
      return c.json(
        { success: false, error: 'not_found (404): build-releases.yml must exist on the default branch of the repo' },
        400
      )
    }
    if (res.status === 422) {
      return c.json({ success: false, error: `github_rejected_request (422): ${detail.slice(0, 300)}` }, 400)
    }
    return c.json({ success: false, error: `github_error (HTTP ${res.status}): ${detail.slice(0, 300)}` }, 502)
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── GET /api/system/deploy-status — admin panel reads this ─────────────────

app.get('/deploy-status', async (c) => {
  try {
    await requireAdmin(c)

    const now = Date.now()
    const watcher = await getConfigJSON<{
      at?: string
      commit?: string | null
      branch?: string | null
      repo?: string | null
      intervalSec?: number | null
      result?: string
      message?: string
    } | null>(KEY_WATCHER, null)

    const lastDeploy = await getConfigJSON<{
      at?: string
      commit?: string | null
      branch?: string | null
      status?: string
      kind?: string
      durationSec?: number | null
      message?: string
    } | null>(KEY_LAST_DEPLOY, null)

    const events = await getConfigJSON<DeployEvent[]>(KEY_EVENTS, [])

    const sinceCheckSec = timeAgo(watcher?.at ?? null, now)
    const active = sinceCheckSec !== null && sinceCheckSec < WATCHER_STALE_SEC

    // Diagnose the "watcher shows no data" case: when no DEPLOY_TOKEN is
    // configured in THIS API process, every watcher/CI heartbeat is rejected
    // with 401 and the panel stays empty forever. Surface it explicitly so
    // the admin sees the fix (add DEPLOY_TOKEN to /etc/blasti/blasti.env and
    // restart) instead of an unexplained "no data".
    const heartbeatAuth = Boolean(process.env.BLASTI_DEPLOY_TOKEN || process.env.DEPLOY_TOKEN)

    return c.json({
      success: true,
      watcher: {
        active,
        lastCheckAt: watcher?.at ?? null,
        sinceCheckSec,
        staleAfterSec: WATCHER_STALE_SEC,
        lastCommit: watcher?.commit ?? null,
        branch: watcher?.branch ?? null,
        repo: watcher?.repo ?? null,
        intervalSec: watcher?.intervalSec ?? null,
        lastResult: watcher?.result ?? null,
        lastMessage: watcher?.message ?? null,
        heartbeatAuth,
      },
      lastDeploy: lastDeploy
        ? {
            at: lastDeploy.at ?? null,
            sinceSec: timeAgo(lastDeploy.at ?? null, now),
            commit: lastDeploy.commit ?? null,
            branch: lastDeploy.branch ?? null,
            status: lastDeploy.status ?? null,
            kind: lastDeploy.kind ?? null,
            durationSec: lastDeploy.durationSec ?? null,
            message: lastDeploy.message ?? null,
          }
        : null,
      events: events.map((e) => ({ ...e, sinceSec: timeAgo(e.at, now) })),
      api: {
        version: getApiVersion(),
        uptimeSec: Math.round(process.uptime()),
        nodeEnv: process.env.NODE_ENV ?? null,
        now: new Date(now).toISOString(),
      },
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Dual-Node Telemetry & Package Management (National + Oracle) ──────────

function oracleMirrorBaseUrl(): string {
  return (process.env.ORACLE_API_URL || 'https://downloads.blastidz.online').replace(/\/+$/, '')
}

async function fetchOracleNode<T>(subPath: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data?: T; error?: string }> {
  const token = (process.env.DUAL_NODE_PUSH_TOKEN || '').trim()
  if (!token) {
    return { ok: false, status: 503, error: 'DUAL_NODE_PUSH_TOKEN is not configured on the national node' }
  }
  const url = `${oracleMirrorBaseUrl()}${subPath}`
  try {
    const res = await fetch(url, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        'x-dual-node-token': token,
        ...(init?.headers ?? {}),
      },
      signal: AbortSignal.timeout(init?.method === 'POST' ? 240_000 : 20_000),
    })
    const json = (await res.json().catch(() => ({}))) as T & { error?: string }
    if (!res.ok) {
      return { ok: false, status: res.status, error: json.error || `Oracle responded HTTP ${res.status}`, data: json }
    }
    return { ok: true, status: res.status, data: json }
  } catch (err) {
    return { ok: false, status: 502, error: err instanceof Error ? err.message : 'Failed to reach Oracle node' }
  }
}

app.get('/dual-nodes', async (c) => {
  try {
    await requireAdmin(c)
    const [national, oracleRes] = await Promise.all([
      collectNodeSnapshot('national'),
      fetchOracleNode<{ success: boolean; node?: Record<string, unknown> }>('/api/dual-node/node-info'),
    ])
    const oracle =
      oracleRes.ok && oracleRes.data?.node
        ? oracleRes.data.node
        : {
            role: 'oracle',
            online: false,
            error: oracleRes.error || 'Oracle node unreachable',
            checkedAt: new Date().toISOString(),
          }
    return c.json({ success: true, nodes: { national, oracle } })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

app.get('/node-packages', async (c) => {
  try {
    await requireAdmin(c)
    const node = (c.req.query('node') || 'national').toLowerCase()
    if (node !== 'national' && node !== 'oracle') {
      return c.json({ success: false, error: 'node must be "national" or "oracle"' }, 400)
    }
    if (node === 'national') {
      const packages = await listInstalledPackages()
      return c.json({ success: true, node: 'national', packages })
    }
    const oracleRes = await fetchOracleNode<{ success: boolean; packages?: unknown[] }>('/api/dual-node/packages')
    if (!oracleRes.ok || !oracleRes.data?.packages) {
      return c.json({ success: false, error: oracleRes.error || 'Failed to fetch Oracle packages' }, oracleRes.status as any)
    }
    return c.json({ success: true, node: 'oracle', packages: oracleRes.data.packages })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

const packageActionSchema = z.object({
  node: z.enum(['national', 'oracle']),
  packageName: z.string().min(1).max(128),
})

app.post('/node-packages/update', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const parsed = packageActionSchema.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success || !isValidPackageName(parsed.data.packageName.trim())) {
      return c.json({ success: false, error: 'Invalid node or packageName' }, 400)
    }
    const { node, packageName } = parsed.data
    const pkg = packageName.trim()
    const result =
      node === 'national'
        ? await updateSystemPackage(pkg)
        : await (async () => {
            const r = await fetchOracleNode<{ success: boolean; output?: string; error?: string }>('/api/dual-node/packages/update', {
              method: 'POST',
              body: JSON.stringify({ packageName: pkg }),
            })
            return {
              success: r.ok && Boolean(r.data?.success),
              packageName: pkg,
              action: 'update' as const,
              output: r.data?.output,
              error: r.ok ? r.data?.error : r.error,
              statusCode: r.status,
            }
          })()
    await auditLog.userAction({
      userId: admin.id,
      action: 'NODE_PACKAGE_UPDATE',
      entityType: 'SERVER_NODE',
      entityId: `${node}:${pkg}`,
      details: { node, packageName: pkg, success: result.success, error: result.error ?? null },
    })
    return c.json(result, (result.success ? 200 : (result.statusCode || 500)) as any)
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

app.post('/node-packages/uninstall', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const parsed = packageActionSchema.safeParse(await c.req.json().catch(() => ({})))
    if (!parsed.success || !isValidPackageName(parsed.data.packageName.trim())) {
      return c.json({ success: false, error: 'Invalid node or packageName' }, 400)
    }
    const { node, packageName } = parsed.data
    const pkg = packageName.trim()
    const result =
      node === 'national'
        ? await uninstallSystemPackage(pkg)
        : await (async () => {
            const r = await fetchOracleNode<{ success: boolean; output?: string; error?: string }>('/api/dual-node/packages/uninstall', {
              method: 'POST',
              body: JSON.stringify({ packageName: pkg }),
            })
            return {
              success: r.ok && Boolean(r.data?.success),
              packageName: pkg,
              action: 'uninstall' as const,
              output: r.data?.output,
              error: r.ok ? r.data?.error : r.error,
              statusCode: r.status,
            }
          })()
    await auditLog.userAction({
      userId: admin.id,
      action: 'NODE_PACKAGE_UNINSTALL',
      entityType: 'SERVER_NODE',
      entityId: `${node}:${pkg}`,
      details: { node, packageName: pkg, success: result.success, error: result.error ?? null },
    })
    return c.json(result, (result.success ? 200 : (result.statusCode || 500)) as any)
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

export const systemStatusRoutes = app
