import { timingSafeEqual } from 'node:crypto'
import { Hono } from 'hono'
import type { Context } from 'hono'
import { db } from '@blasti/db'
import { requireAdmin, authErrorResponse } from '../lib/auth'
import { auditLog } from '../lib/audit'
import { z } from 'zod'
import crypto from 'crypto'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { Readable } from 'stream'
import { fileURLToPath } from 'url'
// Performance Round — public-download cache invalidation + streaming response.
import { invalidateResponseCacheTag } from '../lib/response-cache'
// 0.7.20 — DOWNLOAD ENGINE: fair-share bandwidth governor + session
// registry for every served binary (full installers + delta patches). The
// Play AAB never routes through the download routes (no deltas by design) —
// Google Play delivers it and builds its own device-targeted deltas.
import { downloadEngine, downloadClientKey, type DownloadClass } from '../lib/download-engine'
// r20-3(a): CI-published rows carry versionCode 0 — rank "latest" by semantic
// name when the code is meaningless, else the old admin row (code 5000)
// permanently shadowed newer CI builds and devices were told "up to date".
import { pickLatestAppVersion } from '../lib/app-version-rank'
// Delta Updates (0.6.30) — differential patch graph + generation
import { computeDeltaChain, generateDeltasForVersion, compareVersionStrings, diagnoseDeltaHop, fingerprintSpecOf } from '../lib/app-version-deltas'
// 0.6.143 — signature gate for every uploaded release APK / AAB (same two
// gates scripts/gradle.js applies after server-side builds).
import { verifyAndroidArtifactSignature, type SignatureCheckResult } from '../lib/apk-signature'
// 0.6.147 — canonical bucket layout (type-aware folder hierarchy) + the ONE
// artifact classifier + the recursive bucket walk; the boot migration moves
// pre-0.6.147 files into the new layout and repoints the DB rows.
import {
  APP_BUCKET_DIR,
  PLATFORMS_DESC,
  artifactStorageKey,
  classifyBucketFile,
  resolveArtifactPath,
  walkArtifactBucket,
  type BucketFile,
} from '../lib/app-version-layout'
import { migrateAppVersionsLayout } from '../lib/app-version-storage-migrate'
// 0.6.59 — the running API's version for the delta-health report
const API_VERSION = (
  JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')) as { version?: string }
).version ?? 'unknown'
// API Compatibility Map (0.6.31) — app↔server capability matrix
import { evaluateCompatibility, seedDefaultGates, CURRENT_SERVER_API_LEVEL, MIN_SUPPORTED_API_LEVEL } from '../lib/api-compat'
// 0.6.137 — admin-edited update messages (Public Apps Settings → Update
// Messages): replaces the CI's hardcoded "Automated build from commit …".
import {
  loadUpdateMessageTemplates,
  saveUpdateMessageTemplates,
  sanitizeTemplates,
  applyUpdateMessageNotes,
  pickLocalized,
  interpolateTemplate,
  UPDATE_MESSAGE_KINDS,
  UPDATE_MESSAGE_PLACEHOLDERS,
  type UpdateMessageKind,
  type UpdateMessageVars,
} from '../lib/update-messages'

// Speed round (0.6.65) — disk-read chunk size for every binary download
// (full installers + delta patches). 512KB chunks: fewer read syscalls per
// byte and fewer event-loop trips before the client's TCP window refills —
// measurably faster on long-fat routes where small transfers never leave
// TCP slow-start.
const DOWNLOAD_STREAM_CHUNK_BYTES = 512 * 1024

// Speed round 2 (0.6.78) — serve binaries through Bun's NATIVE file slices.
// The desktop updater fetches each delta hop with SEVERAL concurrent Range
// requests; the old fs.createReadStream → Readable.toWeb path pumped every
// 512KB chunk through the Node↔Web stream interop on the event loop, which
// on the 2-core ARM VPS added per-request TTFB exactly where the parallel
// downloader is most sensitive to it. BunFile bodies are zero-copy
// (mmap/sendfile): ~5-10x faster TTFB on small ranged reads locally, and
// the event loop is never touched per chunk. The Node path is kept as a
// fallback for any non-Bun runtime.
function binaryFileResponse(filePath: string, start: number, end: number, status: number, headers: Record<string, string>): Response {
  const bun = (globalThis as { Bun?: { file?: (p: string) => { slice: (s: number, e: number) => unknown } } }).Bun
  if (bun && typeof bun.file === 'function') {
    // slice end is EXCLUSIVE → end + 1
    const body = bun.file(filePath).slice(start, end + 1)
    return new Response(body as unknown as BodyInit, { status, headers })
  }
  const nodeStream = fs.createReadStream(filePath, { start, end, highWaterMark: DOWNLOAD_STREAM_CHUNK_BYTES })
  nodeStream.on('error', (err) => {
    console.error('[app-versions] download stream error:', err.message)
    nodeStream.destroy()
  })
  const webStream = Readable.toWeb(nodeStream) as unknown as ReadableStream<Uint8Array>
  return new Response(webStream, { status, headers })
}

// ─── Download Engine (0.7.20) — GOVERNED binary response ───────────────────
//
// Every /:id/download and /delta/:id/download response flows through here.
// Behaviour:
//   • admission: the response joins a DOWNLOAD SESSION (clientKey + the
//     client's X-Blasti-Dl-Session header) so one operation's parallel
//     Range parts count as ONE user. Over the concurrency ceiling → 429 +
//     Retry-After (flash-crowd guard, thresholds far above real traffic).
//   • quiet mode (few active sessions): streamed at FULL line speed — 4 MB
//     chunks off an mmap-friendly fs read; chunking is pure JS plumbing the
//     disk outruns by orders of magnitude, so "web installer eats the whole
//     line" behaviour is preserved exactly (field complaint #1).
//   • governed mode (≥ steadySessions): per-chunk token-bucket pacing with
//     the session's fair share (weighted: mandatory 2.0 / delta 1.5 /
//     installer 1.0, floored + capped) — "distribute the available speed
//     across the number of active downloads" (user requirement), with the
//     share recomputed per chunk so a session joining mid-download takes
//     effect within one chunk.
//   • byte accounting + stream teardown are exact: pull() and cancel()
//     both feed the engine, so counters never leak and quiet mode returns
//     the instant the last session ends (no stale-session lag).
// Range/206/304/ETag semantics upstream are untouched — only the body
// delivery is metered. Security posture unchanged: no auth enters this
// path, nothing client-controlled reaches the filesystem.
function governedFileResponse(
  c: Context,
  filePath: string,
  start: number,
  end: number,
  status: number,
  headers: Record<string, string>,
  cls: DownloadClass,
): Response {
  const engine = downloadEngine()
  const clientKey = downloadClientKey(c.req.raw.headers)
  const admission = engine.admit(cls, clientKey, c.req.header('x-blasti-dl-session') || '')

  if (!admission.admitted) {
    // Overload guard — clients retry with the hinted delay (desktop updater
    // + Android patch downloader both honor it).
    return new Response(JSON.stringify({ success: false, error: 'download-server-busy', retryAfter: admission.retryAfter ?? 5 }), {
      status: 429,
      headers: {
        'content-type': 'application/json',
        'retry-after': String(admission.retryAfter ?? 5),
        'x-blasti-dl-mode': 'overload',
      },
    })
  }

  const mode = engine.mode()
  const outHeaders: Record<string, string> = { ...headers, 'X-Blasti-Dl-Mode': mode }

  if (admission.engine === 'off') {
    // Emergency kill-switch (BLASTI_DL_ENGINE=0): exact pre-0.7.20 behaviour,
    // zero engine overhead, no session tracking at all.
    return binaryFileResponse(filePath, start, end, status, outHeaders)
  }

  // Chunk sizing: 4 MB in quiet mode (≈39 chunks for a 155 MB installer —
  // JS cost is noise), 1 MB while governed (the share re-evaluates per
  // chunk, so load changes react within ~1 s of real transfer).
  const chunkBytes = mode === 'governed' ? 1024 * 1024 : 4 * 1024 * 1024
  const pacing = admission.pacing ?? (async () => 0)
  const sessionKey = admission.sessionKey
  const streamId = admission.streamId
  let finished = false
  const finish = () => {
    if (finished) return
    finished = true
    try { engine.endStream(sessionKey, streamId) } catch { /* never blocks */ }
  }

  let cursor = start
  // pull-based stream: reads exactly ONE chunk per consumer pull (default
  // HWM=1) — disk never reads ahead of the client's TCP window, memory per
  // stream stays at ~2 chunks regardless of installer size.
  const body = new ReadableStream<Uint8Array>({
    async pull(controller: ReadableStreamDefaultController<Uint8Array>) {
      try {
        if (cursor > end) {
          finish()
          controller.close()
          return
        }
        const want = Math.min(chunkBytes, end - cursor + 1)
        const { bytesRead, buffer } = await readSlice(filePath, cursor, want)
        if (bytesRead <= 0) {
          // Disk file shorter than statSync promised (concurrent replace) —
          // stop cleanly; the client verifier (sha256/size) decides next.
          finish()
          controller.close()
          return
        }
        const chunk = buffer.subarray(0, bytesRead)
        cursor += bytesRead
        // Pacing first (governed mode), then account. In quiet mode pacing
        // resolves immediately — full line speed, zero sleep. The share is
        // re-read on EVERY chunk, so a new download joining mid-transfer
        // throttles the incumbents within one chunk.
        await pacing(bytesRead)
        engine.account(bytesRead)
        controller.enqueue(chunk as unknown as Uint8Array)
      } catch (err) {
        finish()
        try { controller.error(err) } catch { /* already closed */ }
      }
    },
    cancel() {
      finish()
    },
  })

  return new Response(body, { status, headers: outHeaders })
}

/**
 * One positioned read of `want` bytes at `pos`. Reuses one buffer per call
 * (allocUnsafe) — the ReadableStream hands a subarray view downstream, so a
 * fresh buffer per read is unnecessary and would churn the GC on long
 * downloads.
 */
async function readSlice(filePath: string, pos: number, want: number): Promise<{ bytesRead: number; buffer: Buffer }> {
  const fh = await fs.promises.open(filePath, 'r')
  try {
    const buf = Buffer.allocUnsafe(want)
    const { bytesRead } = await fh.read(buf, 0, want, pos)
    return { bytesRead, buffer: buf }
  } finally {
    await fh.close()
  }
}

const app = new Hono()

// ─── 0.7.20 — LAZY DELTA BOOTSTRAP ──────────────────────────────────────────
//
// FIELD COMPLAINT ("clients keep downloading the FULL installer, never a
// delta patch"): the patch graph only builds at activation / CI self-heal /
// boot self-heal. If ANY of those missed a platform (refs missing that day,
// the VPS rebooted mid-generation, an operator activated from the CLI), the
// /check BFS resolves no chain — and EVERY client then falls back to the
// full installer FOREVER, silently, until someone runs the repair script.
//
// FIX: when a client asks /check for a newer version and the chain resolves
// to NOTHING because patches are missing (no-deltas-published /
// no-verifiable-chain), schedule ONE best-effort background regeneration for
// the active target. The NEXT check (a few seconds later — clients poll, and
// the generation typically takes seconds on APK hops) then OFFERS the delta
// chain, and clients get the differential path instead of the 155 MB
// installer.
//
// Guard rails:
//   • throttled to ONE attempt per platform per 10 minutes (diffing costs
//     real CPU on the 2-core VPS — this must never become a check-time job),
//   • in-flight guard (no overlapping generations for the same platform),
//   • never awaited by /check — resolution latency of the update check is
//     untouched, failures are logged and swallowed,
//   • ONLY for delta-capable platforms; 'android-bundle' (Play AAB) can
//     never enter (it is not even a /check platform — Google Play serves it).
const lazyDeltaLastAttempt = new Map<string, number>()
const lazyDeltaInFlight = new Set<string>()
const LAZY_DELTA_THROTTLE_MS = 10 * 60 * 1000
const DELTA_CAPABLE_PLATFORMS = new Set(['windows', 'mac', 'linux', 'electron', 'android', 'android-debug'])

