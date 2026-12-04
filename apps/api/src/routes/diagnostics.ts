// ─── diagnostics routes — client boot-stall ingest + runtime forensics ──────
//
// WHY: the recurring "webapp stuck on the loading screen until the server is
// rebuilt" incident left NO server-side trace — a stuck browser has no auth
// session, so the account log vault never receives anything, and by the time
// someone SSHes in the API has usually been restarted (losing the runtime
// state that caused it). This route gives every stuck client a PUBLIC,
// rate-limited drop box:
//
//   POST /api/diagnostics/boot-stall   — one ndjson line per stuck boot,
//                                        written to <logRoot>/boot-stalls/<YYYY-MM>.ndjson
//                                        and mirrored into an in-memory ring.
//   GET  /api/diagnostics/boot-stall   — SUPER_ADMIN: recent reports + the
//                                        API's own runtime-watchdog snapshot,
//                                        so "are clients stuck?" and "is the
//                                        server degrading?" are answerable in
//                                        one request.
//
// The reporter on the client side (apps/web/src/lib/boot-stall-reporter.ts)
// fires at ~12s of no `__BLASTI_BOOTED__` — BEFORE the inline boot watchdog
// reloads the page at 15s — with { keepalive: true } so the report survives
// the reload it predicts.

import { Hono } from 'hono'
import fs from 'node:fs'
import path from 'node:path'
import { requireAuth } from '../lib/auth'
import { LOGS_INGEST_RATE_LIMIT, enforceRateLimit, isRateLimitError, rateLimitErrorResponse } from '../lib/rate-limit'
import { getRuntimeHealthSnapshot } from '../lib/runtime-watchdog'

const app = new Hono()

// Same resolution rule as the account log vault (routes/logs.ts).
function logRoot(): string {
  return process.env.BLASTI_LOG_DIR || path.join(process.cwd(), 'logs')
}

function dayStamp(d = new Date()): string {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

// ─── In-memory ring (bounded — a flooded route cannot balloon memory) ────────

const RING_MAX = 60
interface StallRecord {
  at: string
  ip: string | null
  report: Record<string, unknown>
}
const recentStalls: StallRecord[] = []

function pushStall(record: StallRecord): void {
  recentStalls.push(record)
  if (recentStalls.length > RING_MAX) recentStalls.shift()
}

// ─── Payload sanitizer (every field capped; unknown fields dropped) ─────────

const MAX_STRING = 400
const MAX_EVENTS = 40

function capStr(v: unknown, max = MAX_STRING): string | null {
  if (typeof v !== 'string') return null
  const s = v.slice(0, max)
  return s.length > 0 ? s : null
}

function numOrNull(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null
}

function sanitizeEvents(raw: unknown): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return []
  const out: Array<Record<string, unknown>> = []
  for (const item of raw.slice(0, MAX_EVENTS)) {
    if (!item || typeof item !== 'object') continue
    const e = item as Record<string, unknown>
    const clean: Record<string, unknown> = {}
    const t = capStr(e.t, 40)
    const ev = capStr(e.ev, 80)
    if (t) clean.t = t
    if (ev) clean.ev = ev
    const ms = numOrNull(e.ms)
    if (ms !== null) clean.ms = Math.round(ms)
    const d = capStr(typeof e.d === 'string' ? e.d : JSON.stringify(e.d) ?? '', 500)
    if (d) clean.d = d
    out.push(clean)
  }
  return out
}

