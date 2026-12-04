// ─── runtime-watchdog — stuck/degradation forensics for the API process ─────
//
// WHY: the recurring production incident is "the webapp works for a while,
// then every client sits on the loading screen until the server is rebuilt
// (restarted)". A restart masking the problem means the failure is RUNTIME
// state, not code: event-loop starvation, a memory leak, DB pool exhaustion,
// or a handler that never answers. Once the process restarts, all of that
// evidence is gone — so this module continuously records it while it happens.
//
// What it watches (all timers unref'd, every callback guarded — a watchdog
// bug must never take the API down):
//
//   1. EVENT LOOP LAG — perf_hooks.monitorEventLoopDelay histogram (p50/p99/
//      max, reset each heartbeat) PLUS a wall-clock drift probe (schedule 5s,
//      measure real delay) that catches full blockades the histogram itself
//      cannot report while the loop is frozen.
//   2. IN-FLIGHT REQUESTS — beginApiRequest/endApiRequest wrap every /api/*
//      call. Requests > 5s are logged as SLOW; every 30s any request older
//      than 10s is dumped as STUCK with method/path/duration/device.
//   3. MEMORY — 60s sampler (rss / heapUsed / heapTotal / external /
//      arrayBuffers) with a 10-minute leak-trend window: sustained growth
//      over the leak threshold is logged as LEAK-SUSPECT with the numbers.
//   4. DATABASE — 30s `SELECT 1` latency probe; slow (>1s) and failing probes
//      are logged with a consecutive-failure counter (pool exhaustion and
//      dead connections show up here long before clients complain).
//   5. GC — PerformanceObserver on 'gc' counts pause events + total pause ms.
//   6. HEARTBEAT — one grep-able line per minute:
//      [RUNTIME] heartbeat uptime=…s lag(ms avg/p99/max)=…/…/… rss=…MB heap=…MB
//      inflight=… slow5s=… db=…ms(ok|FAIL×N) gc(count/ms)=…/… verdict=HEALTHY|DEGRADED
//      A timeline of these lines around an incident answers "did the loop
//      freeze, did memory balloon, or did the DB go away?" without guessing.
//
//   getRuntimeHealthSnapshot() exposes all of it to /health + /api/health so
//   server-doctor (and any uptime monitor) can catch degradation BEFORE users
//   end up on a loading screen.

import { monitorEventLoopDelay, PerformanceObserver } from 'perf_hooks'
import { db } from '@blasti/db'

// ─── Tunables (env-overridable so the VPS can be tuned without a rebuild) ────

const HEARTBEAT_INTERVAL_MS = 60_000
const DB_PROBE_INTERVAL_MS = 30_000
const STUCK_DUMP_INTERVAL_MS = 30_000
const STUCK_REQUEST_MS = 10_000
const SLOW_REQUEST_MS = 5_000
const EVENT_LOOP_WARN_MS = 1_000
const EVENT_LOOP_CRITICAL_MS = 5_000
const DB_SLOW_MS = 1_000
const RSS_WARN_MB = Number(process.env.RUNTIME_WATCHDOG_RSS_WARN_MB || 700)
const HEAP_WARN_MB = Number(process.env.RUNTIME_WATCHDOG_HEAP_WARN_MB || 450)
const LEAK_TREND_WINDOW = 10 // heartbeats (10 min) compared for the leak trend
const LEAK_TREND_MB = Number(process.env.RUNTIME_WATCHDOG_LEAK_MB || 250)

// ─── State ──────────────────────────────────────────────────────────────────

let started = false
let bootWallMs = Date.now()

interface MemorySample {
  at: number
  rssMb: number
  heapUsedMb: number
  heapTotalMb: number
  externalMb: number
}

const memoryHistory: MemorySample[] = []

// Event loop
let loopMonitor: ReturnType<typeof monitorEventLoopDelay> | null = null
let lastDriftProbeAt = Date.now()
let driftProbeTimer: ReturnType<typeof setTimeout> | null = null
let lastLagMs = 0
let maxLagMsSinceHeartbeat = 0
let lastBlockLogAt = 0

// GC
let gcCount = 0
let gcPauseTotalMs = 0
let gcObserver: PerformanceObserver | null = null

// DB probe
let lastDbLatencyMs: number | null = null
let lastDbOkAt: number | null = null
let dbConsecutiveFailures = 0
let dbProbeRunning = false

