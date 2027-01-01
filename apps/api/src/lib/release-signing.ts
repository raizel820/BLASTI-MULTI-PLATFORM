/**
 * release-signing (0.6.154) — CI-BUILT ARTIFACT SIGNING PIPELINE.
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * WHY THIS EXISTS: generating the release APK + AAB on the VPS (the old
 * POST /api/app-builds Gradle pipeline) maxed the CPU of the small ARM box —
 * the serving processes starved and a maxed build could even corrupt a
 * running deploy. The BUILD therefore moved to GitHub Actions
 * (build-installers.yml, built UNSIGNED with BLASTI_ALLOW_UNSIGNED_RELEASE=1).
 * The VPS now only SIGNS.
 *
 * THE FLOW:
 *
 *   GitHub Actions (ubuntu runner)
 *     ├─ bundleRelease  → BLASTI-v<version>-release.aab      (PLAY edition, unsigned)
 *     └─ assembleRelease→ BLASTI-v<version>-release.apk      (FULL edition, unsigned)
 *            │
 *            │  scripts/publish-installer.mjs --ci-artifact <kind>
 *            ▼
 *   POST /api/app-builds/ci-artifacts  (x-deploy-token)
 *     → saved to the SIGNING INBOX (<STORAGE_ROOT>/signing-inbox/)
 *     → a SIGN JOB is enqueued (ONE at a time, serial)
 *            │
 *            ▼
 *   Signing job — resource-limited (lib/resource-limits.ts: taskset to ONE
 *   core, nice 19, ionice idle — it can no longer starve the serving box):
 *     ├─ release-apk     → apksigner sign → mobile/release/apk/android-<v>-…-…apk
 *     │                                     + draft AppVersion (platform 'android')
 *     └─ release-aab     → jarsigner      → mobile/play-store/aab/android-bundle-…-…aab
 *                                           + draft AppVersion (platform 'android-bundle')
 *     (0.6.157 — the former third leg, the bundletool-converted "google-play
 *      APK" TEST build, was REMOVED along with the CI conversion job)
 *     → every signed artifact passes the SAME signature gate the upload route
 *       applies (verifyAndroidArtifactSignature) before it is registered
 *     → success deletes the inbox file; failure KEEPS it (retry via
 *       POST /signing-process-inbox or a CI re-run — uploads are idempotent).
 *
 * KEY STAYS ON THE SERVER: GitHub never receives the signing key or its
 * passwords — CI ships UNSIGNED binaries only. The signing material resolves
 * exactly like every other pipeline (uploaded app-signing key → env → stable
 * keystore), passwords decrypted in memory, never logged, never written back.
 */

import fs from 'fs'
import os from 'os'
import path from 'path'
import crypto from 'crypto'
import { spawn, type ChildProcessByStdio } from 'child_process'
import { Readable } from 'stream'
import { fileURLToPath } from 'url'
import { db } from '@blasti/db'
import { auditLog } from './audit'
import { STORAGE_ROOT } from './storage'
import { APP_BUCKET_DIR, artifactStorageKey } from './app-version-layout'
import { resolveJavaHome, resolveAndroidSdk, resolveApksignerArgv, resolveKeytool, whichBin } from './android-env'
import { readSigningConfig, type SigningResolution } from './signing-config'
import { activeKeystoreInfo, verifyAndroidArtifactSignature } from './apk-signature'
import { applyUpdateMessageNotes } from './update-messages'
import { limitResources } from './resource-limits'
import { isOracleSigningConfigured, signArtifactOnOracle } from './oracle-signing-proxy'

// ─── Types ──────────────────────────────────────────────────────────────────

export type CiArtifactKind = 'release-apk' | 'release-aab'

export const CI_ARTIFACT_KINDS: readonly CiArtifactKind[] = ['release-apk', 'release-aab']

export const KIND_EXTENSION: Record<CiArtifactKind, '.apk' | '.aab'> = {
  'release-apk': '.apk',
  'release-aab': '.aab',
}

export const KIND_LABEL: Record<CiArtifactKind, string> = {
  'release-apk': 'release APK (FULL edition — payments enabled, for sideloading)',
  'release-aab': 'Play bundle (PLAY edition — payments stripped, for Google Play)',
}

type SignJobStatus = 'queued' | 'running' | 'success' | 'failed' | 'cancelled'
type SignStep = 'queued' | 'resolve' | 'sign' | 'verify' | 'register' | 'done'

export interface SignedArtifactResult {
  kind: CiArtifactKind
  fileName: string
  storageKey: string
  sizeBytes: number
  sha256: string
  appVersionId: string
  signature: { ok: boolean; status: string; reason?: string; tool?: string }
}

