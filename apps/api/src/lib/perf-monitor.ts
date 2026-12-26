// ─── perf-monitor — Performance Monitoring Engine (super-admin console) ──────
//
// The request-side collector. Everything is fire-and-forget: a bug here must
// NEVER affect traffic. Five cooperative parts:
//
//   1. recordRequest() — called from the /api/* middleware in index.ts for
//      EVERY request: pure in-memory per-minute bucket increments (count,
//      error split, duration sum) + a bounded reservoir of durations per
//      minute from which P50/P95/P99 are computed.
//
//   2. Route stats — a bounded map of normalized route keys (cuid-like
//      segments collapsed to :id) with count/sum/max + a slowest-requests
//      ring, so the console shows WHICH routes cost the most.
//
//   3. Trace ring — slow (≥ SLOW_TRACE_MS) and failed requests recorded with
//      method/path/status/duration for the Traces tab (bounded ring, memory
//      only — traces are a live-debugging surface, not an archive).
//
//   4. Log ring — console.log/warn/error are intercepted into a bounded ring
//      so the console can show the API process's recent log lines with level
//      filtering (the journald-level view stays in the Logs Manager).
//
//   5. The 60s flush tick — drains the PREVIOUS full minute into one PerfSample
//      row (percentiles, RPS, error rate) together with the saturation
//      snapshot (CPU, RAM, event-loop lag, DB probe latency, in-flight,
//      sockets) and the event-latency + connection counters from their
//      engines. 30-day retention, pruned daily.
//
// startPerfMonitor() is called from the API boot path; recordRequest() from
// the request middleware; everything else is internal.

import { db, Prisma } from '@blasti/db'
import { getRuntimeHealthSnapshot } from './runtime-watchdog'
import { readFileSync } from 'fs'
import os from 'os'
import { getEventLatencyFlush, type EventLatencyFlush } from './event-latency'
import { drainConnectionMinute, getActiveSocketCount, type ConnectionMinuteFlush } from './connection-monitor'

// ─── Tunables ────────────────────────────────────────────────────────────────

const FLUSH_INTERVAL_MS = 60_000
const RETAIN_DAYS = 30
const MINUTE_BUCKETS_KEPT = 90 // rolling in-memory window (minutes)
const RESERVOIR_CAP = 600 // duration samples kept per minute bucket
const SLOW_TRACE_MS = 1_000
const TRACE_RING_CAP = 300
const LOG_RING_CAP = 800
const ROUTE_MAP_CAP = 120

// ─── Minute buckets (requests + latency reservoir) ───────────────────────────

interface MinuteBucket {
  minuteKey: string // 'YYYY-MM-DDTHH:mm' (UTC, minute precision)
  startedAt: number
  requests: number
  errors4xx: number
  errors5xx: number
  durSumMs: number
  reservoir: number[]
}

const minuteBuckets = new Map<string, MinuteBucket>()

function minuteKeyOf(at: number): string {
  const d = new Date(at)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}T${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
}

function bucketFor(at: number): MinuteBucket {
  const key = minuteKeyOf(at)
  let b = minuteBuckets.get(key)
  if (!b) {
    b = { minuteKey: key, startedAt: at, requests: 0, errors4xx: 0, errors5xx: 0, durSumMs: 0, reservoir: [] }
    minuteBuckets.set(key, b)
    // Bound the window: drop buckets older than the keep count.
    if (minuteBuckets.size > MINUTE_BUCKETS_KEPT) {
      const oldest = [...minuteBuckets.keys()].sort()[0]
      if (oldest) minuteBuckets.delete(oldest)
    }
  }
  return b
}

function percentileOf(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Math.round(sorted[idx] * 10) / 10
}

// ─── Route stats ─────────────────────────────────────────────────────────────

interface RouteStat {
  key: string
  count: number
  errors: number
  sumMs: number
  maxMs: number
}

const routeStats = new Map<string, RouteStat>()

/** Collapse cuid/uuid-ish segments so /api/agencies/ckx812… becomes one key. */
function normalizeRoute(path: string): string {
  return path
    .split('?')[0]
    .split('/')
    .map((seg) => (seg.length >= 16 && /^[a-zA-Z0-9_-]+$/.test(seg) ? ':id' : seg))
    .join('/')
    .slice(0, 120)
}