// In-flight requests
interface InflightEntry {
  method: string
  path: string
  startedAt: number
  deviceId: string | null
  userId: string | null
}
const inflight = new Map<number, InflightEntry>()
let inflightSeq = 0
let slowSinceHeartbeat = 0
let stuckDumpTimer: ReturnType<typeof setInterval> | null = null

// Recent warnings ring (surfaced on /health for remote inspection)
const RECENT_WARNINGS_MAX = 25
const recentWarnings: string[] = []

function warn(line: string): void {
  console.warn(line)
  recentWarnings.push(`${new Date().toISOString()} ${line}`)
  if (recentWarnings.length > RECENT_WARNINGS_MAX) recentWarnings.shift()
}

// ─── In-flight request tracking (called from the /api/* middleware) ─────────

export function beginApiRequest(
  method: string,
  path: string,
  identity?: { deviceId?: string | null; userId?: string | null },
): number | null {
  if (!started) return null
  try {
    const id = ++inflightSeq
    inflight.set(id, {
      method,
      path,
      startedAt: Date.now(),
      deviceId: identity?.deviceId ?? null,
      userId: identity?.userId ?? null,
    })
    return id
  } catch {
    return null
  }
}

export function endApiRequest(id: number | null, status: number): void {
  if (id === null) return
  try {
    const entry = inflight.get(id)
    if (!entry) return
    inflight.delete(id)
    const durationMs = Date.now() - entry.startedAt
    if (durationMs >= SLOW_REQUEST_MS) {
      slowSinceHeartbeat += 1
      warn(
        `[RUNTIME] SLOW-REQUEST ${entry.method} ${entry.path} took ${durationMs}ms (status ${status}` +
          `${entry.userId ? `, user ${entry.userId}` : ''}${entry.deviceId ? `, device ${entry.deviceId}` : ''})`,
      )
    }
  } catch {
    // never the request
  }
}

/** Bounded identity attribution for requests that are STILL hanging. */
export function tagApiRequest(id: number | null, identity: { deviceId?: string | null; userId?: string | null }): void {
  if (id === null) return
  try {
    const entry = inflight.get(id)
    if (!entry) return
    if (identity.deviceId) entry.deviceId = identity.deviceId
    if (identity.userId) entry.userId = identity.userId
  } catch {
    // best effort
  }
}

// ─── Snapshots (for /health + /api/health) ──────────────────────────────────

export interface RuntimeHealthSnapshot {
  uptimeSec: number
  verdict: 'HEALTHY' | 'DEGRADED'
  eventLoop: {
    lastLagMs: number
    maxLagMsSinceHeartbeat: number
    histogram: { meanMs: number; p99Ms: number; maxMs: number } | null
  }
  memory: {
    rssMb: number
    heapUsedMb: number
    heapTotalMb: number
    externalMb: number
    leakTrendMbPer10min: number | null
  }
  db: {
    lastLatencyMs: number | null
    lastOkAt: number | null
    consecutiveFailures: number
  }
  requests: {
    inflight: number
    inflightOldestMs: number | null
    slowSinceHeartbeat: number
  }
  gc: { count: number; totalPauseMs: number }
  recentWarnings: string[]
}

function mb(bytes: number | undefined): number {
  return typeof bytes === 'number' && Number.isFinite(bytes)
    ? Math.round((bytes / 1048576) * 10) / 10
    : 0
}

function takeMemorySample(): MemorySample {
  const m = process.memoryUsage()
  const sample: MemorySample = {
    at: Date.now(),
    rssMb: mb(m.rss),
    heapUsedMb: mb(m.heapUsed),
    heapTotalMb: mb(m.heapTotal),
    externalMb: mb(m.external),
  }
  memoryHistory.push(sample)
  if (memoryHistory.length > LEAK_TREND_WINDOW + 1) memoryHistory.shift()
  return sample
}

function leakTrendMbPer10min(): number | null {
  if (memoryHistory.length < 2) return null
  const oldest = memoryHistory[0]
  const newest = memoryHistory[memoryHistory.length - 1]
  const spanMs = newest.at - oldest.at
  if (spanMs < (LEAK_TREND_WINDOW - 2) * HEARTBEAT_INTERVAL_MS) return null
  return Math.round((newest.rssMb - oldest.rssMb) * 10) / 10
}

