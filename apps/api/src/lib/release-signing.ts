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
import { resolveJavaHome, resolveAndroidSdk, resolveKeytool } from './android-env'
import { readSigningConfig, type SigningResolution } from './signing-config'
import { activeKeystoreInfo, verifyAndroidArtifactSignature } from './apk-signature'
import { applyUpdateMessageNotes } from './update-messages'
import { limitResources } from './resource-limits'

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

/** Newest <sdk>/build-tools/<ver>/apksigner (highest version first). */
function resolveApksigner(sdkDir: string | null): string | null {
  if (!sdkDir) return null
  const btDir = path.join(sdkDir, 'build-tools')
  try {
    const versions = fs.readdirSync(btDir)
      .filter((d) => /^\d+(\.\d+)*[-.a-zA-Z]*$/.test(d))
      .sort((a, b) => {
        const pa = a.split(/[.\-]/).map((n) => parseInt(n, 10) || 0)
        const pb = b.split(/[.\-]/).map((n) => parseInt(n, 10) || 0)
        for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
          if ((pa[i] || 0) > (pb[i] || 0)) return -1
          if ((pa[i] || 0) < (pb[i] || 0)) return 1
        }
        return 0
      })
    for (const v of versions) {
      const bin = path.join(btDir, v, process.platform === 'win32' ? 'apksigner.bat' : 'apksigner')
      if (fs.existsSync(bin)) return bin
    }
  } catch { /* no build-tools */ }
  return null
}

function resolveJarsigner(javaHome: string | null): string | null {
  if (!javaHome) return null
  const bin = path.join(javaHome, 'bin', process.platform === 'win32' ? 'jarsigner.exe' : 'jarsigner')
  return fs.existsSync(bin) ? bin : null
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
  const sdk = resolveAndroidSdk(androidProjectDir(), root)
  const material = resolveSigningMaterial(root)
  return {
    signingSource: material?.source ?? 'none',
    javaAvailable: !!javaHome,
    keytoolAvailable: !!resolveKeytool(root),
    apksignerAvailable: !!resolveApksigner(sdk),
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

async function registerDraftVersion(
  job: SignJob,
  signedPath: string,
  platform: 'android' | 'android-bundle',
  version: string,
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

  const data = {
    fileStorageKey: storageKey,
    fileStorageProvider: 'local' as const,
    fileName: originalName,
    fileSize: buffer.length,
    fileHash: hash,
    downloadUrl: '',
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

async function runSignJob(job: SignJob): Promise<void> {
  const root = repoRoot()
  let workDir: string | null = null
  try {
    // ── 1. Resolve inbox file + signing material + tools ──
    job.step = 'resolve'
    const inboxPath = path.join(SIGNING_INBOX_DIR, job.inboxKey)
    if (!fs.existsSync(inboxPath)) {
      throw new Error('Inbox file vanished before the job started (server restart / manual cleanup)')
    }
    const signing = resolveSigningMaterial(root)
    if (!signing) {
      throw new Error(
        'No signing key resolves on this server — upload a release key in Public Apps Settings → App Signing first (the CI artifact stays in the signing inbox until then)',
      )
    }
    const javaHome = resolveJavaHome(root)
    const apksigner = resolveApksigner(resolveAndroidSdk(androidProjectDir(), root))
    const jarsigner = resolveJarsigner(javaHome)
    if (job.kind !== 'release-aab' && !apksigner) {
      throw new Error('apksigner not found — install the Android SDK build-tools (scripts/setup-android-build-env.sh)')
    }
    if (job.kind === 'release-aab' && !jarsigner) {
      throw new Error('jarsigner not found — install a JDK 17+ (it ships jarsigner)')
    }
    const limits = limitResources()
    pushLog(job, `[limits] ${limits.description}`)
    pushLog(
      job,
      `[resolve] ${KIND_LABEL[job.kind]} · version ${job.version} · signing: ${signing.source}`,
    )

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
        apksigner as string,
        'sign',
        '--ks', signing.keystorePath,
        '--ks-key-alias', signing.keyAlias,
        '--ks-pass', `pass:${signing.storePassword}`,
        '--ks-key-pass', `pass:${signing.keyPassword}`,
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
    if (!signature.ok) {
      throw new Error(`Signed artifact failed the signature gate (${signature.status}: ${signature.reason}) — NOT registered`)
    }

    // ── 4. Register ──
    job.step = 'register'
    const platform = job.kind === 'release-aab' ? 'android-bundle' as const : 'android' as const
    const saved = await registerDraftVersion(job, signedPath, platform, job.version)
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
      userId: '',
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
  } catch (err) {
    job.status = 'failed'
    job.error = String((err as Error).message || err).slice(0, 400)
    pushLog(job, `[failed] ${job.error}`)
    pushLog(job, '[failed] the UNSIGNED artifact stays in the signing inbox — fix the cause and run "Process inbox" (or re-run the CI upload) to retry.')
    await auditLog.userAction({
      userId: '',
      action: 'SETTINGS_UPDATE',
      entityType: 'QUEUE_SETTINGS',
      entityId: 'release-signing',
      details: { action: 'ci-artifact-signing-failed', jobId: job.id, kind: job.kind, version: job.version, error: job.error },
    }).catch(() => { /* audit best-effort */ })
  } finally {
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
  attemptedInboxKeys.add(inboxKey)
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
    return true
  }
  if (activeSignJob && activeSignJob.id === id && activeSignJob.status === 'running') {
    try { activeChild?.kill('SIGKILL') } catch { /* already gone */ }
    activeSignJob.status = 'cancelled'
    activeSignJob.error = 'Cancelled by an admin'
    activeSignJob.finishedAt = new Date().toISOString()
    pushLog(activeSignJob, '[cancelled] cancelled by an admin')
    return true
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
 */
export function processInbox(force = false): { enqueued: number; skipped: string[] } {
  const enqueued: string[] = []
  const skipped: string[] = []
  if (force) attemptedInboxKeys.clear()
  const pending = new Set([...signQueue.map((j) => j.inboxKey), ...(activeSignJob ? [activeSignJob.inboxKey] : [])])
  for (const name of inboxFiles()) {
    const parsed = parseInboxFileName(name)
    if (!parsed) {
      skipped.push(name)
      continue
    }
    if (!force && (attemptedInboxKeys.has(name) || pending.has(name))) {
      skipped.push(name)
      continue
    }
    enqueueSigningJob(parsed.kind, name, parsed.version)
    enqueued.push(name)
  }
  return { enqueued: enqueued.length, skipped }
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
const attemptedInboxKeys = new Set<string>()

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