// ─── Trace ring ──────────────────────────────────────────────────────────────

export interface PerfTrace {
  id: number
  at: string // ISO
  method: string
  path: string
  status: number
  ms: number
  slow: boolean
  failed: boolean
}

const traceRing: PerfTrace[] = []
let traceSeq = 0

// ─── Log ring (console interception) ─────────────────────────────────────────

export interface PerfLogLine {
  at: string
  level: 'info' | 'warn' | 'error'
  line: string
}

const logRing: PerfLogLine[] = []

let consolePatched = false
function patchConsole(): void {
  if (consolePatched) return
  consolePatched = true
  const original = {
    log: console.log.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console),
  }
  let inside = false
  const push = (level: PerfLogLine['level'], args: unknown[]) => {
    if (inside) return
    inside = true
    try {
      const line = args
        .map((a) => {
          if (a instanceof Error) return `${a.message}`
          if (typeof a === 'string') return a
          try { return JSON.stringify(a) } catch { return String(a) }
        })
        .join(' ')
        .slice(0, 400)
      logRing.push({ at: new Date().toISOString(), level, line })
      if (logRing.length > LOG_RING_CAP) logRing.splice(0, logRing.length - LOG_RING_CAP)
    } catch {
      // ring bug — never the log call
    } finally {
      inside = false
    }
  }
  console.log = (...args: unknown[]) => { push('info', args); original.log(...args) }
  console.warn = (...args: unknown[]) => { push('warn', args); original.warn(...args) }
  console.error = (...args: unknown[]) => { push('error', args); original.error(...args) }
}

// ─── CPU sampler (10s deltas, same /proc approach as server-metrics) ─────────

interface CpuTicks { busy: number; total: number }
let lastCpu: CpuTicks | null = null
let lastCpuPct = 0

function readCpuTicks(): CpuTicks | null {
  try {
    const firstLine = readFileSync('/proc/stat', 'utf8').split('\n')[0]
    if (!firstLine.startsWith('cpu ')) return null
    const cols = firstLine.trim().split(/\s+/).slice(1).map(Number)
    if (cols.length < 4) return null
    const [user, nice, sys, idle, iowait = 0, irq = 0, softirq = 0, steal = 0] = cols
    return {
      busy: user + nice + sys + irq + softirq + steal,
      total: user + nice + sys + idle + iowait + irq + softirq + steal,
    }
  } catch {
    return null
  }
}

function cpuSample(): void {
  const cpu = readCpuTicks()
  if (cpu && lastCpu) {
    const dTotal = cpu.total - lastCpu.total
    if (dTotal > 0) lastCpuPct = Math.max(0, Math.min(100, ((cpu.busy - lastCpu.busy) / dTotal) * 100))
  }
  if (cpu) lastCpu = cpu
}

// ─── recordRequest — the middleware entry point ──────────────────────────────

/** Count one completed request. NEVER throws. */
export function recordRequest(path: string, method: string, status: number, durationMs: number): void {
  try {
    const at = Date.now()
    const b = bucketFor(at)
    b.requests += 1
    if (status >= 500) b.errors5xx += 1
    else if (status >= 400) b.errors4xx += 1
    const ms = Math.max(0, Math.min(3_600_000, Math.round(durationMs)))
    b.durSumMs += ms
    // Reservoir: first N samples fill it; after that, reservoir sampling —
    // replace a random slot with probability cap/seen so the percentile
    // estimate stays unbiased without buffering every duration.
    const seen = b.requests
    if (b.reservoir.length < RESERVOIR_CAP) {
      b.reservoir.push(ms)
    } else if (Math.floor(Math.random() * seen) < RESERVOIR_CAP) {
      b.reservoir[Math.floor(Math.random() * RESERVOIR_CAP)] = ms
    }

    // Route stats
    const key = `${method} ${normalizeRoute(path)}`
    let r = routeStats.get(key)
    if (!r) {
      if (routeStats.size >= ROUTE_MAP_CAP) routeStats.clear() // bounded — cheap reset
      r = { key, count: 0, errors: 0, sumMs: 0, maxMs: 0 }
      routeStats.set(key, r)
    }
    r.count += 1
    if (status >= 400) r.errors += 1
    r.sumMs += ms
    if (ms > r.maxMs) r.maxMs = ms

    // Trace ring: slow or failed only (live-debugging surface)
    if (ms >= SLOW_TRACE_MS || status >= 500 || status === 0) {
      traceRing.push({
        id: ++traceSeq,
        at: new Date(at).toISOString(),
        method,
        path: normalizeRoute(path),
        status,
        ms,
        slow: ms >= SLOW_TRACE_MS,
        failed: status >= 500 || status === 0,
      })
      if (traceRing.length > TRACE_RING_CAP) traceRing.splice(0, traceRing.length - TRACE_RING_CAP)
    }
  } catch {
    // metrics bug — drop the event, never the request
  }
}

