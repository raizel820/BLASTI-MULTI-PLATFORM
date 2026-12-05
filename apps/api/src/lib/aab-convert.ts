/**
 * aab-convert (0.6.147) — AAB → UNIVERSAL SIDELOAD APK conversion.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * WHY: the Play-upload bundle ('android-bundle', an .aab) is NOT installable
 * outside Google Play. To TEST whether a Play build still carries (or lost)
 * a feature — e.g. the stripped in-app payment module — the admin needs an
 * installable APK built from THAT bundle. bundletool (Google's own tool) can
 * merge the bundle into ONE signed universal APK:
 *
 *   java -jar bundletool.jar build-apks \
 *     --bundle=<aab> --output=<out>.apks --mode=universal \
 *     --ks=<keystore> --ks-key-alias=<alias> \
 *     --ks-pass=pass:<storePassword> --ks-key-pass=pass:<keyPassword>
 *
 * The .apks archive then contains universal.apk, which is extracted, placed
 * into the canonical bucket folder (mobile/release/apk/) with the standard
 * naming convention, and SURFACED as a disk artifact — deliberately NOT
 * linked to an AppVersion row (it is a TEST build; publishing/activating it
 * over the real release APK stays an explicit admin action via the existing
 * activate-file flow).
 *
 * Execution model mirrors routes/app-builds.ts: ONE in-memory job at a time
 * with a rolling log tail polled by the admin UI. bundletool-all.jar lives in
 * apps/api/tools/ (or BLASTI_BUNDLETOOL_JAR) as a GITIGNORED runtime asset
 * (0.6.150: untracked — it alone was ~60% of the repo payload); a fresh
 * server fetches it from Maven Central on first conversion (ensureBundletoolJar).
 */

import { spawn, type ChildProcessByStdio } from 'child_process'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { fileURLToPath } from 'url'
import crypto from 'crypto'
import { Readable } from 'stream'
import { db } from '@blasti/db'
import { auditLog } from './audit'
import { APP_BUCKET_DIR, artifactStorageKey, resolveArtifactPath, classifyBucketFile } from './app-version-layout'
import { extractZipEntry, listZipEntries } from './minizip'
import { resolveJavaHome } from './android-env'
// 0.6.154 — bundletool now runs under the same CPU/IO degradation wrapper as
// the release-signing pipeline (it is minutes of Java on the small VPS).
import { limitResources } from './resource-limits'
import { readSigningConfig, type SigningResolution } from './signing-config'
import { activeKeystoreInfo } from './apk-signature'
import { verifyAndroidArtifactSignature } from './apk-signature'

// ─── Job state (in-memory; ONE conversion at a time) ────────────────────────

type ConvertStatus = 'running' | 'success' | 'failed' | 'cancelled'
type ConvertStep = 'queued' | 'resolve' | 'bundletool' | 'extract' | 'register' | 'done'

export interface ConvertResult {
  /** Bucket-relative key of the converted universal APK. */
  storageKey: string
  fileName: string
  sizeBytes: number
  sha256: string
  /** Deliberately null — the test APK is never auto-linked to a version row. */
  appVersionId: string | null
  /** Annotated signature check (verification skipped when tooling is absent). */
  signature: { ok: boolean; status: string; reason?: string; tool?: string } | null
}

export interface ConvertJob {
  id: string
  status: ConvertStatus
  step: ConvertStep
  /** Bucket-relative key of the source AAB. */
  sourceKey: string
  sourceName: string
  /** Bundle version (from the linked row or the file name). */
  version: string | null
  startedAt: string
  finishedAt: string | null
  error: string | null
  /** Rolling tail (last ~200 lines) for the status endpoint. */
  logTail: string[]
  result: ConvertResult | null
}

let activeJob: ConvertJob | null = null
let activeChild: ChildProcessByStdio<null, Readable, Readable> | null = null

const MAX_TAIL_LINES = 200
/** bundletool build-apks (universal) on a 2-core ARM VPS: minutes, not hours. */
const BUNDLETOOL_TIMEOUT_MS = 15 * 60_000

function pushLog(job: ConvertJob, line: string): void {
  job.logTail.push(line)
  if (job.logTail.length > MAX_TAIL_LINES) job.logTail.splice(0, job.logTail.length - MAX_TAIL_LINES)
}

export function activeConvertJob(): ConvertJob | null {
  return activeJob
}

export function getConvertJob(id: string): ConvertJob | null {
  return activeJob && activeJob.id === id ? activeJob : null
}