export interface SignJob {
  id: string
  status: SignJobStatus
  step: SignStep
  kind: CiArtifactKind
  /** Inbox file name (inside SIGNING_INBOX_DIR). */
  inboxKey: string
  version: string
  sourceCommit: string
  sourceRun: string
  startedAt: string
  finishedAt: string | null
  error: string | null
  /** Rolling tail (last ~200 lines) — passwords are masked before storage. */
  logTail: string[]
  result: SignedArtifactResult | null
}

// ─── Job queue state (in-memory; ONE signing job at a time) ─────────────────

const signQueue: SignJob[] = []
let activeSignJob: SignJob | null = null
/** Last FINISHED job (success/failure/cancel) — kept so the admin UI can
 * still show WHY the last attempt failed after the queue drains. */
let lastFinishedJob: SignJob | null = null
let activeChild: ChildProcessByStdio<null, Readable, Readable> | null = null

const MAX_TAIL_LINES = 200
const SIGN_TIMEOUT_MS = 10 * 60_000
const VERIFY_TIMEOUT_MS = 3 * 60_000
const INBOX_KEEP_FILES = 30

export const SIGNING_INBOX_DIR = path.join(STORAGE_ROOT, 'signing-inbox')

const LOG_DIR = path.join(STORAGE_ROOT, 'app-builds')

function pushLog(job: SignJob, line: string): void {
  job.logTail.push(line)
  if (job.logTail.length > MAX_TAIL_LINES) job.logTail.splice(0, job.logTail.length - MAX_TAIL_LINES)
}