function scheduleLazyDeltaBootstrap(platform: string, targetVersionId: string, reason: string): void {
  try {
    if (String(process.env.BLASTI_DL_LAZY_DELTA || '1').trim() === '0') return
    if (!DELTA_CAPABLE_PLATFORMS.has(platform)) return
    const retryable = reason === 'no-deltas-published' || reason === 'no-verifiable-chain' || reason === 'delta-file-missing-on-disk'
    if (!retryable) return // fingerprint/runtime refusals are decisions, not gaps
    const now = Date.now()
    const last = lazyDeltaLastAttempt.get(platform) || 0
    if (now - last < LAZY_DELTA_THROTTLE_MS) return
    if (lazyDeltaInFlight.has(platform)) return
    lazyDeltaLastAttempt.set(platform, now)
    lazyDeltaInFlight.add(platform)
    void (async () => {
      try {
        const results = await generateDeltasForVersion(targetVersionId, { limit: 5 })
        const generated = Array.isArray(results) ? results.filter((r: { ok?: boolean }) => r?.ok).length : 0
        console.log(
          `[app-versions] lazy-delta: ${platform} bootstrap from /check gap ("${reason}") — ` +
            `${generated} hop patch(es) generated${generated ? ' — next /check will offer the delta chain' : ' (hops refused; full installers remain correct there)'}`,
        )
      } catch (err) {
        console.warn('[app-versions] lazy-delta bootstrap failed (non-fatal):', (err as Error).message)
      } finally {
        lazyDeltaInFlight.delete(platform)
      }
    })()
  } catch { /* bootstrap must never break the check */ }
}
// ─── Deploy-token auth (CI / automation) ────────────────────────────────────
//
// Installers can be uploaded not only by an admin in Public Apps Settings,
// but also by CI (GitHub Actions) using the shared DEPLOY_TOKEN from
// /etc/blasti/blasti.env. Requests with a valid `x-deploy-token` header
// bypass the admin session check; everyone else still needs an admin
// session. If no token is configured the header is simply ignored.

const DEPLOY_TOKEN = () => process.env.BLASTI_DEPLOY_TOKEN || process.env.DEPLOY_TOKEN || ''

async function requireAdminOrDeployToken(c: Context): Promise<void> {
  const expected = DEPLOY_TOKEN()
  const provided = c.req.header('x-deploy-token')
  // P0-3: constant-time compare — the deploy token authenticates CI uploads.
  if (expected && provided && safeEqual(provided, expected)) return
  await requireAdmin(c)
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

// ─── Validation Schemas ─────────────────────────────────────────────────────

const createAppVersionSchema = z.object({
  // 'android-debug' = debug-keystore APK channel (installable on any device
  // without signing secrets) — admin-internal, never served to update checks.
  // 0.6.134 — 'android-bundle' = the Play-Store AAB upload artifact. It is
  // NOT an installable channel: no update check ever serves it (the mobile
  // app queries only android / android-debug) and it is deliberately NOT in
  // APK_PLATFORMS → activating an AAB never generates delta patches (Google
  // Play builds its own deltas from the bundle).
  platform: z.enum(['android', 'android-bundle', 'android-debug', 'ios', 'electron', 'windows', 'mac', 'linux']),
  version: z.string().min(1).max(50).regex(/^\d+\.\d+\.\d+/, 'Version must be semver (e.g. 1.2.3)'),
  versionCode: z.number().int().min(0).default(0),
  releaseNotes: z.string().default(''),
  releaseNotesAr: z.string().optional(),
  releaseNotesFr: z.string().optional(),
  isMandatory: z.boolean().default(false),
  isPublished: z.boolean().default(false),
  isPatch: z.boolean().default(false),
  downloadUrl: z.string().default(''),
  minAppVersion: z.string().optional(),
  // API Compatibility Map (0.6.31): the API protocol level this build speaks
  // + whether the release is server-side only (apps skip it entirely).
  apiLevel: z.number().int().min(0).optional(),
  serverOnly: z.boolean().optional(),
})

const updateAppVersionSchema = z.object({
  version: z.string().min(1).max(50).regex(/^\d+\.\d+\.\d+/).optional(),
  versionCode: z.number().int().min(0).optional(),
  releaseNotes: z.string().optional(),
  releaseNotesAr: z.string().nullable().optional(),
  releaseNotesFr: z.string().nullable().optional(),
  isMandatory: z.boolean().optional(),
  isPublished: z.boolean().optional(),
  isPatch: z.boolean().optional(),
  downloadUrl: z.string().optional(),
  minAppVersion: z.string().nullable().optional(),
  apiLevel: z.number().int().min(0).nullable().optional(),
  serverOnly: z.boolean().optional(),
})

// ─── Upload directory ───────────────────────────────────────────────────────
//
// Round 15 storage audit FIX: app binaries used to be written into
// os.tmpdir()/blasti-app-uploads — a directory the OS may WIPE on reboot,
// silently breaking every previously uploaded binary. Binaries now live in
// the central storage root (lib/storage.ts) under the app-versions bucket.
// Reads fall back to the legacy tmpdir location so binaries uploaded before
// this change keep downloading until re-uploaded.

/** <repo> root — locates .android-env.json and the mobile android project. */
function repoRoot(): string {
  const fromEnv = (process.env.BLASTI_REPO_ROOT || '').trim()
  if (fromEnv) return path.resolve(fromEnv)
  // here = <repo>/apps/api/src/routes → four levels up = <repo> root
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..')
}

// ─── Upload directory (0.6.147 — moved to lib/app-version-layout.ts) ───────
//
// The bucket root, the legacy tmpdir fallback, the storage-key builder, the
// artifact classifier and the recursive bucket walk all live in
// lib/app-version-layout.ts now (ONE source of truth shared with the delta
// generator, the server-side build register, the CLI copy and the layout
// migration). Thin aliases keep the route bodies below unchanged.
const UPLOAD_DIR = APP_BUCKET_DIR

function ensureUploadDir() {
  if (!fs.existsSync(UPLOAD_DIR)) {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true })
  }
}

/**
 * Resolve a stored binary. `storageKey` may be type-nested
 * ("mobile/release/apk/<name>", 0.6.147 layout), group-flat
 * ("desktop/<name>", pre-0.6.147) or flat ("<name>", binaries uploaded
 * before grouping). Legacy tmpdir is checked last so pre-Round-15 binaries
 * keep downloading.
 */
function resolveBinaryPath(storageKey: string): string | null {
  return resolveArtifactPath(storageKey)
}

/**
 * 0.7.21 — SAFE Content-Disposition for the public download routes.
 * `fileName` is stored verbatim from the upload (admin/CI `file.name`), and
 * a raw `filename="${fileName}"` breaks in two real ways:
 *   • non-ASCII names (Arabic uploads!) are not valid header values — Bun
 *     throws when the Response is built and the download route 500s;
 *   • a `"` or `\` inside the name escapes the quoted-string form and can
 *     smuggle extra header parameters (header-injection class).
 * The ASCII fallback strips BOTH (parity with the chat-attachment route,
 * which already sanitized) and `filename*` carries the true UTF-8 name for
 * modern browsers.
 */
