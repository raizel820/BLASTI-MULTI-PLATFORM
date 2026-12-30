import { Hono } from 'hono'
import type { Context } from 'hono'
import { execFile } from 'child_process'
import { promisify } from 'util'
import { AuthError, requireAuth, requireRole, authErrorResponse } from '../lib/auth'
import { db } from '@blasti/db'
import { verifyPassword } from '../lib/password'
import { STORAGE_ROOT } from '../lib/storage'
import {
  enforceRateLimit,
  LOGS_INGEST_RATE_LIMIT,
  isRateLimitError,
  rateLimitErrorResponse,
} from '../lib/rate-limit'
import { normalizeTrigger, resetAnalyzerState } from '../lib/logs-analyzer'
import { collectServerSnapshot } from './server-logs'

/**
 * BLASTI Account Log Vault (logs-1) + Logs Manager backend (logs-2 / 0.6.19).
 * ─────────────────────────────────────────────────────────────────────────────
 * Every app surface (web console, Capacitor mobile, Electron desktop) ships a
 * detailed client logger (apps/web/src/lib/remote-logger.ts) that batches its
 * entries and POSTs them here. 0.6.19 SEPARATES THE PLATFORMS under the same
 * account UID — support can now diff web vs mobile vs desktop behavior for
 * ONE account without grepping mixed streams:
 *
 *   ${BLASTI_LOG_DIR:-<repo>/logs}/<UID>/<platform>/<YYYY-MM-DD>.ndjson
 *
 * - <platform> ∈ web | mobile | desktop (client-reported, sanitized).
 * - Legacy pre-0.6.19 files (<UID>/<date>.ndjson) stay in place and remain
 *   browsable (platform label "legacy").
 * - Super admin has no UID → folder "admin-<userId>"; unauth'd crashes →
 *   "anonymous" (folderFor).
 *
 * Enriched envelopes (0.6.19): each batch carries deviceSpecs (cores, memory,
 * screen, network, timezone, …) and perf (page load, DOM ready, JS heap) so
 * the analyzer can correlate bugs with device classes and study performance
 * across platforms/devices. Everything is size-capped and whitelisted.
 *
 * Realtime analysis: every ingested batch feeds logs-analyzer.ts (fingerprint
 * index + severity + daily per-platform JSON with all accounts). The Logs
 * Manager UI consumes these endpoints:
 *
 *   GET /api/logs/analysis                      — filtered error index
 *   GET /api/logs/analysis/summary              — KPI counts
 *   GET /api/logs/analysis/errors/:fp           — one bug, full detail
 *   GET /api/logs/analysis/daily                — list daily JSON files
 *   GET /api/logs/analysis/daily/:platform/:date — the daily aggregate JSON
 *   GET /api/logs/analysis/report               — report (one bug or all)
 *   GET /api/logs/analysis/export               — 0.6.66 UNIFIED DOWNLOAD: the
 *             admin picks log types (errors/daily/raw/agent/server), an
 *             analyze mode (raw/report/summary), a file format (json/md/csv/
 *             ndjson) and every filter (time range, platform, account role,
 *             uid, device, app version, severity, trigger, agent action/
 *             status, server sources) — the response IS the final file.
 *   GET /api/logs            — account folders (SUPER_ADMIN)
 *   GET /api/logs/:uid       — platforms + files in one account folder
 *   GET /api/logs/:uid/:platform/:file — raw NDJSON (also legacy 2-segment)
 */

import fs from 'node:fs'
import path from 'node:path'
import {
  analyzeBatch,
  bootBackfill,
  queryErrors,
  getError,
  updateErrorTriage,
  type BugStatus,
  analysisSummary,
  listDailyFiles,
  readDailyFile,
  buildReport,
  deepScanHistory,
  type AnalysisFilters,
} from '../lib/logs-analyzer'
import {
  appendTxEvent,
  readTxEntries,
  summarizeTxEntries,
  type TxFilters,
} from '../lib/tx-log'
import {
  appendDeviceEvent,
  readDeviceEntries,
  summarizeDeviceEntries,
  type DeviceFilters,
} from '../lib/device-event-log'
import {
  appendQueueEvent,
  readQueueEntries,
  summarizeQueueEntries,
  type QueueFilters,
} from '../lib/queue-event-log'

const app = new Hono()
const execFileAsync = promisify(execFile)

// ─── Storage layout ──────────────────────────────────────────────────────────

function logRoot(): string {
  return process.env.BLASTI_LOG_DIR || path.join(process.cwd(), 'logs')
}

/** Folder name for an account — UID when present, else safe fallbacks. */
function folderFor(uid: string | null | undefined, userId: string, role: string): string {
  const safe = (s: string) => s.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64)
  if (uid) return safe(uid)
  if (role === 'SUPER_ADMIN') return `admin-${safe(userId)}`
  return `user-${safe(userId)}`
}

// Session JWTs do not carry the uid claim (uid-0.6.14 kept tokens slim), so
// the vault resolves it with one cheap indexed lookup per account, cached —
// uploads arrive at most every ~30s per account.
const uidCache = new Map<string, { uid: string | null; at: number }>()
const UID_CACHE_TTL_MS = 10 * 60_000

async function resolveUid(userId: string): Promise<string | null> {
  const hit = uidCache.get(userId)
  if (hit && Date.now() - hit.at < UID_CACHE_TTL_MS) return hit.uid
  let uid: string | null = null
  try {
    const row = await db.user.findUnique({ where: { id: userId }, select: { uid: true } })
    uid = row?.uid ?? null
  } catch { /* DB hiccup → fallback folder name (never lose logs) */ }
  uidCache.set(userId, { uid, at: Date.now() })
  return uid
}

function dayStamp(d = new Date()): string {
  return d.toISOString().slice(0, 10)
}

function safeComponent(s: unknown, max: number, fallback: string): string {
  const v = typeof s === 'string' && s.trim() ? s.trim() : fallback
  return v.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, max) || fallback
}

/** Recursive byte total for one account folder (platform subdirs included). */
function folderBytes(dir: string): number {
  let total = 0
  try {
    for (const f of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, f.name)
      if (f.isDirectory()) total += folderBytes(full)
      else {
        try { total += fs.statSync(full).size } catch { /* raced delete */ }
      }
    }
  } catch { /* missing dir */ }
  return total
}

const MAX_ENTRY_CHARS = 8_000        // one NDJSON line ceiling (post-trim)
const MAX_ENTRIES_PER_BATCH = 200    // client batches stay well under this
const MAX_BODY_ENTRIES = 500         // hard ceiling across all body shapes
const PER_UID_BYTE_CAP = 25 * 1024 * 1024 // 25 MB per account — oldest days get truncated first
const KNOWN_PLATFORMS = new Set(['web', 'mobile', 'desktop', 'kiosk', 'tv', 'legacy'])

interface IncomingEntry {
  ts?: unknown
  level?: unknown
  tag?: unknown
  message?: unknown
  data?: unknown
  /** 0.6.55 — per-entry error-trigger reason (update / profile-image / …). */
  trigger?: unknown
  /** 0.6.81 — 'transactions' entries are mirrored into the dedicated tx stream. */
  channel?: unknown
}

/** Shallow whitelist-flatten for deviceSpecs / perf objects (values capped). */
function sanitizeSmallObject(raw: unknown): Record<string, string | number | boolean> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string | number | boolean> = {}
  let n = 0
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (n >= 16) break
    const key = k.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 32)
    if (!key) continue
    if (typeof v === 'string') { out[key] = v.slice(0, 60); n++ }
    else if (typeof v === 'number' && Number.isFinite(v)) { out[key] = Math.round(v * 100) / 100; n++ }
    else if (typeof v === 'boolean') { out[key] = v; n++ }
  }
  return n > 0 ? out : undefined
}

function sanitizeEntry(raw: IncomingEntry): Record<string, unknown> | null {
  if (!raw || typeof raw !== 'object') return null
  const ts = typeof raw.ts === 'string' && raw.ts.length <= 40 ? raw.ts : new Date().toISOString()
  const level = typeof raw.level === 'string' ? raw.level.slice(0, 10) : 'info'
  const tag = typeof raw.tag === 'string' ? raw.tag.slice(0, 60) : 'app'
  let message = typeof raw.message === 'string' ? raw.message : JSON.stringify(raw.message ?? '')
  if (message.length > MAX_ENTRY_CHARS) message = message.slice(0, MAX_ENTRY_CHARS) + '…[truncated]'
  let data: unknown = raw.data
  if (data !== undefined && data !== null) {
    try {
      const json = JSON.stringify(data)
      if (json && json.length > MAX_ENTRY_CHARS) data = { truncated: json.slice(0, MAX_ENTRY_CHARS) + '…' }
    } catch { data = { unserializable: true } }
  }
  return { ts, level, tag, message, ...(data !== undefined ? { data } : {}), ...(
    // 0.6.55 — normalized error-trigger slug rides the stored entry so the
    // analyzer and the Logs Manager can attribute the bug to its cause.
    normalizeTrigger(raw.trigger) ? { trigger: normalizeTrigger(raw.trigger) } : {}
  ), ...(
    // 0.6.81 — the transaction channel survives sanitization so the ingest
    // mirror can route these entries into the dedicated tx stream.
    raw.channel === 'transactions' || raw.channel === 'device' || raw.channel === 'queue'
    ? { channel: raw.channel as 'transactions' | 'device' | 'queue' }
    : {}
  ) }
}

function appendNdjson(file: string, lines: string[]): void {
  if (lines.length === 0) return
  fs.appendFileSync(file, lines.join('\n') + '\n', { encoding: 'utf8' })
}

/** Keep an account under the byte cap: delete oldest day-files first (both layouts). */
function enforceCap(uidDir: string): void {
  try {
    let guard = 0
    while (folderBytes(uidDir) > PER_UID_BYTE_CAP && guard++ < 50) {
      const candidates: Array<{ file: string; full: string }> = []
      for (const f of fs.readdirSync(uidDir, { withFileTypes: true })) {
        const full = path.join(uidDir, f.name)
        if (f.isDirectory()) {
          for (const g of fs.readdirSync(full)) {
            if (g.endsWith('.ndjson') && !g.startsWith('manual-')) candidates.push({ file: g, full: path.join(full, g) })
          }
        } else if (f.name.endsWith('.ndjson') && !f.name.startsWith('manual-')) {
          candidates.push({ file: f.name, full })
        }
      }
      if (candidates.length === 0) break
      candidates.sort((a, b) => a.file.localeCompare(b.file)) // YYYY-MM-DD names sort chronologically
      fs.unlinkSync(candidates[0].full)
    }
  } catch { /* best-effort housekeeping */ }
}

// ─── Ingestion ───────────────────────────────────────────────────────────────

const ingestSchema = {
  parse(body: unknown): {
    entries: IncomingEntry[]
    platform?: string
    appVersion?: string
    device?: string
    sessionHref?: string
    sessionId?: string
    deviceId?: string
    deviceSpecs?: Record<string, string | number | boolean>
    perf?: Record<string, string | number | boolean>
    manual?: boolean
    reason?: string
    trigger?: string
  } | null {
    if (!body || typeof body !== 'object') return null
    const b = body as Record<string, unknown>
    const rawEntries = Array.isArray(b.entries) ? b.entries : [b]
    if (rawEntries.length === 0 || rawEntries.length > MAX_BODY_ENTRIES) return null
    return {
      entries: rawEntries as IncomingEntry[],
      platform: typeof b.platform === 'string' ? b.platform.slice(0, 20) : undefined,
      appVersion: typeof b.appVersion === 'string' ? b.appVersion.slice(0, 20) : undefined,
      device: typeof b.device === 'string' ? b.device.slice(0, 120) : undefined,
      sessionHref: typeof b.sessionHref === 'string' ? b.sessionHref.slice(0, 300) : undefined,
      sessionId: typeof b.sessionId === 'string' ? b.sessionId.slice(0, 64) : undefined,
      // 0.6.55 — stable install/device id (device-fingerprint / desktop install
      // identity). Folders UNLINKED from any account are filed per-device
      // instead of one shared "anonymous" bucket.
      deviceId: typeof b.deviceId === 'string' ? b.deviceId.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64) : undefined,
      deviceSpecs: sanitizeSmallObject(b.deviceSpecs),
      perf: sanitizeSmallObject(b.perf),
      manual: b.manual === true,
      reason: typeof b.reason === 'string' ? b.reason.slice(0, 20) : undefined,
      // 0.6.55 — WHY this batch was flushed (error trigger taxonomy).
      trigger: normalizeTrigger(b.trigger),
    }
  },
}