/** Sanitized public view of a job (safe to serialize to the admin UI). */
export function convertJobPayload(job: ConvertJob): ConvertJob {
  return { ...job }
}

// ─── Tooling resolution ─────────────────────────────────────────────────────

function repoRoot(): string {
  const fromEnv = (process.env.BLASTI_REPO_ROOT || '').trim()
  if (fromEnv) return path.resolve(fromEnv)
  // here = <repo>/apps/api/src/lib → four levels up = <repo> root
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
}

/** Newest bundletool-all-*.jar: BLASTI_BUNDLETOOL_JAR env → apps/api/tools/. */
function resolveBundletoolJar(root: string): string | null {
  const fromEnv = (process.env.BLASTI_BUNDLETOOL_JAR || '').trim()
  if (fromEnv && fs.existsSync(fromEnv)) return path.resolve(fromEnv)
  const toolsDir = path.join(root, 'apps', 'api', 'tools')
  try {
    const jars = fs.readdirSync(toolsDir)
      .filter((n) => /^bundletool-all-\d+(\.\d+)*\.jar$/.test(n))
      .sort()
    if (jars.length === 0) return null
    return path.join(toolsDir, jars[jars.length - 1])
  } catch {
    return null
  }
}

// 0.6.150 — the 31MB bundletool jar is no longer committed (it alone was most
// of the repo's payload and pushed the project download past 120MB). The jar
// stays on machines that already have it (apps/api/tools/ or the path in
// BLASTI_BUNDLETOOL_JAR — the sandbox supervisor points at
// /home/z/blasti-tools/); a fresh clone / new server fetches it on FIRST USE
// below. Same version the repo used to vendor, so converted APKs stay
// byte-compatible.
//
// 0.6.157 — the download source moved to GitHub RELEASES. The RUNNABLE jar
// ("bundletool-all-*.jar", 31MB fat jar with a Main-Class) is only published
// there: Google Maven / Maven Central host the thin 13MB LIBRARY jar under
// the same coordinates — it downloads fine but `java -jar` dies with
// "no main manifest attribute" (the exact failure that burned the 0.6.155 /
// 0.6.156 CI runs). The size gate below (>= 20MB) rejects any thin jar.
const BUNDLETOOL_VERSION = '1.17.0'
const BUNDLETOOL_DOWNLOAD_URL =
  `https://github.com/google/bundletool/releases/download/` +
  `${BUNDLETOOL_VERSION}/bundletool-all-${BUNDLETOOL_VERSION}.jar`
/** Executable fat jar ≈ 31MB; the thin library jar ≈ 13MB — reject under 20MB. */
const BUNDLETOOL_MIN_BYTES = 20 * 1024 * 1024

/**
 * Resolve bundletool, downloading it into apps/api/tools/ when absent.
 * Returns the jar path or null (caller turns null into a loud job error).
 */
async function ensureBundletoolJar(root: string): Promise<string | null> {
  const resolved = resolveBundletoolJar(root)
  if (resolved) return resolved
  const toolsDir = path.join(root, 'apps', 'api', 'tools')
  const target = path.join(toolsDir, `bundletool-all-${BUNDLETOOL_VERSION}.jar`)
  try {
    fs.mkdirSync(toolsDir, { recursive: true })
    const res = await fetch(BUNDLETOOL_DOWNLOAD_URL, { signal: AbortSignal.timeout(120_000) })
    if (!res.ok || !res.body) {
      console.error(`[aab-convert] bundletool download failed: HTTP ${res.status}`)
      return null
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length < BUNDLETOOL_MIN_BYTES) {
      // A thin library jar (Google Maven / Maven Central coordinates) has no
      // Main-Class — running it fails with "no main manifest attribute".
      console.error(
        `[aab-convert] bundletool download suspiciously small (${buf.length}B, expected the ≥31MB executable fat jar) — discarded`,
      )
      return null
    }
    fs.writeFileSync(target, buf)
    console.log(`[aab-convert] bundletool ${BUNDLETOOL_VERSION} downloaded → ${target} (${Math.round(buf.length / 1048576)}MB)`)
    return target
  } catch (err) {
    console.error(`[aab-convert] bundletool download failed: ${err instanceof Error ? err.message : err}`)
    try { if (fs.existsSync(target)) fs.unlinkSync(target) } catch { /* cleanup best-effort */ }
    return null
  }
}