function attachmentDisposition(rawName: string | null | undefined): string {
  const raw = String(rawName || '').trim() || 'download.bin'
  const ascii = raw.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_')
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(raw)}`
}

// (0.6.147) The bucket file classifier, the tolerant loose parser and the
// LIVE recursive bucket walk moved verbatim to lib/app-version-layout.ts —
// they are shared with the delta generator, the cleanup planner and the
// layout migration, and the drifted second copy inside activate-file
// (missing 'android-bundle') is gone with them.

// ─── GET /app-versions — List all app versions ──────────────────────────────

app.get('/', async (c) => {
  try {
    await requireAdmin(c)

    const platform = c.req.query('platform')
    const published = c.req.query('published')

    const where: any = {}
    if (platform) where.platform = platform
    if (published === 'true') where.isPublished = true
    if (published === 'false') where.isPublished = false

    const versions = await db.appVersion.findMany({
      where,
      orderBy: [{ platform: 'asc' }, { createdAt: 'desc' }],
    })

    return c.json({ success: true, versions })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── GET /app-versions/latest — Get latest published version for each platform

app.get('/latest', async (c) => {
  try {
    await requireAdmin(c)

    // 0.6.134 — android-bundle (the Play-only AAB) is included for the admin
    // dashboard; the PUBLIC /public/active list deliberately omits it because
    // an AAB is never a sideload download.
    const platforms = ['android', 'android-bundle', 'android-debug', 'ios', 'electron', 'windows', 'mac', 'linux'] as const
    const latest: Record<string, any> = {}

    for (const platform of platforms) {
      const version = await db.appVersion.findFirst({
        where: { platform, isPublished: true },
        orderBy: { createdAt: 'desc' },
      })
      latest[platform] = version
    }

    return c.json({ success: true, latest })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── GET /app-versions/check — PUBLIC update check (Task 47-b) ─────────────
//
// Query params: platform (android|ios|electron|windows|mac|linux), version.
// Compares the provided version against the latest PUBLISHED version for the
// platform (ordered by versionCode desc, then createdAt desc).
//
// IMPORTANT: this must stay PUBLIC (no requireAdmin) and be registered
// BEFORE the GET /:id route below — Hono matches routes in registration
// order and /check would otherwise be captured by the /:id handler.

app.get('/check', async (c) => {
  try {
    const platform = c.req.query('platform')
    const version = c.req.query('version')

    if (!platform || !version) {
      return c.json({ success: false, error: 'platform and version query params are required' }, 400)
    }

    const latestCandidates = await db.appVersion.findMany({
      where: { platform, isPublished: true },
      orderBy: { createdAt: 'desc' },
      take: 50,
    })
    const latestVersion = pickLatestAppVersion(latestCandidates)

    const updateAvailable = !!latestVersion && compareVersions(latestVersion.version, version) > 0

    // ── Delta Updates (0.6.30) — resolve the hop chain for THIS client ──────
    // A device several versions behind receives the shortest verified chain
    // (client version → latest); it applies the hops sequentially and falls
    // back to the full installer on the first verification failure. Clients
    // that predate deltas simply ignore the extra field.
    // 0.6.52 — when no chain resolves, `deltaUnavailableReason` names exactly
    // WHY (no-deltas-published / no-verifiable-chain / …) so clients can log
    // the refusal and "only full installers" becomes diagnosable.
    let delta: Record<string, unknown> | null = null
    let deltaUnavailableReason = ''
    if (updateAvailable && latestVersion) {
      try {
        const { chain, reason } = await computeDeltaChain(platform, version, latestVersion.id)
        if (chain && chain.hops.length >= 1) {
          delta = {
            supported: true,
            kind: chain.hops.length > 1 ? 'chain' : chain.hops[0].kind,
            runtimeKey: chain.runtimeKey,
            nativeFingerprint: chain.nativeFingerprint,
            targetAsarSha256: chain.targetAsarSha256,
            targetApkSha256: chain.targetApkSha256,
            totalSize: chain.hops.reduce((sum, h) => sum + (h.size || 0), 0),
            hops: chain.hops,
          }
        } else {
          deltaUnavailableReason = reason || 'unknown'
          // 0.7.20 — the client asked and the patch graph has nothing for it:
          // kick the best-effort background regeneration (throttled) so the
          // NEXT check offers a delta chain instead of "full installer
          // forever" until a human runs the repair script.
          const targetId = (latestVersion as unknown as { id?: string }).id || ''
          if (targetId) scheduleLazyDeltaBootstrap(platform, targetId, deltaUnavailableReason)
        }
      } catch { /* delta resolution must never break the basic check */ }
    }

    return c.json({
      success: true,
      platform,
      currentVersion: version,
      latestVersion: latestVersion?.version ?? '',
      versionCode: latestVersion?.versionCode ?? 0,
      updateAvailable,
      isMandatory: updateAvailable ? (latestVersion?.isMandatory ?? false) : false,
      downloadUrl: updateAvailable ? (latestVersion?.downloadUrl ?? '') : '',
      releaseNotes: latestVersion?.releaseNotes ?? '',
      releaseNotesAr: latestVersion?.releaseNotesAr ?? '',
      releaseNotesFr: latestVersion?.releaseNotesFr ?? '',
      // App-update delivery (desktop in-app downloader + Android APK install):
      // file metadata so clients can render progress + verify before install.
      fileSize: updateAvailable ? (latestVersion?.fileSize ?? 0) : 0,
      fileHash: updateAvailable ? (latestVersion?.fileHash ?? '') : '',
      fileName: updateAvailable ? (latestVersion?.fileName ?? '') : '',
      isPatch: updateAvailable ? (latestVersion?.isPatch ?? false) : false,
      minAppVersion: updateAvailable ? (latestVersion?.minAppVersion ?? '') : '',
      // 0.6.137 — ADMIN-EDITED UPDATE MESSAGES: per-language templates from
      // Public Apps Settings (absent on older servers → clients keep using
      // releaseNotes). The client update dialog prefers `delta` when a
      // differential chain is offered above.
      updateMessages: await (async () => {
        try {
          const templates = await loadUpdateMessageTemplates()
          if (!templates.app && !templates.delta && !templates.push) return undefined
          const vars: UpdateMessageVars = {
            version: latestVersion?.version ?? '',
            platform,
            date: new Date().toISOString().slice(0, 10),
          }
          const out: Record<string, { en: string; ar: string; fr: string }> = {}
          for (const kind of ['app', 'delta', 'push'] as UpdateMessageKind[]) {
            const tpl = templates[kind]
            if (!tpl) continue
            out[kind] = {
              en: interpolateTemplate(pickLocalized(tpl, 'en'), vars),
              ar: interpolateTemplate(pickLocalized(tpl, 'ar'), vars),
              fr: interpolateTemplate(pickLocalized(tpl, 'fr'), vars),
            }
          }
          return Object.keys(out).length > 0 ? out : undefined
        } catch { return undefined }
      })(),
      // Differential update offer (null/absent on older servers → full install)
      delta,
      // 0.6.52 — WHY the offer above is null (empty string when a chain IS
      // offered or no update is available). Clients log it verbatim.
      deltaUnavailableReason: delta ? '' : deltaUnavailableReason,
      // API COMPATIBILITY MAP (0.6.31) — the same evaluation the dedicated
      // /compat endpoint returns, embedded in the boot-time check so apps get
      // "can I run / what is blocked / is the update required or server-only"
      // in ONE round trip. Absent on older servers → clients ignore it.
      compat: await (async () => {
        try {
          const apiLevelRaw = c.req.query('apiLevel')
          const appApiLevel = apiLevelRaw != null && apiLevelRaw !== '' && !Number.isNaN(Number(apiLevelRaw)) ? Number(apiLevelRaw) : null
          return await evaluateCompatibility(version, appApiLevel, platform)
        } catch { return null }
      })(),
    })
  } catch (error: unknown) {
    return c.json({ success: false, error: 'Update check failed' }, 500)
  }
})

// ─── GET/PUT /app-versions/update-messages — admin-edited update messages ──
//
// THE END OF "Automated build from commit xxx (run #N)" (0.6.137): the
// message users see for EVERY kind of update is now written here, in the
// admin panel, in all three languages, instead of being hardcoded in CI:
//   app   → installer release notes (applied at publish/upload/build time,
//            every client's update dialog renders it unchanged),
//   delta → shown when the update arrives as a differential patch (exposed
//            via /check → updateMessages.delta),
//   push  → default message for a pushed-update campaign (used when the
//            admin sends a push without typing one).
// Placeholders: {version} {commit} {run} {platform} {date}.
// An EMPTY kind = not configured = the previous behaviour (CI notes pass
// through), so configuring is purely additive.

app.get('/update-messages', async (c) => {
  try {
    await requireAdmin(c)
    const templates = await loadUpdateMessageTemplates()
    return c.json({
      success: true,
      templates,
      kinds: UPDATE_MESSAGE_KINDS,
      placeholders: UPDATE_MESSAGE_PLACEHOLDERS,
      // Sample interpolation so the admin sees the final text before saving.
      preview: {
        app: interpolateTemplate(pickLocalized(templates.app, 'en'), {
          version: '0.6.137', commit: 'abc1234', run: '42', platform: 'android', date: new Date().toISOString().slice(0, 10),
        }),
      },
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

app.put('/update-messages', async (c) => {
  try {
    await requireAdmin(c)
    const body = await c.req.json().catch(() => null)
    const templates = sanitizeTemplates(body)
    await saveUpdateMessageTemplates(templates)
    try {
      await auditLog.userAction({
        userId: '',
        action: 'SETTINGS_UPDATE',
        entityType: 'QUEUE_SETTINGS',
        entityId: 'update-messages',
        details: {
          action: 'update-messages-saved',
          kinds: Object.keys(templates),
        },
      })
    } catch { /* audit is best-effort */ }
    return c.json({ success: true, templates })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── GET /app-versions/compat — PUBLIC compatibility evaluation ───────────
//
// THE COMPATIBILITY MAP CHECK (0.6.31): "can this app version run with the
// current server API version, which functions cannot run unless the app is
// updated, when is an update ABSOLUTELY required, and when is the update
// just for the server (apps keep running)?" One public call, no session:
//   GET /api/app-versions/compat?platform=windows&version=0.6.29&apiLevel=1
// The same evaluation is embedded in GET /check (the boot-time call), this
// endpoint exposes the FULL map for UIs, admin tooling and diagnostics.

app.get('/compat', async (c) => {
  try {
    const platform = c.req.query('platform') || 'windows'
    const version = c.req.query('version')
    if (!version) return c.json({ success: false, error: 'version query param is required' }, 400)
    const apiLevelRaw = c.req.query('apiLevel')
    const appApiLevel = apiLevelRaw != null && apiLevelRaw !== '' && !Number.isNaN(Number(apiLevelRaw)) ? Number(apiLevelRaw) : null
    const compat = await evaluateCompatibility(version, appApiLevel, platform)
    return c.json({ success: true, platform, compat })
  } catch (error: unknown) {
    return c.json({ success: false, error: 'Compatibility check failed' }, 500)
  }
})

// ─── GET /app-versions/compat/map — the full map (admin) ────────────────────
// Every gate + a per-platform evaluation matrix for the most recent client
// versions — the admin "Compatibility" tab renders this directly.

app.get('/compat/map', async (c) => {
  try {
    await requireAdmin(c)
    const gates = await db.apiFeatureGate.findMany({ orderBy: { feature: 'asc' } })
    const matrix: Record<string, unknown> = {}
    for (const platform of ['windows', 'android']) {
      const candidates = await db.appVersion.findMany({
        where: { platform, isPublished: true },
        orderBy: { createdAt: 'desc' },
        take: 6,
      })
      const rows = []
      for (const v of candidates) {
        const compat = await evaluateCompatibility(v.version, v.apiLevel ?? null, platform)
        rows.push({
          version: v.version,
          apiLevel: v.apiLevel,
          serverOnly: v.serverOnly,
          compatible: compat.compatible,
          updateRequired: compat.updateRequired,
          serverOnlyUpdate: compat.serverOnlyUpdate,
          blocked: compat.blockedFeatures.map((g) => ({ feature: g.feature, severity: g.severity })),
        })
      }
      matrix[platform] = rows
    }
    return c.json({
      success: true,
      serverApiLevel: CURRENT_SERVER_API_LEVEL,
      minSupportedApiLevel: MIN_SUPPORTED_API_LEVEL,
      gates,
      matrix,
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

const gateSchema = z.object({
  feature: z.string().min(2).max(80).regex(/^[a-z0-9-]+$/),
  minAppVersion: z.string().regex(/^\d+\.\d+\.\d+/),
  severity: z.enum(['critical', 'soft', 'server']).default('soft'),
  apiLevel: z.number().int().min(0).default(0),
  description: z.string().max(500).default(''),
  descriptionAr: z.string().max(500).nullable().optional(),
  descriptionFr: z.string().max(500).nullable().optional(),
  enabled: z.boolean().default(true),
})

app.post('/compat/gates', async (c) => {
  try {
    await requireAdmin(c)
    const parsed = gateSchema.safeParse(await c.req.json())
    if (!parsed.success) return c.json({ success: false, error: 'Invalid gate', details: parsed.error.issues }, 400)
    const gate = await db.apiFeatureGate.upsert({
      where: { feature: parsed.data.feature },
      create: parsed.data,
      update: parsed.data,
    })
    return c.json({ success: true, gate })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

app.delete('/compat/gates/:id', async (c) => {
  try {
    await requireAdmin(c)
    await db.apiFeatureGate.delete({ where: { id: c.req.param('id') } })
    return c.json({ success: true })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── POST /app-versions — Create a new app version ──────────────────────────

app.post('/', async (c) => {
  try {
    await requireAdminOrDeployToken(c)

    const body = await c.req.json()
    const validation = createAppVersionSchema.safeParse(body)
    if (!validation.success) {
      return c.json({ success: false, error: 'Invalid input', details: validation.error.issues }, 400)
    }

    const data = validation.data

    // Check for duplicate platform+version
    const existing = await db.appVersion.findUnique({
      where: { platform_version: { platform: data.platform, version: data.version } },
    })
    if (existing) {
      return c.json({ success: false, error: 'Version already exists for this platform' }, 409)
    }

    const appVersion = await db.appVersion.create({
      data: {
        platform: data.platform,
        version: data.version,
        versionCode: data.versionCode,
        releaseNotes: data.releaseNotes,
        releaseNotesAr: data.releaseNotesAr,
        releaseNotesFr: data.releaseNotesFr,
        isMandatory: data.isMandatory,
        isPublished: data.isPublished,
        isPatch: data.isPatch,
        downloadUrl: data.downloadUrl,
        minAppVersion: data.minAppVersion,
        apiLevel: data.apiLevel,
        serverOnly: data.serverOnly ?? false,
        publishedAt: data.isPublished ? new Date() : null,
      },
    })

    return c.json({ success: true, version: appVersion })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── POST /app-versions/upload — Upload an app binary ──────────────────────

app.post('/upload', async (c) => {
  try {
    await requireAdminOrDeployToken(c)

    ensureUploadDir()

    const formData = await c.req.formData()
    const file = formData.get('file') as File | null
    const platform = formData.get('platform') as string | null
    const version = formData.get('version') as string | null
    // create=1 (form field or query): CI convenience — auto-create the
    // version record when it does not exist yet, so one multipart call
    // both registers the version and attaches the binary.
    const autoCreate =
      formData.get('create') === '1' || formData.get('create') === 'true' || c.req.query('create') === '1'

    if (!file) {
      return c.json({ success: false, error: 'No file provided' }, 400)
    }

    if (!platform || !version) {
      return c.json({ success: false, error: 'Platform and version are required' }, 400)
    }

    if (!['android', 'android-bundle', 'android-debug', 'ios', 'electron', 'windows', 'mac', 'linux'].includes(platform)) {
      return c.json({ success: false, error: 'Invalid platform' }, 400)
    }
    if (!/^\d+\.\d+\.\d+/.test(version)) {
      return c.json({ success: false, error: 'Version must be semver (e.g. 1.2.3)' }, 400)
    }

    // 0.6.147 — CANONICAL TYPE-AWARE LAYOUT: the file name keeps the
    // <platform>-<version>-<ts>-<original> convention the classifier parses,
    // but the FOLDERS now carry group + channel + type:
    //   android       → mobile/release/apk/   android-bundle → mobile/play-store/aab/
    //   android-debug → mobile/debug/apk/     windows/mac/…  → desktop/installer/
    // (lib/app-version-layout.ts is the single source of truth; every writer
    // — upload, release-refs, delta generator, build register, CLI copy and
    // the AAB→APK converter — builds keys through artifactStorageKey().)
    const safeName =
      artifactStorageKey(platform, 'installer', `${platform}-${version}-${Date.now()}-${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`) ??
      `${platform}-${version}-${Date.now()}-${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`
    const filePath = path.join(UPLOAD_DIR, safeName)

    const buffer = Buffer.from(await file.arrayBuffer())
    fs.mkdirSync(path.dirname(filePath), { recursive: true })
    fs.writeFileSync(filePath, buffer)

    // Calculate file hash for integrity
    const hash = crypto.createHash('sha256').update(buffer).digest('hex')

    // 0.6.143 — SIGNATURE GATE for release APK / AAB uploads (same two gates
    // scripts/gradle.js applies after every server-side build): the artifact
    // must be SIGNED and signed with the CONFIGURED key. A wrong-key binary
    // used to register silently — devices could never install it over the
    // previous build (signature mismatch) and the delta chain broke. A
    // rejected upload removes the written file; a skipped check (no JDK /
    // build-tools on the machine) only annotates the response.
    let signatureCheck: SignatureCheckResult | null = null
    if (platform === 'android' || platform === 'android-bundle') {
      signatureCheck = verifyAndroidArtifactSignature(
        platform === 'android' ? 'apk' : 'aab',
        filePath,
        repoRoot(),
      )
      if (!signatureCheck.ok) {
        try { fs.unlinkSync(filePath) } catch { /* already gone */ }
        return c.json({
          success: false,
          error: `Upload rejected — ${signatureCheck.reason}`,
          signatureCheck,
        }, 400)
      }
    }

    // Update the app version record with file info (create it first when
    // requested — used by CI uploads of brand-new versions)
    let appVersion = await db.appVersion.findUnique({
      where: { platform_version: { platform, version } },
    })

    if (!appVersion && autoCreate) {
      const versionCodeRaw = formData.get('versionCode')
      const versionCode = versionCodeRaw ? parseInt(String(versionCodeRaw), 10) || 0 : 0
      const notes = String(formData.get('releaseNotes') ?? '')
      const apiLevelRaw = formData.get('apiLevel')
      const serverOnlyRaw = String(formData.get('serverOnly') ?? '')
      // 0.6.137 — CI now sends --commit/--run-number (sourceCommit/sourceRun
      // form fields). When the admin configured an APP update-message
      // template (Public Apps Settings → Update Messages) it REPLACES the
      // hardcoded "Automated build from commit …" notes; placeholders
      // {version} {commit} {run} {platform} {date} are interpolated.
      const sourceCommit = String(formData.get('sourceCommit') ?? '').trim()
      const sourceRun = String(formData.get('sourceRun') ?? '').trim()
      const notesResult = await applyUpdateMessageNotes({
        kind: 'app',
        provided: { en: notes.slice(0, 2000) },
        vars: { version, commit: sourceCommit, run: sourceRun, platform, date: new Date().toISOString().slice(0, 10) },
      })
      appVersion = await db.appVersion.create({
        data: {
          platform,
          version,
          versionCode,
          releaseNotes: notesResult.en.slice(0, 2000),
          ...(notesResult.ar ? { releaseNotesAr: notesResult.ar.slice(0, 2000) } : {}),
          ...(notesResult.fr ? { releaseNotesFr: notesResult.fr.slice(0, 2000) } : {}),
          isPublished: false, // CI uploads land as drafts — an admin activates them
          // API Compatibility Map (0.6.31) — CI stamps the build's API level;
          // serverOnly=1 marks releases installed apps can skip entirely.
          apiLevel: apiLevelRaw ? parseInt(String(apiLevelRaw), 10) || null : null,
          serverOnly: serverOnlyRaw === '1' || serverOnlyRaw === 'true',
        },
      })
    }

    if (!appVersion) {
      return c.json({ success: false, error: 'App version record not found. Create the version first, then upload the file.' }, 404)
    }

    // 0.6.160 — installer signing LABEL from the gate result (every Android
    // installer row shows its signing status + key in the Installers tab).
    // The upload route REJECTS when the gate fails, so reaching this point
    // means ok=true; the status may still be 'skipped' on a bare machine.
    const signStamp: Record<string, unknown> = {}
    if (signatureCheck) {
      signStamp.signStatus = signatureCheck.status === 'verified' ? 'signed' : 'unverified'
      signStamp.signingKeySha256 = signatureCheck.signerSha256 ?? null
      signStamp.signingTool = signatureCheck.tool ?? null
      signStamp.signedAt = new Date()
    }
    const updated = await db.appVersion.update({
      where: { id: appVersion.id },
      data: {
        fileStorageKey: safeName,
        fileStorageProvider: 'local',
        fileName: file.name,
        fileSize: file.size,
        fileHash: hash,
        downloadUrl: `/api/app-versions/${appVersion.id}/download`,
        ...signStamp,
        // Re-stamping on re-upload keeps the compat map honest (idempotent CI).
        ...(formData.get('apiLevel') ? { apiLevel: parseInt(String(formData.get('apiLevel')), 10) || null } : {}),
        ...(String(formData.get('serverOnly') ?? '') === '1' || String(formData.get('serverOnly') ?? '') === 'true' ? { serverOnly: true } : {}),
      },
    })

    // Performance Round — a CI/admin upload may flip availability once
    // activated; clear the landing-page download cache either way (cheap).
    invalidateResponseCacheTag('app-versions')

    return c.json({
      success: true,
      version: updated,
      fileInfo: {
        name: file.name,
        size: file.size,
        type: file.type,
        hash,
      },
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── POST /app-versions/:id/release-refs — upload delta reference artifacts ──
//
// CI (make-release-refs.mjs / publish-installer.mjs) attaches THIS release's
// diffable references right after uploading the installer:
//   desktop: asar (win-unpacked/resources/app.asar) + outref (tree archive
//            of resources/app.asar.unpacked) + runtimeKey + nativeFingerprint
//   android: nothing extra — the APK itself is the base
// On success the API immediately tries to build the delta patch vs the
// previous published release so the update is differential from day one.

app.post('/:id/release-refs', async (c) => {
  try {
    await requireAdminOrDeployToken(c)
    ensureUploadDir()

    const appVersion = await db.appVersion.findUnique({ where: { id: c.req.param('id') } })
    if (!appVersion) return c.json({ success: false, error: 'Version not found' }, 404)

    const formData = await c.req.formData()
    const runtimeKey = String(formData.get('runtimeKey') ?? '').slice(0, 80)
    const nativeFingerprint = String(formData.get('nativeFingerprint') ?? '').slice(0, 80)
    // 0.6.58 — CI uploads BOTH fingerprint scopes (see make-release-refs.mjs):
    // nativeFingerprint = new scope (patchable copies excluded),
    // legacyNativeFingerprint = the pre-0.6.58 broader hash so hops against
    // older rows keep a consistent comparison basis.
    const legacyNativeFingerprint = String(formData.get('legacyNativeFingerprint') ?? '').slice(0, 80)
    // 0.6.59 — WHICH definition nativeFingerprint uses ('v3' = exe-excluded:
    // electron-builder stamps the app version into the exe on every build, so
    // an exe-inclusive hash can never match across two versions). Storing the
    // spec lets compareNativeFingerprints refuse MIXED-spec hops honestly
    // instead of comparing hashes that were never computed over the same
    // file set (the bug behind "native-bits-changed on every hop").
    const fingerprintSpec = String(formData.get('fingerprintSpec') ?? '').slice(0, 20)

    const data: Record<string, string | number> = {}
    if (runtimeKey) data.runtimeKey = runtimeKey
    if (nativeFingerprint) data.nativeFingerprint = nativeFingerprint
    if (legacyNativeFingerprint) data.legacyNativeFingerprint = legacyNativeFingerprint
    if (fingerprintSpec) data.fingerprintSpec = fingerprintSpec

    for (const field of ['asar', 'outref'] as const) {
      const file = formData.get(field) as File | null
      if (!file) continue
      const buffer = Buffer.from(await file.arrayBuffer())
      // 0.6.147 — refs live in desktop/ref/ (mobile/<variant>/ref/) now.
      const refBase = `${field}-${appVersion.platform}-${appVersion.version}-${Date.now()}-${file.name.replace(/[^a-zA-Z0-9._-]/g, '_')}`
      const safeName = artifactStorageKey(appVersion.platform, 'ref', refBase) ?? `desktop/ref/${refBase}`
      const filePath = path.join(UPLOAD_DIR, safeName)
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, buffer)
      const hash = crypto.createHash('sha256').update(buffer).digest('hex')
      if (field === 'asar') {
        data.asarStorageKey = safeName
        data.asarSha256 = hash
        data.asarSize = buffer.length
      } else {
        data.outrefStorageKey = safeName
        data.outrefSha256 = hash
        data.outrefSize = buffer.length
      }
    }

    if (Object.keys(data).length === 0) {
      return c.json({ success: false, error: 'No reference artifacts provided (asar/outref/runtimeKey/nativeFingerprint)' }, 400)
    }

    const updated = await db.appVersion.update({ where: { id: appVersion.id }, data })

    // Build the patch vs the previous release right away (release-ref uploads
    // only happen once per release — the 7s generation cost is fine here).
    let deltaGeneration: unknown = null
    try {
      const results = await generateDeltasForVersion(appVersion.id)
      deltaGeneration = results
    } catch (err) {
      deltaGeneration = { error: String((err as Error).message || err).slice(0, 200) }
    }

    invalidateResponseCacheTag('app-versions')
    return c.json({ success: true, version: updated, deltaGeneration })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── POST /app-versions/:id/regenerate-deltas — admin rebuild of hop patches ─

app.post('/:id/regenerate-deltas', async (c) => {
  try {
    // 0.6.56 — deploy-token accepted alongside an admin session: rebuilding
    // hop patches is a CI-adjacent repair operation (the token guards the
    // upload of the very artifacts these patches are derived from), and the
    // field incident (no-deltas-published on 0.6.53→0.6.55) needed a
    // token-driven repair script because no admin session exists on the VPS.
    await requireAdminOrDeployToken(c)
    const appVersion = await db.appVersion.findUnique({ where: { id: c.req.param('id') } })
    if (!appVersion) return c.json({ success: false, error: 'Version not found' }, 404)
    // 0.6.58 — ?limit=N caps how many predecessors get hops (1..10). The CI
    // self-heal step passes 3 so the synchronous request stays short on the
    // 2-core VPS; admin repairs and the default use all 10.
    const limitRaw = parseInt(c.req.query('limit') || '', 10)
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : undefined
    // 0.6.59 — ?allowFingerprintRisk=1: consciously override fingerprint
    // refusals (native-bits-changed / fingerprint-scope-mismatch) for hops
    // the operator has verified to be stamp-level-only native diffs. NEVER
    // overrides runtime-key-changed or missing refs. Every overridden hop is
    // marked in the results AND in the APP_VERSION_DELTA_GENERATION audit.
    const riskFlag = String(c.req.query('allowFingerprintRisk') || '').toLowerCase()
    const allowFingerprintRisk = riskFlag === '1' || riskFlag === 'true'
    const results = await generateDeltasForVersion(appVersion.id, { limit, allowFingerprintRisk })
    return c.json({ success: true, results, allowFingerprintRisk })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── GET /app-versions/delta-health — per-hop delta diagnosis (0.6.59) ──────
//
// Answers the operator question "WHY is the VPS still serving full
// installers?" in ONE request, without running any expensive diffing:
//
//   • per delta-capable platform: the latest PUBLISHED target version and
//     whether its own refs are present in the DB AND on disk,
//   • every forward hop to that target: the guard verdicts (refs present,
//     ref FILES on disk, runtimeKey equal, fingerprint comparable) — the
//     exact sequence generateDeltaBetween refuses on,
//   • whether a delta row exists, whether its patch file is on disk, and
//     whether a client on that source version would actually receive a chain
//     (computeDeltaChain — the SAME resolver /check uses),
//   • the last APP_VERSION_DELTA_GENERATION audit outcome per target, so a
//     refusal seen in CI months ago is still visible.
//
// Registered BEFORE GET /:id (Hono matches in registration order).

app.get('/delta-health', async (c) => {
  try {
    await requireAdmin(c)

    const DELTA_PLATFORMS = ['windows', 'mac', 'linux', 'electron', 'android', 'android-debug']
    const requested = c.req.query('platform')
    const platforms = requested && DELTA_PLATFORMS.includes(requested) ? [requested] : DELTA_PLATFORMS

    // Last audit outcome per (entityId = AppVersion id): the 0.6.58
    // observability entry records generated/refused counts + per-hop results.
    const auditRows = await db.auditLog.findMany({
      where: { action: 'APP_VERSION_DELTA_GENERATION' },
      orderBy: { createdAt: 'desc' },
      take: 120,
    })
    const auditByEntity = new Map<string, { at: string; generated: number; refusals: number; results: unknown[] }>()
    for (const row of auditRows) {
      if (!row.entityId || auditByEntity.has(row.entityId)) continue
      try {
        const details = JSON.parse(row.details || '{}') as { generated?: number; refusals?: number; results?: unknown[] }
        auditByEntity.set(row.entityId, {
          at: row.createdAt instanceof Date ? row.createdAt.toISOString() : String(row.createdAt),
          generated: Number(details.generated ?? 0),
          refusals: Number(details.refusals ?? 0),
          results: Array.isArray(details.results) ? details.results : [],
        })
      } catch { /* malformed details — skip */ }
    }

    const rowLike = (v: Record<string, unknown>) => v as unknown as Parameters<typeof diagnoseDeltaHop>[0]
    const out: unknown[] = []

    for (const platform of platforms) {
      const versions = await db.appVersion.findMany({
        where: { platform },
        orderBy: { createdAt: 'desc' },
        take: 12,
      })
      if (versions.length === 0) continue

      // The chain target = latest PUBLISHED version (exactly what /check serves).
      // `as Record<string, any>`: the generated Prisma types are unavailable in
      // every environment this route compiles in (same class as the /check
      // route above) — the fields below are guarded with ?? null anyway.
      const target = pickLatestAppVersion(
        versions.filter((v: { isPublished?: boolean }) => v.isPublished),
      ) as unknown as Record<string, any>
      if (!target) {
        out.push({ platform, target: null, hops: [], lastAudit: null, note: 'no-published-version' })
        continue
      }

      const deltaRows = (await db.appVersionDelta.findMany({ where: { platform } })) as Array<Record<string, any>>
      const rowsByPair = new Map(deltaRows.map((r) => [`${r.fromVersion}->${r.toVersion}`, r] as const))

      const targetRow = rowLike(target as unknown as Record<string, unknown>)
      const hops: unknown[] = []
      for (const prev of versions as Array<Record<string, any>>) {
        if (prev.id === target.id) continue
        if (compareVersionStrings(prev.version, target.version) >= 0) continue
        const prevRow = rowLike(prev as unknown as Record<string, unknown>)
        const diagnosis = diagnoseDeltaHop(prevRow, targetRow)
        const row = (rowsByPair.get(`${prev.version}->${target.version}`) as Record<string, any> | undefined) || null
        let deltaFileOnDisk: boolean | null = null
        let deltaSizeMatchesDisk: boolean | null = null
        if (row?.fileStorageKey) {
          const p = resolveBinaryPath(row.fileStorageKey)
          deltaFileOnDisk = !!p
          if (p) deltaSizeMatchesDisk = fs.statSync(p).size === row.fileSize
        }
        // The client view: would /check actually hand this source a chain?
        let clientChain: { reachable: boolean; hopCount: number; reason: string } = { reachable: false, hopCount: 0, reason: 'unchecked' }
        try {
          const chain = await computeDeltaChain(platform, prev.version, target.id)
          clientChain = { reachable: !!chain.chain, hopCount: chain.chain?.hops.length ?? 0, reason: chain.reason }
        } catch (e) {
          clientChain = { reachable: false, hopCount: 0, reason: `error:${String((e as Error).message).slice(0, 60)}` }
        }
        hops.push({
          from: prev.version,
          fromVersionId: prev.id,
          fromCreatedAt: prev.createdAt,
          guards: {
            verdict: diagnosis.ok ? 'ready' : 'refused',
            reason: diagnosis.reason ?? null,
            // 0.6.59 — fingerprint refusals are consciously overridable by
            // the operator (allowFingerprintRisk=1) once they verify the hop
            // only differs in version-stamp bits. The UI surfaces this so
            // "native-bits-changed" stops looking like a dead end.
            overridable: diagnosis.ok ? false : !!diagnosis.overridable,
            prevSpec: fingerprintSpecOf(prevRow),
            targetSpec: fingerprintSpecOf(targetRow),
            prevRefs: {
              asarKey: prev.asarStorageKey ?? null,
              outrefKey: prev.outrefStorageKey ?? null,
              apkKey: prev.fileStorageKey ?? null,
              runtimeKey: prev.runtimeKey ?? null,
              nativeFingerprint: prev.nativeFingerprint ?? null,
              legacyNativeFingerprint: (prev as unknown as { legacyNativeFingerprint?: string | null }).legacyNativeFingerprint ?? null,
            },
          },
          deltaRow: row
            ? { id: row.id, fileName: row.fileName, fileSize: row.fileSize, fileHash: row.fileHash, createdAt: row.createdAt }
            : null,
          deltaFileOnDisk,
          deltaSizeMatchesDisk,
          clientChain,
        })
      }

      out.push({
        platform,
        target: {
          id: target.id,
          version: target.version,
          isPublished: target.isPublished,
          publishedAt: target.publishedAt,
          runtimeKey: target.runtimeKey ?? null,
          nativeFingerprint: target.nativeFingerprint ?? null,
          legacyNativeFingerprint: (target as unknown as { legacyNativeFingerprint?: string | null }).legacyNativeFingerprint ?? null,
          fingerprintSpec: (target as unknown as { fingerprintSpec?: string | null }).fingerprintSpec ?? null,
          asarKey: target.asarStorageKey ?? null,
          asarOnDisk: target.asarStorageKey ? !!resolveBinaryPath(target.asarStorageKey) : null,
          outrefKey: target.outrefStorageKey ?? null,
          outrefOnDisk: target.outrefStorageKey ? !!resolveBinaryPath(target.outrefStorageKey) : null,
          apkKey: target.fileStorageKey ?? null,
          apkOnDisk: target.fileStorageKey ? !!resolveBinaryPath(target.fileStorageKey) : null,
        },
        hops,
        totalDeltaRows: deltaRows.length,
        lastAudit: auditByEntity.get(target.id) ?? null,
      })
    }

    return c.json({ success: true, server: { apiVersion: API_VERSION, now: new Date().toISOString() }, platforms: out })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── GET /app-versions/delta/:id/download — PUBLIC delta patch download ────
// Same streaming semantics as /:id/download (Range/resume aware) — the desktop
// parallel downloader depends on it.

app.get('/delta/:id/download', async (c) => {
  try {
    const deltaRow = await db.appVersionDelta.findUnique({ where: { id: c.req.param('id') } })
    if (!deltaRow || !deltaRow.fileStorageKey) {
      return c.json({ success: false, error: 'Delta not found' }, 404)
    }
    const filePath = resolveBinaryPath(deltaRow.fileStorageKey)
    if (!filePath) return c.json({ success: false, error: 'Delta file not found' }, 404)
    let fileStat: fs.Stats
    try {
      fileStat = fs.statSync(filePath)
      if (!fileStat.isFile()) throw new Error('not a file')
    } catch {
      return c.json({ success: false, error: 'Delta file missing on disk' }, 404)
    }

    const fileSize = fileStat.size
    const etag = `W/"${fileSize.toString(16)}-${Math.floor(fileStat.mtimeMs).toString(16)}"`
    const baseHeaders: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      // 0.7.21 — sanitized/UTF-8-encoded disposition (see attachmentDisposition)
      'Content-Disposition': attachmentDisposition(deltaRow.fileName),
      'Accept-Ranges': 'bytes',
      ETag: etag,
      'Cache-Control': 'public, max-age=300',
    }

    // Speed round (0.6.65) — parity with the installer route: a conditional
    // re-download of the SAME delta id (client retry after a failed apply,
    // manual re-run) now short-circuits with a 304, and Chromium's cache
    // transparently serves the cached patch bytes at disk speed instead of
    // re-pulling them from the VPS over a high-RTT route.
    const ifNoneMatch = c.req.header('if-none-match')
    if (ifNoneMatch && !c.req.header('range')) {
      const matches = ifNoneMatch.split(',').map((t) => t.trim())
      if (matches.includes(etag) || matches.includes(etag.replace(/^W\//, '')) || ifNoneMatch.trim() === '*') {
        return new Response(null, {
          status: 304,
          headers: { ETag: etag, 'Cache-Control': baseHeaders['Cache-Control']!, 'Accept-Ranges': 'bytes' },
        })
      }
    }

    const rangeHeader = c.req.header('range')
    let start = 0
    let end = fileSize - 1
    let status = 200
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
      if (m && (m[1] !== '' || m[2] !== '')) {
        if (m[1] === '') {
          const suffix = Math.min(parseInt(m[2], 10), fileSize)
          start = Math.max(0, fileSize - suffix)
          end = fileSize - 1
        } else {
          start = parseInt(m[1], 10)
          end = m[2] === '' ? fileSize - 1 : Math.min(parseInt(m[2], 10), fileSize - 1)
        }
        if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
          return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${fileSize}` } })
        }
        status = 206
      }
    }

    const headers: Record<string, string> = { ...baseHeaders, 'Content-Length': String(end - start + 1) }
    if (status === 206) headers['Content-Range'] = `bytes ${start}-${end}/${fileSize}`

    void db.appVersionDelta.update({ where: { id: deltaRow.id }, data: {} }).catch(() => { /* stats optional */ })

    // Speed round (0.6.65) — 512KB read chunks instead of Node's 64KB default:
    // delta patches are fetched in SEVERAL parallel Range streams by the
    // desktop updater; bigger disk-read buffers cut syscalls per byte on the
    // 2-core ARM VPS and fill the client's TCP window with fewer event-loop
    // trips, which is exactly what short-lived patch downloads need.
    // 0.7.20 — DOWNLOAD ENGINE: the hop now streams through the fair-share
    // governor (delta sessions carry weight 1.5 — small, time-critical,
    // never starved behind a 155 MB installer, and never starving one).
    // 0.7.21 — MANDATORY DELTAS WEIGH 2.0: the governor's top weight was
    // reserved for mandatory INSTALLERS only, but a mandatory update delivered
    // as a delta chain deserves the same priority — its download blocks the
    // whole app exactly the same. The patch row stores only its target
    // version, so the flag is resolved with one indexed single-row read and
    // the download NEVER waits on it (best-effort, failure ⇒ weight 1.5).
    const deltaMandatory = await (async () => {
      try {
        const target = await db.appVersion.findUnique({
          where: { id: deltaRow.appVersionId },
          select: { isMandatory: true },
        })
        return !!target?.isMandatory
      } catch {
        return false
      }
    })()
    return governedFileResponse(c, filePath, start, end, status, headers, {
      kind: 'delta',
      platform: String(deltaRow.platform || ''),
      mandatory: deltaMandatory,
      totalBytes: fileSize,
    })
  } catch (error: unknown) {
    return c.json({ success: false, error: 'Delta download failed' }, 500)
  }
})