// ── STRICT MODE (0.6.30) identity resolution ─────────────────────────────────
// The kiosk/TV surfaces hold NO user session — every upload 401'd and their
// buffer stayed on-device forever. resolveUploader() accepts:
//   1. a user session JWT (the classic requireAuth path), or
//   2. an AgencyDevice token (Bearer) from the kiosk join/pair flow.
// Device folders land as "device-<id>" with the device's agency in the meta.
//
// 0.6.55 — THIRD path: a tokenless upload (update failed on a machine where
// nobody signed in, an anonymous crash before login) is ACCEPTED as kind
// 'anonymous' and filed under `anon-<deviceId>` — one folder per DEVICE, no
// longer the shared pre-0.6.55 "anonymous" bucket. Without a client-reported
// deviceId the batch still lands in the shared "anonymous" folder so nothing
// is ever dropped.
interface UploaderIdentity {
  kind: 'user' | 'device' | 'anonymous'
  folder: string
  label: string
  meta: Record<string, unknown>
}

async function resolveUploader(c: Context, body?: { deviceId?: string }): Promise<UploaderIdentity> {
  // Try the user session first (requireAuth throws on failure).
  try {
    const user = await requireAuth(c)
    const resolvedUid = await resolveUid(user.id)
    return {
      kind: 'user',
      folder: folderFor(resolvedUid, user.id, user.role),
      label: user.username,
      meta: { uid: resolvedUid, userId: user.id, username: user.username, role: user.role },
    }
  } catch { /* fall through to device-token auth */ }
  // Device token — Bearer <agencyDevice.deviceToken> (same token the kiosk
  // already uses for status/heartbeat/realtime).
  const authHeader = c.req.header('authorization') || ''
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : (c.req.header('x-device-token') || '').trim()
  if (token) {
    const device = await db.agencyDevice.findUnique({
      where: { deviceToken: token },
      select: { id: true, name: true, type: true, agencyId: true, branchId: true },
    })
    if (device) {
      return {
        kind: 'device',
        folder: `device-${safeComponent(device.id, 40, 'unknown')}`,
        label: device.name || device.type || 'device',
        meta: { deviceId: device.id, deviceName: device.name, deviceType: device.type, agencyId: device.agencyId, branchId: device.branchId },
      }
    }
  }
  // 0.6.55 — ANONYMOUS accept: update failures / pre-login crashes must reach
  // the vault even with NO account and NO device token (the user's mandate).
  // Rate limiting (LOGS_INGEST_RATE_LIMIT) + the per-folder byte cap bound the
  // abuse surface; the deviceId keeps every device's trail separable.
  const anonDevice = body?.deviceId
    ? safeComponent(body.deviceId, 48, '')
    : ''
  return {
    kind: 'anonymous',
    folder: anonDevice ? `anon-${anonDevice}` : 'anonymous',
    label: anonDevice ? `device ${anonDevice.slice(0, 12)}` : 'anonymous',
    meta: { anonymous: true, deviceId: anonDevice || undefined },
  }
}

app.post('/', async (c) => {
  // 0.6.55 — DEDICATED ingest rate limit: anonymous uploads are accepted on
  // this route now, so the bucket (120/min/IP) is the first abuse gate.
  try {
    enforceRateLimit(c, LOGS_INGEST_RATE_LIMIT)
  } catch (error) {
    if (isRateLimitError(error)) {
      const rl = rateLimitErrorResponse(error)
      return c.json(rl.data, rl.status as any)
    }
    throw error
  }

  // Body FIRST — the anonymous fallback needs the client deviceId.
  let body: ReturnType<typeof ingestSchema.parse>
  try {
    body = ingestSchema.parse(await c.req.json())
  } catch {
    return c.json({ success: false, error: 'Invalid log payload' }, 400)
  }
  if (!body) return c.json({ success: false, error: 'Invalid log payload' }, 400)

  let uploader: UploaderIdentity
  try {
    uploader = await resolveUploader(c, body)
  } catch (error) {
    const status = (error as { status?: number }).status === 401 ? 401 : 500
    return c.json({ success: false, error: status === 401 ? 'Unauthorized' : 'Auth check failed' }, status as any)
  }

  const uidDir = path.join(logRoot(), uploader.folder)
  // 0.6.19 — PLATFORM-SEPARATED streams under the SAME account folder.
  // 0.6.30 — 'kiosk' and 'tv' streams join the whitelist (device-mode URLs).
  const platform = safeComponent(
    body.platform && KNOWN_PLATFORMS.has(body.platform) ? body.platform : 'web',
    20,
    'web',
  )
  const dir = path.join(uidDir, platform)
  try {
    fs.mkdirSync(dir, { recursive: true })
  } catch (err) {
    console.error('[logs] mkdir failed:', err)
    return c.json({ success: false, error: 'Log storage unavailable' }, 500)
  }

  const sanitized = body.entries
    .slice(0, MAX_ENTRIES_PER_BATCH)
    .map(sanitizeEntry)
    .filter((e): e is Record<string, unknown> => e !== null)

  if (sanitized.length === 0) return c.json({ success: true, accepted: 0 })

  const deviceSpecs = sanitizeSmallObject(body.deviceSpecs)
  const perf = sanitizeSmallObject(body.perf)

  // Session envelope on the first entry of each batch — support context.
  const envelope = {
    ts: new Date().toISOString(),
    level: 'meta',
    tag: 'session',
    message: `batch ${body.manual ? '(MANUAL)' : '(auto)'}${body.reason ? `[${body.reason}]` : ''} from ${platform} v${body.appVersion ?? '?'}`,
    data: {
      ...uploader.meta,
      uploaderKind: uploader.kind,
      label: uploader.label,
      platform,
      appVersion: body.appVersion,
      device: body.device,
      deviceId: body.deviceId,
      href: body.sessionHref,
      sessionId: body.sessionId,
      flushReason: body.reason,
      trigger: body.trigger,
      deviceSpecs,
      perf,
      count: sanitized.length,
    },
  }

  const lines = [JSON.stringify(envelope), ...sanitized.map((e) => JSON.stringify(e))]
  const dayFile = path.join(dir, `${dayStamp()}.ndjson`)
  try {
    appendNdjson(dayFile, lines)
    // Manual uploads ALSO write a standalone snapshot — a single file support
    // can download without parsing the whole day stream.
    if (body.manual) {
      const manualFile = path.join(dir, `manual-${new Date().toISOString().replace(/[:.]/g, '-')}.ndjson`)
      appendNdjson(manualFile, lines)
    }
    enforceCap(uidDir)
    // Last-seen metadata sidecars: one per platform stream + one for the
    // account (legacy readers + the folder list "last activity" column).
    const metaPayload = {
      at: new Date().toISOString(),
      platform,
      appVersion: body.appVersion,
      device: body.device,
      deviceSpecs,
      perf,
      ...uploader.meta,
      uploaderKind: uploader.kind,
      label: uploader.label,
    }
    fs.writeFileSync(path.join(dir, `meta-${dayStamp()}.json`), JSON.stringify(metaPayload, null, 1), { encoding: 'utf8' })
    fs.writeFileSync(path.join(uidDir, `meta-${dayStamp()}.json`), JSON.stringify(metaPayload, null, 1), { encoding: 'utf8' })
  } catch (err) {
    console.error('[logs] append failed:', err)
    return c.json({ success: false, error: 'Log write failed' }, 500)
  }

  // ── 0.6.81 — TRANSACTION CHANNEL MIRROR (one pipeline, one store) ──
  // Entries tagged channel:'transactions' (the client tx funnel logger) are
  // mirrored into the dedicated cross-account stream
  // logs/_transactions/<date>.ndjson with the uploader identity resolved
  // HERE — the Logs Manager "Transactions" tab reads exactly that stream.
  // The account-vault write above is untouched: the full per-account trail
  // still carries the tx entries too (two VIEWS, one ingest path).
  const txMirrored = sanitized.filter((e) => (e as { channel?: string }).channel === 'transactions')
  if (txMirrored.length > 0) {
    for (const e of txMirrored) {
      const d = (e.data && typeof e.data === 'object' ? e.data : {}) as Record<string, unknown>
      try {
        appendTxEvent({
          stage: typeof d.stage === 'string' ? d.stage : 'unknown',
          message: String(e.message ?? ''),
          level: typeof e.level === 'string' && ['debug', 'info', 'warn', 'error'].includes(e.level)
            ? (e.level as 'debug' | 'info' | 'warn' | 'error')
            : 'info',
          data: d.stage !== undefined || d.txType !== undefined || d.ref !== undefined || d.checkoutId !== undefined || d.status !== undefined || d.amount !== undefined || d.method !== undefined
            ? Object.fromEntries(Object.entries(d).filter(([k]) => !['stage', 'txType', 'ref', 'checkoutId', 'status', 'amount', 'method'].includes(k)))
            : d,
          identity: {
            uid: (uploader.meta.uid as string | null) ?? null,
            userId: (uploader.meta.userId as string | null) ?? null,
            username: (uploader.meta.username as string | null) ?? null,
            role: (uploader.meta.role as string | null) ?? null,
            agencyId: (d.agencyId as string | undefined) ?? null,
          },
          origin: 'client',
          platform,
          appVersion: body.appVersion,
          ref: typeof d.ref === 'string' ? d.ref : undefined,
          checkoutId: typeof d.checkoutId === 'string' ? d.checkoutId : undefined,
          txType: typeof d.txType === 'string' ? d.txType : undefined,
          status: typeof d.status === 'string' ? d.status : undefined,
          amount: typeof d.amount === 'number' ? d.amount : undefined,
          method: typeof d.method === 'string' ? d.method : undefined,
        })
      } catch { /* the mirror never fails the ingestion */ }
    }
  }

  // ── 0.6.88 — DEVICE CHANNEL MIRROR (one pipeline, one store) ──
  // Entries tagged channel:'device' (client device/kiosk funnel logger) are
  // mirrored into the dedicated cross-account stream
  // logs/_devices/<date>.ndjson — the Logs Manager "Devices" tab reads
  // exactly that stream. The account-vault write above is untouched.
  const deviceMirrored = sanitized.filter((e) => (e as { channel?: string }).channel === 'device')
  if (deviceMirrored.length > 0) {
    for (const e of deviceMirrored) {
      const d = (e.data && typeof e.data === 'object' ? e.data : {}) as Record<string, unknown>
      try {
        appendDeviceEvent({
          event: typeof d.event === 'string' ? d.event : 'unknown',
          message: String(e.message ?? ''),
          level: typeof e.level === 'string' && ['debug', 'info', 'warn', 'error'].includes(e.level)
            ? (e.level as 'debug' | 'info' | 'warn' | 'error')
            : 'info',
          data: d.event !== undefined
            ? Object.fromEntries(Object.entries(d).filter(([k]) => !['event', 'deviceId', 'deviceName', 'deviceType', 'sessionId', 'status', 'agencyId'].includes(k)))
            : d,
          identity: {
            uid: (uploader.meta.uid as string | null) ?? null,
            userId: (uploader.meta.userId as string | null) ?? null,
            username: (uploader.meta.username as string | null) ?? null,
            role: (uploader.meta.role as string | null) ?? null,
            agencyId: (d.agencyId as string | undefined) ?? null,
          },
          origin: 'client',
          platform,
          appVersion: body.appVersion,
          deviceId: typeof d.deviceId === 'string' ? d.deviceId : undefined,
          deviceName: typeof d.deviceName === 'string' ? d.deviceName : undefined,
          deviceType: typeof d.deviceType === 'string' ? d.deviceType : undefined,
          sessionId: typeof d.sessionId === 'string' ? d.sessionId : undefined,
          status: typeof d.status === 'string' ? d.status : undefined,
        })
      } catch { /* the mirror never fails the ingestion */ }
    }
  }

  // ── 0.6.94 — QUEUE CHANNEL MIRROR (one pipeline, one store) ──
  // Entries tagged channel:'queue' (client queue-engine funnel logger) are
  // mirrored into the dedicated cross-account stream
  // logs/_queue/<date>.ndjson — the Logs Manager "Queue" tab reads exactly
  // that stream. The account-vault write above is untouched.
  const queueMirrored = sanitized.filter((e) => (e as { channel?: string }).channel === 'queue')
  if (queueMirrored.length > 0) {
    for (const e of queueMirrored) {
      const d = (e.data && typeof e.data === 'object' ? e.data : {}) as Record<string, unknown>
      try {
        appendQueueEvent({
          event: typeof d.event === 'string' ? d.event : 'unknown',
          message: String(e.message ?? ''),
          level: typeof e.level === 'string' && ['debug', 'info', 'warn', 'error'].includes(e.level)
            ? (e.level as 'debug' | 'info' | 'warn' | 'error')
            : 'info',
          data: d.event !== undefined
            ? Object.fromEntries(Object.entries(d).filter(([k]) => ![
              'event', 'agencyId', 'branchId', 'serviceId', 'serviceName', 'counterId',
              'counterName', 'ticketId', 'ticketNumber', 'source', 'status', 'waitMs',
              'serviceMs', 'sessionId', 'deviceId', 'deviceName',
            ].includes(k)))
            : d,
          identity: {
            uid: (uploader.meta.uid as string | null) ?? null,
            userId: (uploader.meta.userId as string | null) ?? null,
            username: (uploader.meta.username as string | null) ?? null,
            role: (uploader.meta.role as string | null) ?? null,
            agencyId: (d.agencyId as string | undefined) ?? null,
          },
          origin: 'client',
          platform,
          appVersion: body.appVersion,
          agencyId: typeof d.agencyId === 'string' ? d.agencyId : undefined,
          branchId: typeof d.branchId === 'string' ? d.branchId : undefined,
          serviceId: typeof d.serviceId === 'string' ? d.serviceId : undefined,
          serviceName: typeof d.serviceName === 'string' ? d.serviceName : undefined,
          counterId: typeof d.counterId === 'string' ? d.counterId : undefined,
          counterName: typeof d.counterName === 'string' ? d.counterName : undefined,
          ticketId: typeof d.ticketId === 'string' ? d.ticketId : undefined,
          ticketNumber: typeof d.ticketNumber === 'string' ? d.ticketNumber : undefined,
          source: typeof d.source === 'string' ? d.source : undefined,
          status: typeof d.status === 'string' ? d.status : undefined,
          waitMs: typeof d.waitMs === 'number' ? d.waitMs : undefined,
          serviceMs: typeof d.serviceMs === 'number' ? d.serviceMs : undefined,
          sessionId: typeof d.sessionId === 'string' ? d.sessionId : undefined,
          deviceId: typeof d.deviceId === 'string' ? d.deviceId : undefined,
          deviceName: typeof d.deviceName === 'string' ? d.deviceName : undefined,
        })
      } catch { /* the mirror never fails the ingestion */ }
    }
  }

  // ── Realtime analysis (logs-2) — never fails the ingestion. ──
  try {
    analyzeBatch(
      {
        uid: uploader.kind === 'user' ? ((uploader.meta.uid as string | null) ?? null) : uploader.folder,
        role: uploader.kind === 'user' ? String(uploader.meta.role ?? 'USER') : uploader.kind === 'device' ? 'DEVICE' : 'ANONYMOUS',
        platform,
        appVersion: body.appVersion ?? 'unknown',
        device: body.device ?? 'unknown',
        date: dayStamp(),
        deviceSpecs,
        perf,
        // 0.6.55 — the batch trigger feeds the analyzer's per-cause index.
        trigger: body.trigger,
      },
      sanitized,
      body.manual === true,
    )
  } catch { /* analyzer guards itself too */ }

  return c.json({ success: true, accepted: sanitized.length, folder: `${uploader.folder}/${platform}` })
})

