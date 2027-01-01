import { Hono } from 'hono'
import type { Context } from 'hono'
import fs from 'fs'
import path from 'path'
import os from 'os'
import crypto from 'crypto'
import { timingSafeEqual } from 'node:crypto'
import { spawn, type ChildProcessByStdio } from 'child_process'
import type { Readable } from 'stream'
import { fileURLToPath } from 'url'
import { db } from '@blasti/db'
import { requireAdmin, authErrorResponse } from '../lib/auth'
import { auditLog } from '../lib/audit'
import { STORAGE_ROOT } from '../lib/storage'
import { resolveJavaHome, resolveAndroidSdk, resolveKeytool, setupEnvCommand } from '../lib/android-env'
import {
  fetchOracleSigningStatus,
  verifyArtifactOnOracle,
  isOracleSigningConfigured,
} from '../lib/oracle-signing-proxy'
import {
  readSigningConfig,
  resolveSigningSource,
  signingBuildEnv,
} from '../lib/signing-config'
import { applyUpdateMessageNotes } from '../lib/update-messages'
// 0.6.147 — canonical type-aware storage keys (mobile/release/apk, mobile/play-store/aab)
import { artifactStorageKey, APP_BUCKET_DIR } from '../lib/app-version-layout'
// 0.6.160 — per-installer signature verification (re-run the same gate)
import { verifyAndroidArtifactSignature } from '../lib/apk-signature'
// 0.6.154 — CI artifacts → signing inbox → resource-limited server signing
import {
  CI_ARTIFACT_KINDS,
  KIND_EXTENSION,
  cancelSigningJob,
  enqueueSigningJob,
  processInbox,
  saveToInbox,
  signingStatusPayload,
  signOperationsHistory,
  signOperationDetail,
  type CiArtifactKind,
} from '../lib/release-signing'

/**
 * app-builds — RELEASE ARTIFACT ROUTES (0.6.134 builder → 0.6.154 CI + sign).
 * ─────────────────────────────────────────────────────────────────────────────
 *
 * WHERE THE ARTIFACTS ARE BUILT (the admin's question, answered in code):
 *
 *   0.6.154 — the RELEASE pair (AAB + release APK) is built by GITHUB
 *   ACTIONS (workflow build-installers.yml): web export → cap sync →
 *   gradle bundleRelease + assembleRelease, all UNSIGNED
 *   (BLASTI_ALLOW_UNSIGNED_RELEASE=1). The change was forced by the small
 *   VPS: Gradle maxed the CPU there, the serving processes starved and a
 *   maxed build could damage a concurrent deploy.
 *   0.6.157 — the former bundletool "Google Play APK version" conversion
 *   was REMOVED from CI entirely (three consecutive failures); the
 *   FULL-edition release APK covers sideload/payment testing.
 *
 *   CI uploads the two UNSIGNED binaries to POST /api/app-builds/
 *   ci-artifacts (x-deploy-token) → they land in the SIGNING INBOX and a
 *   signing job (lib/release-signing.ts) signs them SEQUENTIALLY with the
 *   configured release key under STRICT resource limits (one pinned core,
 *   nice 19, IO idle — see lib/resource-limits.ts):
 *
 *     release-apk     → draft AppVersion platform 'android'        (FULL edition)
 *     release-aab     → draft AppVersion platform 'android-bundle' (PLAY edition)
 *
 *   The key NEVER leaves this server — GitHub receives unsigned binaries
 *   only, and every signed artifact must pass the same signature gate the
 *   upload route applies before it is registered.
 *
 *   The LEGACY on-server Gradle build (this module's original POST /) is
 *   DISABLED by default — it is the exact load pattern that damaged the VPS.
 *   Escape hatch for a genuine emergency: BLASTI_ALLOW_SERVER_RELEASE_BUILD=1.
 *
 * WHY THE KEY STAYS ON THE VPS (strict security standard):
 *
 *   The signing key uploaded in Public Apps Settings → App Signing lives in
 *   ~/.blasti/signing/ outside the repo, with its AES-256-GCM-encrypted
 *   config in blasti-release-signing.json. Both are GITIGNORED — they never
 *   travel through GitHub, never appear in any workflow log, and are never
 *   returned by any API (see app-signing.ts: GET returns presence flags
 *   only).
 *
 * SECURITY
 *   • Legacy build POST/GET/cancel require an admin session (deploy-token is
 *     deliberately NOT accepted — starting a signed release build is a
 *     secret-management operation, same policy as app-signing.ts).
 *   • CI artifact upload / signing status accept the shared DEPLOY_TOKEN
 *     (x-deploy-token) OR an admin session — the same policy as the
 *     installer upload route.
 *   • Signing runs ONE job at a time with a bounded log tail; the log
 *     contains tool output but NEVER the passwords (masked before storage).
 *   • Every start/success/failure is audit-logged.
 */

const app = new Hono()

// ─── Repo layout paths ──────────────────────────────────────────────────────

function repoRoot(): string {
  const fromEnv = (process.env.BLASTI_REPO_ROOT || '').trim()
  if (fromEnv) return path.resolve(fromEnv)
  // here = <repo>/apps/api/src/routes → four levels up = <repo> root
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
}