/** java binary: BLASTI_JAVA_BIN env → resolved JDK → 'java' on PATH. */
function resolveJavaBinary(root: string): string | null {
  const fromEnv = (process.env.BLASTI_JAVA_BIN || '').trim()
  if (fromEnv && fs.existsSync(fromEnv)) return path.resolve(fromEnv)
  const javaHome = resolveJavaHome(root)
  if (javaHome) {
    const bin = path.join(javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java')
    if (fs.existsSync(bin)) return bin
  }
  return null
}

interface SigningMaterial {
  keystorePath: string
  storePassword: string
  keyPassword: string
  keyAlias: string
  source: string
}

/** The release keystore for re-signing: uploaded key (hardened config) → env/stable fallbacks. */
function resolveSigningMaterial(root: string): SigningMaterial | null {
  try {
    const cfg: SigningResolution | null = readSigningConfig()
    if (cfg && fs.existsSync(cfg.keystorePath) && cfg.secrets.storePassword) {
      return {
        keystorePath: cfg.keystorePath,
        storePassword: cfg.secrets.storePassword,
        keyPassword: cfg.secrets.keyPassword || cfg.secrets.storePassword,
        keyAlias: cfg.config.keyAlias || 'blasti',
        source: 'uploaded app-signing key',
      }
    }
  } catch { /* fall through */ }
  const info = activeKeystoreInfo(root)
  if (info) {
    return {
      keystorePath: info.file,
      storePassword: info.pass,
      keyPassword: info.pass,
      keyAlias: info.alias,
      source: info.source,
    }
  }
  return null
}

// ─── Child-process plumbing (mirrors routes/app-builds.ts runStep) ──────────

interface RunResult {
  code: number
  timedOut: boolean
}

function runCommand(
  job: ConvertJob,
  label: string,
  cmd: string[],
  timeoutMs: number,
): Promise<RunResult> {
  return new Promise((resolve) => {
    pushLog(job, `$ ${cmd.map((a) => (a.includes('pass:') ? a.slice(0, 12) + '…' : a)).join(' ')}`)
    const child = spawn(cmd[0], cmd.slice(1), {
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    activeChild = child

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      pushLog(job, `[timeout] ${label} exceeded ${Math.round(timeoutMs / 60_000)} min — killing`)
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }, timeoutMs)

    const onLine = (buf: Buffer) => {
      for (const line of buf.toString('utf8').split(/\r?\n/)) {
        const trimmed = line.trim()
        if (!trimmed) continue
        // NEVER log keystore passwords (bundletool echoes flags on some errors).
        pushLog(job, (trimmed.includes('pass:') ? trimmed.replace(/pass:[^\s"]+/g, 'pass:***') : trimmed).slice(0, 400))
      }
    }
    child.stdout.on('data', onLine)
    child.stderr.on('data', onLine)

    const settle = (code: number) => {
      clearTimeout(timer)
      activeChild = null
      pushLog(job, `[exit] ${label} → code ${code}${timedOut ? ' (timed out)' : ''}`)
      resolve({ code, timedOut })
    }
    child.on('exit', (code) => settle(code ?? 1))
    child.on('error', (err) => {
      clearTimeout(timer)
      activeChild = null
      pushLog(job, `[error] ${label} failed to start: ${err.message}`)
      resolve({ code: 127, timedOut: false })
    })
  })
}

// ─── The conversion pipeline ────────────────────────────────────────────────

async function runConversionJob(job: ConvertJob, userId: string): Promise<void> {
  const root = repoRoot()
  let workDir: string | null = null
  try {
    // ── 1. Resolve the source bundle + tooling ──
    job.step = 'resolve'
    const sourceAbs = resolveArtifactPath(job.sourceKey)
    if (!sourceAbs || !fs.existsSync(sourceAbs)) {
      throw new Error('Source AAB not found on disk (storage key unresolved)')
    }
    if (!job.sourceName.toLowerCase().endsWith('.aab')) {
      throw new Error('Not an Android App Bundle — only .aab files can be converted')
    }

    // Version: the linked AppVersion row first, then the name parser.
    if (!job.version) {
      const linked = await db.appVersion.findFirst({
        where: { fileStorageKey: job.sourceKey, platform: 'android-bundle' },
        select: { version: true },
      })
      if (linked?.version) {
        job.version = linked.version
        pushLog(job, `[resolve] version ${job.version} (from the linked Play-bundle row)`)
      }
    }
    if (!job.version) {
      const cls = classifyBucketFile(job.sourceName)
      if (cls?.version) {
        job.version = cls.version
        pushLog(job, `[resolve] version ${job.version} (parsed from the file name)`)
      }
    }
    if (!job.version) {
      throw new Error(
        'Cannot determine the bundle version — link the bundle to a Play Bundle (AAB) version record first, then convert',
      )
    }

    // 0.6.150 — resolve OR download-on-demand (the jar is no longer committed)
    pushLog(job, '[resolve] locating bundletool…')
    const bundletoolJar = await ensureBundletoolJar(root)
    if (!bundletoolJar) {
      throw new Error(
        'bundletool unavailable — expected apps/api/tools/bundletool-all-*.jar on disk (BLASTI_BUNDLETOOL_JAR overrides the path); the automatic download from the bundletool GitHub Releases failed. Check the server log and network, then retry',
      )
    }
    const javaBin = resolveJavaBinary(root)
    if (!javaBin) {
      throw new Error('No JDK found (java binary) — install/configure the JDK the same way as for server-side builds')
    }
    const signing = resolveSigningMaterial(root)
    if (!signing) {
      throw new Error(
        'No release signing key resolves on this server — upload a key in Public Apps Settings → App Signing first',
      )
    }
    pushLog(
      job,
      `[resolve] bundletool ${path.basename(bundletoolJar)} · java ${path.basename(javaBin)} · signing: ${signing.source}`,
    )

    // ── 2. bundletool build-apks --mode=universal ──
    job.step = 'bundletool'
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blasti-aab-convert-'))
    const outApks = path.join(workDir, 'universal.apks')
    // 0.6.154 — run under the resource-limiter wrapper (taskset/nice/ionice):
    // a conversion can no longer starve the serving processes on the VPS.
    const limits = limitResources()
    pushLog(job, `[limits] ${limits.description}`)
    const cmd = [
      ...limits.commandPrefix,
      javaBin,
      '-jar',
      bundletoolJar,
      'build-apks',
      `--bundle=${sourceAbs}`,
      `--output=${outApks}`,
      '--mode=universal',
      `--ks=${signing.keystorePath}`,
      `--ks-key-alias=${signing.keyAlias}`,
      `--ks-pass=pass:${signing.storePassword}`,
      `--ks-key-pass=pass:${signing.keyPassword}`,
    ]
    const run = await runCommand(job, 'bundletool build-apks', cmd, BUNDLETOOL_TIMEOUT_MS)
    if (run.timedOut) throw new Error('bundletool timed out — the universal build took too long on this machine')
    if (run.code !== 0) throw new Error(`bundletool build-apks failed (exit ${run.code}) — see the log`)
    if (!fs.existsSync(outApks)) throw new Error('bundletool produced no .apks archive')

    // ── 3. Extract universal.apk from the .apks archive ──
    job.step = 'extract'
    const tmpApk = path.join(workDir, 'universal.apk')
    let extracted = false
    let extractError = ''
    for (const entryName of ['universal.apk', 'splits/universal.apk']) {
      try {
        const bytes = extractZipEntry(outApks, entryName, tmpApk)
        if (bytes > 0) {
          extracted = true
          pushLog(job, `[extract] ${entryName} → ${(bytes / (1024 * 1024)).toFixed(1)} MB`)
          break
        }
      } catch (err) {
        extractError = String((err as Error).message)
      }
    }
    if (!extracted) {
      const names = (() => { try { return listZipEntries(outApks).slice(0, 15).join(', ') } catch { return '' } })()
      throw new Error(`universal.apk not found in the .apks archive${names ? ` (entries: ${names})` : extractError ? ` — ${extractError}` : ''}`)
    }

    // ── 4. Register the APK into the canonical bucket folder ──
    job.step = 'register'
    const signature = verifyAndroidArtifactSignature('apk', tmpApk, root)
    pushLog(job, `[register] signature check: ${signature.ok ? signature.status : 'REJECTED'} — ${signature.reason ?? ''}`)

    // Canonical key mobile/release/apk/android-<version>-<ts>-universal-sideload.apk
    // (name-convention parseable → the Installers tab classifies it instantly).
    let baseName = ''
    let storageKey: string | null = null
    let targetAbs = ''
    for (let attempt = 0; attempt < 5; attempt++) {
      const stamp = Date.now() + attempt
      baseName = `android-${job.version}-${stamp}-universal-sideload.apk`
      storageKey = artifactStorageKey('android', 'installer', baseName)
      if (!storageKey) throw new Error('Could not build the canonical storage key')
      targetAbs = path.resolve(APP_BUCKET_DIR, storageKey)
      if (!fs.existsSync(targetAbs)) break
      storageKey = null
    }
    if (!storageKey) throw new Error('Could not find a free target file name in the bucket')

    fs.mkdirSync(path.dirname(targetAbs), { recursive: true })
    fs.copyFileSync(tmpApk, targetAbs)
    const size = fs.statSync(targetAbs).size
    const sha256 = await new Promise<string>((resolve) => {
      const h = crypto.createHash('sha256')
      const stream = fs.createReadStream(targetAbs)
      stream.on('data', (chunk) => h.update(chunk))
      stream.on('error', () => resolve(''))
      stream.on('end', () => resolve(h.digest('hex')))
    })
    pushLog(job, `[register] saved → ${storageKey} (${(size / (1024 * 1024)).toFixed(1)} MB)`)

    job.result = {
      storageKey,
      fileName: baseName,
      sizeBytes: size,
      sha256,
      appVersionId: null,
      signature: { ok: signature.ok, status: signature.status, reason: signature.reason, tool: signature.tool },
    }

    // ── Done ──
    job.step = 'done'
    job.status = 'success'
    pushLog(job, '[done] conversion finished — the APK is a TEST artifact (draft, not linked to a version row). Activate or download it from the Installers tab.')
    await auditLog.userAction({
      userId,
      action: 'admin.aab-convert',
      entityType: 'APP_VERSION',
      entityId: job.sourceKey,
      details: { resultKey: storageKey, version: job.version, sizeBytes: size, signature: signature.status },
    }).catch(() => { /* audit best-effort */ })
  } catch (err) {
    job.status = 'failed'
    job.error = String((err as Error).message || err).slice(0, 400)
    pushLog(job, `[failed] ${job.error}`)
    await auditLog.userAction({
      userId,
      action: 'admin.aab-convert',
      entityType: 'APP_VERSION',
      entityId: job.sourceKey,
      details: { failed: true, error: job.error },
    }).catch(() => { /* audit best-effort */ })
  } finally {
    job.finishedAt = new Date().toISOString()
    if (workDir) {
      try { fs.rmSync(workDir, { recursive: true, force: true }) } catch { /* best-effort */ }
    }
    if (activeJob === job) activeJob = null
  }
}

// ─── Public API (called by routes/app-versions.ts) ──────────────────────────

export type StartConversionResult =
  | { ok: true; jobId: string }
  | { ok: false; status: number; error: string }

export function startBundleConversion(
  sourceKey: string,
  userId: string,
): StartConversionResult {
  if (activeJob && activeJob.status === 'running') {
    return { ok: false, status: 409, error: `A conversion is already running (${activeJob.sourceName}) — wait for it to finish or cancel it` }
  }
  const key = (sourceKey || '').trim()
  if (!key) return { ok: false, status: 400, error: 'storageKey is required' }
  // Traversal guard: the source must live inside the app-versions bucket.
  const root = path.resolve(APP_BUCKET_DIR)
  const resolved = path.resolve(root, key.replace(/\\/g, '/'))
  if (!resolved.startsWith(root + path.sep)) {
    return { ok: false, status: 400, error: 'Invalid storage key' }
  }
  const sourceName = key.slice(key.lastIndexOf('/') + 1)
  if (!sourceName.toLowerCase().endsWith('.aab')) {
    return { ok: false, status: 400, error: 'Only .aab files (Play Bundle) can be converted to a sideload APK' }
  }

  const job: ConvertJob = {
    id: `conv-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    status: 'running',
    step: 'queued',
    sourceKey: key,
    sourceName,
    version: null,
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    logTail: [],
    result: null,
  }
  activeJob = job
  pushLog(job, `[queued] converting ${sourceName} → universal sideload APK`)
  void runConversionJob(job, userId)
  return { ok: true, jobId: job.id }
}

export function cancelBundleConversion(id: string): boolean {
  if (!activeJob || activeJob.id !== id) return false
  if (activeJob.status !== 'running') return false
  try { activeChild?.kill('SIGKILL') } catch { /* already gone */ }
  activeJob.status = 'cancelled'
  activeJob.error = 'Cancelled by the admin'
  activeJob.finishedAt = new Date().toISOString()
  pushLog(activeJob, '[cancelled] cancelled by the admin')
  return true
}