// ─── GET /app-versions/public/active — PUBLIC active downloads ────────────
//
// Used by the public landing page download section: returns the ACTIVE
// (published) version per platform so visitors can download the installer
// the admin selected in Public Apps Settings. Metadata only, no secrets.
// 'android-debug' is included so the landing page can offer the debug APK
// as a separate mobile download choice (release = 'android'). Admins choose
// which of the two channels is public via the normal Activate flow.
// NOTE: registered before GET /:id (Hono matches in registration order).

app.get('/public/active', async (c) => {
  try {
    const platforms = ['android', 'android-debug', 'ios', 'electron', 'windows', 'mac', 'linux'] as const
    const versions: Array<Record<string, unknown>> = []

    for (const platform of platforms) {
      const candidates = await db.appVersion.findMany({
        where: { platform, isPublished: true },
        orderBy: { createdAt: 'desc' },
        take: 50,
      })
      const v = pickLatestAppVersion(candidates)
      if (!v) continue
      versions.push({
        platform: v.platform,
        version: v.version,
        versionCode: v.versionCode,
        releaseNotes: v.releaseNotes,
        releaseNotesAr: v.releaseNotesAr,
        releaseNotesFr: v.releaseNotesFr,
        isMandatory: v.isMandatory,
        fileName: v.fileName,
        fileSize: v.fileSize,
        downloadCount: v.downloadCount,
        publishedAt: v.publishedAt,
        downloadUrl: v.downloadUrl || `/api/app-versions/${v.id}/download`,
      })
    }

    return c.json({ success: true, versions })
  } catch (error: unknown) {
    return c.json({ success: false, error: 'Failed to load public downloads' }, 500)
  }
})