// ─── Realtime analysis endpoints (SUPER_ADMIN — the Logs Manager) ────────────

function analysisFiltersFromQuery(c: { req: { query(name: string): string | undefined } }): AnalysisFilters {
  // NOTE: bind — destructuring `const q = c.req.query` loses `this` and Hono
  // throws "undefined is not an object (evaluating 'this.url')".
  const q = (name: string) => c.req.query(name)
  const intOr = (s: string | undefined, dflt: number): number => {
    const n = Number(s)
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt
  }
  return {
    uid: q('uid') || undefined,
    platform: q('platform') || undefined,
    role: q('role') || undefined,
    appVersion: q('appVersion') || undefined,
    device: q('device') || undefined,
    severity: q('severity') || undefined,
    minCount: q('minCount') ? intOr(q('minCount'), 1) : undefined,
    q: q('q') || undefined,
    from: q('from') || undefined,
    to: q('to') || undefined,
    // 0.6.55 — filter the error index by the triggering reason.
    trigger: q('trigger') || undefined,
    status: (['open', 'investigating', 'resolved', 'ignored'].includes(q('status') || '') ? q('status') : undefined) as BugStatus | undefined,
    regressedOnly: q('regressed') === '1' || q('regressed') === 'true',
    sortBy: (['severity', 'count', 'lastSeen', 'firstSeen', 'uids'].includes(q('sortBy') || '') ? q('sortBy') : undefined) as AnalysisFilters['sortBy'],
    limit: intOr(q('limit'), 100),
  }
}

/** GET /api/logs/analysis/summary — KPI tiles for the manager header. */
app.get('/analysis/summary', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  return c.json({ success: true, summary: analysisSummary() })
})

/** GET /api/logs/analysis/daily — list available daily aggregate files. */
app.get('/analysis/daily', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  return c.json({ success: true, files: listDailyFiles() })
})

/** GET /api/logs/analysis/daily/:platform/:date — one day, one platform, all accounts. */
app.get('/analysis/daily/:platform/:date', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const content = readDailyFile(c.req.param('platform'), c.req.param('date'))
  if (!content) return c.json({ success: false, error: 'Daily aggregate not found' }, 404)
  try {
    return c.json({ success: true, daily: JSON.parse(content) })
  } catch {
    return c.body(content, 200, { 'Content-Type': 'application/json; charset=utf-8' })
  }
})

/** GET /api/logs/analysis/report — one bug (fp=…) or all matching filters. */
app.get('/analysis/report', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const fp = c.req.query('fp') || null
  const report = buildReport(fp, analysisFiltersFromQuery(c))
  return c.json({ success: true, report })
})

// ─── Unified export (0.6.66) — the "final log" composer ──────────────────────
//
// GET /api/logs/analysis/export?types=errors,daily,raw,agent,server
//                              &analyze=raw|report|summary
//                              &format=json|md|csv|ndjson
//                              &uid=&platform=&role=&appVersion=&device=
//                              &severity=&trigger=&minCount=&q=&from=&to=
//                              &range=all|1h|24h|7d|30d&limit=
//                              &action=&status=            (agent trail)
//                              &serverSources=&serverLines= (VPS journal/files)
//                              &deep=1&deepMaxFiles=       (OLD logs on disk —
//                               replay day-files older than the live 3-day
//                               boot window into the index before collecting)
//
// Every "Create / update download" button in the Logs Manager (per-tab and
// the Overview advanced dialog) rides this ONE route: the admin tunes the
// parameters, hits download, and the response body IS the final file.

const EXPORT_RAW_LIMIT_MAX = 20_000
const EXPORT_AGENT_ROWS_MAX = 10_000
const EXPORT_DAILY_FILES_MAX = 31
const EXPORT_SERVER_LINES_MAX = 1_000
// Old vaults can hold big day-files (before the 25 MB per-UID cap existed) —
// per-file and total read budgets keep the export bounded without skipping
// meaningful history.
const RAW_SCAN_FILE_BYTES = 32 * 1024 * 1024
const RAW_SCAN_TOTAL_BYTES = 128 * 1024 * 1024
const RAW_SCAN_LINES_MAX = 80_000
const DEEP_SCAN_DEFAULT_FILES = 600
/** Time-range presets — hours back from now (the `range` query param). */
const EXPORT_RANGE_HOURS: Record<string, number> = { '1h': 1, '24h': 24, '7d': 24 * 7, '30d': 24 * 30 }

interface RawExportFilters {
  uid?: string
  platform?: string
  date?: string
  level?: string
  tag?: string
  role?: string
  appVersion?: string
  device?: string
  q?: string
  from?: string
  to?: string
  limit: number
}

interface RawExportEntry {
  ts: string
  level: string
  tag: string
  message: string
  data?: unknown
  uid: string | null
  username: string | null
  role: string | null
  platform: string
  appVersion: string | null
  device: string | null
  file: string
}

/** Old logs may carry legacy role labels (AGENCY_STAFF) or different casing —
 *  the export role (account type) filter matches BOTH vintages. */
function roleMatches(ctxRole: string | null, want: string | undefined): boolean {
  if (!want) return true
  if (!ctxRole) return false
  const a = ctxRole.toLowerCase()
  const b = want.toLowerCase()
  if (a === b) return true
  if ((a === 'staff' && b === 'agency_staff') || (a === 'agency_staff' && b === 'staff')) return true
  return false
}

/**
 * Walk the per-UID NDJSON vault with the export filters — the same session-
 * ctx enrichment the Logs Manager entry browser uses (a `session` envelope
 * line carries uid/username/role/appVersion/device for the batch after it).
 * Handles ALL layout vintages on the server: platform subfolders (0.6.19+),
 * the legacy flat <UID>/<date>.ndjson layout, kiosk/tv/unknown platform
 * folders, and big old day-files (bounded by the byte budgets above).
 */
function collectRawExportEntries(f: RawExportFilters): {
  entries: RawExportEntry[]
  scanned: number
  files: number
  truncated: boolean
} {
  const root = logRoot()
  const out: RawExportEntry[] = []
  let scanned = 0
  let filesSeen = 0
  let totalBytes = 0
  let truncated = false

  let accounts: string[] = []
  try {
    accounts = fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
      .map((d) => d.name)
  } catch {
    return { entries: out, scanned, files: 0, truncated }
  }
  if (f.uid) accounts = accounts.filter((a) => a.toLowerCase().includes(f.uid!.toLowerCase()))

  outer:
  for (const uid of accounts) {
    const accDir = path.join(root, uid)
    let entries: fs.Dirent[] = []
    try { entries = fs.readdirSync(accDir, { withFileTypes: true }) } catch { continue }
    for (const entry of entries) {
      const isPlatformDir = entry.isDirectory()
      const isLegacy = entry.isFile() && entry.name.endsWith('.ndjson')
      if (f.platform) {
        if (f.platform === 'legacy' ? !isLegacy : !(isPlatformDir && entry.name === f.platform)) continue
      }
      const platformLabel = isPlatformDir ? entry.name : 'legacy'
      const dir = isPlatformDir ? path.join(accDir, entry.name) : accDir
      let names: string[] = []
      try { names = isPlatformDir ? fs.readdirSync(dir) : [entry.name] } catch { continue }
      for (const name of names) {
        if (!name.endsWith('.ndjson')) continue
        // Day-files are named YYYY-MM-DD.ndjson — the date filters ride the
        // filename (no per-line timestamp parsing needed for the window).
        const fileDate = name.slice(0, 10)
        const isDated = /^\d{4}-\d{2}-\d{2}$/.test(fileDate)
        if (f.date && (!isDated || fileDate !== f.date)) continue
        if (f.from && isDated && fileDate < f.from) continue
        if (f.to && isDated && fileDate > f.to) continue
        const full = path.join(dir, name)
        filesSeen++
        let bytes = 0
        try { bytes = fs.statSync(full).size } catch { continue }
        if (bytes > RAW_SCAN_FILE_BYTES) { truncated = true; continue }
        if (totalBytes + bytes > RAW_SCAN_TOTAL_BYTES) { truncated = true; break outer }
        totalBytes += bytes
        let content = ''
        try { content = fs.readFileSync(full, 'utf8') } catch { continue }
        // Session envelopes PRECEDE their batch in file order — attribute the
        // context with one FORWARD pass (exact per-batch ctx, important for
        // old files holding many batches), then collect NEWEST first.
        const lines = content.split('\n').filter((l) => l.trim())
        let ctx: { uid: string | null; username: string | null; role: string | null; appVersion: string | null; device: string | null } =
          { uid: null, username: null, role: null, appVersion: null, device: null }
        const rows: Array<{ obj: Record<string, unknown>; ctx: typeof ctx }> = []
        for (const line of lines) {
          scanned++
          if (scanned > RAW_SCAN_LINES_MAX) { truncated = true; break outer }
          let obj: Record<string, unknown>
          try { obj = JSON.parse(line) } catch { continue }
          if (obj.tag === 'session' && obj.data && typeof obj.data === 'object') {
            const d = obj.data as Record<string, unknown>
            ctx = {
              uid: typeof d.uid === 'string' ? d.uid : ctx.uid,
              username: typeof d.username === 'string' ? d.username : ctx.username,
              role: typeof d.role === 'string' ? d.role : ctx.role,
              appVersion: typeof d.appVersion === 'string' ? d.appVersion : ctx.appVersion,
              device: typeof d.device === 'string' ? d.device : ctx.device,
            }
            continue
          }
          rows.push({ obj, ctx })
        }
        for (let i = rows.length - 1; i >= 0; i--) {
          const { obj, ctx: rowCtx } = rows[i]
          if (f.level && String(obj.level ?? '') !== f.level) continue
          if (f.tag && String(obj.tag ?? '') !== f.tag) continue
          if (!roleMatches(rowCtx.role, f.role)) continue
          if (f.appVersion && rowCtx.appVersion !== f.appVersion) continue
          if (f.device && !(rowCtx.device ?? '').toLowerCase().includes(f.device.toLowerCase())) continue
          const message = String(obj.message ?? '')
          if (f.q && !`${obj.tag ?? ''} ${message}`.toLowerCase().includes(f.q.toLowerCase())) continue
          out.push({
            ts: String(obj.ts ?? ''),
            level: String(obj.level ?? ''),
            tag: String(obj.tag ?? ''),
            message,
            data: obj.data,
            uid: rowCtx.uid,
            username: rowCtx.username,
            role: rowCtx.role,
            platform: platformLabel,
            appVersion: rowCtx.appVersion,
            device: rowCtx.device,
            file: `${uid}/${platformLabel}/${name}`,
          })
          if (out.length >= f.limit) { truncated = true; break outer }
        }
      }
    }
  }
  return { entries: out, scanned, files: filesSeen, truncated }
}