/** Mask anything that smells like a keystore password in tool output. */
function maskSecrets(line: string): string {
  if (!line.includes('pass:')) return line
  return line.replace(/pass:[^\s"']+/g, 'pass:***')
}

function sanitizeJob(job: SignJob): SignJob {
  return { ...job, logTail: job.logTail.map(maskSecrets) }
}

// ─── Repo / tooling resolution (mirrors the other pipelines) ────────────────

function repoRoot(): string {
  const fromEnv = (process.env.BLASTI_REPO_ROOT || '').trim()
  if (fromEnv) return path.resolve(fromEnv)
  // here = <repo>/apps/api/src/lib → four levels up = <repo> root
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
}

function androidProjectDir(): string {
  return path.join(repoRoot(), 'apps', 'mobile', 'android')
}

/** Mirrors gradle.js — package.json is the mobile source of truth. */
function mobileVersion(): string | null {
  try {
    const pkg = JSON.parse(
      fs.readFileSync(path.join(repoRoot(), 'apps', 'mobile', 'package.json'), 'utf8'),
    ) as { version?: string }
    if (typeof pkg.version === 'string' && /^\d+\.\d+\.\d+/.test(pkg.version)) {
      return pkg.version.split('-')[0]
    }
  } catch { /* unreadable — no version */ }
  return null
}

/** Same deterministic versionCode formula as scripts/gradle.js / app-builds.ts. */
function versionCodeFrom(version: string): number {
  const [maj = '0', min = '0', pat = '0'] = version.split('.')
  return Number(maj) * 1_000_000 + Number(min) * 1_000 + Number(pat)
}

interface SigningMaterial {
  keystorePath: string
  storePassword: string
  keyPassword: string
  keyAlias: string
  source: string
}

/** The release signing key: uploaded key (hardened config) → env/stable fallbacks. */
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

/**
 * jarsigner — from the resolved JDK, or (bare-VPS fallback) straight off PATH.
 * jarsigner ships INSIDE every JDK 17+, so "not found" simply means no JDK.
 */
function resolveJarsigner(javaHome: string | null): string | null {
  const isWin = process.platform === 'win32'
  if (javaHome) {
    const bin = path.join(javaHome, 'bin', isWin ? 'jarsigner.exe' : 'jarsigner')
    if (fs.existsSync(bin)) return bin
  }
  return whichBin(isWin ? 'jarsigner.exe' : 'jarsigner')
}

export interface SigningPrechecks {
  signingSource: string
  javaAvailable: boolean
  keytoolAvailable: boolean
  apksignerAvailable: boolean
  jarsignerAvailable: boolean
}

export function signingPrechecks(): SigningPrechecks {
  const root = repoRoot()
  const javaHome = resolveJavaHome(root)
  const material = resolveSigningMaterial(root)
  return {
    signingSource: material?.source ?? 'none',
    javaAvailable: !!javaHome,
    // 0.6.160 — keytool resolution kept; the keytool import moved to the
    // shared android-env module (also used by the vendored apksigner path).
    keytoolAvailable: !!resolveKeytool(root),
    // argv prefix = build-tools binary OR vendored apksigner.jar (java -jar)
    apksignerAvailable: !!resolveApksignerArgv(androidProjectDir(), root),
    jarsignerAvailable: !!resolveJarsigner(javaHome),
  }
}

// ─── Child-process plumbing (runCommand) ───────────────────────────────────────

interface RunResult {
  code: number
  timedOut: boolean
}

function runCommand(
  job: SignJob,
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
        pushLog(job, maskSecrets(trimmed).slice(0, 400))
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

// ─── Signing inbox (CI uploads land here UNSIGNED) ──────────────────────────

export interface SavedInboxFile {
  inboxKey: string
  fileName: string
  sizeBytes: number
  sha256: string
}

function sanitizeName(name: string): string {
  return name.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120)
}

/** Store an uploaded CI artifact into the signing inbox (overwrites-safe). */
export function saveToInbox(
  kind: CiArtifactKind,
  version: string,
  buffer: Buffer,
  originalName: string,
): SavedInboxFile {
  fs.mkdirSync(SIGNING_INBOX_DIR, { recursive: true })
  const fileName = `${kind}-${version}-${Date.now()}-${sanitizeName(originalName)}`
  const abs = path.join(SIGNING_INBOX_DIR, fileName)
  fs.writeFileSync(abs, buffer)
  const sha256 = crypto.createHash('sha256').update(buffer).digest('hex')
  pruneInbox()
  return { inboxKey: fileName, fileName, sizeBytes: buffer.length, sha256 }
}

/** Keep only the newest INBOX_KEEP_FILES inbox files (CI re-runs pile up). */
function pruneInbox(): void {
  try {
    const files = inboxFiles()
    for (const stale of files.slice(INBOX_KEEP_FILES)) {
      try { fs.rmSync(path.join(SIGNING_INBOX_DIR, stale), { force: true }) } catch { /* best-effort */ }
    }
  } catch { /* inbox missing — nothing to prune */ }
}

function inboxFiles(): string[] {
  try {
    return fs.readdirSync(SIGNING_INBOX_DIR)
      .filter((f) => !f.startsWith('.'))
      .map((f) => ({ f, m: fs.statSync(path.join(SIGNING_INBOX_DIR, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m)
      .map((e) => e.f)
  } catch {
    return []
  }
}

/** `release-apk-0.6.153-1730…-BLASTI-v0.6.153-release.apk` → kind + version. */
export function parseInboxFileName(name: string): { kind: CiArtifactKind; version: string } | null {
  for (const kind of CI_ARTIFACT_KINDS) {
    const prefix = `${kind}-`
    if (!name.startsWith(prefix)) continue
    const rest = name.slice(prefix.length)
    const m = /^(\d+\.\d+\.\d+)-\d+-/.exec(rest)
    if (m) return { kind, version: m[1] }
  }
  return null
}

// ─── Registration (mirrors routes/app-builds.ts registerArtifact) ───────────

/** Signing-key provenance stamped onto the registered AppVersion row. */
interface SignProvenance {
  alias: string
  source: string
  certSha256: string | null
  tool: string | null
}

async function registerDraftVersion(
  job: SignJob,
  signedPath: string,
  platform: 'android' | 'android-bundle',
  version: string,
  provenance: SignProvenance,
): Promise<{ storageKey: string; fileName: string; sizeBytes: number; sha256: string; appVersionId: string }> {
  const buffer = fs.readFileSync(signedPath)
  const hash = crypto.createHash('sha256').update(buffer).digest('hex')
  const originalName = path.basename(signedPath)
  const storageKey =
    artifactStorageKey(platform, 'installer', `${platform}-${version}-${Date.now()}-${originalName.replace(/[^a-zA-Z0-9._-]/g, '_')}`) ??
    `mobile/${platform}-${version}-${Date.now()}-${originalName.replace(/[^a-zA-Z0-9._-]/g, '_')}`
  const targetPath = path.join(APP_BUCKET_DIR, storageKey)
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  fs.writeFileSync(targetPath, buffer)

  const runTag = job.sourceRun ? ` (run #${job.sourceRun}${job.sourceCommit ? `, commit ${job.sourceCommit.slice(0, 7)}` : ''})` : ''
  const providedNotes =
    platform === 'android-bundle'
      ? `GitHub Actions build${runTag} — signed on the server with the configured release key. PLAY edition: in-app payments stripped per Google Play policy (users pay via the website APK / desktop / web app).`
      : `GitHub Actions build${runTag} — signed on the server with the configured release key. FULL edition: in-app payments enabled (the distribution users pay through). Delta updates apply once activated.`
  const notesResult = await applyUpdateMessageNotes({
    kind: 'app',
    provided: { en: providedNotes },
    vars: { version, platform, date: new Date().toISOString().slice(0, 10), commit: job.sourceCommit, run: job.sourceRun },
  })
  const notes = notesResult.en

  // Upsert: a re-signed same platform+version replaces the draft's binary.
  const existing = await db.appVersion.findUnique({
    where: { platform_version: { platform, version } },
  })

  // 0.6.160 — installer LABEL data: every installer row now carries HOW it
  // was signed and with WHICH key (Public Apps Settings → Installers).
  const data = {
    fileStorageKey: storageKey,
    fileStorageProvider: 'local' as const,
    fileName: originalName,
    fileSize: buffer.length,
    fileHash: hash,
    downloadUrl: '',
    signStatus: 'signed',
    signingKeyAlias: provenance.alias,
    signingKeySha256: provenance.certSha256,
    signingKeySource: provenance.source,
    signingTool: provenance.tool,
    signedAt: new Date(),
  }

  let row
  if (existing) {
    row = await db.appVersion.update({ where: { id: existing.id }, data })
  } else {
    row = await db.appVersion.create({
      data: {
        platform,
        version,
        versionCode: versionCodeFrom(version),
        releaseNotes: notes.slice(0, 2000),
        ...(notesResult.applied && notesResult.ar ? { releaseNotesAr: notesResult.ar.slice(0, 2000) } : {}),
        ...(notesResult.applied && notesResult.fr ? { releaseNotesFr: notesResult.fr.slice(0, 2000) } : {}),
        isPublished: false, // draft — the admin activates in the Installers tab
        ...data,
      },
    })
  }
  await db.appVersion.update({
    where: { id: row.id },
    data: { downloadUrl: `/api/app-versions/${row.id}/download` },
  })

  return { storageKey, fileName: originalName, sizeBytes: buffer.length, sha256: hash, appVersionId: row.id }
}

// ─── The signing job ────────────────────────────────────────────────────────

/**
 * 0.6.160 — DURABLE SHADOW of the in-memory queue: every job is mirrored into
 * the AppSignOperation table (created on enqueue, updated at each phase and
 * on completion). This is what makes the admin "signing operations" record
 * survive restarts — the queue itself stays in memory BY DESIGN.
 * Best-effort: a DB hiccup must never break an actual signing run.
 */
async function persistOperation(job: SignJob, patch: Record<string, unknown>): Promise<void> {
  const logTail = job.logTail.join('\n').slice(-16_000)
  const base = {
    kind: job.kind,
    version: job.version,
    status: job.status,
    step: job.step,
    error: job.error,
    inboxKey: job.inboxKey,
    sourceCommit: job.sourceCommit,
    sourceRun: job.sourceRun,
    startedAt: job.startedAt ? new Date(job.startedAt) : null,
    finishedAt: job.finishedAt ? new Date(job.finishedAt) : null,
    logTail,
  }
  try {
    await db.appSignOperation.upsert({
      where: { jobId: job.id },
      create: { jobId: job.id, ...base, ...patch },
      update: { ...base, ...patch },
    })
  } catch (err) {
    console.warn('[release-signing] sign-operation persistence failed:', err instanceof Error ? err.message : err)
  }
}

/** Flushes the rolling log tail into the DB row while a job runs (live tail). */
function startLogFlusher(job: SignJob): () => void {
  const timer = setInterval(() => {
    if (job.status !== 'running' && job.status !== 'queued') return
    void persistOperation(job, {})
  }, 15_000)
  timer.unref?.()
  return () => clearInterval(timer)
}

async function runSignJob(job: SignJob): Promise<void> {
  const root = repoRoot()
  let workDir: string | null = null
  // Live-tail flusher — stopped in `finally` (fresh job rows poll in the UI).
  const stopLogFlush = startLogFlusher(job)
  try {
    // ── 1. Resolve inbox file + signing material + tools ──
    job.step = 'resolve'
    job.status = 'running'
    await persistOperation(job, { status: 'running' })
    const inboxPath = path.join(SIGNING_INBOX_DIR, job.inboxKey)
    if (!fs.existsSync(inboxPath)) {
      throw new Error('Inbox file vanished before the job started (server restart / manual cleanup)')
    }
    const signing = resolveSigningMaterial(root)
    const javaHome = resolveJavaHome(root)
    // 0.6.160 — argv prefix (SDK build-tools binary OR the repo-vendored
    // apksigner.jar run via `java -jar`). A signing-only VPS no longer needs
    // an Android SDK — this was the recurring "apksigner not found" signing
    // failure after the BUILD moved to GitHub Actions.
    const apksignerArgv = resolveApksignerArgv(androidProjectDir(), root)
    const jarsigner = resolveJarsigner(javaHome)
    const localMissing =
      !signing ||
      (job.kind !== 'release-aab' && !apksignerArgv) ||
      (job.kind === 'release-aab' && !jarsigner)

    // 0.8.10 — Delegate signing to Oracle when this node (National Node) has
    // no JDK/SDK/keystore and Oracle signing mirror is configured. The key
    // NEVER leaves Oracle!
    if (localMissing && isOracleSigningConfigured()) {
      pushLog(job, `[resolve] local signing key/toolchain unavailable — delegating ${KIND_LABEL[job.kind]} v${job.version} to Oracle signing node`)
      await persistOperation(job, { signingKeySource: 'oracle-remote' })
      job.step = 'sign'
      workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blasti-remote-sign-'))
      const remote = await signArtifactOnOracle({
        kind: job.kind,
        version: job.version,
        filePath: inboxPath,
        fileName: sanitizeName(job.inboxKey),
      })
      const ext = job.kind === 'release-aab' ? '.aab' : '.apk'
      const signedPath = path.join(workDir, `signed${ext}`)
      fs.writeFileSync(signedPath, remote.buffer)
      job.step = 'verify'
      pushLog(job, `[verify] Oracle verified (${remote.signatureStatus}) via ${remote.signatureTool}`)
      await persistOperation(job, {
        step: 'verify',
        signatureStatus: remote.signatureStatus,
        signatureReason: `Verified on Oracle node (${remote.signatureTool})`,
        signingKeySha256: remote.signingKeySha256 || null,
        signingKeyAlias: remote.signingKeyAlias || null,
        signingKeySource: remote.signingKeySource,
      })
      job.step = 'register'
      const platform = job.kind === 'release-aab' ? 'android-bundle' as const : 'android' as const
      const saved = await registerDraftVersion(job, signedPath, platform, job.version, {
        alias: remote.signingKeyAlias || 'oracle',
        source: remote.signingKeySource,
        certSha256: remote.signingKeySha256 || null,
        tool: remote.signatureTool,
      })
      await persistOperation(job, { step: 'register', platform })
      job.result = {
        kind: job.kind,
        ...saved,
        signature: { ok: true, status: remote.signatureStatus, reason: 'Verified on Oracle node', tool: remote.signatureTool },
      }
      pushLog(job, `[register] draft version ${platform} v${job.version} → ${saved.storageKey} (${(saved.sizeBytes / (1024 * 1024)).toFixed(1)} MB)`)
      try { fs.unlinkSync(inboxPath) } catch { /* best-effort */ }
      job.step = 'done'
      job.status = 'success'
      pushLog(job, `[done] signed on Oracle + registered — inbox file removed`)
      await persistOperation(job, {
        platform,
        artifactStorageKey: job.result?.storageKey ?? null,
        artifactFileName: job.result?.fileName ?? null,
        artifactSizeBytes: job.result?.sizeBytes ?? null,
        artifactSha256: job.result?.sha256 ?? null,
        appVersionId: job.result?.appVersionId ?? null,
      })
      return
    }

    if (!signing) {
      throw new Error(
        'No signing key resolves on this server — upload a release key in Public Apps Settings → App Signing first (the CI artifact stays in the signing inbox until then)',
      )
    }
    if (job.kind !== 'release-aab' && !apksignerArgv) {
      throw new Error('apksigner not found — no Android SDK build-tools AND no vendored apksigner.jar/JRE on this server (scripts/setup-android-build-env.sh)')
    }
    if (job.kind === 'release-aab' && !jarsigner) {
      throw new Error('jarsigner not found — install a JDK 17+ (it ships jarsigner)')
    }
    // narrowed argv prefix for the APK leg (guaranteed above, TS can't see it)
    const apkSignArgv: string[] = job.kind === 'release-aab' ? [] : (apksignerArgv ?? [])
    const limits = limitResources()
    pushLog(job, `[limits] ${limits.description}`)
    pushLog(
      job,
      `[resolve] ${KIND_LABEL[job.kind]} · version ${job.version} · signing: ${signing.source}`,
    )
    await persistOperation(job, {
      signingKeySource: signing.source,
      signingKeyAlias: signing.keyAlias,
    })

    // ── 2. Sign (resource-limited) ──
    job.step = 'sign'
    workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'blasti-release-sign-'))
    const inputCopy = path.join(workDir, sanitizeName(job.inboxKey))
    fs.copyFileSync(inboxPath, inputCopy)

    let signedPath: string
    if (job.kind === 'release-aab') {
      // jarsigner signs IN PLACE on a copy of the bundle.
      signedPath = path.join(workDir, 'signed.aab')
      fs.copyFileSync(inputCopy, signedPath)
      const cmd = [
        ...limits.commandPrefix,
        jarsigner as string,
        '-J-Xmx512m',
        '-keystore', signing.keystorePath,
        '-storepass', signing.storePassword,
        '-keypass', signing.keyPassword,
        signedPath,
        signing.keyAlias,
      ]
      const run = await runCommand(job, 'jarsigner (AAB)', cmd, SIGN_TIMEOUT_MS)
      if (run.timedOut) throw new Error('jarsigner timed out')
      if (run.code !== 0) throw new Error(`jarsigner failed (exit ${run.code}) — see the log`)
    } else {
      signedPath = path.join(workDir, 'signed.apk')
      const cmd = [
        ...limits.commandPrefix,
        ...apkSignArgv,
        'sign',
        '--ks', signing.keystorePath,
        '--ks-key-alias', signing.keyAlias,
        '--ks-pass', `pass:${signing.storePassword}`,
        '--key-pass', `pass:${signing.keyPassword}`,
        '--out', signedPath,
        inputCopy,
      ]
      const run = await runCommand(job, 'apksigner sign', cmd, SIGN_TIMEOUT_MS)
      if (run.timedOut) throw new Error('apksigner sign timed out')
      if (run.code !== 0) throw new Error(`apksigner sign failed (exit ${run.code}) — see the log`)
    }
    if (!fs.existsSync(signedPath) || fs.statSync(signedPath).size === 0) {
      throw new Error('The signing tool produced no output file')
    }

    // ── 3. Verify — the SAME gate the upload route applies ──
    job.step = 'verify'
    const signature = verifyAndroidArtifactSignature(job.kind === 'release-aab' ? 'aab' : 'apk', signedPath, root)
    pushLog(job, `[verify] ${signature.ok ? signature.status : 'REJECTED'} — ${signature.reason ?? ''}`)
    await persistOperation(job, {
      step: 'verify',
      signatureStatus: signature.ok ? signature.status : `rejected: ${signature.status}`,
      signatureReason: signature.reason ?? null,
      // certificate fingerprint of the signer (when the tool printed one) —
      // this is THE "which key signed it" label shown on the installer
      signingKeySha256: signature.signerSha256 ?? null,
    })
    if (!signature.ok) {
      throw new Error(`Signed artifact failed the signature gate (${signature.status}: ${signature.reason}) — NOT registered`)
    }

    // ── 4. Register ──
    job.step = 'register'
    const platform = job.kind === 'release-aab' ? 'android-bundle' as const : 'android' as const
    const saved = await registerDraftVersion(job, signedPath, platform, job.version, {
      alias: signing.keyAlias,
      source: signing.source,
      certSha256: signature.signerSha256 ?? null,
      tool: signature.tool ?? null,
    })
    await persistOperation(job, { step: 'register', platform })
    job.result = {
      kind: job.kind,
      ...saved,
      signature: { ok: signature.ok, status: signature.status, reason: signature.reason, tool: signature.tool },
    }
    pushLog(job, `[register] draft version ${platform} v${job.version} → ${saved.storageKey} (${(saved.sizeBytes / (1024 * 1024)).toFixed(1)} MB)`)

    // ── 5. Done — the signed artifacts exist, the unsigned inbox file is garbage ──
    try { fs.unlinkSync(inboxPath) } catch { /* best-effort */ }
    job.step = 'done'
    job.status = 'success'
    pushLog(job, `[done] signed + registered — inbox file removed`)
    await auditLog.userAction({
      userId: null,
      action: 'SETTINGS_UPDATE',
      entityType: 'QUEUE_SETTINGS',
      entityId: 'release-signing',
      details: {
        action: 'ci-artifact-signed',
        jobId: job.id,
        kind: job.kind,
        version: job.version,
        run: job.sourceRun,
        commit: job.sourceCommit,
        signingSource: signing.source,
        result: job.result ? { storageKey: job.result.storageKey, appVersionId: job.result.appVersionId } : null,
      },
    }).catch(() => { /* audit best-effort */ })
    await persistOperation(job, {
      platform,
      artifactStorageKey: job.result?.storageKey ?? null,
      artifactFileName: job.result?.fileName ?? null,
      artifactSizeBytes: job.result?.sizeBytes ?? null,
      artifactSha256: job.result?.sha256 ?? null,
      appVersionId: job.result?.appVersionId ?? null,
    })
  } catch (err) {
    job.status = 'failed'
    job.error = String((err as Error).message || err).slice(0, 400)
    pushLog(job, `[failed] ${job.error}`)
    pushLog(job, '[failed] the UNSIGNED artifact stays in the signing inbox — fix the cause and run "Process inbox" (or re-run the CI upload) to retry.')
    await auditLog.userAction({
      userId: null,
      action: 'SETTINGS_UPDATE',
      entityType: 'QUEUE_SETTINGS',
      entityId: 'release-signing',
      details: { action: 'ci-artifact-signing-failed', jobId: job.id, kind: job.kind, version: job.version, error: job.error },
    }).catch(() => { /* audit best-effort */ })
  } finally {
    stopLogFlush()
    job.finishedAt = new Date().toISOString()
    if (workDir) {
      try { fs.rmSync(workDir, { recursive: true, force: true }) } catch { /* best-effort */ }
    }
    // Flush the log tail next to the legacy build logs (same folder).
    try {
      fs.mkdirSync(LOG_DIR, { recursive: true })
      fs.writeFileSync(path.join(LOG_DIR, `${job.id}.log`), job.logTail.join('\n') + '\n')
    } catch { /* storage issue — the in-memory tail still serves GET */ }
    // Keep the finished job visible in the status payload and free the slot.
    lastFinishedJob = job
    if (activeSignJob === job) activeSignJob = null
    // Final durable write — now WITH finishedAt + the complete log tail.
    await persistOperation(job, {})
    pumpQueue()
  }
}

// ─── Queue API ──────────────────────────────────────────────────────────────

function pumpQueue(): void {
  if (activeSignJob && activeSignJob.status === 'running') return
  const next = signQueue.shift() ?? null
  activeSignJob = next
  if (!next) return
  next.status = 'running'
  next.startedAt = new Date().toISOString()
  pushLog(next, `[start] signing job ${next.id} — ${next.inboxKey}`)
  void runSignJob(next)
}

export interface EnqueueMeta {
  sourceCommit?: string
  sourceRun?: string
}

export function enqueueSigningJob(kind: CiArtifactKind, inboxKey: string, version: string, meta: EnqueueMeta = {}): SignJob {
  const job: SignJob = {
    id: `sign-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    status: 'queued',
    step: 'queued',
    kind,
    inboxKey,
    version,
    sourceCommit: meta.sourceCommit ?? '',
    sourceRun: meta.sourceRun ?? '',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    error: null,
    logTail: [],
    result: null,
  }
  signQueue.push(job)
  // attempt bookkeeping for the bounded auto-retry (see processInbox)
  const att = inboxAttempts.get(inboxKey) ?? { count: 0, lastAt: 0 }
  att.count += 1
  att.lastAt = Date.now()
  inboxAttempts.set(inboxKey, att)
  void persistOperation(job, {})
  pushLog(job, `[queued] ${KIND_LABEL[kind]} — inbox ${inboxKey} (position ${signQueue.length})`)
  pumpQueue()
  return job
}

export function cancelSigningJob(id: string): boolean {
  const qIdx = signQueue.findIndex((j) => j.id === id)
  if (qIdx >= 0) {
    const [job] = signQueue.splice(qIdx, 1)
    job.status = 'cancelled'
    job.error = 'Cancelled by an admin'
    job.finishedAt = new Date().toISOString()
    pushLog(job, '[cancelled] cancelled while queued')
    void persistOperation(job, {})
    return true
  }
  if (activeSignJob && activeSignJob.id === id && activeSignJob.status === 'running') {
    try { activeChild?.kill('SIGKILL') } catch { /* already gone */ }
    activeSignJob.status = 'cancelled'
    activeSignJob.error = 'Cancelled by an admin'
    activeSignJob.finishedAt = new Date().toISOString()
    pushLog(activeSignJob, '[cancelled] cancelled by an admin')
    return true // the finally-block in runSignJob persists the row
  }
  return false
}

/**
 * Scan the inbox and enqueue every parseable file (retry after a restart/failure).
 *
 * 0.6.158 — `force` (the admin "Process inbox" button / CI deploy-token call)
 * re-attempts EVERYTHING, including files that already failed this process
 * lifetime. Without force (the automatic paths) files already attempted since
 * boot are skipped — a permanently failing file (missing toolchain/key) must
 * not be re-run every watcher tick; it waits for a fix + an explicit retry.
 * 0.6.160 — failed attempts DO auto-retry after a 3-minute cooldown, up to
 * 3 attempts per boot (bounded self-healing for transient failures).
 */
export function processInbox(force = false): { enqueued: number; retried: number; skipped: string[] } {
  const enqueued: string[] = []
  const retried: string[] = []
  const skipped: string[] = []
  if (force) inboxAttempts.clear()
  const pending = new Set([...signQueue.map((j) => j.inboxKey), ...(activeSignJob ? [activeSignJob.inboxKey] : [])])
  for (const name of inboxFiles()) {
    const parsed = parseInboxFileName(name)
    if (!parsed) {
      skipped.push(name)
      continue
    }
    if (pending.has(name)) {
      skipped.push(name)
      continue
    }
    const att = inboxAttempts.get(name)
    if (!att) {
      enqueueSigningJob(parsed.kind, name, parsed.version)
      enqueued.push(name)
      continue
    }
    // 0.6.160 — bounded self-healing: a FAILED attempt is re-run after a
    // cooldown (max 3 tries per boot) without an admin clicking "Process
    // inbox" — covers transient causes (DB hiccup, busy CPU, tool race).
    // A permanently failing file still stops retrying after 3 attempts and
    // waits for a fix + the force path (button / CI / restart sweep).
    if (att.count < MAX_INBOX_ATTEMPTS_PER_BOOT && Date.now() - att.lastAt > RETRY_COOLDOWN_MS) {
      enqueueSigningJob(parsed.kind, name, parsed.version)
      retried.push(name)
      continue
    }
    skipped.push(name)
  }
  return { enqueued: enqueued.length, retried: retried.length, skipped }
}

// ─── Automatic inbox processing (0.6.158 — signing without manual clicks) ────

/**
 * Files auto-attempted during this process lifetime. The queue is in-memory
 * BY DESIGN — the inbox directory is the durable state. On every boot the
 * watcher force-processes the whole inbox once, which is exactly the rescue
 * path for artifacts stranded by a restart (the deploy-trigger restarts the
 * API right after the CI upload; without this the artifacts sat unsigned
 * until an admin clicked "Process inbox").
 */
/** Attempt bookkeeping per inbox file this boot (bounded auto-retry). */
const inboxAttempts = new Map<string, { count: number; lastAt: number }>()
const MAX_INBOX_ATTEMPTS_PER_BOOT = 3
const RETRY_COOLDOWN_MS = 3 * 60_000

const INBOX_WATCH_INTERVAL_MS = 45_000
let inboxWatcherStarted = false

/**
 * Boot hook: force-process the inbox once (rescues stranded CI artifacts),
 * then keep watching — any NEW inbox file that was not attempted this boot is
 * enqueued automatically within one interval, so a CI upload is signed even
 * if the enqueue-on-arrival pump was interrupted mid-boot.
 */
export function startSigningInboxWatcher(): void {
  if (inboxWatcherStarted) return
  inboxWatcherStarted = true
  // One full rescue pass shortly after boot (DB pool + storage are warm).
  setTimeout(() => {
    try {
      const res = processInbox(true)
      if (res.enqueued > 0) {
        console.log(`[release-signing] boot inbox sweep: enqueued ${res.enqueued} artifact(s)${res.skipped.length ? `, skipped ${res.skipped.length}` : ''}`)
      }
    } catch (err) {
      console.warn('[release-signing] boot inbox sweep failed:', err instanceof Error ? err.message : err)
    }
  }, 5_000).unref?.()
  // Steady-state watcher: pick up NEW uploads whose enqueue-on-arrival pump
  // never ran (restart race, mid-boot upload). Only unattempted files.
  const timer = setInterval(() => {
    try {
      if (activeSignJob || signQueue.length > 0) return // busy — next tick
      processInbox(false)
    } catch { /* fs hiccup — next tick */ }
  }, INBOX_WATCH_INTERVAL_MS)
  timer.unref?.()
}

/**
 * 0.6.160 — PERSISTENT signing-operations record (the admin history table).
 * Rows live in AppSignOperation (created on enqueue, updated through the
 * pipeline) — unlike the in-memory queue they survive restarts, so the admin
 * can always audit WHAT was signed, WHICH key signed it, and WHY attempts
 * failed. Trimmed columns only; the full log tail comes from signOperationDetail.
 */
export async function signOperationsHistory(limit = 40) {
  try {
    const rows = await db.appSignOperation.findMany({ orderBy: { createdAt: 'desc' }, take: limit })
    return rows.map((r) => ({
      id: r.id,
      jobId: r.jobId,
      kind: r.kind,
      version: r.version,
      platform: r.platform,
      status: r.status,
      step: r.step,
      error: r.error,
      signingKeySource: r.signingKeySource,
      signingKeyAlias: r.signingKeyAlias,
      signingKeySha256: r.signingKeySha256,
      sourceCommit: r.sourceCommit,
      sourceRun: r.sourceRun,
      artifactFileName: r.artifactFileName,
      artifactSizeBytes: r.artifactSizeBytes,
      artifactSha256: r.artifactSha256,
      appVersionId: r.appVersionId,
      signatureStatus: r.signatureStatus,
      signatureReason: r.signatureReason,
      inboxKey: r.inboxKey,
      startedAt: r.startedAt ? r.startedAt.toISOString() : null,
      finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
    }))
  } catch (err) {
    console.warn('[release-signing] history query failed:', err instanceof Error ? err.message : err)
    return []
  }
}

/** One signing operation with its full masked log tail (admin UI detail view). */
export async function signOperationDetail(id: string) {
  try {
    const r = await db.appSignOperation.findUnique({ where: { id } })
    if (!r) return null
    return {
      ...r,
      startedAt: r.startedAt ? r.startedAt.toISOString() : null,
      finishedAt: r.finishedAt ? r.finishedAt.toISOString() : null,
      createdAt: r.createdAt.toISOString(),
      updatedAt: r.updatedAt.toISOString(),
      logLines: r.logTail ? r.logTail.split('\n') : [],
    }
  } catch {
    return null
  }
}

/** Sanitized payload for GET /api/app-builds/signing-status (admin UI). */
export function signingStatusPayload() {
  return {
    active: activeSignJob ? sanitizeJob(activeSignJob) : null,
    queue: signQueue.map(sanitizeJob),
    /** The most recent finished job — kept visible after the queue drains so
     * a failure (or its signed result) stays readable in the admin UI. */
    last: lastFinishedJob ? sanitizeJob(lastFinishedJob) : null,
    busy: !!activeSignJob && activeSignJob.status === 'running',
    prechecks: signingPrechecks(),
    mobileVersion: mobileVersion(),
    limits: limitResources().description,
    inboxCount: inboxFiles().length,
  }
}