function histogramSnapshot(): { meanMs: number; p99Ms: number; maxMs: number } | null {
  if (!loopMonitor) return null
  try {
    const h = loopMonitor
    const meanNs = h.mean ? h.mean : 0
    const p99Ns = h.percentile(99)
    const maxNs = h.max
    return {
      meanMs: Math.round((meanNs / 1e6) * 10) / 10,
      p99Ms: Math.round((p99Ns / 1e6) * 10) / 10,
      maxMs: Math.round((maxNs / 1e6) * 10) / 10,
    }
  } catch {
    return null
  }
}

function oldestInflightMs(): number | null {
  let oldest: number | null = null
  const now = Date.now()
  for (const entry of inflight.values()) {
    const age = now - entry.startedAt
    if (oldest === null || age > oldest) oldest = age
  }
  return oldest
}

function currentVerdict(): 'HEALTHY' | 'DEGRADED' {
  if (lastLagMs >= EVENT_LOOP_WARN_MS) return 'DEGRADED'
  if (maxLagMsSinceHeartbeat >= EVENT_LOOP_WARN_MS) return 'DEGRADED'
  if (dbConsecutiveFailures >= 3) return 'DEGRADED'
  if (inflight.size >= 20) return 'DEGRADED'
  if (oldestInflightMs() !== null && (oldestInflightMs() as number) >= STUCK_REQUEST_MS) return 'DEGRADED'
  return 'HEALTHY'
}

export function getRuntimeHealthSnapshot(): RuntimeHealthSnapshot {
  try {
    const mem = takeMemorySample()
    return {
      uptimeSec: Math.floor((Date.now() - bootWallMs) / 1000),
      verdict: currentVerdict(),
      eventLoop: {
        lastLagMs: lastLagMs,
        maxLagMsSinceHeartbeat,
        histogram: histogramSnapshot(),
      },
      memory: {
        rssMb: mem.rssMb,
        heapUsedMb: mem.heapUsedMb,
        heapTotalMb: mem.heapTotalMb,
        externalMb: mem.externalMb,
        leakTrendMbPer10min: leakTrendMbPer10min(),
      },
      db: {
        lastLatencyMs: lastDbLatencyMs,
        lastOkAt: lastDbOkAt,
        consecutiveFailures: dbConsecutiveFailures,
      },
      requests: {
        inflight: inflight.size,
        inflightOldestMs: oldestInflightMs(),
        slowSinceHeartbeat,
      },
      gc: { count: gcCount, totalPauseMs: Math.round(gcPauseTotalMs) },
      recentWarnings: [...recentWarnings],
    }
  } catch {
    // snapshot bug — never the request
    return {
      uptimeSec: Math.floor((Date.now() - bootWallMs) / 1000),
      verdict: 'HEALTHY',
      eventLoop: { lastLagMs: 0, maxLagMsSinceHeartbeat: 0, histogram: null },
      memory: { rssMb: 0, heapUsedMb: 0, heapTotalMb: 0, externalMb: 0, leakTrendMbPer10min: null },
      db: { lastLatencyMs: null, lastOkAt: null, consecutiveFailures: 0 },
      requests: { inflight: 0, inflightOldestMs: null, slowSinceHeartbeat: 0 },
      gc: { count: 0, totalPauseMs: 0 },
      recentWarnings: [],
    }
  }
}

// ─── Probes ─────────────────────────────────────────────────────────────────

/** Wall-clock drift probe: schedule 5s, measure the real gap. Catches frozen
 * loops that the histogram under-reports (the monitor itself starves). */