/** Agent-trail where-builder (mirrors translation-agent.ts /logs filters). */
async function agentExportRows(opts: {
  action?: string
  status?: string
  q?: string
  since?: string
  until?: string
  limit: number
}) {
  const where: Record<string, unknown> = {}
  if (opts.action) where.action = opts.action
  if (opts.status) where.status = opts.status
  const createdAt: Record<string, Date> = {}
  if (opts.since) {
    const d = new Date(opts.since)
    if (!Number.isNaN(d.getTime())) createdAt.gte = d
  }
  if (opts.until) {
    const d = new Date(opts.until)
    if (!Number.isNaN(d.getTime())) createdAt.lte = d
  }
  if (Object.keys(createdAt).length) where.createdAt = createdAt
  if (opts.q) {
    where.AND = [{
      OR: [
        { summary: { contains: opts.q, mode: 'insensitive' as const } },
        { details: { contains: opts.q, mode: 'insensitive' as const } },
      ],
    }]
  }
  return db.translationAgentLog.findMany({
    where,
    orderBy: { createdAt: 'desc' },
    take: Math.min(opts.limit, EXPORT_AGENT_ROWS_MAX),
  })
}

function csvCell(v: unknown): string {
  const s = v instanceof Date ? v.toISOString() : String(v ?? '')
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** GET /api/logs/analysis/export — see the block comment above. */
app.get('/analysis/export', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const q = (name: string) => (c.req.query(name) || '').trim()

  // ── Viewer timezone (0.6.93) ──
  // "I paid at 13:15 but the log says 10:15" — the whole vault stores raw UTC
  // ISO-8601 (Z) and every export used to print those raw numbers, so the file
  // always disagreed with the reader's wall clock by exactly the UTC offset.
  // The Logs Manager dialog now sends its IANA timezone (?tz=…) and every
  // HUMAN-facing surface (markdown body, filename stamp, JSON metadata) renders
  // "local / UTC" side by side. Machine formats (json/csv/ndjson ts fields)
  // intentionally keep raw UTC so scripts never see a shifted value.
  const tzQuery = q('tz')
  let tz = 'UTC'
  if (tzQuery && tzQuery.length <= 64) {
    try { new Intl.DateTimeFormat('en-CA', { timeZone: tzQuery }); tz = tzQuery } catch { /* invalid IANA name → UTC */ }
  }
  const tzNamePart = (opts: Intl.DateTimeFormatOptions): string => {
    try {
      const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, ...opts }).formatToParts(new Date())
      return parts.find((p) => p.type === 'timeZoneName')?.value ?? tz
    } catch { return tz }
  }
  const tzOffsetLabel = (() => {
    const short = tzNamePart({ timeZoneName: 'shortOffset' })
    if (short && short !== tz) return short
    return tzNamePart({ timeZoneName: 'short' })
  })()
  /** "2026-11-18 15:15:45" inside the given IANA zone. */
  const ymdHmsIn = (d: Date, zone: string): string => {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
    }).formatToParts(d)
    const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
    return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`
  }
  /** Local wall-clock stamp in the viewer timezone ('' when unparseable). */
  const localStamp = (iso: string | Date | null | undefined): string => {
    if (iso === null || iso === undefined || iso === '') return ''
    const d = iso instanceof Date ? iso : new Date(iso)
    if (Number.isNaN(d.getTime())) return ''
    try { return ymdHmsIn(d, tz) } catch { return '' }
  }
  /** Dual rendering for humans: "2026-11-18 15:15:45 GMT+3 / 10:15:45 UTC". */
  const dualTs = (iso: string | Date | null | undefined): string => {
    if (iso === null || iso === undefined || iso === '') return ''
    const d = iso instanceof Date ? iso : new Date(iso)
    if (Number.isNaN(d.getTime())) return String(iso)
    const raw = d.toISOString()
    const loc = localStamp(d) || raw.slice(0, 19).replace('T', ' ')
    const utcShort = raw.slice(0, 10) === loc.slice(0, 10) ? raw.slice(11, 19) : raw
    return `${loc} ${tzOffsetLabel} / ${utcShort} UTC`
  }

  // ── Resolve types ──
  const ALL_TYPES = ['errors', 'daily', 'raw', 'agent', 'server', 'transactions', 'queue', 'boot-stalls'] as const
  const typesRaw = q('types') || ALL_TYPES.join(',')
  const types = new Set<string>(
    typesRaw.split(',').map((s) => s.trim()).filter((s) => (ALL_TYPES as readonly string[]).includes(s)),
  )
  if (types.size === 0) return c.json({ success: false, error: 'types must include at least one of: errors, daily, raw, agent, server, transactions, queue, boot-stalls' }, 400)

  // ── Resolve analyze + format ──
  const analyzeRaw = q('analyze') || 'raw'
  const analyze = ['raw', 'report', 'summary'].includes(analyzeRaw) ? analyzeRaw : 'raw'
  const formatRaw = q('format') || 'json'
  const format = ['json', 'md', 'csv', 'ndjson'].includes(formatRaw) ? formatRaw : 'json'
  if (format === 'csv' && types.size > 1) {
    return c.json({ success: false, error: 'CSV export needs exactly ONE log type — pick a single type or use json/md' }, 400)
  }
  if (format === 'ndjson' && !(types.size === 1 && types.has('raw'))) {
    return c.json({ success: false, error: 'NDJSON export applies to the raw type only' }, 400)
  }

  // ── Resolve the time window: preset range wins only when from/to absent ──
  const range = q('range') || 'all'
  const rangeHours = EXPORT_RANGE_HOURS[range]
  const from = q('from') || (rangeHours ? new Date(Date.now() - rangeHours * 3_600_000).toISOString().slice(0, 10) : '')
  const to = q('to') || ''
  const rangeLabel = rangeHours ? range : from || to ? 'custom' : 'all'

  const limitRaw = Number(q('limit')) || 0
  // PRODUCTION FIX (export truncation): the DEFAULT when the caller sends no
  // limit was 5_000 — a 7-day export silently truncated ("Raw entries — 5000
  // row(s) (TRUNCATED)") and diagnosticians never saw the rest of the week.
  // Default now equals the hard cap (20_000); an explicit ?limit still wins.
  const limit = Math.max(1, Math.min(limitRaw || EXPORT_RAW_LIMIT_MAX, EXPORT_RAW_LIMIT_MAX))

  const filters = {
    uid: q('uid') || undefined,
    platform: q('platform') || undefined,
    role: q('role') || undefined,
    appVersion: q('appVersion') || undefined,
    device: q('device') || undefined,
    severity: q('severity') || undefined,
    trigger: q('trigger') || undefined,
    minCount: q('minCount') ? Number(q('minCount')) || undefined : undefined,
    q: q('q') || undefined,
    from: from || undefined,
    to: to || undefined,
  }

  const generatedAt = new Date().toISOString()
  const bundle: Record<string, unknown> = {
    generatedAt,
    analyze,
    filters,
    range: rangeLabel,
    types: [...types],
    summary: analysisSummary(),
    // 0.6.93 — tell the reader how the raw UTC values map to their wall clock.
    renderedTimezone: {
      tz,
      offsetLabel: tzOffsetLabel,
      generatedAtLocal: dualTs(generatedAt),
      note: 'All ts fields in this file remain raw UTC ISO-8601 (Z-suffixed). The markdown export renders each timestamp as "local (your timezone) / UTC raw". Machine formats (json/csv/ndjson) intentionally keep raw UTC so scripts never see a shifted value.',
    },
  }

  // ── Deep scan (OLD logs) ──
  // bootBackfill only replays the last 3 days at boot — everything older sits
  // on disk unseen by the index. deep=1 replays the requested window's
  // day-files (both layouts, idempotent via _analysis/deepscan.json markers)
  // BEFORE any section is collected, so errors + daily aggregates include the
  // FULL history on the server. The raw section never needs it (it walks the
  // whole vault directly).
  if (q('deep') === '1') {
    const deepMaxFiles = Math.max(1, Math.min(Number(q('deepMaxFiles')) || DEEP_SCAN_DEFAULT_FILES, 5_000))
    try {
      bundle.deepScan = deepScanHistory(logRoot(), { from: from || undefined, to: to || undefined, maxFiles: deepMaxFiles })
      // Counts may have changed — refresh the summary AFTER the replay.
      bundle.summary = analysisSummary()
    } catch { /* never fail the export because of the deep scan */ }
  }

  // ── errors ──
  if (types.has('errors')) {
    const errFilters = {
      ...filters,
      minCount: filters.minCount,
      limit: Math.min(limit, 500),
    } as AnalysisFilters
    if (analyze === 'summary') {
      const top = queryErrors(errFilters)
      bundle.errors = {
        total: top.total,
        topBugs: top.errors.slice(0, 20).map((b) => ({
          fp: b.fp, tag: b.tag, level: b.level, count: b.count, severity: b.severity,
          severityScore: b.severityScore, lastSeen: b.lastSeen, message: b.message,
        })),
      }
    } else {
      const top = queryErrors(errFilters)
      bundle.errors = { total: top.total, updatedAt: top.updatedAt, bugs: top.errors }
    }
  }

  // ── daily ──
  if (types.has('daily')) {
    const all = listDailyFiles().filter((f) => {
      if (filters.platform && f.platform !== filters.platform) return false
      if (from && f.date < from) return false
      if (to && f.date > to) return false
      return true
    })
    const files = analyze === 'summary'
      ? all.slice(0, EXPORT_DAILY_FILES_MAX)
      : all.slice(0, EXPORT_DAILY_FILES_MAX).map((f) => {
          let content: unknown = null
          try { content = JSON.parse(readDailyFile(f.platform, f.date) ?? 'null') } catch { content = null }
          return { ...f, content }
        })
    bundle.daily = {
      count: all.length,
      truncated: all.length > files.length,
      files,
    }
  }

  // ── raw (per-UID NDJSON vault) ──
  if (types.has('raw')) {
    if (analyze === 'summary') {
      bundle.raw = { note: 'raw entries are excluded in summary mode — use analyze=raw or report' }
    } else {
      const scan = collectRawExportEntries({
        ...filters,
        level: q('level') || undefined,
        tag: q('tag') || undefined,
        date: q('date') || undefined,
        limit: analyze === 'report' ? Math.min(limit, 2_000) : limit,
      })
      bundle.raw = scan
    }
  }

  // ── agent (translation agent trail — DB rows) ──
  if (types.has('agent')) {
    const since = from ? `${from}T00:00:00.000Z` : rangeHours ? new Date(Date.now() - rangeHours * 3_600_000).toISOString() : ''
    const until = to ? `${to}T23:59:59.999Z` : ''
    if (analyze === 'summary') {
      const [total, errors, byActionRaw] = await Promise.all([
        db.translationAgentLog.count(),
        db.translationAgentLog.count({ where: { status: 'error' } }),
        db.translationAgentLog.groupBy({ by: ['action'], _count: { _all: true } }),
      ])
      const byAction: Record<string, number> = {}
      for (const g of byActionRaw) byAction[g.action] = g._count._all
      bundle.agent = { total, errors, byAction, since: since || null, until: until || null }
    } else {
      const rows = await agentExportRows({ action: q('action') || undefined, status: q('status') || undefined, q: filters.q, since, until, limit })
      bundle.agent = { count: rows.length, truncated: rows.length >= EXPORT_AGENT_ROWS_MAX, since: since || null, until: until || null, rows }
    }
  }

  // ── server (VPS journal + deploy/file logs) ──
  if (types.has('server')) {
    const serverSources = q('serverSources')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)
      .slice(0, 12)
    const serverLines = Math.max(1, Math.min(Number(q('serverLines')) || 300, EXPORT_SERVER_LINES_MAX))
    // Journal bounds: journalctl understands both "YYYY-MM-DD" and ISO.
    const since = from || (rangeHours ? `-${rangeHours}h` : '')
    const snapshot = await collectServerSnapshot({
      sources: serverSources,
      linesPerSource: serverLines,
      level: q('level') || null,
      q: filters.q ?? null,
      since: since || null,
      until: to || null,
    })
    if (analyze === 'summary') {
      bundle.server = {
        journalAvailable: snapshot.journalAvailable,
        generatedAt: snapshot.generatedAt,
        errors: snapshot.errors,
        sources: snapshot.sources.map((s) => ({
          id: s.id, kind: s.kind, available: s.available, count: s.count, truncated: s.truncated,
          errorWarn: s.entries.filter((e) => e.level === 'error' || e.level === 'warn').length,
        })),
      }
    } else {
      bundle.server = snapshot
    }
  }

  // ── transactions (0.6.81 — the unified payment/checkout funnel stream) ──
  if (types.has('transactions')) {
    const txRead = readTxEntries({
      stage: q('stage') || undefined,
      txType: q('txType') || undefined,
      status: q('status') || undefined,
      origin: q('origin') || undefined,
      ref: q('ref') || undefined,
      checkoutId: q('checkoutId') || undefined,
      uid: filters.uid,
      agencyId: q('agencyId') || undefined,
      q: filters.q,
      from: from || undefined,
      to: to || undefined,
      limit,
    })
    if (analyze === 'summary') {
      bundle.transactions = summarizeTxEntries(txRead.entries)
    } else {
      bundle.transactions = {
        count: txRead.entries.length,
        truncated: txRead.truncated,
        scanned: txRead.scanned,
        summary: summarizeTxEntries(txRead.entries),
        entries: txRead.entries,
      }
    }
  }

  // ── queue (0.6.94 — the unified queue-engine stream) ──
  if (types.has('queue')) {
    const queueRead = readQueueEntries({
      event: q('event') || undefined,
      agencyId: q('agencyId') || undefined,
      branchId: q('branchId') || undefined,
      serviceId: q('serviceId') || undefined,
      counterId: q('counterId') || undefined,
      ticketId: q('ticketId') || undefined,
      ticketNumber: q('ticketNumber') || undefined,
      source: q('source') || undefined,
      status: q('status') || undefined,
      origin: q('origin') || undefined,
      platform: q('platform') || undefined,
      sessionId: q('sessionId') || undefined,
      level: q('level') || undefined,
      uid: filters.uid,
      q: filters.q,
      from: from || undefined,
      to: to || undefined,
      limit,
    })
    if (analyze === 'summary') {
      bundle.queue = summarizeQueueEntries(queueRead.entries)
    } else {
      bundle.queue = {
        count: queueRead.entries.length,
        truncated: queueRead.truncated,
        scanned: queueRead.scanned,
        summary: summarizeQueueEntries(queueRead.entries),
        entries: queueRead.entries,
      }
    }
  }

  // ── boot-stalls (0.6.151 — the stuck-loading ingest stream) ─────────────
  // The 0.6.148 pipeline wrote <logRoot>/boot-stalls/<day>.ndjson but the
  // Logs Manager never surfaced it — the recurring "stuck at loading" export
  // arrived WITHOUT the one stream that diagnoses it. Read the day-files
  // directly (ndjson, one report per line) with the same from/to/limit
  // window as every other type.
  if (types.has('boot-stalls')) {
    const dir = path.join(logRoot(), 'boot-stalls')
    const reports: Array<Record<string, unknown>> = []
    let scanned = 0
    try {
      const files = fs.readdirSync(dir).filter((f) => f.endsWith('.ndjson')).sort().reverse()
      for (const f of files) {
        if (reports.length >= limit) break
        // Day-file name filter (fast path) — the per-line ts filter still applies.
        const day = f.replace(/\.ndjson$/, '')
        if (from && day < from) continue
        if (to && day > to) continue
        let text = ''
        try { text = fs.readFileSync(path.join(dir, f), 'utf8') } catch { continue }
        for (const line of text.split('\n').reverse()) {
          if (!line.trim()) continue
          scanned++
          if (reports.length >= limit) break
          try {
            const entry = JSON.parse(line) as Record<string, unknown>
            const ts = typeof entry.ts === 'string' ? entry.ts : ''
            if (from && ts && ts.slice(0, 10) < from) continue
            if (to && ts && ts.slice(0, 10) > to) continue
            reports.push(entry)
          } catch { /* malformed line — skip */ }
        }
      }
    } catch { /* directory missing = no reports yet */ }
    bundle['boot-stalls'] = {
      count: reports.length,
      truncated: reports.length >= limit,
      scanned,
      note: 'One line per stuck boot. reason + apiHealth.ok discriminate client-side (chunk/hydration) vs server-side stalls; chunkFail.url + chunkFail.status=404 fingerprints a deploy that invalidated the booting build.',
      entries: reports,
    }
  }

  // ── Render ──
  // 0.6.93 — the filename stamp used to be UTC, which made a freshly downloaded
  // file look hours older than the wall clock. Now it uses the viewer timezone.
  const stamp = (localStamp(new Date()) || new Date().toISOString().slice(0, 19)).replace(/[:T ]/g, '-')
  const base = `blasti-logs_${[...types].join('+')}_${rangeLabel}_${stamp}`

  if (format === 'json') {
    return new Response(JSON.stringify(bundle, null, 2), {
      status: 200,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="${base}.json"`,
        'Cache-Control': 'no-store',
      },
    })
  }

  if (format === 'ndjson') {
    const scan = bundle.raw as { entries: RawExportEntry[] } | undefined
    const lines = (scan?.entries ?? []).map((e) => JSON.stringify(e))
    return new Response(lines.join('\n') + '\n', {
      status: 200,
      headers: {
        'Content-Type': 'application/x-ndjson; charset=utf-8',
        'Content-Disposition': `attachment; filename="${base}.ndjson"`,
        'Cache-Control': 'no-store',
      },
    })
  }

  if (format === 'csv') {
    const type = [...types][0]
    const COLS: Record<string, readonly string[]> = {
      // 0.6.93 — every timestamped type gains a *Local column (viewer timezone,
      // "YYYY-MM-DD HH:mm:ss") next to the raw UTC value so spreadsheet readers
      // never have to do UTC-offset math by hand.
      errors: ['fp', 'tag', 'level', 'severity', 'severityScore', 'count', 'firstSeen', 'lastSeen', 'firstSeenLocal', 'lastSeenLocal', 'message', 'platforms', 'roles', 'uids', 'devices', 'triggers'],
      daily: ['platform', 'date', 'bytes', 'totals.entries', 'totals.errors', 'totals.warns', 'totals.accounts', 'updatedAt'],
      raw: ['ts', 'tsLocal', 'level', 'tag', 'message', 'uid', 'username', 'role', 'platform', 'appVersion', 'device', 'file'],
      agent: ['createdAt', 'createdAtLocal', 'action', 'status', 'summary', 'refType', 'refId', 'actor', 'provider', 'durationMs'],
      server: ['ts', 'tsLocal', 'source', 'level', 'message'],
      transactions: ['ts', 'tsLocal', 'stage', 'txType', 'status', 'amount', 'method', 'origin', 'ref', 'checkoutId', 'uid', 'username', 'role', 'agencyId', 'platform', 'appVersion', 'message'],
      queue: ['ts', 'tsLocal', 'event', 'message', 'ticketId', 'ticketNumber', 'source', 'status', 'counterId', 'counterName', 'serviceId', 'serviceName', 'agencyId', 'branchId', 'uid', 'username', 'role', 'platform', 'appVersion', 'origin', 'waitMs', 'serviceMs'],
      'boot-stalls': ['ts', 'tsLocal', 'reason', 'appVersion', 'bootReloads', 'online', 'viewState', 'sessionState', 'pageMs', 'healthOk', 'healthStatus', 'healthVerdict', 'chunkUrl', 'chunkStatus', 'ua', 'href'],
    }
    const rowsOf = (b: Record<string, unknown>): Array<Record<string, unknown>> => {
      if (type === 'errors') {
        const sec = b.errors as { bugs?: Array<Record<string, unknown>> } | undefined
        return (sec?.bugs ?? []).map((bug) => ({
          ...bug,
          firstSeenLocal: localStamp(bug.firstSeen as string | undefined),
          lastSeenLocal: localStamp(bug.lastSeen as string | undefined),
          platforms: ((bug.affected as { platforms?: string[] })?.platforms ?? []).join('|'),
          roles: ((bug.affected as { roles?: string[] })?.roles ?? []).join('|'),
          uids: ((bug.affected as { uids?: string[] })?.uids ?? []).join('|'),
          devices: ((bug.affected as { devices?: string[] })?.devices ?? []).join('|'),
          triggers: ((bug.affected as { triggers?: string[] })?.triggers ?? []).join('|'),
          affected: undefined,
          samples: undefined,
        }))
      }
      if (type === 'daily') {
        const sec = b.daily as { files?: Array<Record<string, unknown>> } | undefined
        return (sec?.files ?? []).map((f) => {
          const content = (f.content ?? {}) as { totals?: Record<string, unknown>; updatedAt?: string }
          return {
            platform: f.platform, date: f.date, bytes: f.bytes,
            'totals.entries': content.totals?.entries, 'totals.errors': content.totals?.errors,
            'totals.warns': content.totals?.warns, 'totals.accounts': content.totals?.accounts,
            updatedAt: content.updatedAt,
          }
        })
      }
      if (type === 'raw') return (((b.raw as { entries?: RawExportEntry[] })?.entries ?? []) as unknown as Array<Record<string, unknown>>).map((e) => ({ ...e, tsLocal: localStamp(e.ts as string) }))
      if (type === 'agent') return (((b.agent as { rows?: unknown[] })?.rows ?? []) as Array<Record<string, unknown>>).map((r) => ({ ...r, createdAtLocal: localStamp(r.createdAt as string | Date) }))
      if (type === 'transactions') return (((b.transactions as { entries?: Array<Record<string, unknown>> })?.entries ?? []) as unknown as Array<Record<string, unknown>>).map((e) => ({ ...e, tsLocal: localStamp(e.ts as string) }))
      if (type === 'queue') return (((b.queue as { entries?: Array<Record<string, unknown>> })?.entries ?? []) as unknown as Array<Record<string, unknown>>).map((e) => ({ ...e, tsLocal: localStamp(e.ts as string) }))
      if (type === 'boot-stalls') {
        return (((b['boot-stalls'] as { entries?: Array<Record<string, unknown>> })?.entries ?? [])).map((e) => {
          const h = (e.apiHealth ?? {}) as Record<string, unknown>
          const cf = (e.chunkFail ?? {}) as Record<string, unknown>
          return {
            ...e,
            tsLocal: localStamp(e.ts as string),
            healthOk: h.ok === true ? 'true' : h.ok === false ? 'false' : '',
            healthStatus: h.status ?? '',
            healthVerdict: h.verdict ?? '',
            chunkUrl: cf.url ?? '',
            chunkStatus: cf.status ?? '',
          }
        })
      }
      // server — flatten the per-source entries
      const snap = b.server as { sources?: Array<{ id: string; entries: Array<Record<string, unknown>> }> } | undefined
      return (snap?.sources ?? []).flatMap((s) => (s.entries ?? []).map((e) => ({ ...e, source: e.source ?? s.id, tsLocal: localStamp(e.ts as string) })))
    }
    const rows = rowsOf(bundle)
    const lines = [COLS[type].join(',')]
    for (const row of rows) lines.push(COLS[type].map((col) => csvCell(row[col])).join(','))
    // UTF-8 BOM → Excel renders Arabic messages correctly.
    return new Response('\uFEFF' + lines.join('\r\n'), {
      status: 200,
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': `attachment; filename="${base}.csv"`,
        'Cache-Control': 'no-store',
      },
    })
  }

  // ── markdown ──
  const s = bundle.summary as ReturnType<typeof analysisSummary>
  const md: string[] = [
    '# BLASTI Logs Export',
    '',
    `- Generated: ${dualTs(bundle.generatedAt as string)}`,
    `- Timezone: ${tz} (${tzOffsetLabel}) — timestamps below render as "local / UTC"; stored values are raw UTC (Z)`,
    `- Log types: ${[...types].join(', ')}`,
    `- Analyze mode: ${analyze}`,
    `- Time range: ${rangeLabel}${from ? ` (from ${from})` : ''}${to ? ` (to ${to})` : ''}`,
    `- Filters: ${JSON.stringify(filters)}`,
    `- Tracked bugs: ${s.totalErrors} (last 24h: ${s.last24h})`,
    `- By severity: ${Object.entries(s.bySeverity).map(([k, v]) => `${k}=${v}`).join(', ')}`,
    `- By platform: ${Object.entries(s.byPlatform).map(([k, v]) => `${k}=${v}`).join(', ')}`,
    `- By trigger: ${Object.entries(s.byTrigger).map(([k, v]) => `${k}=${v}`).join(', ') || 'n/a'}`,
    '',
    '---',
    '',
  ]
  if (types.has('errors')) {
    const sec = bundle.errors as { total: number; bugs?: Array<Record<string, unknown>>; topBugs?: Array<Record<string, unknown>> }
    const bugs = (sec.bugs ?? sec.topBugs ?? []) as Array<{
      severity: string; tag: string; count: number; fp: string; level: string; message: string
      firstSeen?: string; lastSeen: string; affected?: Record<string, string[] | undefined>
    }>
    md.push(`## Errors — ${sec.total} tracked bug(s), showing ${bugs.length}`, '')
    for (const b of bugs) {
      md.push(
        `### [${b.severity}] ${b.tag} — ${b.count} hit(s)`,
        '',
        `- Fingerprint: \`${b.fp}\` · Level: ${b.level} · Last seen: ${dualTs(b.lastSeen)}`,
        b.affected ? `- Platforms: ${(b.affected.platforms ?? []).join(', ')} · Roles: ${(b.affected.roles ?? []).join(', ')} · Triggers: ${(b.affected.triggers ?? []).join(', ') || 'n/a'}` : '',
        b.affected ? `- Devices: ${(b.affected.devices ?? []).slice(0, 5).join(' | ')}` : '',
        '',
        'Latest message:',
        '```',
        b.message,
        '```',
        '',
      )
    }
  }
  if (types.has('daily')) {
    const sec = bundle.daily as { count: number; truncated: boolean; files: Array<{ platform: string; date: string; bytes: number; content?: { totals?: Record<string, number>; updatedAt?: string } }> }
    md.push(`## Daily aggregates — ${sec.count} file(s)${sec.truncated ? ' (truncated)' : ''}`, '')
    for (const f of sec.files) {
      const t = f.content?.totals
      md.push(`### ${f.platform} · ${f.date}`, '', t ? `- entries=${t.entries} errors=${t.errors} warns=${t.warns} accounts=${t.accounts}` : '- (no content)', '')
    }
  }
  if (types.has('raw')) {
    const sec = bundle.raw as { entries?: RawExportEntry[]; scanned?: number; truncated?: boolean }
    const entries = sec.entries ?? []
    md.push(`## Raw entries — ${entries.length} row(s)${sec.truncated ? ' (TRUNCATED — raise the row limit)' : ''}`, '')
    for (const e of entries.slice(0, 500)) {
      md.push(`- \`${dualTs(e.ts)}\` **${e.level}** [${e.tag}] (${e.platform}${e.uid ? ` · ${e.uid}` : ''}${e.role ? ` · ${e.role}` : ''}) ${e.message.replace(/\n/g, ' ').slice(0, 400)}`)
    }
    md.push('')
  }
  if (types.has('agent')) {
    const sec = bundle.agent as { count?: number; total?: number; errors?: number; byAction?: Record<string, number>; rows?: Array<{ createdAt: Date | string; action: string; status: string; summary: string; actor: string; provider?: string | null; durationMs?: number | null }> }
    if (sec.rows) {
      md.push(`## Translation agent trail — ${sec.count} row(s)`, '')
      for (const r of sec.rows) {
        md.push(`- \`${dualTs(r.createdAt)}\` **${r.action}** · ${r.status.toUpperCase()} — ${r.summary.slice(0, 300)}`)
      }
      md.push('')
    } else {
      md.push(`## Translation agent trail — total ${sec.total ?? 0}, errors ${sec.errors ?? 0}`, '', `Actions: ${JSON.stringify(sec.byAction ?? {})}`, '')
    }
  }
  if (types.has('server')) {
    const sec = bundle.server as { journalAvailable: boolean; sources: Array<{ id: string; kind: string; available: boolean; count: number; truncated: boolean; entries: Array<{ ts: string; source: string; level: string; message: string }> }>; errors: Array<{ id: string; error: string }> }
    md.push(`## Server logs — journal ${sec.journalAvailable ? 'available' : 'NOT available'}`, '')
    for (const e of sec.errors) md.push(`- ⚠ ${e.id}: ${e.error}`)
    for (const src of sec.sources) {
      md.push(`### ${src.id} (${src.kind}) — ${src.count} line(s)${src.truncated ? ' (truncated)' : ''}${src.available ? '' : ' · UNAVAILABLE'}`, '')
      for (const e of src.entries.slice(0, 300)) {
        md.push(`- \`${dualTs(e.ts)}\` **${e.level}** ${e.message.replace(/\n/g, ' ').slice(0, 300)}`)
      }
      md.push('')
    }
  }
  if (types.has('transactions')) {
    const sec = bundle.transactions as { count?: number; truncated?: boolean; entries?: Array<{ ts: string; stage: string; txType?: string; status?: string; amount?: number; origin: string; ref?: string; checkoutId?: string; uid?: string | null; message: string }> ; summary?: { byType?: Record<string, number> } }
    md.push(`## Transaction events — ${sec.count ?? 0} row(s)${sec.truncated ? ' (TRUNCATED)' : ''}`, '')
    md.push(`- By type: ${Object.entries(sec.summary?.byType ?? {}).map(([k, v]) => `${k}=${v}`).join(', ') || 'n/a'}`, '')
    for (const e of (sec.entries ?? []).slice(0, 500)) {
      md.push(`- \`${dualTs(e.ts)}\` **${e.stage}** ${e.txType ?? ''}${e.amount !== undefined ? ` ${e.amount} DA` : ''}${e.origin === 'server' ? ' [server]' : ''}${e.ref ? ` ref=${e.ref}` : ''}${e.uid ? ` uid=${e.uid}` : ''} — ${e.message.replace(/\n/g, ' ').slice(0, 300)}`)
    }
    md.push('')
  }
  if (types.has('queue')) {
    const sec = bundle.queue as { count?: number; truncated?: boolean; entries?: Array<{ ts: string; event: string; source?: string; status?: string; ticketNumber?: string; counterName?: string; origin: string; message: string }> ; summary?: { byEvent?: Record<string, number> } }
    md.push(`## Queue events — ${sec.count ?? 0} row(s)${sec.truncated ? ' (TRUNCATED)' : ''}`, '')
    md.push(`- By event: ${Object.entries(sec.summary?.byEvent ?? {}).map(([k, v]) => `${k}=${v}`).join(', ') || 'n/a'}`, '')
    for (const e of (sec.entries ?? []).slice(0, 500)) {
      md.push(`- \`${dualTs(e.ts)}\` **${e.event}**${e.ticketNumber ? ` ticket=${e.ticketNumber}` : ''}${e.counterName ? ` counter=${e.counterName}` : ''}${e.source ? ` src=${e.source}` : ''}${e.status ? ` status=${e.status}` : ''}${e.origin === 'server' ? ' [server]' : ''} — ${e.message.replace(/\n/g, ' ').slice(0, 300)}`)
    }
    md.push('')
  }
  if (types.has('boot-stalls')) {
    // 0.6.151 — the stuck-loading ingest stream, surfaced in the report so
    // "read the logs" answers "WHERE did the boot stall" without any user
    // interaction: reason + health verdict + the dead chunk fingerprint.
    const sec = bundle['boot-stalls'] as { count?: number; truncated?: boolean; scanned?: number; entries?: Array<Record<string, unknown>> }
    const entries = (sec.entries ?? []) as Array<{
      ts?: string; reason?: string; appVersion?: string; bootReloads?: number; viewState?: string; sessionState?: string
      apiHealth?: { ok?: boolean; status?: number | null; error?: string; verdict?: string }
      chunkFail?: { url?: string; status?: number | null } | null
    }>
    const healthOkCount = entries.filter((e) => e.apiHealth?.ok === true).length
    const healthDownCount = entries.filter((e) => e.apiHealth && e.apiHealth.ok === false).length
    const chunk404Count = entries.filter((e) => e.chunkFail?.status === 404).length
    md.push(`## Boot stalls (stuck-loading reports) — ${sec.count ?? 0} report(s)${sec.truncated ? ' (TRUNCATED — raise the limit)' : ''}`, '')
    md.push(`- Verdict split: health OK while stalled (client-side: chunk/hydration/render) = ${healthOkCount} · health DOWN while stalled (server unreachable/degraded) = ${healthDownCount} · dead-chunk 404 (deploy invalidated the booting build) = ${chunk404Count}`, '')
    for (const e of entries.slice(0, 300)) {
      const h = e.apiHealth ?? {}
      const cf = e.chunkFail
      md.push(
        `- \`${dualTs(e.ts ?? '')}\` **${e.reason ?? '?'}** v${e.appVersion ?? '?'} — reloads=${e.bootReloads ?? 0} view=${e.viewState ?? '?'} session=${e.sessionState ?? '?'}` +
          ` · health=${h.ok === true ? 'OK' : h.ok === false ? `DOWN(${h.status ?? (h.error ? String(h.error).slice(0, 60) : 'no-answer')})` : 'unprobed'}` +
          (cf?.url ? ` · chunk=${cf.url}${cf.status ? ` (HTTP ${cf.status})` : ''}` : ''),
      )
    }
    md.push('')
  }

  return new Response(md.filter((l) => l !== undefined).join('\n'), {
    status: 200,
    headers: {
      'Content-Type': 'text/markdown; charset=utf-8',
      'Content-Disposition': `attachment; filename="${base}.md"`,
      'Cache-Control': 'no-store',
    },
  })
})