app.post('/boot-stall', async (c) => {
  // Public ingest — the client is STUCK and by definition has no session.
  // The dedicated logs-ingest bucket (120/min/IP) is the abuse gate.
  try {
    enforceRateLimit(c, LOGS_INGEST_RATE_LIMIT)
  } catch (error) {
    if (isRateLimitError(error)) {
      const rl = rateLimitErrorResponse(error)
      return c.json(rl.data, rl.status as any)
    }
    throw error
  }

  let raw: Record<string, unknown> | null = null
  try {
    raw = (await c.req.json()) as Record<string, unknown>
  } catch {
    return c.json({ success: false, error: 'Invalid payload' }, 400)
  }
  if (!raw || typeof raw !== 'object') {
    return c.json({ success: false, error: 'Invalid payload' }, 400)
  }

  const report: Record<string, unknown> = {
    reason: capStr(raw.reason, 120) || 'unspecified',
    appVersion: capStr(raw.appVersion, 40),
    ua: capStr(raw.ua, 260),
    language: capStr(raw.language, 12),
    href: capStr(raw.href, 300),
    pageMs: numOrNull(raw.pageMs),
    bootReloads: numOrNull(raw.bootReloads),
    online: raw.online === true,
    viewState: capStr(raw.viewState, 80),
    sessionState: capStr(raw.sessionState, 40),
    apiHealth: ((): Record<string, unknown> => {
      const h = raw.apiHealth
      if (!h || typeof h !== 'object') return { probed: false }
      const hh = h as Record<string, unknown>
      return {
        probed: true,
        ok: hh.ok === true,
        status: numOrNull(hh.status),
        ms: numOrNull(hh.ms),
        error: capStr(hh.error, 120),
        verdict: capStr(hh.verdict, 40),
      }
    })(),
    // 0.6.151 — deploy-correlation capture from lib/chunk-recovery: the dead
    // chunk URL + its HTTP status (404 = the owning build was swapped out).
    chunkFail: ((): Record<string, unknown> | null => {
      const cf = raw.chunkFail
      if (!cf || typeof cf !== 'object') return null
      const c = cf as Record<string, unknown>
      const url = capStr(c.url, 300)
      if (!url) return null
      return {
        url,
        message: capStr(c.message, 300),
        status: numOrNull(c.status),
        at: capStr(c.at, 40),
      }
    })(),
    events: sanitizeEvents(raw.events),
  }

  // Client-side health probe correlation is THE discriminator:
  //   stuck + apiHealth.ok=false  → server unreachable/degraded from here
  //   stuck + apiHealth.ok=true   → chunk/hydration/render problem client-side
  const line = JSON.stringify({ ts: new Date().toISOString(), ...report })

  // 1. Durable file (survives restarts — grep-able like every other vault log)
  try {
    const dir = path.join(logRoot(), 'boot-stalls')
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, `${dayStamp()}.ndjson`), line + '\n', { encoding: 'utf8' })
  } catch (err) {
    console.error('[boot-stall] append failed:', err instanceof Error ? err.message : err)
  }

  // 2. In-memory ring for the admin read endpoint
  let ip: string | null = null
  try {
    ip = c.req.header('x-forwarded-for')?.split(',')[0]?.trim() || null
  } catch { /* header missing */ }
  pushStall({ at: new Date().toISOString(), ip, report })

  // A loud server-side line too — the stuck-boot count per restart is the
  // fastest severity signal in `journalctl`/docker logs.
  const chunkLine = report.chunkFail
    ? ` chunk=${(report.chunkFail as Record<string, unknown>).url} status=${(report.chunkFail as Record<string, unknown>).status ?? 'net'}`
    : ''
  console.warn(
    `[BOOT-STALL] client report: reason=${report.reason} healthOk=${(report.apiHealth as Record<string, unknown>).ok === true} ` +
      `reloads=${report.bootReloads ?? 0} view=${report.viewState ?? '?'} pageMs=${report.pageMs ?? '?'}${chunkLine}`,
  )

  return c.json({ success: true, accepted: true })
})

app.get('/boot-stall', async (c) => {
  try {
    const user = await requireAuth(c)
    if (user.role !== 'SUPER_ADMIN') {
      return c.json({ success: false, error: 'Forbidden' }, 403)
    }
  } catch (error) {
    return c.json({ success: false, error: error instanceof Error ? error.message : 'Unauthorized' }, 401)
  }

  return c.json({
    success: true,
    recent: recentStalls,
    runtime: getRuntimeHealthSnapshot(),
  })
})

export const diagnosticsRoutes = app