function androidProjectDir(): string {
  const fromEnv = (process.env.BLASTI_ANDROID_DIR || '').trim()
  if (fromEnv) return path.resolve(fromEnv)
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

/** Same deterministic versionCode formula as scripts/gradle.js. */
function versionCodeFrom(version: string): number {
  const [maj = '0', min = '0', pat = '0'] = version.split('.')
  return Number(maj) * 1_000_000 + Number(min) * 1_000 + Number(pat)
}

/** Which signing source gradle resolves (build.gradle priority — lib-shared). */
function resolveSigningSourceSafe(): 'uploaded' | 'stable' | 'none' {
  const source = resolveSigningSource()
  // The lib can also see the CI env source; the server builder only accepts
  // uploaded/stable (a CI env key on the VPS would be an accident).
  return source === 'env' ? 'none' : source
}

// ─── Environment prechecks (displayed in the UI, checked before starting) ───

interface Prechecks {
  signingSource: 'uploaded' | 'stable' | 'none'
  signingVerified: boolean | null
  javaAvailable: boolean
  sdkAvailable: boolean
  keytoolAvailable: boolean
  gradleWrapperAvailable: boolean
  repoRoot: string
  mobileVersion: string | null
  /** Exact one-command fix when java/sdk/keytool are missing (0.6.136). */
  setupHint: string
}

function prechecks(): Prechecks {
  const signingSource = resolveSigningSourceSafe()
  let signingVerified: boolean | null = null
  if (signingSource === 'uploaded') {
    try {
      signingVerified = readSigningConfig()?.config.verified ?? null
    } catch { /* keep null */ }
  }
  const root = repoRoot()
  return {
    signingSource,
    signingVerified,
    javaAvailable: !!resolveJavaHome(root),
    sdkAvailable: !!resolveAndroidSdk(androidProjectDir(), root),
    keytoolAvailable: !!resolveKeytool(root),
    gradleWrapperAvailable: fs.existsSync(path.join(androidProjectDir(), 'gradlew')),
    repoRoot: root,
    mobileVersion: mobileVersion(),
    setupHint: setupEnvCommand(root),
  }
}

// ─── Build job state (in-memory; one build at a time) ───────────────────────

type JobStatus = 'running' | 'success' | 'failed' | 'cancelled'
type JobStep = 'queued' | 'precheck' | 'web-export' | 'cap-sync' | 'gradle' | 'register' | 'done'

interface BuildArtifact {
  platform: 'android-bundle' | 'android'
  fileName: string
  storageKey: string
  sizeBytes: number
  sha256: string
  appVersionId: string | null
  created: boolean
}

interface BuildJob {
  id: string
  status: JobStatus
  step: JobStep
  version: string
  startedAt: string
  finishedAt: string | null
  error: string | null
  /** Rolling tail (last ~400 lines) for the status endpoint. */
  logTail: string[]
  logFile: string
  artifacts: BuildArtifact[]
  signingSource: Prechecks['signingSource']
}

let activeJob: BuildJob | null = null
let activeChild: ChildProcessByStdio<null, Readable, Readable> | null = null

const LOG_DIR = path.join(STORAGE_ROOT, 'app-builds')
const MAX_TAIL_LINES = 400
const STEP_TIMEOUT_MS: Record<string, number> = {
  'web-export': 20 * 60_000,
  'cap-sync': 5 * 60_000,
  gradle: 45 * 60_000,
}
const JOB_TIMEOUT_MS = 75 * 60_000

function pushLog(job: BuildJob, line: string): void {
  job.logTail.push(line)
  if (job.logTail.length > MAX_TAIL_LINES) job.logTail.splice(0, job.logTail.length - MAX_TAIL_LINES)
}

function statusPayload(job: BuildJob | null) {
  return {
    job: job
      ? {
          id: job.id,
          status: job.status,
          step: job.step,
          version: job.version,
          startedAt: job.startedAt,
          finishedAt: job.finishedAt,
          error: job.error,
          logTail: job.logTail,
          artifacts: job.artifacts,
          signingSource: job.signingSource,
        }
      : null,
    building: !!job && job.status === 'running',
    prechecks: prechecks(),
  }
}

// ─── Child-process plumbing ─────────────────────────────────────────────────

function bunBin(): string {
  // The API always runs under Bun — reuse the SAME binary so no PATH probe
  // is needed on a headless VPS.
  return process.execPath || 'bun'
}

interface RunResult {
  code: number
  timedOut: boolean
}

/** Run one build step, streaming output into the job log. Rejects on failure. */
function runStep(
  job: BuildJob,
  step: Exclude<JobStep, 'queued' | 'precheck' | 'done' | 'register'>,
  cmd: string[],
  cwd: string,
  env: Record<string, string> = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    job.step = step
    pushLog(job, `$ ${cmd.join(' ')}  (cwd: ${cwd})`)
    const child = spawn(cmd[0], cmd.slice(1), {
      cwd,
      env: {
        ...process.env,
        NEXT_TELEMETRY_DISABLED: '1',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    activeChild = child

    let timedOut = false
    const timer = setTimeout(() => {
      timedOut = true
      pushLog(job, `[timeout] step "${step}" exceeded ${Math.round(STEP_TIMEOUT_MS[step] / 60_000)} min — killing`)
      try { child.kill('SIGKILL') } catch { /* already gone */ }
    }, STEP_TIMEOUT_MS[step] ?? 30 * 60_000)

    const onLine = (buf: Buffer) => {
      for (const line of buf.toString('utf8').split(/\r?\n/)) {
        if (line.trim()) pushLog(job, line.length > 400 ? `${line.slice(0, 400)}…` : line)
      }
    }
    child.stdout.on('data', onLine)
    child.stderr.on('data', onLine)

    child.on('exit', (code) => {
      clearTimeout(timer)
      activeChild = null
      pushLog(job, `[exit] step "${step}" → code ${code}${timedOut ? ' (timed out)' : ''}`)
      resolve({ code: code ?? 1, timedOut })
    })
    child.on('error', (err) => {
      clearTimeout(timer)
      activeChild = null
      pushLog(job, `[error] step "${step}" failed to start: ${err.message}`)
      resolve({ code: 127, timedOut: false })
    })
  })
}

// ─── Artifact registration (the pair → two draft AppVersion rows) ───────────

function findBuiltArtifact(repoRootDir: string, androidDir: string, ext: '.aab' | '.apk'): string | null {
  const version = mobileVersion()
  const candidates: string[] = []
  if (version) {
    candidates.push(path.join(repoRootDir, `BLASTI-v${version}-release${ext}`))
  }
  if (ext === '.aab') {
    candidates.push(path.join(androidDir, 'app', 'build', 'outputs', 'bundle', 'release'))
  } else {
    candidates.push(path.join(androidDir, 'app', 'build', 'outputs', 'apk', 'release'))
  }
  for (const candidate of candidates) {
    try {
      const st = fs.statSync(candidate)
      if (st.isFile()) return candidate
      // directory — newest artifact wins
      const files = fs.readdirSync(candidate).filter((f) => f.endsWith(ext))
        .map((f) => path.join(candidate, f))
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs)
      if (files[0]) return files[0]
    } catch { /* try next */ }
  }
  return null
}

async function registerArtifact(
  job: BuildJob,
  builtPath: string,
  platform: 'android-bundle' | 'android',
  version: string,
): Promise<BuildArtifact> {
  const buffer = fs.readFileSync(builtPath)
  const hash = crypto.createHash('sha256').update(buffer).digest('hex')
  const originalName = path.basename(builtPath)
  // 0.6.147 — canonical type-aware layout (lib/app-version-layout.ts):
  //   'android'        → mobile/release/apk/   (FULL edition, payments ON)
  //   'android-bundle' → mobile/play-store/aab/ (PLAY edition for Google Play)
  const storageKey =
    artifactStorageKey(platform, 'installer', `${platform}-${version}-${Date.now()}-${originalName.replace(/[^a-zA-Z0-9._-]/g, '_')}`) ??
    `mobile/${platform}-${version}-${Date.now()}-${originalName.replace(/[^a-zA-Z0-9._-]/g, '_')}`
  const targetPath = path.join(STORAGE_ROOT, 'app-versions', storageKey)
  fs.mkdirSync(path.dirname(targetPath), { recursive: true })
  fs.writeFileSync(targetPath, buffer)

  const versionCode = versionCodeFrom(version)
  // 0.6.137 — the release notes honor the ADMIN-EDITED update-message
  // templates (Public Apps Settings → Update Messages) with {version}
  // {platform} {date} interpolated; when no template is configured the
  // informative edition-specific default below is used (unchanged behaviour).
  const providedNotes =
    platform === 'android-bundle'
      ? `Server-built Google Play bundle (AAB) — PLAY edition: in-app payments stripped per Google Play policy (users pay via the website APK / desktop / web app). Signed with the configured app-signing key by build ${job.id}.`
      : `Server-built release APK — FULL edition: in-app payments enabled (the distribution users pay through). Signed with the SAME key as the matching AAB (build ${job.id}). Delta updates apply once activated.`
  const notesResult = await applyUpdateMessageNotes({
    kind: 'app',
    provided: { en: providedNotes },
    vars: { version, platform, date: new Date().toISOString().slice(0, 10) },
  })
  const notes = notesResult.en
  const notesAr = notesResult.applied && notesResult.ar ? notesResult.ar : undefined
  const notesFr = notesResult.applied && notesResult.fr ? notesResult.fr : undefined

  // Upsert: a re-build of the same platform+version replaces the draft's
  // binary metadata instead of failing on the unique (platform, version).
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
  let created = false
  if (existing) {
    row = await db.appVersion.update({ where: { id: existing.id }, data })
  } else {
    created = true
    row = await db.appVersion.create({
      data: {
        platform,
        version,
        versionCode,
        releaseNotes: notes,
        ...(notesAr !== undefined ? { releaseNotesAr: notesAr } : {}),
        ...(notesFr !== undefined ? { releaseNotesFr: notesFr } : {}),
        isPublished: false, // draft — the admin activates in the Installers tab
        ...data,
      },
    })
  }
  await db.appVersion.update({
    where: { id: row.id },
    data: { downloadUrl: `/api/app-versions/${row.id}/download` },
  })

  return {
    platform,
    fileName: originalName,
    storageKey,
    sizeBytes: buffer.length,
    sha256: hash,
    appVersionId: row.id,
    created,
  }
}

// ─── Post-build garbage collection (0.6.136) ────────────────────────────────
// After EVERY job — success, failure or cancel — the build workspace is
// cleaned so the server keeps ONLY what it needs:
//   KEPT:   the signed AAB/APK (copied into <storage>/app-versions/ at
//           registration), the build log (last 10), the Gradle user cache
//           (~/.gradle — wiped only on explicit request), the toolchain.
//   REMOVED: the static web export (out/), every Gradle output/intermediate
//           (app/build, build, .gradle), and the repo-root
//           BLASTI-v*-release.{aab,apk} copies (on success they are already
//           in the installer store; on failure they are stale partials).
// Escape hatches: BLASTI_BUILD_KEEP_WORKSPACE=1 keeps everything (debug),
// BLASTI_BUILD_CLEAN_GRADLE_CACHE=1 additionally wipes ~/.gradle.

const KEEP_BUILD_LOGS = 10

function dirSizeBytes(target: string): number {
  let total = 0
  const walk = (p: string) => {
    try {
      const st = fs.statSync(p)
      if (st.isFile()) total += st.size
      else if (st.isDirectory()) for (const e of fs.readdirSync(p)) walk(path.join(p, e))
    } catch { /* vanished mid-walk — fine */ }
  }
  walk(target)
  return total
}

function fmtSize(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${bytes} B`
}

function removePath(job: BuildJob, target: string, label: string): void {
  try {
    if (!fs.existsSync(target)) return
    const size = dirSizeBytes(target)
    fs.rmSync(target, { recursive: true, force: true })
    pushLog(job, `[cleanup] removed ${label} (${fmtSize(size)})`)
  } catch (err) {
    pushLog(job, `[cleanup] could not remove ${label}: ${String((err as Error).message).slice(0, 200)}`)
  }
}

function cleanupBuildWorkspace(job: BuildJob): void {
  if (String(process.env.BLASTI_BUILD_KEEP_WORKSPACE || '').trim() === '1') {
    pushLog(job, '[cleanup] BLASTI_BUILD_KEEP_WORKSPACE=1 — workspace left in place for inspection.')
    return
  }
  pushLog(job, '[cleanup] post-build garbage collection — keeping only the signed artifacts, the build log and Gradle caches.')

  const root = repoRoot()
  const androidDir = androidProjectDir()

  // 1. Static web export — regenerated from scratch on the next build pass.
  removePath(job, path.join(root, 'apps', 'web', 'out'), 'apps/web/out (static export)')

  // 2. Gradle outputs + intermediates for BOTH the app and root projects.
  removePath(job, path.join(androidDir, 'app', 'build'), 'android app/build (outputs + intermediates)')
  removePath(job, path.join(androidDir, 'build'), 'android build/')
  removePath(job, path.join(androidDir, '.gradle'), 'android .gradle/ (project state)')

  // 3. Repo-root friendly-named copies written by scripts/gradle.js. On a
  //    successful run they are ALREADY copied into <storage>/app-versions/;
  //    on a failure they are stale partials that could poison the next run's
  //    artifact lookup — either way they are garbage now.
  try {
    for (const name of fs.readdirSync(root)) {
      if (/^BLASTI-v\d+\.\d+\.\d+.*-release\.(aab|apk)$/.test(name)) {
        removePath(job, path.join(root, name), `repo-root ${name}`)
      }
    }
  } catch { /* readdir failed — nothing to sweep */ }

  // 4. Optional: wipe the Gradle user cache (dists + dependency caches,
  //    hundreds of MB) when disk pressure demands it. Default KEPT — it is
  //    what makes the second build much faster than the first.
  if (String(process.env.BLASTI_BUILD_CLEAN_GRADLE_CACHE || '').trim() === '1') {
    removePath(job, path.join(os.homedir(), '.gradle'), '~/.gradle (Gradle user cache)')
  }

  // 5. Trim old build logs — keep the newest KEEP_BUILD_LOGS.
  try {
    const logs = fs.readdirSync(LOG_DIR)
      .filter((f) => f.endsWith('.log'))
      .map((f) => ({ name: f, full: path.join(LOG_DIR, f), mtime: fs.statSync(path.join(LOG_DIR, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime)
    for (const stale of logs.slice(KEEP_BUILD_LOGS)) {
      try { fs.rmSync(stale.full, { force: true }) } catch { /* best-effort */ }
    }
    if (logs.length > KEEP_BUILD_LOGS) {
      pushLog(job, `[cleanup] trimmed ${logs.length - KEEP_BUILD_LOGS} old build log(s) — kept the newest ${KEEP_BUILD_LOGS}.`)
    }
  } catch { /* log dir missing — nothing to trim */ }

  pushLog(job, '[cleanup] done — signed artifacts live in storage/app-versions/ (Installers tab); everything else was reclaimed.')
}

// ─── The build pipeline ─────────────────────────────────────────────────────

async function runBuildJob(job: BuildJob): Promise<void> {
  const root = repoRoot()
  const androidDir = androidProjectDir()

  // Resolved ONCE before the passes: when the UPLOADED key signs the build,
  // its passwords are ENCRYPTED at rest (v2 config) — they are decrypted IN
  // MEMORY here and injected as env vars for the Gradle processes only; the
  // plaintext never touches the disk (build.gradle falls back to the env
  // when the JSON has no plaintext password fields).
  const signingSource = resolveSigningSourceSafe()
  const signingEnv = signingSource === 'uploaded' ? (signingBuildEnv() ?? {}) : {}

  /** One edition pass: web export (edition baked) → cap sync → one Gradle task. */
  async function editionPass(
    pass: 1 | 2,
    edition: 'play' | 'direct',
    gradleTask: 'bundleRelease' | 'assembleRelease',
  ): Promise<void> {
    pushLog(
      job,
      `[pass ${pass}/2] EDITION "${edition}" → ${gradleTask} (` +
        (edition === 'play'
          ? 'Google Play AAB — in-app payments stripped per Play policy'
          : 'website release APK — in-app payments fully enabled') +
        `)`,
    )

    // Web static export with the PRODUCTION mobile env baked in
    // (BLASTI_MOBILE_BUILD=1 — same as the local release scripts) plus the
    // EDITION for this pass. next.config.ts inlines it into the bundle AND
    // bakes out/blasti-edition.json, which gradle.js verifies below.
    // NODE_OPTIONS caps the Next build heap so the export cannot OOM-kill
    // the serving web process on smaller VPS boxes (2-core/2-4 GB): the
    // build failing with "heap out of memory" is recoverable (retry on a
    // bigger machine), a kernel OOM-kill of blasti-web is not.
    const webExport = await runStep(job, 'web-export', [bunBin(), 'run', '--filter', '@blasti/web', 'build:export'], root, {
      BLASTI_MOBILE_BUILD: '1',
      BLASTI_EDITION: edition,
      NODE_OPTIONS: '--max-old-space-size=2048',
    })
    if (webExport.code !== 0) throw new Error(`Web export failed (pass ${pass}, edition ${edition}, exit ${webExport.code}) — see the build log.`)

    // Capacitor sync (web assets → android project)
    const capSync = await runStep(job, 'cap-sync', [bunBin(), 'run', '--filter', '@blasti/mobile', 'cap:sync:android'], root)
    if (capSync.code !== 0) throw new Error(`Capacitor sync failed (pass ${pass}, exit ${capSync.code}) — see the build log.`)

    // ONE Gradle task per pass. scripts/gradle.js auto-detects JAVA_HOME/SDK,
    // syncs versionName/versionCode from apps/mobile/package.json, verifies
    // the baked edition marker (refuses a mismatch), and reports the active
    // signing key. The SAME signingConfig applies to both passes.
    // 0.7.05 — BLASTI_EDITION MUST reach the gradle runner: the direct/play
    // product flavors made every task flavor-qualified and gradle.js maps the
    // legacy name (bundleRelease/assembleRelease) to bundlePlayRelease /
    // assembleDirectRelease using THIS env var. Missing it would default to
    // direct and the edition↔flavor guard would (correctly) refuse the build.
    if (signingSource === 'uploaded' && signingEnv.BLASTI_KEYSTORE_PASSWORD) {
      pushLog(job, '[security] uploaded-key passwords decrypted in memory → Gradle env for this process only (never written back to disk in plaintext).')
    }
    const gradle = await runStep(job, 'gradle', [bunBin(), path.join(root, 'scripts', 'gradle.js'), gradleTask], androidDir, {
      ...signingEnv,
      BLASTI_EDITION: edition,
    })
    if (gradle.code !== 0) throw new Error(`Gradle ${gradleTask} failed (pass ${pass}, edition ${edition}, exit ${gradle.code}) — see the build log.`)
  }

  try {
    // 1. Precheck — never start an UNSIGNED release build, and never burn a
    //    minutes-long web export on a server that cannot run Gradle anyway.
    job.step = 'precheck'
    if (signingSource === 'none') {
      throw new Error(
        'No signing key resolves on this server (no uploaded key, no stable keystore) — refusing to build an UNSIGNED release. Upload a signing key in Public Apps Settings → App Signing first.',
      )
    }
    const version = mobileVersion()
    if (!version) throw new Error('Could not read the mobile app version from apps/mobile/package.json.')
    if (!fs.existsSync(path.join(androidDir, 'gradlew'))) {
      throw new Error(`Gradle wrapper missing at ${path.join(androidDir, 'gradlew')}.`)
    }
    // 0.6.136 — toolchain gate. A bare VPS has no JDK (→ no keytool either)
    // and no Android SDK; failing HERE costs one log line instead of a
    // wasted web export followed by "[gradle] No JDK found." at minute 3.
    const skipEnvCheck = String(process.env.BLASTI_BUILD_SKIP_ENV_CHECK || '').trim() === '1'
    if (!skipEnvCheck) {
      const hint = setupEnvCommand(root)
      if (!resolveJavaHome(root)) {
        throw new Error(
          `No JDK 17+ on this server — Gradle cannot run (keytool comes WITH the JDK). Fix in one command: ${hint}`,
        )
      }
      if (!resolveAndroidSdk(androidDir, root)) {
        throw new Error(
          `No Android SDK on this server — Gradle cannot compile. Fix in one command: ${hint}`,
        )
      }
    }
    job.signingSource = signingSource

    // 2. PASS 1/2 — PLAY edition export → AAB (Google Play upload format).
    await editionPass(1, 'play', 'bundleRelease')

    // 3. PASS 2/2 — DIRECT edition export → release APK (the distribution
    //    users pay through; same signing key as the AAB).
    await editionPass(2, 'direct', 'assembleRelease')

    // 4. Register the pair as draft AppVersions.
    job.step = 'register'
    const aab = findBuiltArtifact(root, androidDir, '.aab')
    const apk = findBuiltArtifact(root, androidDir, '.apk')
    if (!aab && !apk) throw new Error('Gradle exited 0 but no AAB/APK artifact was found in the expected output locations.')

    if (aab) {
      pushLog(job, `[register] AAB → ${aab}`)
      job.artifacts.push(await registerArtifact(job, aab, 'android-bundle', version))
    }
    if (apk) {
      pushLog(job, `[register] APK → ${apk}`)
      job.artifacts.push(await registerArtifact(job, apk, 'android', version))
    }

    job.step = 'done'
    job.status = 'success'
    job.finishedAt = new Date().toISOString()
    pushLog(job, `[done] build ${job.id} succeeded — ${job.artifacts.length} artifact(s) registered as draft versions.`)

    try {
      await auditLog.userAction({
        userId: null,
        action: 'SETTINGS_UPDATE',
        entityType: 'QUEUE_SETTINGS',
        entityId: 'app-builds',
        details: {
          action: 'release-build-succeeded',
          buildId: job.id,
          version,
          signingSource: job.signingSource,
          artifacts: job.artifacts.map((a) => ({ platform: a.platform, size: a.sizeBytes })),
        },
      })
    } catch { /* audit is best-effort */ }
  } catch (err) {
    job.status = job.status === 'cancelled' ? 'cancelled' : 'failed'
    job.error = String((err as Error).message || err).slice(0, 500)
    job.finishedAt = new Date().toISOString()
    job.step = job.status === 'cancelled' ? job.step : 'done'
    pushLog(job, `[failed] ${job.error}`)
    try {
      await auditLog.userAction({
        userId: null,
        action: 'SETTINGS_UPDATE',
        entityType: 'QUEUE_SETTINGS',
        entityId: 'app-builds',
        details: {
          action: 'release-build-failed',
          buildId: job.id,
          error: job.error,
        },
      })
    } catch { /* audit is best-effort */ }
  } finally {
    // 0.6.136 — garbage-collect after EVERY outcome (success, failure or
    // cancel): the server keeps only the signed AAB/APK (already in the
    // installer store), the build log and the Gradle caches.
    try { cleanupBuildWorkspace(job) } catch { /* cleanup never fails the job */ }
  }
}

// ─── Routes ─────────────────────────────────────────────────────────────────

app.get('/', async (c: Context) => {
  try {
    await requireAdmin(c)
    return c.json({ success: true, ...statusPayload(activeJob) })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as never)
  }
})

app.post('/', async (c: Context) => {
  try {
    const session = await requireAdmin(c)

    // 0.6.154 — the legacy on-server Gradle build is DISABLED by default: it
    // is the exact CPU-maxing load that moved releases to GitHub Actions
    // ("generating release apk and aab files on the vps server put a big load
    // on the server and might damage the build when cpu usage is maxed").
    // Releases are now built in CI and this server only SIGNS (see the
    // /ci-artifacts route + lib/release-signing.ts). Escape hatch for a
    // genuine emergency: BLASTI_ALLOW_SERVER_RELEASE_BUILD=1 + API restart.
    const allowServerBuild = String(process.env.BLASTI_ALLOW_SERVER_RELEASE_BUILD || '').trim() === '1'
    if (!allowServerBuild) {
      return c.json(
        {
          success: false,
          error: 'Server-side release builds are disabled — releases are built by GitHub Actions (workflow "Build Installers" → job "mobile-release") and this server only SIGNS the incoming artifacts (Public Apps Settings → Signing). To re-enable the legacy on-server Gradle build — heavy: it saturates this machine — set BLASTI_ALLOW_SERVER_RELEASE_BUILD=1 and restart the API.',
        },
        410,
      )
    }

    if (activeJob && activeJob.status === 'running') {
      return c.json(
        { success: false, error: `A release build is already running (step: ${activeJob.step}) — wait for it to finish or cancel it first.` },
        409,
      )
    }

    const pre = prechecks()
    if (pre.signingSource === 'none') {
      return c.json(
        { success: false, error: 'No signing key configured — upload a keystore in Public Apps Settings → App Signing first (unsigned release builds are refused).' },
        400,
      )
    }
    if (!pre.mobileVersion) {
      return c.json({ success: false, error: 'Could not read the mobile app version (apps/mobile/package.json).' }, 400)
    }
    // 0.6.136 — refuse to even queue a build the server cannot run: a bare
    // VPS without a JDK/Android SDK would otherwise burn a web export and
    // die in Gradle minutes later. The message carries the one-command fix.
    const skipEnvCheck = String(process.env.BLASTI_BUILD_SKIP_ENV_CHECK || '').trim() === '1'
    if (!skipEnvCheck && (!pre.javaAvailable || !pre.sdkAvailable)) {
      const missing = !pre.javaAvailable
        ? `No JDK 17+ on this server (keytool comes WITH the JDK — installing the JDK fixes both)`
        : `No Android SDK on this server`
      return c.json(
        {
          success: false,
          error: `${missing}. Fix in one command on the VPS: ${pre.setupHint}  (or set BLASTI_BUILD_SKIP_ENV_CHECK=1 to try anyway).`,
        },
        400,
      )
    }

    fs.mkdirSync(LOG_DIR, { recursive: true })
    const id = `build-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`
    const job: BuildJob = {
      id,
      status: 'running',
      step: 'queued',
      version: pre.mobileVersion,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      error: null,
      logTail: [],
      logFile: path.join(LOG_DIR, `${id}.log`),
      artifacts: [],
      signingSource: pre.signingSource,
    }
    activeJob = job
    pushLog(job, `[start] release build ${id} — version ${pre.mobileVersion}, signing source: ${pre.signingSource}`)
    pushLog(job, '[editions] TWO passes: play export → AAB (payments stripped, Play policy) then direct export → release APK (payments enabled).')
    pushLog(job, `[security] the signing key and passwords NEVER leave this server — GitHub/CI receive nothing.`)

    // Fire-and-forget: the POST returns immediately; GET / polls the status.
    void runBuildJob(job).finally(() => {
      // Flush the tail to the persistent log file once at the end.
      try {
        fs.writeFileSync(job.logFile, job.logTail.join('\n') + '\n')
      } catch { /* storage issue — the in-memory tail still serves GET */ }
    })

    // Hard job-level timeout watchdog (steps have their own timeouts; this
    // catches a hung pipeline overall).
    setTimeout(() => {
      if (activeJob === job && job.status === 'running' && Date.now() - new Date(job.startedAt).getTime() > JOB_TIMEOUT_MS) {
        try { activeChild?.kill('SIGKILL') } catch { /* noop */ }
        job.status = 'failed'
        job.error = `Build exceeded the ${Math.round(JOB_TIMEOUT_MS / 60_000)}-minute overall limit and was killed.`
        job.finishedAt = new Date().toISOString()
        pushLog(job, `[failed] ${job.error}`)
      }
    }, JOB_TIMEOUT_MS + 1_000)

    try {
      await auditLog.userAction({
        userId: session?.id || '',
        action: 'SETTINGS_UPDATE',
        entityType: 'QUEUE_SETTINGS',
        entityId: 'app-builds',
        details: {
          action: 'release-build-started',
          buildId: id,
          version: pre.mobileVersion,
          signingSource: pre.signingSource,
        },
      })
    } catch { /* audit is best-effort */ }

    return c.json({ success: true, message: 'Release build started — this polls to completion via GET /api/app-builds.', ...statusPayload(job) })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as never)
  }
})

app.post('/cancel', async (c: Context) => {
  try {
    await requireAdmin(c)
    if (!activeJob || activeJob.status !== 'running') {
      return c.json({ success: false, error: 'No build is currently running.' }, 400)
    }
    try { activeChild?.kill('SIGKILL') } catch { /* already gone */ }
    activeJob.status = 'cancelled'
    activeJob.error = 'Cancelled by an admin.'
    activeJob.finishedAt = new Date().toISOString()
    pushLog(activeJob, '[cancelled] cancelled by an admin — any partially built artifacts are discarded (not registered).')
    return c.json({ success: true, message: 'Build cancelled.', ...statusPayload(activeJob) })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as never)
  }
})

// ─── 0.6.154 — CI artifact intake (GitHub Actions → signing inbox) ──────────
//
// Deploy-token auth (CI / automation) — mirrors routes/app-versions.ts:
// requests with a valid x-deploy-token header bypass the admin session
// check; everyone else still needs an admin session. If no token is
// configured the header is simply ignored.

const DEPLOY_TOKEN = () => process.env.BLASTI_DEPLOY_TOKEN || process.env.DEPLOY_TOKEN || ''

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

async function requireAdminOrDeployToken(c: Context): Promise<void> {
  const expected = DEPLOY_TOKEN()
  const provided = c.req.header('x-deploy-token')
  // constant-time compare — the deploy token authenticates CI uploads.
  if (expected && provided && safeEqual(provided, expected)) return
  await requireAdmin(c)
}

/**
 * POST /ci-artifacts — receive an UNSIGNED release artifact built by GitHub
 * Actions (job mobile-release), save it into the signing inbox and enqueue a
 * resource-limited signing job (lib/release-signing.ts). Auth: deploy token
 * (CI) or admin session.
 */
app.post('/ci-artifacts', async (c: Context) => {
  try {
    await requireAdminOrDeployToken(c)

    const formData = await c.req.formData()
    const file = formData.get('file') as File | null
    const kind = String(formData.get('kind') ?? '').trim()
    const version = String(formData.get('version') ?? '').trim()
    const sourceCommit = String(formData.get('sourceCommit') ?? '').trim()
    const sourceRun = String(formData.get('sourceRun') ?? '').trim()

    if (!file) {
      return c.json({ success: false, error: 'No file provided' }, 400)
    }
    if (!CI_ARTIFACT_KINDS.includes(kind as CiArtifactKind)) {
      return c.json({ success: false, error: `Invalid kind — expected one of: ${CI_ARTIFACT_KINDS.join(', ')}` }, 400)
    }
    if (!/^\d+\.\d+\.\d+/.test(version)) {
      return c.json({ success: false, error: 'Version must be semver (e.g. 1.2.3)' }, 400)
    }
    const artifactKind = kind as CiArtifactKind
    if (!file.name.toLowerCase().endsWith(KIND_EXTENSION[artifactKind])) {
      return c.json(
        { success: false, error: `${kind} expects a ${KIND_EXTENSION[artifactKind]} file (got "${file.name}")` },
        400,
      )
    }

    const buffer = Buffer.from(await file.arrayBuffer())
    const saved = saveToInbox(artifactKind, version, buffer, file.name)
    const job = enqueueSigningJob(artifactKind, saved.inboxKey, version, { sourceCommit, sourceRun })

    try {
      await auditLog.userAction({
        userId: null,
        action: 'SETTINGS_UPDATE',
        entityType: 'QUEUE_SETTINGS',
        entityId: 'release-signing',
        details: {
          action: 'ci-artifact-received',
          kind,
          version,
          run: sourceRun,
          commit: sourceCommit,
          sizeBytes: saved.sizeBytes,
          jobId: job.id,
        },
      })
    } catch { /* audit is best-effort */ }

    return c.json({
      success: true,
      jobId: job.id,
      message: `${kind} v${version} received — queued for signing with the configured release key (resource-limited). Track it in Public Apps Settings → Signing.`,
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as never)
  }
})

/**
 * GET /signing-status — signing queue + readiness (admin or deploy token).
 * 0.6.160 — also carries `history`: the PERSISTENT signing-operations record
 * (AppSignOperation rows) so the admin UI can show every past signing attempt
 * with its success/failure status and the key used — surviving restarts,
 * unlike the in-memory queue state.
 */
/**
 * Shared payload builder so GET /signing-status, POST /signing-cancel, and
 * POST /signing-process-inbox ALL return the exact same Oracle-merged
 * prechecks + persistent history (fixes Cancel / Process Inbox wiping UI state).
 */
async function buildFullSigningStatus() {
  const history = await signOperationsHistory(40)
  const base = signingStatusPayload()
  let prechecks = base.prechecks
  let executionNode: 'local' | 'oracle' = 'local'
  let oracleSigning: Awaited<ReturnType<typeof fetchOracleSigningStatus>> = null
  const localMissing = !base.prechecks.javaAvailable || !base.prechecks.keytoolAvailable || base.prechecks.signingSource === 'none'
  if (localMissing && isOracleSigningConfigured()) {
    oracleSigning = await fetchOracleSigningStatus()
    if (oracleSigning?.reachable) {
      executionNode = 'oracle'
      prechecks = {
        ...base.prechecks,
        signingSource: oracleSigning.buildSource !== 'none' ? oracleSigning.buildSource : base.prechecks.signingSource,
        signingVerified: oracleSigning.signing?.verified ?? base.prechecks.signingVerified,
        javaAvailable: oracleSigning.javaAvailable,
        sdkAvailable: oracleSigning.sdkAvailable,
        keytoolAvailable: oracleSigning.keytoolAvailable,
        jarsignerAvailable: oracleSigning.jarsignerAvailable,
        apksignerAvailable: oracleSigning.apksignerAvailable,
      }
    }
  }
  return {
    ...base,
    prechecks,
    executionNode,
    oracleSigning,
    history,
  }
}

app.get('/signing-status', async (c: Context) => {
  try {
    await requireAdminOrDeployToken(c)
    return c.json({ success: true, signing: await buildFullSigningStatus() })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as never)
  }
})

/**
 * GET /signing-operations/:id — one signing operation WITH its full masked
 * log tail (Public Apps Settings → Signing → "view log"). Admin only.
 */
app.get('/signing-operations/:id', async (c: Context) => {
  try {
    await requireAdmin(c)
    const detail = await signOperationDetail(String(c.req.param('id') ?? ''))
    if (!detail) return c.json({ success: false, error: 'Signing operation not found.' }, 404)
    return c.json({ success: true, operation: detail })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as never)
  }
})

/** POST /signing-cancel — cancel a queued/running signing job (admin only). */
app.post('/signing-cancel', async (c: Context) => {
  try {
    await requireAdmin(c)
    const body = await c.req.json().catch(() => ({}) as Record<string, unknown>)
    const id = String((body as { jobId?: unknown }).jobId ?? '').trim()
    if (!id) {
      return c.json({ success: false, error: 'jobId is required' }, 400)
    }
    const ok = cancelSigningJob(id)
    if (!ok) {
      return c.json({ success: false, error: 'No signing job with that id (or it already finished).' }, 404)
    }
    return c.json({ success: true, message: 'Signing job cancelled.', signing: await buildFullSigningStatus() })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as never)
  }
})

/**
 * POST /signing-process-inbox — scan the signing inbox and enqueue every
 * parseable file. Covers artifacts left behind by an API restart (the queue
 * is in-memory) or a failed signing attempt (the file is kept for retry).
 *
 * 0.6.158 — accepts the CI deploy token TOO (same auth tier as the artifact
 * upload): the workflow force-processes the inbox after its uploads, so
 * signing stays fully automatic even if the boot watcher missed a file.
 * FORCE retry — every inbox file is re-attempted regardless of earlier
 * failures in this process lifetime.
 */
app.post('/signing-process-inbox', async (c: Context) => {
  try {
    await requireAdminOrDeployToken(c)
    const result = processInbox(true)
    return c.json({
      success: true,
      enqueued: result.enqueued,
      skipped: result.skipped,
      message: `Enqueued ${result.enqueued} inbox file(s) for signing${result.skipped.length > 0 ? ` — ${result.skipped.length} unparseable file(s) skipped` : ''}.`,
      signing: await buildFullSigningStatus(),
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as never)
  }
})

/**
 * POST /verify-installer-signature { appVersionId } — re-run the signature
 * gate on a REGISTERED installer and stamp the result onto its row
 * (Public Apps Settings → Installers → per-installer "Verify" button).
 * 0.6.160 — the admin can finally answer "is THIS installer signed, and with
 * which key?" for every row, including pre-0.6.160 artifacts and manual
 * uploads: status becomes 'signed' / 'unsigned' / 'mismatch' / 'unverified'.
 */
app.post('/verify-installer-signature', async (c: Context) => {
  try {
    await requireAdmin(c)
    const body = await c.req.json().catch(() => ({}) as Record<string, unknown>)
    const id = String((body as { appVersionId?: unknown }).appVersionId ?? '').trim()
    if (!id) return c.json({ success: false, error: 'appVersionId is required' }, 400)

    const version = await db.appVersion.findUnique({ where: { id } })
    if (!version) return c.json({ success: false, error: 'Installer not found.' }, 404)
    if (version.platform !== 'android' && version.platform !== 'android-bundle') {
      return c.json({ success: false, error: `Signature verification applies to Android installers only (this row is ${version.platform}).` }, 400)
    }
    if (!version.fileStorageKey) {
      return c.json({ success: false, error: 'This installer has no binary on file.' }, 400)
    }
    const filePath = path.join(APP_BUCKET_DIR, version.fileStorageKey)
    if (!fs.existsSync(filePath)) {
      return c.json({ success: false, error: 'Binary file missing from storage — cannot verify.' }, 404)
    }

    const kind = version.platform === 'android' ? 'apk' as const : 'aab' as const
    const localPre = signingStatusPayload().prechecks
    const localCanVerify = kind === 'aab' ? localPre.jarsignerAvailable : localPre.apksignerAvailable
    let result: ReturnType<typeof verifyAndroidArtifactSignature>
    let usedNode: 'local' | 'oracle' = 'local'
    if (!localCanVerify && isOracleSigningConfigured()) {
      const remote = await verifyArtifactOnOracle({
        kind,
        filePath,
        fileName: version.fileName || path.basename(filePath),
      })
      usedNode = 'oracle'
      result = {
        ok: remote.ok,
        status: remote.status as typeof result.status,
        reason: remote.reason,
        tool: remote.tool,
        signerSha256: remote.signerSha256 ?? undefined,
      }
    } else {
      result = verifyAndroidArtifactSignature(kind, filePath, repoRoot())
    }
    const signedAt = new Date()
    // Honest stamping: 'signed' = ok (and matched when comparable);
    // 'mismatch' = wrong key; 'unsigned' = proven unsigned; 'unverified' =
    // the toolchain could not evaluate (skipped) — NOT a clean bill.
    const status = !result.ok
      ? (result.reason.includes('WRONG KEY') ? 'mismatch' : 'unsigned')
      : (result.status === 'verified' ? 'signed' : 'unverified')
    const updated = await db.appVersion.update({
      where: { id: version.id },
      data: {
        signStatus: status,
        signingKeyAlias: version.signingKeyAlias,
        signingKeySha256: result.signerSha256 ?? version.signingKeySha256,
        signingKeySource: status === 'signed'
          ? (usedNode === 'oracle' ? 'oracle-uploaded' : resolveSigningSource())
          : version.signingKeySource,
        signingTool: result.tool ?? version.signingTool,
        signedAt,
      },
    })

    try {
      await auditLog.userAction({
        userId: null,
        action: 'SETTINGS_UPDATE',
        entityType: 'QUEUE_SETTINGS',
        entityId: 'release-signing',
        details: {
          action: 'installer-signature-verified',
          appVersionId: version.id,
          platform: version.platform,
          installerVersion: version.version,
          resultStatus: status,
          reason: result.reason,
        },
      }).catch(() => { /* audit best-effort */ })
    } catch { /* best-effort */ }

    return c.json({ success: true, status, result, version: updated })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as never)
  }
})

export const appBuildRoutes = app