// ─── Transaction event stream (0.6.81) — the Logs Manager "Transactions" tab ─
//
// GET /api/logs/transactions?stage=&txType=&status=&origin=&uid=&agencyId=
//                          &ref=&checkoutId=&q=&from=&to=&limit=
//
// Reads the unified cross-account stream (logs/_transactions/<date>.ndjson)
// that BOTH the client funnel logger (mirrored by the ingest route) and the
// server-side payment mutations (tx-log.ts) write to. Returns the newest
// entries + KPI aggregation + per-transaction funnels.

app.get('/transactions', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const q = (name: string) => (c.req.query(name) || '').trim()
  const limitRaw = Number(q('limit')) || 0
  const filters: TxFilters = {
    stage: q('stage') || undefined,
    txType: q('txType') || undefined,
    status: q('status') || undefined,
    origin: q('origin') || undefined,
    uid: q('uid') || undefined,
    agencyId: q('agencyId') || undefined,
    ref: q('ref') || undefined,
    checkoutId: q('checkoutId') || undefined,
    q: q('q') || undefined,
    from: q('from') || undefined,
    to: q('to') || undefined,
    limit: Math.max(1, Math.min(limitRaw || 600, 5_000)),
  }
  const read = readTxEntries(filters)
  const summary = summarizeTxEntries(read.entries)
  return c.json({
    success: true,
    entries: read.entries,
    scanned: read.scanned,
    files: read.files,
    truncated: read.truncated,
    summary,
  })
})