function armDriftProbe(): void {
  if (typeof setTimeout === 'undefined') return
  driftProbeTimer = setTimeout(() => {
    try {
      const now = Date.now()
      const scheduledFor = lastDriftProbeAt + 5_000
      const lagMs = Math.max(0, now - scheduledFor)
      lastDriftProbeAt = now
      lastLagMs = lagMs
      if (lagMs > maxLagMsSinceHeartbeat) maxLagMsSinceHeartbeat = lagMs

      if (lagMs >= EVENT_LOOP_CRITICAL_MS && now - lastBlockLogAt > 30_000) {
        lastBlockLogAt = now
        const mem = takeMemorySample()
        const stuck = [...inflight.values()]
          .filter((e) => now - e.startedAt >= STUCK_REQUEST_MS)
          .slice(0, 10)
        warn(
          `[RUNTIME] EVENT-LOOP-BLOCKED ~${lagMs}ms — rss=${mem.rssMb}MB heap=${mem.heapUsedMb}MB ` +
            `inflight=${inflight.size} dbFails=${dbConsecutiveFailures} ` +
            `stuck=${stuck.map((e) => `${e.method} ${e.path} ${now - e.startedAt}ms`).join(' | ') || 'none'}`,
        )
      } else if (lagMs >= EVENT_LOOP_WARN_MS) {
        warn(`[RUNTIME] event-loop lag ${lagMs}ms (threshold ${EVENT_LOOP_WARN_MS}ms)`)
      }
    } catch {
      // probe bug — re-arm below regardless
    }
    armDriftProbe()
  }, 5_000)
  driftProbeTimer.unref?.()
}

async function dbProbe(): Promise<void> {
  if (dbProbeRunning) return
  dbProbeRunning = true
  try {
    const t0 = Date.now()
    await db.$queryRaw`SELECT 1`
    const latency = Date.now() - t0
    lastDbLatencyMs = latency
    lastDbOkAt = Date.now()
    if (dbConsecutiveFailures > 0) {
      console.log(`[RUNTIME] database recovered after ${dbConsecutiveFailures} failed probe(s) — latency ${latency}ms`)
      dbConsecutiveFailures = 0
    }
    if (latency >= DB_SLOW_MS) {
      warn(`[RUNTIME] SLOW-DB-PROBE SELECT 1 took ${latency}ms (threshold ${DB_SLOW_MS}ms) — pool/DB pressure?`)
    }
  } catch (error) {
    dbConsecutiveFailures += 1
    warn(
      `[RUNTIME] DB-PROBE-FAILED #${dbConsecutiveFailures}: ` +
        `${error instanceof Error ? error.message : String(error)}`,
    )
  } finally {
    dbProbeRunning = false
  }
}

function dumpStuckRequests(): void {
  try {
    const now = Date.now()
    const stuck = [...inflight.entries()]
      .map(([id, e]) => ({ id, ...e, ageMs: now - e.startedAt }))
      .filter((e) => e.ageMs >= STUCK_REQUEST_MS)
      .sort((a, b) => b.ageMs - a.ageMs)
    if (stuck.length === 0) return
    const lines = stuck
      .slice(0, 15)
      .map(
        (e) =>
          `${e.method} ${e.path} ${e.ageMs}ms (user ${e.userId ?? 'anon'}, device ${e.deviceId ?? 'n/a'})`,
      )
      .join(' | ')
    warn(
      `[RUNTIME] STUCK-REQUESTS ${stuck.length} in flight ≥${STUCK_REQUEST_MS / 1000}s — ${lines}` +
        (stuck.length > 15 ? ` (+${stuck.length - 15} more)` : ''),
    )
  } catch {
    // dump bug — never the request
  }
}

function heartbeatTick(): void {
  try {
    const mem = takeMemorySample()
    const hist = histogramSnapshot()
    const trend = leakTrendMbPer10min()

    // Threshold warnings FIRST (they also land in recentWarnings for /health).
    if (mem.rssMb >= RSS_WARN_MB) {
      warn(`[RUNTIME] HIGH-RSS ${mem.rssMb}MB (warn threshold ${RSS_WARN_MB}MB) — leak or traffic spike?`)
    }
    if (mem.heapUsedMb >= HEAP_WARN_MB) {
      warn(`[RUNTIME] HIGH-HEAP ${mem.heapUsedMb}MB used of ${mem.heapTotalMb}MB (threshold ${HEAP_WARN_MB}MB)`)
    }
    if (trend !== null && trend >= LEAK_TREND_MB) {
      warn(`[RUNTIME] LEAK-SUSPECT rss grew ${trend}MB over the last ~10 minutes (${memoryHistory[0]?.rssMb}MB → ${mem.rssMb}MB)`)
    }

    const verdict = currentVerdict()
    console.log(
      `[RUNTIME] heartbeat uptime=${Math.floor((Date.now() - bootWallMs) / 1000)}s ` +
        `lag(ms avg/p99/max)=${hist?.meanMs ?? 0}/${hist?.p99Ms ?? 0}/${Math.round(maxLagMsSinceHeartbeat)} ` +
        `rss=${mem.rssMb}MB heap=${mem.heapUsedMb}/${mem.heapTotalMb}MB ext=${mem.externalMb}MB ` +
        `trend10m=${trend === null ? 'n/a' : `${trend}MB`} ` +
        `inflight=${inflight.size} slow5s=${slowSinceHeartbeat} ` +
        `db=${lastDbLatencyMs === null ? 'n/a' : `${lastDbLatencyMs}ms`}${dbConsecutiveFailures > 0 ? `(FAIL×${dbConsecutiveFailures})` : ''} ` +
        `gc=${gcCount}/${Math.round(gcPauseTotalMs)}ms verdict=${verdict}`,
    )

    // Reset per-heartbeat accumulators.
    maxLagMsSinceHeartbeat = 0
    slowSinceHeartbeat = 0
    if (loopMonitor) {
      try { loopMonitor.reset() } catch { /* keep going */ }
    }
  } catch {
    // heartbeat bug — the sampler keeps running
  }
}