// ─── GET /app-versions/download-status — PUBLIC engine status (0.7.20) ─────
//
// ONE tiny JSON the landing download section + admin dashboards read to
// tell users how the download engine is currently serving: quiet (the next
// download runs at full line speed) or governed (the budget is being shared
// across N active downloads). Deliberately NO session/client details on the
// public endpoint — counts and mode only, safe to expose. The cache tag is
// invalidated whenever the mode flips (the mode-change watcher below).

app.get('/download-status', async (c) => {
  const engine = downloadEngine()
  const snap = engine.snapshot()
  return c.json(
    {
      success: true,
      mode: snap.engine,
      activeSessions: snap.active.sessions,
      activeStreams: snap.active.streams,
      // The landing hint: true when a NEW download will share the pipe.
      serverPressure: snap.engine === 'governed' && snap.active.sessions >= 1,
      totalMbps: snap.config.totalMbps,
      bytesToday: snap.bytesToday,
    },
    200,
    { 'cache-control': 'public, max-age=5' },
  )
})

// ─── GET /app-versions/download-metrics — ADMIN live engine view ──────────
//
// The operator's answer to "why are downloads slow right now?": every active
// session (client key prefix, kind, platform, stream count, bytes, live
// share), the rolling 24-hour volume buckets and the effective config.
// Contains client IP prefixes — admin session required, never cached.