// ─── Boot-stall stream (0.6.151) — the Logs Manager "Boot Stalls" tab ───────
//
// GET /api/logs/boot-stalls?reason=&health=&version=&q=&from=&to=&limit=
//
// Reads the stuck-loading ingest stream (<logRoot>/boot-stalls/<day>.ndjson)
// written by POST /api/diagnostics/boot-stall. Returns the newest reports +
// a small KPI summary (client-vs-server verdict split + deploy fingerprint
// count) so "stuck at loading" investigations start with data, not guesses.

app.get('/boot-stalls', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const q = (name: string) => (c.req.query(name) || '').trim()
  const limit = Math.max(1, Math.min(Number(q('limit')) || 400, 5_000))
  const from = q('from') || undefined
  const to = q('to') || undefined
  const reasonFilter = q('reason') || undefined
  const healthFilter = q('health') || undefined // 'ok' | 'down'
  const versionFilter = q('appVersion') || undefined
  const qText = (q('q') || '').toLowerCase()

  const dir = path.join(logRoot(), 'boot-stalls')
  const entries: Array<Record<string, unknown>> = []
  let scanned = 0
  let files = 0
  try {
    const dayFiles = fs.readdirSync(dir).filter((f) => f.endsWith('.ndjson')).sort().reverse()
    for (const f of dayFiles) {
      if (entries.length >= limit) break
      const day = f.replace(/\.ndjson$/, '')
      if (from && day < from) continue
      if (to && day > to) continue
      files++
      let text = ''
      try { text = fs.readFileSync(path.join(dir, f), 'utf8') } catch { continue }
      for (const line of text.split('\n').reverse()) {
        if (!line.trim()) continue
        scanned++
        if (entries.length >= limit) break
        try {
          const e = JSON.parse(line) as Record<string, unknown>
          const ts = typeof e.ts === 'string' ? e.ts : ''
          if (from && ts && ts.slice(0, 10) < from) continue
          if (to && ts && ts.slice(0, 10) > to) continue
          if (reasonFilter && e.reason !== reasonFilter) continue
          const health = (e.apiHealth ?? {}) as Record<string, unknown>
          if (healthFilter === 'ok' && health.ok !== true) continue
          if (healthFilter === 'down' && health.ok !== false) continue
          if (versionFilter && e.appVersion !== versionFilter) continue
          if (qText) {
            const hay = JSON.stringify(e).toLowerCase()
            if (!hay.includes(qText)) continue
          }
          entries.push(e)
        } catch { /* malformed line — skip */ }
      }
    }
  } catch { /* directory missing = no reports yet */ }

  // KPI summary over the RETURNED window (mirrors the queue/transactions shape).
  const healthOk = entries.filter((e) => ((e.apiHealth ?? {}) as Record<string, unknown>).ok === true).length
  const healthDown = entries.filter((e) => ((e.apiHealth ?? {}) as Record<string, unknown>).ok === false).length
  const chunk404 = entries.filter((e) => ((e.chunkFail ?? {}) as Record<string, unknown>).status === 404).length
  const byReason: Record<string, number> = {}
  const byVersion: Record<string, number> = {}
  for (const e of entries) {
    const r = typeof e.reason === 'string' ? e.reason : '?'
    byReason[r] = (byReason[r] ?? 0) + 1
    const v = typeof e.appVersion === 'string' && e.appVersion ? e.appVersion : '?'
    byVersion[v] = (byVersion[v] ?? 0) + 1
  }
  const last24h = entries.filter((e) => typeof e.ts === 'string' && Date.now() - new Date(e.ts as string).getTime() < 24 * 3_600_000).length

  return c.json({
    success: true,
    entries,
    scanned,
    files,
    truncated: entries.length >= limit,
    summary: {
      total: entries.length,
      last24h,
      healthOk,
      healthDown,
      chunk404,
      byReason,
      byVersion,
    },
  })
})