// ─── Lifecycle ──────────────────────────────────────────────────────────────

let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let dbProbeTimer: ReturnType<typeof setInterval> | null = null

/**
 * Boot the runtime watchdog. Idempotent — the API listen handler is the only
 * intended caller; a second call is a no-op.
 */
export function startRuntimeWatchdog(): void {
  if (started) return
  started = true
  bootWallMs = Date.now()

  // 1. Event loop histogram (Bun/Node feature-detected — degrade silently).
  try {
    if (typeof monitorEventLoopDelay === 'function') {
      loopMonitor = monitorEventLoopDelay({ resolution: 20 })
      loopMonitor.enable()
    }
  } catch {
    loopMonitor = null
  }

  // 2. GC observer.
  try {
    if (typeof PerformanceObserver === 'function') {
      gcObserver = new PerformanceObserver((list) => {
        try {
          for (const entry of list.getEntries()) {
            const detail = (entry as unknown as { detail?: { kind?: unknown } }).detail
            // Node exposes GC kind via entry.detail.kind; duration covers us.
            gcCount += 1
            gcPauseTotalMs += entry.duration || 0
            if (detail) { void detail }
          }
        } catch { /* observer bug — ignore */ }
      })
      gcObserver.observe({ entryTypes: ['gc'], buffered: false })
    }
  } catch {
    gcObserver = null
  }

  // 3. Timers (all unref'd — nothing here may hold the process open).
  heartbeatTimer = setInterval(heartbeatTick, HEARTBEAT_INTERVAL_MS)
  heartbeatTimer.unref?.()

  dbProbeTimer = setInterval(() => { void dbProbe() }, DB_PROBE_INTERVAL_MS)
  dbProbeTimer.unref?.()

  stuckDumpTimer = setInterval(dumpStuckRequests, STUCK_DUMP_INTERVAL_MS)
  stuckDumpTimer.unref?.()

  armDriftProbe()

  console.log(
    `[RUNTIME] watchdog started — heartbeat ${HEARTBEAT_INTERVAL_MS / 1000}s, db probe ${DB_PROBE_INTERVAL_MS / 1000}s, ` +
      `stuck dump ${STUCK_DUMP_INTERVAL_MS / 1000}s (slow ≥${SLOW_REQUEST_MS / 1000}s, stuck ≥${STUCK_REQUEST_MS / 1000}s), ` +
      `loop-monitor=${loopMonitor ? 'on' : 'off'} gc-observer=${gcObserver ? 'on' : 'off'}`,
  )
}

/** Stop everything (shutdown path). */
export function stopRuntimeWatchdog(): void {
  try { if (heartbeatTimer) clearInterval(heartbeatTimer) } catch { /* ignore */ }
  try { if (dbProbeTimer) clearInterval(dbProbeTimer) } catch { /* ignore */ }
  try { if (stuckDumpTimer) clearInterval(stuckDumpTimer) } catch { /* ignore */ }
  try { if (driftProbeTimer) clearTimeout(driftProbeTimer) } catch { /* ignore */ }
  try { gcObserver?.disconnect() } catch { /* ignore */ }
  try { loopMonitor?.disable() } catch { /* ignore */ }
  heartbeatTimer = null
  dbProbeTimer = null
  stuckDumpTimer = null
  driftProbeTimer = null
  gcObserver = null
  loopMonitor = null
  started = false
}