app.get('/download-metrics', async (c) => {
  try {
    await requireAdmin(c)
    const snap = downloadEngine().snapshot()
    return c.json({
      success: true,
      ...snap,
      sessions: snap.sessions.map((s) => ({ ...s, clientKey: s.clientKey.split('.').slice(0, 3).join('.') + '.*' })),
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── POST /app-versions/:id/activate — Make this THE active version ──────
//
// "Select the active version" from Public Apps Settings: publishes this
// version and unpublishes every other version of the same platform in a
// single transaction, so exactly one installer per platform is public.

app.post('/:id/activate', async (c) => {
  try {
    await requireAdmin(c)

    const existing = await db.appVersion.findUnique({
      where: { id: c.req.param('id') },
    })
    if (!existing) {
      return c.json({ success: false, error: 'Version not found' }, 404)
    }

    const activated = await db.$transaction(async (tx) => {
      await tx.appVersion.updateMany({
        where: { platform: existing.platform, id: { not: existing.id } },
        data: { isPublished: false },
      })
      return tx.appVersion.update({
        where: { id: existing.id },
        data: {
          isPublished: true,
          publishedAt: existing.publishedAt ?? new Date(),
        },
      })
    })

    // Delta Updates (0.6.30): activation is the moment a release becomes the
    // chain target — build/refresh hop patches from every published older
    // release that has reference artifacts (best-effort, never blocks).
    let deltaGeneration: unknown = null
    try {
      deltaGeneration = await generateDeltasForVersion(existing.id)
    } catch (err) {
      deltaGeneration = { error: String((err as Error).message || err).slice(0, 200) }
    }

    // Performance Round — the landing download buttons must switch to the
    // newly activated installer on the very next visit.
    invalidateResponseCacheTag('app-versions')

    return c.json({ success: true, version: activated, deltaGeneration })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── GET /app-versions/:id/download — Download an app binary ────────────
//
// Performance Round — STREAMING rewrite. The old handler read the WHOLE
// installer into memory (fs.readFileSync) before the first byte hit the
// wire: a 155 MB Windows setup spiked RSS by 155 MB per concurrent download
// on the 2-core/12GB ARM VPS (three simultaneous downloads ≈ 0.5 GB). Now:
//   • fs.createReadStream → Web ReadableStream (constant ~64KB chunks),
//   • Content-Length from stat (no buffer), Accept-Ranges: bytes,
//   • single-range 206 support → paused/resumed mobile downloads work,
//   • ETag (size+mtime) + Cache-Control → re-downloads short-circuit 304,
//   • downloadCount increments fire-and-forget (no DB await before byte 1).
app.get('/:id/download', async (c) => {
  try {
    // Public endpoint — no auth required (for app update checks)
    const appVersion = await db.appVersion.findUnique({
      where: { id: c.req.param('id') },
    })

    if (!appVersion || !appVersion.fileStorageKey) {
      return c.json({ success: false, error: 'File not found' }, 404)
    }

    const filePath = resolveBinaryPath(appVersion.fileStorageKey)
    if (!filePath) {
      return c.json({ success: false, error: 'File not found' }, 404)
    }

    let fileStat: fs.Stats
    try {
      fileStat = fs.statSync(filePath)
      if (!fileStat.isFile()) throw new Error('not a file')
    } catch {
      return c.json({ success: false, error: 'File not found on disk' }, 404)
    }

    const fileName = appVersion.fileName || appVersion.fileStorageKey
    const fileSize = fileStat.size
    // Weak ETag from (size, mtimeMs) — re-installs of the same binary reuse
    // the browser/HTTP-cache copy instead of re-pulling 155 MB.
    const etag = `W/"${fileSize.toString(16)}-${Math.floor(fileStat.mtimeMs).toString(16)}"`
    const baseHeaders: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      // 0.7.21 — sanitized/UTF-8-encoded disposition (see attachmentDisposition)
      'Content-Disposition': attachmentDisposition(fileName),
      'Accept-Ranges': 'bytes',
      ETag: etag,
      'Cache-Control': 'public, max-age=300',
    }

    // Conditional request on the full file → 304 (no body, no disk read).
    const ifNoneMatch = c.req.header('if-none-match')
    if (ifNoneMatch && !c.req.header('range')) {
      const matches = ifNoneMatch.split(',').map((t) => t.trim())
      if (matches.includes(etag) || matches.includes(etag.replace(/^W\//, '')) || ifNoneMatch.trim() === '*') {
        return new Response(null, {
          status: 304,
          headers: { ETag: etag, 'Cache-Control': baseHeaders['Cache-Control']!, 'Accept-Ranges': 'bytes' },
        })
      }
    }

    // Range support (single range only — sufficient for resume/players).
    const rangeHeader = c.req.header('range')
    let start = 0
    let end = fileSize - 1
    let status = 200
    if (rangeHeader) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim())
      if (m && (m[1] !== '' || m[2] !== '')) {
        if (m[1] === '') {
          // suffix range: last N bytes
          const suffix = Math.min(parseInt(m[2], 10), fileSize)
          start = Math.max(0, fileSize - suffix)
          end = fileSize - 1
        } else {
          start = parseInt(m[1], 10)
          end = m[2] === '' ? fileSize - 1 : Math.min(parseInt(m[2], 10), fileSize - 1)
        }
        if (Number.isNaN(start) || Number.isNaN(end) || start > end || start >= fileSize) {
          return new Response(null, {
            status: 416,
            headers: { 'Content-Range': `bytes */${fileSize}` },
          })
        }
        status = 206
      }
    }

    const contentLength = end - start + 1
    const headers: Record<string, string> = { ...baseHeaders, 'Content-Length': String(contentLength) }
    if (status === 206) {
      headers['Content-Range'] = `bytes ${start}-${end}/${fileSize}`
    }

    // Fire-and-forget analytics — the download MUST NOT wait on a DB write
    // before its first byte (the old handler awaited this increment).
    void db.appVersion
      .update({ where: { id: appVersion.id }, data: { downloadCount: { increment: 1 } } })
      .catch(() => {
        // counter loss is acceptable; the download is not
      })

    // Speed round (0.6.65) — same 512KB read-chunk bump as the delta route.
    // Speed round 2 (0.6.78) — zero-copy Bun file slice (see helper).
    // 0.7.20 — DOWNLOAD ENGINE: the installer streams through the fair-share
    // governor; when the server is quiet the client still eats the whole
    // line (unchanged), when many users download at once the budget is split
    // across ACTIVE sessions (mandatory updates weighted first).
    return governedFileResponse(c, filePath, start, end, status, headers, {
      kind: 'installer',
      platform: String(appVersion.platform || ''),
      mandatory: !!appVersion.isMandatory,
      totalBytes: fileSize,
    })
  } catch (error: unknown) {
    return c.json({ success: false, error: 'Download failed' }, 500)
  }
})

// ─── GET /app-versions/storage-files — LIVE installer file inventory (admin) ──
//
// Task: version tracker for rebuilt installers. GitHub Actions re-pushes an
// installer with the SAME original filename after every rebuild — each push
// lands as a NEW file on disk (the upload endpoint embeds Date.now() in the
// storage key), while the AppVersion table keeps only the LATEST file per
// platform+version. Reading the DB alone therefore HIDES every earlier build.
//
// This endpoint reads the ACTUAL files from the app-versions bucket LIVE on
// every call (a readdir+stat of one folder is ms-cheap; intentionally NO
// server cache — the user asked for live disk truth) and enriches each entry
// with the AppVersion record that currently references it (if any):
//
//   • name / storageKey / group (desktop|mobile|flat) / size / mtimeMs —
//     mtime is the PUSH TIME (CI writes the file at push time),
//   • kind ('installer' | 'ref' | 'delta' | 'unknown') + platform + version
//     from the shared naming parser — delta patches and asar/outref release
//     references therefore group under their REAL platform instead of
//     landing in "unknown" (extension fallback covers manually copied
//     binaries; 'android-debug' checked before 'android'),
//   • version: { id, platform, version, isPublished, fileName } of the
//     AppVersion row whose fileStorageKey points at this exact file.
//
// The UI groups by platform and lists EVERY occurrence sorted by push time
// desc, so two rebuilds of the same filename appear as two distinct entries.

app.get('/storage-files', async (c) => {
  try {
    await requireAdmin(c)
    ensureUploadDir()

    const diskFiles = await walkArtifactBucket()

    // Enrich in ONE query: which AppVersion rows reference these exact keys?
    // fileSize is included so the UI can verify the ACTIVE identity by EXACT
    // byte size (same-name/same-size rebuilds with a different push time must
    // never display as active — user requirement).
    const keys = diskFiles.map((f) => f.storageKey)
    const rows = keys.length
      ? await db.appVersion.findMany({
          where: { fileStorageKey: { in: keys } },
          select: {
            id: true, platform: true, version: true, isPublished: true,
            fileName: true, fileStorageKey: true, fileSize: true,
            // 0.6.160 — signing provenance for the per-installer label
            signStatus: true, signingKeyAlias: true, signingKeySha256: true,
            signingKeySource: true, signingTool: true, signedAt: true,
          },
        })
      : []
    const byKey = new Map(rows.map((r) => [r.fileStorageKey as string, r]))

    // Extension/pattern fallback — classifies binaries that do not follow any
    // naming convention (e.g. files copied onto disk manually).
    const classifyByExtension = (name: string): string | null => {
      const lower = name.toLowerCase()
      if (lower.endsWith('.apk')) {
        return lower.includes('debug') ? 'android-debug' : 'android'
      }
      if (lower.endsWith('.ipa')) return 'ios'
      if (lower.endsWith('.exe') || lower.endsWith('.msi')) return 'windows'
      if (lower.endsWith('.dmg') || lower.endsWith('.pkg')) return 'mac'
      if (lower.endsWith('.appimage') || lower.endsWith('.deb') || lower.endsWith('.rpm') || lower.endsWith('.snap')) return 'linux'
      if (lower.endsWith('.app.zip')) return 'mac'
      return null
    }

    const files = diskFiles
      .map((f) => {
        const row = byKey.get(f.storageKey) ?? null
        const cls = classifyBucketFile(f.name)
        const extPlatform = classifyByExtension(f.name)
        // Platform classification precedence: upload-name convention →
        // linked AppVersion row → file-extension/pattern fallback.
        const platform = cls?.platform ?? row?.platform ?? extPlatform ?? null
        const kind: 'installer' | 'ref' | 'delta' | 'unknown' =
          cls?.kind ?? (row || extPlatform ? 'installer' : 'unknown')
        return {
          ...f,
          kind,
          // 0.6.157 — 'google-play' marks the CI universal APK built from the
          // Play AAB (payment-test sideload build) so both admin UIs badge it.
          ...(cls?.variant ? { variant: cls.variant } : {}),
          ...(cls?.kind === 'delta' && cls.versionTo ? { versionTo: cls.versionTo } : {}),
          parsed: cls
            ? { platform: cls.platform, version: cls.version }
            : platform
              ? { platform, version: row?.version ?? '' }
              : null,
          platform,
          version: row
            ? {
                id: row.id, platform: row.platform, version: row.version,
                isPublished: row.isPublished, fileName: row.fileName, fileSize: row.fileSize,
                signStatus: row.signStatus, signingKeyAlias: row.signingKeyAlias,
                signingKeySha256: row.signingKeySha256, signingKeySource: row.signingKeySource,
                signingTool: row.signingTool, signedAt: row.signedAt,
              }
            : null,
        }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)

    return c.json({ success: true, files, uploadDir: UPLOAD_DIR })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── GET /app-versions/storage-versions — disk-truth version inventory ─────
//
// The Versions tab + the Cleanup dialog used to offer ONLY the AppVersion DB
// rows. When rows are deleted (full reset, manual deletes) their INSTALLERS,
// DELTA PATCHES and RELEASE REFS stay on disk with no row pointing at them —
// the admin then sees 163 files but a version picker offering a single row.
//
// This endpoint aggregates the ACTUAL bucket contents per (platform, version)
// using the shared naming parser, then merges the DB rows + delta rows on
// top. Every version string the cleanup can possibly touch appears here —
// including versions that exist ONLY as files ("orphan", hasDbRow=false).

app.get('/storage-versions', async (c) => {
  try {
    await requireAdmin(c)
    ensureUploadDir()

    const bucketFiles = await walkArtifactBucket()

    interface Agg {
      platform: string
      version: string
      installers: { count: number; bytes: number }
      deltas: { count: number; bytes: number }
      refs: { count: number; bytes: number }
      /** Delta DB rows touching this version (their patch file may be gone). */
      dbDeltaRows: number
      totalFiles: number
      totalBytes: number
      latestMtimeMs: number
    }
    const agg = new Map<string, Agg>()
    const touch = (platform: string, version: string): Agg => {
      const key = `${platform}|${version}`
      let a = agg.get(key)
      if (!a) {
        a = {
          platform,
          version,
          installers: { count: 0, bytes: 0 },
          deltas: { count: 0, bytes: 0 },
          refs: { count: 0, bytes: 0 },
          dbDeltaRows: 0,
          totalFiles: 0,
          totalBytes: 0,
          latestMtimeMs: 0,
        }
        agg.set(key, a)
      }
      return a
    }

    for (const f of bucketFiles) {
      const cls = classifyBucketFile(f.name)
      if (!cls) continue
      // A delta patch touches TWO versions — list it under BOTH endpoints so
      // either side is selectable in the cleanup picker. (The UI never sums
      // entries, so the double attribution cannot produce a wrong total.)
      const ends = cls.kind === 'delta' && cls.versionTo ? [cls.version, cls.versionTo] : [cls.version]
      for (const v of ends) {
        const a = touch(cls.platform, v)
        const bucketKind = cls.kind === 'delta' ? a.deltas : cls.kind === 'ref' ? a.refs : a.installers
        bucketKind.count += 1
        bucketKind.bytes += f.size
        a.totalFiles += 1
        a.totalBytes += f.size
        a.latestMtimeMs = Math.max(a.latestMtimeMs, f.mtimeMs)
      }
    }

    // DB merge — version rows (hasDbRow/active flag) + delta rows (versions
    // that currently exist only as patch endpoints).
    const [dbRows, dbDeltas] = await Promise.all([
      db.appVersion.findMany({
        select: { id: true, platform: true, version: true, isPublished: true, fileName: true },
      }),
      db.appVersionDelta.findMany({ select: { platform: true, fromVersion: true, toVersion: true } }),
    ])
    const rowByKey = new Map(dbRows.map((r) => [`${r.platform}|${r.version}`, r]))
    for (const d of dbDeltas) {
      touch(d.platform, d.fromVersion).dbDeltaRows += 1
      if (d.toVersion !== d.fromVersion) touch(d.platform, d.toVersion).dbDeltaRows += 1
    }

    const versions = Array.from(agg.values())
      .map((a) => {
        const row = rowByKey.get(`${a.platform}|${a.version}`) ?? null
        return {
          platform: a.platform,
          version: a.version,
          installers: a.installers,
          deltas: a.deltas,
          refs: a.refs,
          dbDeltaRows: a.dbDeltaRows,
          totalFiles: a.totalFiles,
          totalBytes: a.totalBytes,
          latestMtimeMs: a.latestMtimeMs,
          hasDbRow: !!row,
          isPublished: row?.isPublished ?? false,
          dbId: row?.id ?? null,
          dbFileName: row?.fileName ?? null,
        }
      })
      .sort((x, y) => x.platform.localeCompare(y.platform) || compareVersionStrings(y.version, x.version))

    return c.json({
      success: true,
      versions,
      totals: {
        versions: versions.length,
        orphanVersions: versions.filter((v) => !v.hasDbRow).length,
        files: bucketFiles.length,
        bytes: bucketFiles.reduce((n, f) => n + f.size, 0),
      },
      uploadDir: UPLOAD_DIR,
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── POST /app-versions/activate-file — activate the EXACT file on disk ─────
//
// Body: { storagePath: "mobile/release/apk/<file>" | "desktop/installer/<file>"
//         (0.6.147 canonical layout) | "<group>/<file>" (pre-0.6.147)
//         | "<flat file>" (legacy root) }
//
// The version tracker lists every rebuild occurrence; this endpoint makes ONE
// specific disk file (referenced by its FULL storage path — name + push
// timestamp, never just the original filename) THE active version of its
// platform: it repoints the platform+version's AppVersion record at that
// exact file and runs the same publish/unpublish-siblings transaction as
// POST /:id/activate. Unknown platform+version combos are created on the
// fly (draft), mirroring the CI auto-create path.

app.post('/activate-file', async (c) => {
  try {
    await requireAdmin(c)

    const body = await c.req.json().catch(() => ({}))
    const storagePath = typeof body?.storagePath === 'string' ? body.storagePath.trim() : ''
    if (!storagePath) return c.json({ success: false, error: 'storagePath is required' }, 400)

    // Traversal-safe resolution INSIDE the app-versions bucket only.
    const root = path.resolve(UPLOAD_DIR)
    const resolved = path.resolve(root, storagePath.replace(/\\/g, '/'))
    if (!resolved.startsWith(root + path.sep)) {
      return c.json({ success: false, error: 'Invalid storage path' }, 400)
    }
    const rel = path.relative(root, resolved).split(path.sep).join('/')
    // 0.6.147 — the canonical layout is deeper (mobile/release/apk/<name>,
    // desktop/installer/<name>) so the old 2-segment cap would reject every
    // artifact written after the storage reorganization. 5 segments cover the
    // deepest canonical path with headroom.
    if (rel.split('/').length > 5 || rel.split('/').some((s) => s === '.' || s === '..')) {
      return c.json({ success: false, error: 'Invalid storage path' }, 400)
    }

    let fileStat: fs.Stats
    try {
      fileStat = await fs.promises.stat(resolved)
      if (!fileStat.isFile()) throw new Error('not a file')
    } catch {
      return c.json({ success: false, error: 'File not found on disk' }, 404)
    }

    // Identify platform + version: parse the upload naming convention first,
    // then fall back to whichever AppVersion row already points at this file.
    // 0.6.147 — uses the SHARED PLATFORMS_DESC (the local copy here had drifted
    // and omitted 'android-bundle', so an AAB could never be activated by name
    // parse) and strips ALL folder segments (mobile/release/apk/<name> → <name>).
    const base = rel.includes('/') ? rel.slice(rel.lastIndexOf('/') + 1) : rel
    let platform: string | null = null
    let version: string | null = null
    for (const p of PLATFORMS_DESC) {
      if (!base.startsWith(`${p}-`)) continue
      const m = new RegExp(`^${p}-(\\d+\\.\\d+\\.\\d+)-\\d+-.+$`).exec(base)
      if (m) { platform = p; version = m[1] }
      break
    }
    if (!platform || !version) {
      const linked = await db.appVersion.findFirst({ where: { fileStorageKey: rel } })
      if (linked) { platform = linked.platform; version = linked.version }
    }
    if (!platform || !version) {
      return c.json({ success: false, error: 'Cannot determine platform/version from this file name — create the version record first' }, 400)
    }

    // Find-or-create the version record for this platform+version.
    let record = await db.appVersion.findUnique({
      where: { platform_version: { platform, version } },
    })
    if (!record) {
      record = await db.appVersion.create({
        data: { platform, version, versionCode: 0, releaseNotes: '', isPublished: false },
      })
    }

    // Integrity hash — streamed so a 155 MB installer never buffers in RAM.
    const hash = await new Promise<string>((resolve) => {
      const h = crypto.createHash('sha256')
      const stream = fs.createReadStream(resolved)
      stream.on('data', (chunk) => h.update(chunk))
      stream.on('error', () => resolve(''))
      stream.on('end', () => resolve(h.digest('hex')))
    })

    // Recover the ORIGINAL installer filename from the storage key convention
    // `<platform>-<version>-<ts>-<original>` — the tail after the timestamp.
    const prefix = `${platform}-${version}-`
    const originalName = base.startsWith(prefix)
      ? base.slice(prefix.length).replace(/^\d+-/, '')
      : base
    await db.appVersion.update({
      where: { id: record.id },
      data: {
        fileStorageKey: rel,
        fileStorageProvider: 'local',
        fileName: originalName,
        fileSize: fileStat.size,
        ...(hash ? { fileHash: hash } : {}),
        downloadUrl: `/api/app-versions/${record.id}/download`,
      },
    })

    // Same publish semantics as POST /:id/activate — exactly one public
    // installer per platform.
    const activated = await db.$transaction(async (tx) => {
      await tx.appVersion.updateMany({
        where: { platform, id: { not: record!.id } },
        data: { isPublished: false },
      })
      return tx.appVersion.update({
        where: { id: record.id },
        data: {
          isPublished: true,
          publishedAt: record.publishedAt ?? new Date(),
        },
      })
    })

    invalidateResponseCacheTag('app-versions')

    return c.json({ success: true, activatedFile: rel, version: activated })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── GET /app-versions/:id — Get a single app version ───────────────────────

app.get('/:id', async (c) => {
  try {
    await requireAdmin(c)

    const appVersion = await db.appVersion.findUnique({
      where: { id: c.req.param('id') },
    })

    if (!appVersion) {
      return c.json({ success: false, error: 'Version not found' }, 404)
    }

    return c.json({ success: true, version: appVersion })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── PATCH /app-versions/:id — Update an app version ────────────────────────

app.patch('/:id', async (c) => {
  try {
    await requireAdmin(c)

    const body = await c.req.json()
    const validation = updateAppVersionSchema.safeParse(body)
    if (!validation.success) {
      return c.json({ success: false, error: 'Invalid input', details: validation.error.issues }, 400)
    }

    const data = validation.data

    const existing = await db.appVersion.findUnique({
      where: { id: c.req.param('id') },
    })
    if (!existing) {
      return c.json({ success: false, error: 'Version not found' }, 404)
    }

    // If publishing for the first time, set publishedAt
    const publishData: any = {}
    if (data.isPublished === true && !existing.isPublished && !existing.publishedAt) {
      publishData.publishedAt = new Date()
    }

    const appVersion = await db.appVersion.update({
      where: { id: c.req.param('id') },
      data: { ...data, ...publishData },
    })

    // Performance Round — publish/unpublish edits hit the public downloads.
    invalidateResponseCacheTag('app-versions')

    return c.json({ success: true, version: appVersion })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── DELETE /app-versions/:id — Delete an app version ───────────────────────

app.delete('/:id', async (c) => {
  try {
    await requireAdmin(c)

    const existing = await db.appVersion.findUnique({
      where: { id: c.req.param('id') },
    })
    if (!existing) {
      return c.json({ success: false, error: 'Version not found' }, 404)
    }

    // Clean up file if it exists
    if (existing.fileStorageKey) {
      const filePath = resolveBinaryPath(existing.fileStorageKey)
      if (filePath && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath)
      }
    }

    await db.appVersion.delete({ where: { id: c.req.param('id') } })

    // Performance Round — a deleted version must vanish from the public
    // download list immediately.
    invalidateResponseCacheTag('app-versions')

    return c.json({ success: true })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Storage cleanup (Public Apps Manager — Versions tab) ───────────────────
//
// Backs the "Cleanup" button: pick one version of one platform, choose how
// much release history to remove, and delete ALL installers + ALL delta
// update patches + ALL related files of everything in scope. Scopes:
//
//   this           → ONLY the selected version
//   with-previous  → the selected version + EVERY older version (semver) of
//                    the same platform — its full release history
//
// For every version in scope this removes EVERYTHING related:
//   • the AppVersion row (UpdatePush rows cascade with it),
//   • ALL its installer files — the current binary (fileStorageKey, legacy
//     tmpdir fallback) AND unreferenced older builds still sitting in the
//     bucket (same-name CI rebuilds — AppVersion keeps only the newest file
//     per platform+version, everything else was invisible to the DB),
//   • the desktop release references (asar / outref),
//   • EVERY AppVersionDelta row + patch file touching an in-scope version
//     string (fromVersion OR toVersion) — with the endpoint rows gone those
//     patches are unreachable dead weight.
//
// Preview and execution share ONE planner, so the summary the UI shows is
// always exactly what the execute call deletes.

const cleanupBodySchema = z.object({
  platform: z.enum(['android', 'android-bundle', 'android-debug', 'ios', 'electron', 'windows', 'mac', 'linux']),
  version: z.string().regex(/^\d+\.\d+\.\d+/, 'Version must be semver (e.g. 1.2.3)'),
  scope: z.enum(['this', 'with-previous']),
})

interface CleanupPlan {
  targets: Array<{
    id: string
    platform: string
    version: string
    isPublished: boolean
    fileName: string | null
    createdAt: Date
  }>
  /** Every version string in scope (DB rows ∪ disk files ∪ delta endpoints). */
  scopeVersions: string[]
  installers: Array<{ storageKey: string; size: number }>
  refs: Array<{ storageKey: string; size: number }>
  deltas: Array<{ id: string; fromVersion: string; toVersion: string; storageKey: string; size: number }>
  orphans: Array<{ storageKey: string; size: number; version: string }>
  /** Per-version breakdown for the preview table (files ∪ bytes, both delta ends). */
  perVersion: Array<{
    version: string
    files: number
    bytes: number
    installers: number
    refs: number
    deltas: number
    orphans: number
    hasDbRow: boolean
    isPublished: boolean
  }>
}

/** DB size when known, else a stat of the resolved file (0 when missing). */
function cleanupArtifactSize(storageKey: string, dbSize: number | null): number {
  if (typeof dbSize === 'number' && dbSize > 0) return dbSize
  const p = resolveBinaryPath(storageKey)
  if (!p) return 0
  try {
    return fs.statSync(p).size
  } catch {
    return 0
  }
}

async function buildCleanupPlan(
  platform: string,
  version: string,
  scope: 'this' | 'with-previous',
): Promise<CleanupPlan> {
  // Scope 'this' operates on the version STRING — a version whose rows were
  // already deleted (full reset, manual deletes) but whose installers and
  // delta patches still sit on disk MUST stay cleanable, so a missing
  // AppVersion row is no longer an error (it used to 404 here).
  const rows = await db.appVersion.findMany({ where: { platform } })

  // 'with-previous' ranks every KNOWN version of the platform — DB rows AND
  // disk-only files AND delta-row endpoints — so old releases like 0.6.30
  // whose rows are long gone are still swept when cleaning up from 0.6.43.
  const known = new Set<string>([version, ...rows.map((r) => r.version)])
  if (scope === 'with-previous') {
    const bucketFiles = await walkArtifactBucket()
    for (const f of bucketFiles) {
      const cls = classifyBucketFile(f.name)
      if (!cls || cls.platform !== platform) continue
      known.add(cls.version)
      if (cls.versionTo) known.add(cls.versionTo)
    }
    const deltaRows = await db.appVersionDelta.findMany({
      where: { platform },
      select: { fromVersion: true, toVersion: true },
    })
    for (const d of deltaRows) {
      known.add(d.fromVersion)
      known.add(d.toVersion)
    }
  }

  const targets = rows.filter((r) => {
    if (scope === 'this') return r.version === version
    return r.version === version || compareVersionStrings(r.version, version) < 0
  })

  const scopeStrings =
    scope === 'this'
      ? [version]
      : [...known].filter((v) => v === version || compareVersionStrings(v, version) < 0)

  const deltas = scopeStrings.length
    ? await db.appVersionDelta.findMany({
        where: {
          platform,
          OR: [{ fromVersion: { in: scopeStrings } }, { toVersion: { in: scopeStrings } }],
        },
      })
    : []

  const installers: CleanupPlan['installers'] = []
  const refs: CleanupPlan['refs'] = []
  for (const r of targets) {
    if (r.fileStorageKey) {
      installers.push({ storageKey: r.fileStorageKey, size: cleanupArtifactSize(r.fileStorageKey, r.fileSize) })
    }
    if (r.asarStorageKey) {
      refs.push({ storageKey: r.asarStorageKey, size: cleanupArtifactSize(r.asarStorageKey, r.asarSize) })
    }
    if (r.outrefStorageKey) {
      refs.push({ storageKey: r.outrefStorageKey, size: cleanupArtifactSize(r.outrefStorageKey, r.outrefSize) })
    }
  }

  // Unreferenced files: scan the WHOLE bucket (group folders + legacy flat
  // root) through the shared naming parser — installer, asar/outref refs and
  // delta patches all classify here, so old releases with no DB row are
  // swept too — INCLUDING raw pre-convention artifacts the tolerant parser
  // recognizes (BLASTI-Setup-0.6.30.exe, BLASTI-v0.6.30-debug.apk, .blockmap).
  // Every match is pinned to the CLEANUP platform — 'windows-9.9.0-…' in
  // desktop/ shares its version string with an android scope but must never
  // be classified as an android orphan; the classifier also flags debug APKs
  // as 'android-debug', so an 'android' cleanup can never swallow them.
  const orphans: CleanupPlan['orphans'] = []
  if (scopeStrings.length > 0) {
    const referenced = new Set([
      ...installers.map((f) => f.storageKey),
      ...refs.map((f) => f.storageKey),
      ...deltas.map((d) => d.fileStorageKey),
    ])
    const scopeSet = new Set(scopeStrings)
    const bucketFiles = await walkArtifactBucket()
    for (const f of bucketFiles) {
      if (referenced.has(f.storageKey)) continue
      const cls = classifyBucketFile(f.name)
      if (!cls || cls.platform !== platform) continue
      let matchedVersion: string | null = cls.version
      if (cls.kind === 'delta') {
        matchedVersion = scopeSet.has(cls.version) ? cls.version : (cls.versionTo ?? null)
      }
      if (matchedVersion && scopeSet.has(matchedVersion)) {
        orphans.push({ storageKey: f.storageKey, size: f.size, version: matchedVersion })
      }
    }
  }

  // Per-version breakdown for the preview table — DB-referenced artifacts
  // attribute to their row's version, delta patches to BOTH endpoints (same
  // convention as /storage-versions), orphans to the version string their
  // name matched. Rows never sum in the UI, so double-attribution is safe.
  const perVersionMap = new Map<string, CleanupPlan['perVersion'][number]>()
  const touchV = (v: string) => {
    let row = perVersionMap.get(v)
    if (!row) {
      row = {
        version: v,
        files: 0,
        bytes: 0,
        installers: 0,
        refs: 0,
        deltas: 0,
        orphans: 0,
        hasDbRow: targets.some((t) => t.version === v),
        isPublished: targets.find((t) => t.version === v)?.isPublished ?? false,
      }
      perVersionMap.set(v, row)
    }
    return row
  }
  for (const r of targets) {
    const add = (size: number, kind: 'installers' | 'refs') => {
      const row = touchV(r.version)
      row.files += 1
      row.bytes += size
      row[kind] += 1
    }
    if (r.fileStorageKey) add(cleanupArtifactSize(r.fileStorageKey, r.fileSize), 'installers')
    if (r.asarStorageKey) add(cleanupArtifactSize(r.asarStorageKey, r.asarSize), 'refs')
    if (r.outrefStorageKey) add(cleanupArtifactSize(r.outrefStorageKey, r.outrefSize), 'refs')
  }
  for (const d of deltas) {
    const size = cleanupArtifactSize(d.fileStorageKey, d.fileSize)
    touchV(d.fromVersion).deltas += 1
    const fromRow = touchV(d.fromVersion)
    fromRow.files += 1
    fromRow.bytes += size
    if (d.toVersion !== d.fromVersion) {
      touchV(d.toVersion).deltas += 1
      const toRow = touchV(d.toVersion)
      toRow.files += 1
      toRow.bytes += size
    }
  }
  for (const o of orphans) {
    const row = touchV(o.version)
    row.files += 1
    row.bytes += o.size
    row.orphans += 1
  }

  return {
    targets: targets.map((t) => ({
      id: t.id,
      platform: t.platform,
      version: t.version,
      isPublished: t.isPublished,
      fileName: t.fileName,
      createdAt: t.createdAt,
    })),
    scopeVersions: [...scopeStrings].sort((a, b) => compareVersionStrings(b, a)),
    installers,
    refs,
    deltas: deltas.map((d) => ({
      id: d.id,
      fromVersion: d.fromVersion,
      toVersion: d.toVersion,
      storageKey: d.fileStorageKey,
      size: d.fileSize,
    })),
    orphans,
    perVersion: [...perVersionMap.values()].sort((a, b) => compareVersionStrings(b.version, a.version)),
  }
}

function sumSizes(list: Array<{ size: number }>): number {
  return list.reduce((n, x) => n + x.size, 0)
}

app.post('/cleanup-preview', async (c) => {
  try {
    await requireAdmin(c)
    const body = await c.req.json().catch(() => null)
    const parsed = cleanupBodySchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ success: false, error: 'platform + version (semver) + scope are required' }, 400)
    }
    const plan = await buildCleanupPlan(parsed.data.platform, parsed.data.version, parsed.data.scope)

    const installerBytes = sumSizes(plan.installers)
    const refBytes = sumSizes(plan.refs)
    const deltaBytes = sumSizes(plan.deltas)
    const orphanBytes = sumSizes(plan.orphans)
    return c.json({
      success: true,
      plan: {
        versions: plan.targets.map((t) => ({
          id: t.id,
          platform: t.platform,
          version: t.version,
          isPublished: t.isPublished,
          fileName: t.fileName,
          createdAt: t.createdAt,
        })),
        scopeVersions: plan.scopeVersions,
        installers: { count: plan.installers.length, bytes: installerBytes },
        refArtifacts: { count: plan.refs.length, bytes: refBytes },
        deltas: {
          count: plan.deltas.length,
          bytes: deltaBytes,
          pairs: plan.deltas.map((d) => `${d.fromVersion} → ${d.toVersion}`),
        },
        orphanedBuilds: { count: plan.orphans.length, bytes: orphanBytes },
        perVersion: plan.perVersion,
        totalFiles: plan.installers.length + plan.refs.length + plan.deltas.length + plan.orphans.length,
        totalBytes: installerBytes + refBytes + deltaBytes + orphanBytes,
      },
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

app.post('/cleanup', async (c) => {
  try {
    const caller = await requireAdmin(c)
    const body = await c.req.json().catch(() => null)

    // Same typed-confirmation contract as the System Reset card.
    if (body?.confirm !== 'CLEANUP') {
      return c.json(
        { success: false, error: 'Confirmation failed: the confirm field must be exactly "CLEANUP"' },
        400,
      )
    }
    const parsed = cleanupBodySchema.safeParse(body)
    if (!parsed.success) {
      return c.json({ success: false, error: 'platform + version (semver) + scope are required' }, 400)
    }
    const { platform, version, scope } = parsed.data
    const plan = await buildCleanupPlan(platform, version, scope)
    if (plan.targets.length === 0 && plan.deltas.length === 0 && plan.orphans.length === 0) {
      return c.json({ success: false, error: 'Nothing in scope to clean up' }, 400)
    }

    // 1) Files first — an unlink failure leaves the DB rows intact so the
    //    admin can simply retry, instead of rows pointing at missing files.
    let deletedFiles = 0
    for (const f of [...plan.installers, ...plan.refs]) {
      const p = resolveBinaryPath(f.storageKey)
      if (p) {
        try {
          fs.unlinkSync(p)
          deletedFiles++
        } catch {
          /* raced delete — keep going */
        }
      }
    }
    for (const d of plan.deltas) {
      const p = resolveBinaryPath(d.storageKey)
      if (p) {
        try {
          fs.unlinkSync(p)
          deletedFiles++
        } catch {
          /* raced delete — keep going */
        }
      }
    }
    for (const o of plan.orphans) {
      const p = path.resolve(UPLOAD_DIR, o.storageKey)
      if (p.startsWith(path.resolve(UPLOAD_DIR) + path.sep)) {
        try {
          fs.unlinkSync(p)
          deletedFiles++
        } catch {
          /* raced delete — keep going */
        }
      }
    }

    // 2) Rows — delta edges (children) before the version rows themselves.
    let deletedDeltas = 0
    let deletedVersions = 0
    if (plan.deltas.length > 0) {
      deletedDeltas = (
        await db.appVersionDelta.deleteMany({ where: { id: { in: plan.deltas.map((d) => d.id) } } })
      ).count
    }
    if (plan.targets.length > 0) {
      deletedVersions = (
        await db.appVersion.deleteMany({ where: { id: { in: plan.targets.map((t) => t.id) } } })
      ).count
    }

    // 3) A deleted release must vanish from the public download list at once.
    invalidateResponseCacheTag('app-versions')

    await auditLog.userAction({
      userId: caller.id,
      action: 'admin.app-cleanup',
      entityType: 'SYSTEM',
      entityId: `app-versions:${platform}`,
      details: {
        platform,
        version,
        scope,
        deletedVersions,
        deletedDeltas,
        deletedFiles,
        versions: plan.targets.map((t) => t.version),
      },
    })

    return c.json({ success: true, deletedVersions, deletedDeltas, deletedFiles })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── POST /app-versions/migrate-layout — (re)run the 0.6.147 bucket migration ─
//
// The same migration that runs at API boot, on demand: returns the full
// report (moved / repointed / conflicts / skipped). ?dryRun=1 previews the
// moves without touching disk. Idempotent — a clean re-run reports zero moves.

app.post('/migrate-layout', async (c) => {
  try {
    await requireAdmin(c)
    const dryRun = c.req.query('dryRun') === '1'
    const report = await migrateAppVersionsLayout({ dryRun })
    return c.json({ success: true, report })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── AAB → universal sideload APK conversion (0.6.147) ──────────────────────

// ─── POST /app-versions/check-update — Public endpoint for apps to check for updates

app.post('/check-update', async (c) => {
  try {
    const body = await c.req.json()
    const { platform, currentVersion } = body as { platform?: string; currentVersion?: string }

    if (!platform || !currentVersion) {
      return c.json({ success: false, error: 'platform and currentVersion are required' }, 400)
    }

    const latestVersion = await db.appVersion.findFirst({
      where: { platform, isPublished: true },
      orderBy: { createdAt: 'desc' },
    })

    if (!latestVersion) {
      return c.json({ success: false, updateAvailable: false })
    }

    // Simple semver comparison
    const isNewer = compareVersions(latestVersion.version, currentVersion) > 0

    if (!isNewer) {
      return c.json({ success: true, updateAvailable: false })
    }

    return c.json({
      success: true,
      updateAvailable: true,
      isMandatory: latestVersion.isMandatory,
      version: {
        version: latestVersion.version,
        versionCode: latestVersion.versionCode,
        releaseNotes: latestVersion.releaseNotes,
        releaseNotesAr: latestVersion.releaseNotesAr,
        releaseNotesFr: latestVersion.releaseNotesFr,
        isPatch: latestVersion.isPatch,
        downloadUrl: latestVersion.downloadUrl || `/api/app-versions/${latestVersion.id}/download`,
        minAppVersion: latestVersion.minAppVersion,
        fileSize: latestVersion.fileSize,
        fileHash: latestVersion.fileHash,
        publishedAt: latestVersion.publishedAt,
      },
    })
  } catch (error: unknown) {
    return c.json({ success: false, error: 'Update check failed' }, 500)
  }
})

// ─── Helper: Simple semver comparison ────────────────────────────────────────

function compareVersions(a: string, b: string): number {
  const aParts = a.split('.').map(Number)
  const bParts = b.split('.').map(Number)
  for (let i = 0; i < 3; i++) {
    const aVal = aParts[i] || 0
    const bVal = bParts[i] || 0
    if (aVal > bVal) return 1
    if (aVal < bVal) return -1
  }
  return 0
}

// API Compatibility Map (0.6.31) — one-time idempotent seed of the feature
// gates from this codebase's real release history (delta-updates, strict
// logs, master-pin, counter-control, payments). Admins manage them after.
void seedDefaultGates().catch(() => { /* seeding must never break boot */ })

// ─── 0.6.147 — ONE-SHOT bucket-layout migration at boot ──────────────────────
//
// Moves every pre-0.6.147 artifact (group-flat desktop/<file>, mobile/<file>
// and the legacy flat root) into the type-aware hierarchy and repoints the DB
// rows (lib/app-version-storage-migrate.ts). Idempotent + guarded; a failure
// NEVER blocks boot — the admin re-runs it from the Installers tab or
// POST /api/app-versions/migrate-layout. The short delay lets the HTTP server
// bind first (the migration is background work, not a boot dependency).
setTimeout(() => {
  void migrateAppVersionsLayout()
    .then((report) => {
      if (report.moved.length > 0 || report.conflicts.length > 0) {
        console.info(
          `[app-versions] bucket layout migration: moved ${report.moved.length}, repointed ` +
          `${report.repointedAppVersions} AppVersion + ${report.repointedDeltas} delta key(s), ` +
          `${report.conflicts.length} conflict(s), ${report.skipped.length} skipped`,
        )
      }
    })
    .catch((err) => {
      console.warn('[app-versions] bucket layout migration failed (admin can re-run):', (err as Error).message)
    })
}, 2_500).unref?.()

export const appVersionRoutes = app