// ─── Device event stream (0.6.88) — the Logs Manager "Devices" tab ──────────
//
// GET /api/logs/devices?event=&deviceId=&agencyId=&origin=&platform=
//                     &deviceType=&sessionId=&level=&uid=&q=&from=&to=&limit=
//
// Reads the unified cross-account stream (logs/_devices/<date>.ndjson)
// that BOTH the client device logger (mirrored by the ingest route) and the
// server-side device/pairing/kiosk mutations (device-event-log.ts) write to.
// Returns the newest entries + KPI aggregation + per-device timelines.

app.get('/devices', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const q = (name: string) => (c.req.query(name) || '').trim()
  const limitRaw = Number(q('limit')) || 0
  const filters: DeviceFilters = {
    event: q('event') || undefined,
    deviceId: q('deviceId') || undefined,
    agencyId: q('agencyId') || undefined,
    uid: q('uid') || undefined,
    origin: q('origin') || undefined,
    platform: q('platform') || undefined,
    deviceType: q('deviceType') || undefined,
    sessionId: q('sessionId') || undefined,
    level: q('level') || undefined,
    q: q('q') || undefined,
    from: q('from') || undefined,
    to: q('to') || undefined,
    limit: Math.max(1, Math.min(limitRaw || 600, 5_000)),
  }
  const read = readDeviceEntries(filters)
  const summary = summarizeDeviceEntries(read.entries)
  return c.json({
    success: true,
    entries: read.entries,
    scanned: read.scanned,
    files: read.files,
    truncated: read.truncated,
    summary,
  })
})

// ─── Queue event stream (0.6.94) — the Logs Manager "Queue" tab ─────────────
//
// GET /api/logs/queue?event=&agencyId=&branchId=&serviceId=&counterId=
//                   &ticketId=&ticketNumber=&source=&status=&origin=&platform=
//                   &sessionId=&level=&uid=&q=&from=&to=&limit=
//
// Reads the unified cross-account stream (logs/_queue/<date>.ndjson) that
// BOTH the client queue logger (mirrored by the ingest route) and the
// server-side queue-engine mutations (queue-event-log.ts) write to. Returns
// the newest entries + KPI aggregation + per-ticket / per-counter timelines.

app.get('/queue', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const q = (name: string) => (c.req.query(name) || '').trim()
  const limitRaw = Number(q('limit')) || 0
  const filters: QueueFilters = {
    event: q('event') || undefined,
    agencyId: q('agencyId') || undefined,
    branchId: q('branchId') || undefined,
    serviceId: q('serviceId') || undefined,
    counterId: q('counterId') || undefined,
    ticketId: q('ticketId') || undefined,
    ticketNumber: q('ticketNumber') || undefined,
    source: q('source') || undefined,
    status: q('status') || undefined,
    origin: q('origin') || undefined,
    platform: q('platform') || undefined,
    sessionId: q('sessionId') || undefined,
    level: q('level') || undefined,
    uid: q('uid') || undefined,
    q: q('q') || undefined,
    from: q('from') || undefined,
    to: q('to') || undefined,
    limit: Math.max(1, Math.min(limitRaw || 600, 5_000)),
  }
  const read = readQueueEntries(filters)
  const summary = summarizeQueueEntries(read.entries)
  return c.json({
    success: true,
    entries: read.entries,
    scanned: read.scanned,
    files: read.files,
    truncated: read.truncated,
    summary,
  })
})

/** GET /api/logs/analysis/errors/:fp — full detail for ONE bug. */
app.get('/analysis/errors/:fp', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const rec = getError(c.req.param('fp').replace(/[^a-f0-9]/gi, ''))
  if (!rec) return c.json({ success: false, error: 'Error fingerprint not found' }, 404)
  return c.json({ success: true, error: rec })
})

/** PATCH /api/logs/analysis/errors/:fp — update developer triage status & note. */
app.patch('/analysis/errors/:fp', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const fp = c.req.param('fp').replace(/[^a-f0-9]/gi, '')
  const body = await c.req.json().catch(() => ({})) as { status?: string; note?: string; resolvedVersion?: string }
  const allowedStatus = new Set(['open', 'investigating', 'resolved', 'ignored'])
  const status = body.status && allowedStatus.has(body.status) ? (body.status as BugStatus) : undefined
  const updated = updateErrorTriage(fp, {
    ...(status ? { status } : {}),
    ...(typeof body.note === 'string' ? { note: body.note } : {}),
    ...(typeof body.resolvedVersion === 'string' ? { resolvedVersion: body.resolvedVersion } : {}),
  })
  if (!updated) return c.json({ success: false, error: 'Error fingerprint not found' }, 404)
  return c.json({ success: true, error: updated, summary: analysisSummary() })
})

/**
 * GET /api/logs/analysis — the filtered, severity-sorted error index.
 * Filters: uid, platform, role, appVersion, device, severity, minCount,
 *          q (text), from, to (YYYY-MM-DD), limit.
 */
app.get('/analysis', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const result = queryErrors(analysisFiltersFromQuery(c))
  return c.json({ success: true, ...result, summary: analysisSummary() })
})

// ─── 0.7.24 — Logs Manager CLEANUP (SUPER_ADMIN + password re-auth) ──────────
// The launch-day cleanup + rolling-retention engine:
//   GET  /cleanup/preview?olderThanDays=30 — per-scope file/byte/row counts so
//          the UI can show exactly what a cleanup would remove
//   POST /cleanup                          — { mode: 'older'|'all',
//          olderThanDays?, password } — deletes EVERYTHING the Logs Manager
//          owns, without exception:
//            · account vault folders (UID / anon-* / device-* / admin-* /
//              user-* — every platform stream + legacy files + manual snaps)
//            · _analysis (error index) + _daily (daily aggregates)
//            · _transactions / _devices / _queue event streams
//            · VPS deploy-log files under STORAGE_ROOT/logs
//            · AuditLog DB rows (all — or older than the retention cutoff)
//            · systemd journal (journalctl --vacuum-time, best-effort)
//   Safety: requires the SUPER_ADMIN's PASSWORD (fresh re-auth, not just the
//   session cookie) + an explicit mode; 'all' additionally requires
//   confirm === 'WIPE-LOGS'. The cleanup itself is recorded in AuditLog AFTER
//   the purge, so the record survives the wipe.

const LOG_STREAM_DIRS = ['_analysis', '_daily', '_transactions', '_devices', '_queue', '_monitoring', 'boot-stalls'] as const
const LOG_STREAM_DIR_SET = new Set<string>(LOG_STREAM_DIRS)
const MAX_OLDER_THAN_DAYS = 3650

interface ScopeStats { files: number; bytes: number; oldestAt: string | null }

function dirStats(dir: string, cutoffMs: number | null): ScopeStats {
  const out: ScopeStats = { files: 0, bytes: 0, oldestAt: null }
  const walk = (p: string) => {
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(p, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = path.join(p, e.name)
      if (e.isDirectory()) { walk(full); continue }
      if (!e.isFile()) continue
      let st: fs.Stats
      try { st = fs.statSync(full) } catch { continue }
      if (cutoffMs !== null && st.mtimeMs > cutoffMs) continue
      out.files++
      out.bytes += st.size
      const iso = st.mtime.toISOString()
      if (!out.oldestAt || iso < out.oldestAt) out.oldestAt = iso
    }
  }
  walk(dir)
  return out
}

/** Delete files (recursively) older than cutoffMs — null deletes everything. */
function purgeDir(dir: string, cutoffMs: number | null): { files: number; bytes: number } {
  let files = 0
  let bytes = 0
  const walk = (p: string) => {
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(p, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = path.join(p, e.name)
      if (e.isDirectory()) { walk(full); continue }
      if (!e.isFile()) continue
      let st: fs.Stats
      try { st = fs.statSync(full) } catch { continue }
      if (cutoffMs !== null && st.mtimeMs > cutoffMs) continue
      try {
        bytes += st.size
        fs.unlinkSync(full)
        files++
      } catch { /* raced */ }
    }
  }
  walk(dir)
  if (cutoffMs === null) {
    // full wipe — the whole tree goes away (streams start fresh)
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* raced */ }
  } else {
    // prune empty subdirectories left behind by the retention sweep
    const prune = (p: string) => {
      try {
        for (const e of fs.readdirSync(p, { withFileTypes: true })) {
          if (e.isDirectory()) prune(path.join(p, e.name))
        }
        if (fs.readdirSync(p).length === 0 && path.resolve(p) !== path.resolve(dir)) {
          fs.rmdirSync(p)
        } else if (fs.readdirSync(p).length === 0 && path.resolve(p) === path.resolve(dir)) {
          // keep the root dir itself — streams recreate children lazily
        }
      } catch { /* raced */ }
    }
    prune(dir)
  }
  return { files, bytes }
}

async function vacuumJournal(days: number): Promise<{ ok: boolean; detail: string }> {
  // 'all' → vacuum to 1 second (journal keeps its own active-file minimum);
  // 'older' → vacuum to N days. Best-effort: needs root on most VPS setups.
  const spec = days <= 0 ? '1s' : `${days}d`
  try {
    await execFileAsync('journalctl', ['--vacuum-time=' + spec], { timeout: 30_000 })
    return { ok: true, detail: `journalctl --vacuum-time=${spec}` }
  } catch (err) {
    return { ok: false, detail: String((err as Error).message || err).slice(0, 200) }
  }
}

app.get('/cleanup/preview', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const daysRaw = Number(c.req.query('olderThanDays') ?? 30)
  const olderThanDays = Number.isFinite(daysRaw) && daysRaw >= 1
    ? Math.min(Math.floor(daysRaw), MAX_OLDER_THAN_DAYS)
    : 30
  const cutoffMs = Date.now() - olderThanDays * 24 * 60 * 60 * 1000
  const root = logRoot()

  // Account vault only — exclude internal stream directories so they are NEVER
  // double-counted (boot-stalls doesn't start with '_', so check LOG_STREAM_DIR_SET too).
  const addStats = (acc: ScopeStats, s: ScopeStats) => {
    acc.files += s.files
    acc.bytes += s.bytes
    if (s.oldestAt && (!acc.oldestAt || s.oldestAt < acc.oldestAt)) acc.oldestAt = s.oldestAt
  }
  const vaultAll: ScopeStats = { files: 0, bytes: 0, oldestAt: null }
  const vaultOlder: ScopeStats = { files: 0, bytes: 0, oldestAt: null }
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      const full = path.join(root, e.name)
      if (e.isDirectory()) {
        if (e.name.startsWith('_') || LOG_STREAM_DIR_SET.has(e.name)) continue
        addStats(vaultAll, dirStats(full, null))
        addStats(vaultOlder, dirStats(full, cutoffMs))
      } else if (e.isFile() && e.name.endsWith('.ndjson')) {
        try {
          const st = fs.statSync(full)
          const iso = st.mtime.toISOString()
          vaultAll.files++
          vaultAll.bytes += st.size
          if (!vaultAll.oldestAt || iso < vaultAll.oldestAt) vaultAll.oldestAt = iso
          if (st.mtimeMs <= cutoffMs) {
            vaultOlder.files++
            vaultOlder.bytes += st.size
            if (!vaultOlder.oldestAt || iso < vaultOlder.oldestAt) vaultOlder.oldestAt = iso
          }
        } catch { /* raced */ }
      }
    }
  } catch { /* root missing */ }

  const streams: Record<string, ScopeStats> = {}
  const streamsOlder: Record<string, ScopeStats> = {}
  for (const d of LOG_STREAM_DIRS) {
    const dir = path.join(root, d)
    streams[d] = dirStats(dir, null)
    streamsOlder[d] = dirStats(dir, cutoffMs)
  }
  const deployLogsDirPath = path.join(STORAGE_ROOT, 'logs')
  const deployLogs = dirStats(deployLogsDirPath, null)
  const deployLogsOlder = dirStats(deployLogsDirPath, cutoffMs)

  let auditTotal = 0
  let auditOlder = 0
  let auditOldest: string | null = null
  try {
    auditTotal = await db.auditLog.count()
    auditOlder = await db.auditLog.count({ where: { createdAt: { lt: new Date(cutoffMs) } } })
    const oldest = await db.auditLog.findFirst({ orderBy: { createdAt: 'asc' }, select: { createdAt: true } })
    auditOldest = oldest?.createdAt?.toISOString() ?? null
  } catch { /* DB unavailable — counts stay 0 */ }

  let journalAvailable = false
  try {
    await execFileAsync('journalctl', ['--version'], { timeout: 5_000 })
    journalAvailable = true
  } catch { journalAvailable = false }

  return c.json({
    success: true,
    data: {
      olderThanDays,
      scopes: {
        vault: { all: vaultAll, older: vaultOlder },
        streams,
        streamsOlder,
        deployLogs,
        deployLogsOlder,
      },
      auditDb: { total: auditTotal, older: auditOlder, oldestAt: auditOldest },
      journalAvailable,
      protectedScopes: ['backups', 'uploads/media storage', 'application database', 'app versions'],
    },
  })
})