// ─── Live snapshot (for the console "now" panel) ─────────────────────────────

export interface LiveWindowSnapshot {
  windowSec: number
  requests: number
  errors4xx: number
  errors5xx: number
  errorRatePct: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  rps: number
}

export function getLiveWindow(): LiveWindowSnapshot {
  const now = Date.now()
  // Last fully-closed minute + current partial minute → "last 60s-ish" view.
  const currentKey = minuteKeyOf(now)
  const keys = [...minuteBuckets.keys()].sort()
  const prevKey = keys.filter((k) => k < currentKey).pop()
  const cur = minuteBuckets.get(currentKey)
  const prev = prevKey ? minuteBuckets.get(prevKey) : undefined

  // Weight by coverage: prev counts a full 60s, cur only its elapsed share —
  // RPS = (prev.requests + cur.requests * 60/elapsedSec) / 60.
  const elapsedSec = Math.max(1, Math.min(60, Math.floor((now % 60_000) / 1000) + 1))
  const requests = (prev?.requests ?? 0) + (cur?.requests ?? 0)
  const errors4xx = (prev?.errors4xx ?? 0) + (cur?.errors4xx ?? 0)
  const errors5xx = (prev?.errors5xx ?? 0) + (cur?.errors5xx ?? 0)
  const samples = [...(prev?.reservoir ?? []), ...(cur?.reservoir ?? [])].sort((a, b) => a - b)
  const durSum = (prev?.durSumMs ?? 0) + (cur?.durSumMs ?? 0)
  const estRequests = (prev?.requests ?? 0) + (cur?.requests ?? 0) * (60 / elapsedSec)
  return {
    windowSec: 60,
    requests,
    errors4xx,
    errors5xx,
    errorRatePct: requests > 0 ? Math.round(((errors4xx + errors5xx) / requests) * 1000) / 10 : 0,
    avgMs: requests > 0 ? Math.round(durSum / requests * 10) / 10 : 0,
    p50Ms: percentileOf(samples, 50),
    p95Ms: percentileOf(samples, 95),
    p99Ms: percentileOf(samples, 99),
    rps: Math.round((estRequests / 60) * 100) / 100,
  }
}

/** Slowest routes by total time spent (top N by sum, min activity). */
export function getTopRoutes(limit = 8): RouteStat[] {
  return [...routeStats.values()]
    .filter((r) => r.count >= 3)
    .sort((a, b) => b.sumMs - a.sumMs)
    .slice(0, limit)
    .map((r) => ({ ...r, sumMs: Math.round(r.sumMs), maxMs: Math.round(r.maxMs) }))
}

export function getTraces(limit = 80): PerfTrace[] {
  return traceRing.slice(-limit).reverse()
}

export function getLogLines(level: 'all' | 'info' | 'warn' | 'error', limit = 150): PerfLogLine[] {
  const src = level === 'all' ? logRing : logRing.filter((l) => l.level === level)
  return src.slice(-limit).reverse()
}

// ─── Flush tick — one PerfSample per minute ──────────────────────────────────

function drainBucket(b: MinuteBucket): {
  requests: number; errors4xx: number; errors5xx: number
  avgMs: number; p50Ms: number; p95Ms: number; p99Ms: number; rps: number; errorRatePct: number
} | null {
  if (b.requests === 0) return null
  const sorted = [...b.reservoir].sort((a, b2) => a - b2)
  return {
    requests: b.requests,
    errors4xx: b.errors4xx,
    errors5xx: b.errors5xx,
    avgMs: Math.round((b.durSumMs / b.requests) * 10) / 10,
    p50Ms: percentileOf(sorted, 50),
    p95Ms: percentileOf(sorted, 95),
    p99Ms: percentileOf(sorted, 99),
    rps: Math.round((b.requests / 60) * 100) / 100,
    errorRatePct: Math.round(((b.errors4xx + b.errors5xx) / b.requests) * 1000) / 10,
  }
}