app.post('/cleanup', async (c) => {
  const user = await requireRole(c, 'SUPER_ADMIN').catch(() => null)
  if (!user) {
    const err = authErrorResponse(new AuthError('Super-admin access required', 403))
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const body = await c.req.json().catch(() => null) as {
    mode?: string
    olderThanDays?: number
    password?: string
    confirm?: string
  } | null
  if (!body || (body.mode !== 'older' && body.mode !== 'all')) {
    return c.json({ success: false, error: 'mode must be "older" or "all"' }, 400)
  }
  // PASSWORD RE-AUTH — the session alone is not enough for a destructive purge.
  if (typeof body.password !== 'string' || body.password.length === 0) {
    return c.json({ success: false, error: 'Admin password is required' }, 401)
  }
  const acct = await db.user.findUnique({
    where: { id: user.id },
    select: { passwordHash: true },
  })
  if (!acct?.passwordHash) {
    return c.json({ success: false, error: 'Admin account has no password set' }, 403)
  }
  const passwordOk = await verifyPassword(body.password, acct.passwordHash)
  if (!passwordOk) {
    return c.json({ success: false, error: 'Invalid admin password' }, 403)
  }
  if (body.mode === 'all' && body.confirm !== 'WIPE-LOGS') {
    return c.json({ success: false, error: 'Full wipe requires confirm === "WIPE-LOGS"' }, 400)
  }

  const olderThanDays = body.mode === 'older'
    ? Math.max(1, Math.min(Math.floor(Number(body.olderThanDays) || 30), MAX_OLDER_THAN_DAYS))
    : 0
  const cutoffMs = body.mode === 'older'
    ? Date.now() - olderThanDays * 24 * 60 * 60 * 1000
    : null
  const root = logRoot()

  const result = {
    mode: body.mode as 'older' | 'all',
    olderThanDays: body.mode === 'older' ? olderThanDays : null,
    vaultFiles: 0,
    vaultBytes: 0,
    streamFiles: 0,
    streamBytes: 0,
    deployLogFiles: 0,
    deployLogBytes: 0,
    auditRowsDeleted: 0,
    journal: null as { ok: boolean; detail: string } | null,
    at: new Date().toISOString(),
  }

  // 1. account vault folders — every directory that is not an internal stream
  try {
    const entries = fs.readdirSync(root, { withFileTypes: true })
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('_') || LOG_STREAM_DIR_SET.has(e.name)) continue
      const res = purgeDir(path.join(root, e.name), cutoffMs)
      result.vaultFiles += res.files
      result.vaultBytes += res.bytes
    }
    // legacy loose ndjson files in the root itself
    const legacy = purgeRootLooseFiles(root, cutoffMs)
    result.vaultFiles += legacy.files
    result.vaultBytes += legacy.bytes
  } catch { /* root missing — nothing to purge */ }

  // 2. internal streams (_analysis / _daily / _transactions / _devices / _queue / _monitoring / boot-stalls)
  for (const d of LOG_STREAM_DIRS) {
    const res = purgeDir(path.join(root, d), cutoffMs)
    result.streamFiles += res.files
    result.streamBytes += res.bytes
  }

  // 3. VPS deploy-log files (STORAGE_ROOT/logs)
  try {
    const res = purgeDir(path.join(STORAGE_ROOT, 'logs'), cutoffMs)
    result.deployLogFiles = res.files
    result.deployLogBytes = res.bytes
  } catch { /* best-effort */ }

  // 4. AuditLog rows — ALL (launch-day wipe) or older-than-cutoff (retention)
  try {
    const del = await db.auditLog.deleteMany(
      cutoffMs === null ? {} : { where: { createdAt: { lt: new Date(cutoffMs) } } },
    )
    result.auditRowsDeleted = del.count
  } catch { /* DB hiccup — files are already gone; report 0 */ }

  // 5. systemd journal — vacuum AFTER the file purge so both sides agree
  result.journal = await vacuumJournal(body.mode === 'all' ? 0 : olderThanDays)

  // 6. the in-memory analyzer holds the OLD fingerprints — reset it so the
  // next flush cannot resurrect the deleted index files
  resetAnalyzerState()

  // 7. record the cleanup AFTER the purge — this audit row intentionally
  // survives the wipe (it is the proof the purge happened)
  try {
    void db.auditLog.create({
      data: {
        userId: user.id,
        action: body.mode === 'all' ? 'LOGS_CLEANUP_ALL' : 'LOGS_CLEANUP_RETENTION',
        entityType: 'LOGS',
        entityId: 'logs-manager',
        details: JSON.stringify(result).slice(0, 2000),
      },
    }).catch(() => {})
  } catch { /* audit row is best-effort */ }

  return c.json({ success: true, data: result })
})

/** Legacy loose YYYY-MM-DD.ndjson files sitting directly in the vault root. */
function purgeRootLooseFiles(root: string, cutoffMs: number | null): { files: number; bytes: number } {
  let files = 0
  let bytes = 0
  try {
    for (const e of fs.readdirSync(root, { withFileTypes: true })) {
      if (!e.isFile() || !e.name.endsWith('.ndjson')) continue
      const full = path.join(root, e.name)
      let st: fs.Stats
      try { st = fs.statSync(full) } catch { continue }
      if (cutoffMs !== null && st.mtimeMs > cutoffMs) continue
      bytes += st.size
      fs.unlinkSync(full)
      files++
    }
  } catch { /* raced */ }
  return { files, bytes }
}

// ─── Admin browsing (SUPER_ADMIN) ────────────────────────────────────────────

/** GET /api/logs — list account folders (with platform breakdown + sizes). */
app.get('/', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const root = logRoot()
  try {
    const folders = fs.readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !d.name.startsWith('_'))
      .map((d) => {
        const dir = path.join(root, d.name)
        let bytes = 0
        let files = 0
        let lastAt: string | null = null
        const platforms: string[] = []
        const walk = (p: string, depth: number) => {
          let entries: fs.Dirent[] = []
          try { entries = fs.readdirSync(p, { withFileTypes: true }) } catch { return }
          for (const e of entries) {
            const full = path.join(p, e.name)
            if (e.isDirectory()) {
              if (depth === 0 && KNOWN_PLATFORMS.has(e.name)) platforms.push(e.name)
              walk(full, depth + 1)
            } else {
              if (e.name.endsWith('.ndjson') || e.name.endsWith('.json')) {
                files += 1
                try { bytes += fs.statSync(full).size } catch { /* raced */ }
              }
              if (e.name.startsWith('meta-')) {
                try {
                  const at = JSON.parse(fs.readFileSync(full, 'utf8')).at
                  if (typeof at === 'string' && (!lastAt || at > lastAt)) lastAt = at
                } catch { /* ignore */ }
              }
            }
          }
        }
        walk(dir, 0)
        return { uid: d.name, files, bytes, lastAt, platforms: platforms.sort() }
      })
      .sort((a, b) => (b.lastAt ?? '').localeCompare(a.lastAt ?? ''))
    return c.json({ success: true, root, folders })
  } catch (err) {
    console.error('[logs] list failed:', err)
    return c.json({ success: false, error: 'Log storage unavailable' }, 500)
  }
})

/** GET /api/logs/:uid — one account folder: platform streams + legacy files. */
app.get('/:uid', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const uid = c.req.param('uid').replace(/[^A-Za-z0-9._-]/g, '')
  const dir = path.join(logRoot(), uid)
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
    const streams: Array<{ platform: string; files: Array<{ file: string; bytes: number; modified: string }> }> = []
    const legacyFiles: Array<{ file: string; bytes: number; modified: string }> = []

    const fileRow = (f: string, full: string) => {
      const st = fs.statSync(full)
      return { file: f, bytes: st.size, modified: st.mtime.toISOString() }
    }

    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory() && KNOWN_PLATFORMS.has(e.name)) {
        const files = fs.readdirSync(full)
          .filter((f) => f.endsWith('.ndjson') || f.endsWith('.json'))
          .map((f) => fileRow(f, path.join(full, f)))
          .sort((a, b) => b.file.localeCompare(a.file))
        streams.push({ platform: e.name, files })
      } else if (e.isFile() && (e.name.endsWith('.ndjson') || e.name.endsWith('.json'))) {
        // Pre-0.6.19 flat layout (or the account-level meta sidecar).
        if (e.name.startsWith('meta-')) continue // per-platform sidecars cover it now
        legacyFiles.push(fileRow(e.name, full))
      }
    }
    streams.sort((a, b) => a.platform.localeCompare(b.platform))
    legacyFiles.sort((a, b) => b.file.localeCompare(a.file))
    return c.json({ success: true, uid, streams, legacyFiles })
  } catch {
    return c.json({ success: false, error: 'No logs for this account' }, 404)
  }
})

/** GET /api/logs/:uid/:platform/:file — raw content from a platform stream. */
app.get('/:uid/:platform/:file', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const uid = c.req.param('uid').replace(/[^A-Za-z0-9._-]/g, '')
  const platform = c.req.param('platform').replace(/[^A-Za-z0-9_-]/g, '')
  const file = c.req.param('file').replace(/[^A-Za-z0-9._-]/g, (ch) => (ch === '-' || ch === '.' ? ch : '_'))
  if (!uid || uid.includes('..') || !platform || !file || file.includes('..') || (!file.endsWith('.ndjson') && !file.endsWith('.json'))) {
    return c.json({ success: false, error: 'Invalid path or file type' }, 400)
  }
  const root = path.resolve(logRoot())
  const target = path.resolve(root, uid, platform, file)
  if (!target.startsWith(root + path.sep)) return c.json({ success: false, error: 'Invalid path' }, 400)
  try {
    const content = fs.readFileSync(target, 'utf8')
    return c.body(content, 200, { 'Content-Type': 'text/plain; charset=utf-8' })
  } catch {
    return c.json({ success: false, error: 'Log file not found' }, 404)
  }
})

/** GET /api/logs/:uid/:file — LEGACY flat-layout raw content (pre-0.6.19). */
app.get('/:uid/:file', async (c) => {
  try { await requireRole(c, 'SUPER_ADMIN') } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
  const uid = c.req.param('uid').replace(/[^A-Za-z0-9._-]/g, '')
  const file = c.req.param('file').replace(/[^A-Za-z0-9._-]/g, (ch) => (ch === '-' || ch === '.' ? ch : '_'))
  if (!uid || uid.includes('..') || !file || file.includes('..') || (!file.endsWith('.ndjson') && !file.endsWith('.json'))) {
    return c.json({ success: false, error: 'Invalid path or file type' }, 400)
  }
  const root = path.resolve(logRoot())
  const target = path.resolve(root, uid, file)
  if (!target.startsWith(root + path.sep)) return c.json({ success: false, error: 'Invalid path' }, 400)
  try {
    const content = fs.readFileSync(target, 'utf8')
    return c.body(content, 200, { 'Content-Type': 'text/plain; charset=utf-8' })
  } catch {
    return c.json({ success: false, error: 'Log file not found' }, 404)
  }
})

// One-time cold-start restore of the analyzer state (last 3 days + index.json).
bootBackfill(logRoot())

export const logRoutes = app