async function flushTick(): Promise<void> {
  try {
    // The minute that JUST closed = previous key before the current one.
    const now = Date.now()
    const currentKey = minuteKeyOf(now)
    const keys = [...minuteBuckets.keys()].sort()
    const closedKey = keys.filter((k) => k < currentKey).pop()
    if (!closedKey) return
    const closed = minuteBuckets.get(closedKey)
    if (!closed) return

    const agg = drainBucket(closed)
    // Saturation snapshot at flush time (event-loop lag / DB probe / inflight).
    const runtime = getRuntimeHealthSnapshot()
    const mem = process.memoryUsage()

    const eventLatency: EventLatencyFlush = getEventLatencyFlush()
    const conn: ConnectionMinuteFlush = drainConnectionMinute()

    const at = new Date(`${closedKey}:00.000Z`)
    await db.perfSample.upsert({
      where: { at },
      create: {
        at,
        requests: agg?.requests ?? 0,
        errors4xx: agg?.errors4xx ?? 0,
        errors5xx: agg?.errors5xx ?? 0,
        avgMs: agg?.avgMs ?? 0,
        p50Ms: agg?.p50Ms ?? 0,
        p95Ms: agg?.p95Ms ?? 0,
        p99Ms: agg?.p99Ms ?? 0,
        rps: agg?.rps ?? 0,
        errorRatePct: agg?.errorRatePct ?? 0,
        cpuPct: Math.round(lastCpuPct * 10) / 10,
        ramUsedMb: Math.round((mem.rss / 1048576) * 10) / 10,
        eventLoopLagMs: runtime.eventLoop.histogram?.meanMs ?? runtime.eventLoop.lastLagMs,
        dbLatencyMs: runtime.db.lastLatencyMs ?? 0,
        inflight: runtime.requests.inflight,
        socketsActive: getActiveSocketCount(),
        connConnects: conn.connects,
        connDisconnects: conn.disconnects,
        connUnexpected: conn.unexpected,
        eventLatency: eventLatency as unknown as Prisma.InputJsonValue,
        connByKind: conn.byKind as unknown as Prisma.InputJsonValue,
      },
      update: {},
    })

    minuteBuckets.delete(closedKey)
  } catch (error) {
    console.error('[PERF-MONITOR] flush failed:', error instanceof Error ? error.message : error)
  }
}

async function pruneOldSamples(): Promise<void> {
  try {
    const cutoff = new Date(Date.now() - RETAIN_DAYS * 24 * 60 * 60 * 1000)
    await db.perfSample.deleteMany({ where: { at: { lt: cutoff } } })
  } catch (error) {
    console.error('[PERF-MONITOR] prune failed:', error instanceof Error ? error.message : error)
  }
}

// ─── Lifecycle ───────────────────────────────────────────────────────────────

let started = false
let flushTimer: ReturnType<typeof setInterval> | null = null
let cpuTimer: ReturnType<typeof setInterval> | null = null
let pruneTimer: ReturnType<typeof setInterval> | null = null

export function startPerfMonitor(): void {
  if (started) return
  started = true

  patchConsole()
  lastCpu = readCpuTicks()

  cpuTimer = setInterval(cpuSample, 10_000)
  cpuTimer.unref?.()
  flushTimer = setInterval(() => { void flushTick() }, FLUSH_INTERVAL_MS)
  flushTimer.unref?.()
  pruneTimer = setInterval(() => { void pruneOldSamples() }, 24 * 60 * 60 * 1000)
  pruneTimer.unref?.()
  void pruneOldSamples()

  console.log('[PERF-MONITOR] collector started — flush 60s, reservoir 600/min, traces ≥1000ms, 30-day retention')
}

export function stopPerfMonitor(): void {
  try { if (flushTimer) clearInterval(flushTimer) } catch { /* ignore */ }
  try { if (cpuTimer) clearInterval(cpuTimer) } catch { /* ignore */ }
  try { if (pruneTimer) clearInterval(pruneTimer) } catch { /* ignore */ }
  flushTimer = null
  cpuTimer = null
  pruneTimer = null
  started = false
}
