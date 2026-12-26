// ─── event-latency — Realtime E2E latency engine (super-admin monitoring) ────
//
// Measures what the operator actually feels: the time between a server-side
// realtime event being broadcast (the staff pressed "call next", a customer
// booked online) and the target CLIENT confirming it received AND processed
// the event (emits 'e2e:ack' back through Socket.IO).
//
// Flow:
//   1. stampRealtimeEvent() — called from index.ts broadcastEvent() for the
//      latency-sensitive event kinds. Stamps event.data._e2e = { id, kind,
//      sentAt } and registers the id as pending.
//   2. The client (web/mobile shell use-realtime hook, desktop relay) sees
//      _e2e on any event and immediately emits socket.emit('e2e:ack', { id }).
//   3. ackEvent(id) — the socket handler resolves the pending entry:
//      latencyMs = now - sentAt (single clock — the server's), feeds the
//      per-kind stats (count, avg, reservoir percentiles) and the recent ring.
//   4. The 10s sweep marks entries still pending after ACK_TIMEOUT_MS as
//      undelivered (client offline / socket dead) → delivery-rate metric.
//
// getEventLatencyFlush() returns the per-kind aggregates for the perf-monitor
// flush (stored in PerfSample.eventLatency) and resets per-minute counters.
// getEventLatencySnapshot() returns everything the console endpoint renders.
//
// A metrics bug here must NEVER break the realtime path: stamping is wrapped,
// the ack handler is tiny, and stats updates never throw outward.

import { getActiveSocketCount } from './connection-monitor'

// ─── Latency-sensitive event kinds (broadcast type → metric kind) ────────────

const STAMPED_KINDS: Record<string, string> = {
  'queue:called': 'queue-called', // staff pressed "call next" → customer phone
  'notification:your-turn': 'notification-your-turn',
  'notification:turn-approaching': 'notification-turn-approaching',
  'reservation:created': 'reservation-created', // online booking → agency screens
}

const ACK_TIMEOUT_MS = 30_000
const SWEEP_INTERVAL_MS = 10_000
const RESERVOIR_CAP = 400
const RECENT_RING_CAP = 12

// ─── State ───────────────────────────────────────────────────────────────────

interface PendingEvent {
  kind: string
  sentAt: number
}

const pending = new Map<string, PendingEvent>()

export interface EventKindStats {
  count: number // stamped (broadcast) events
  delivered: number // acked
  undelivered: number // timed out without ack
  avgMs: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  lastMs: number | null
  lastAt: string | null
}

interface KindState {
  stamped: number
  delivered: number
  undelivered: number
  durations: number[]
  lastMs: number | null
  lastAt: string | null
  recent: Array<{ at: string; ms: number }>
}

const kindStates = new Map<string, KindState>()

function stateFor(kind: string): KindState {
  let s = kindStates.get(kind)
  if (!s) {
    s = { stamped: 0, delivered: 0, undelivered: 0, durations: [], lastMs: null, lastAt: null, recent: [] }
    kindStates.set(kind, s)
  }
  return s
}

function percentileOf(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1))
  return Math.round(sorted[idx] * 10) / 10
}

function statsOf(s: KindState): EventKindStats {
  const sorted = [...s.durations].sort((a, b) => a - b)
  const avg = sorted.length > 0 ? Math.round((sorted.reduce((a, b) => a + b, 0) / sorted.length) * 10) / 10 : 0
  return {
    count: s.stamped,
    delivered: s.delivered,
    undelivered: s.undelivered,
    avgMs: avg,
    p50Ms: percentileOf(sorted, 50),
    p95Ms: percentileOf(sorted, 95),
    p99Ms: percentileOf(sorted, 99),
    lastMs: s.lastMs,
    lastAt: s.lastAt,
  }
}

// ─── 1. Stamping (from broadcastEvent) ───────────────────────────────────────

let ackEmitSeq = 0

/**
 * Stamp a latency-sensitive realtime event. MUTATES event.data in place (the
 * broadcast envelope is serialized per room right after this call, so the
 * stamp rides to every recipient). Non-stamped kinds are ignored silently.
 */
export function stampRealtimeEvent(event: Record<string, unknown>): void {
  try {
    const type = typeof event.type === 'string' ? event.type : ''
    const kind = STAMPED_KINDS[type]
    if (!kind) return
    const data = event.data
    if (!data || typeof data !== 'object' || Array.isArray(data)) return
    const id = `e2e_${Date.now().toString(36)}_${(++ackEmitSeq).toString(36)}_${Math.random().toString(36).slice(2, 6)}`
    const sentAt = Date.now()
    ;(data as Record<string, unknown>)._e2e = { id, kind, sentAt }
    pending.set(id, { kind, sentAt })
    stateFor(kind).stamped += 1
    // Bound: if the pending map somehow balloons (no clients acking), drop the
    // oldest entries — memory safety over measurement fidelity.
    if (pending.size > 5000) {
      const excess = pending.size - 5000
      let dropped = 0
      for (const key of pending.keys()) {
        pending.delete(key)
        if (++dropped >= excess) break
      }
    }
  } catch {
    // stamping bug — the event still goes out unchanged
  }
}

// ─── 2/3. Ack (from the Socket.IO handler) ───────────────────────────────────

/** Resolve a client ack. Returns true when the id was known (for handler logging). */
export function ackEvent(id: string): boolean {
  try {
    const entry = typeof id === 'string' ? pending.get(id) : undefined
    if (!entry) return false
    pending.delete(id)
    const ms = Math.max(0, Date.now() - entry.sentAt)
    const s = stateFor(entry.kind)
    s.delivered += 1
    if (s.durations.length < RESERVOIR_CAP) s.durations.push(ms)
    else if (Math.floor(Math.random() * s.delivered) < RESERVOIR_CAP) {
      s.durations[Math.floor(Math.random() * RESERVOIR_CAP)] = ms
    }
    s.lastMs = ms
    s.lastAt = new Date().toISOString()
    s.recent.push({ at: s.lastAt, ms })
    if (s.recent.length > RECENT_RING_CAP) s.recent.splice(0, s.recent.length - RECENT_RING_CAP)
    return true
  } catch {
    return false
  }
}

// ─── 4. Timeout sweep ────────────────────────────────────────────────────────

function sweepPending(): void {
  try {
    const cutoff = Date.now() - ACK_TIMEOUT_MS
    for (const [id, entry] of pending) {
      if (entry.sentAt < cutoff) {
        pending.delete(id)
        stateFor(entry.kind).undelivered += 1
      }
    }
  } catch {
    // sweep bug — keep going
  }
}

// ─── Snapshots / flush ───────────────────────────────────────────────────────

export interface EventLatencySnapshot {
  ackTimeoutSec: number
  socketsActive: number
  pendingNow: number
  kinds: Record<string, EventKindStats & { recent: Array<{ at: string; ms: number }> }>
}

export function getEventLatencySnapshot(): EventLatencySnapshot {
  const kinds: EventLatencySnapshot['kinds'] = {}
  for (const [kind, s] of kindStates) {
    kinds[kind] = { ...statsOf(s), recent: [...s.recent].reverse() }
  }
  return {
    ackTimeoutSec: Math.round(ACK_TIMEOUT_MS / 1000),
    socketsActive: getActiveSocketCount(),
    pendingNow: pending.size,
    kinds,
  }
}

export interface EventLatencyFlush {
  [kind: string]: EventKindStats
}

/** Per-kind aggregates for the PerfSample row; resets per-minute counters. */
export function getEventLatencyFlush(): EventLatencyFlush {
  const out: EventLatencyFlush = {}
  for (const [kind, s] of kindStates) {
    out[kind] = statsOf(s)
    // Percentiles/averages survive across minutes (rolling reservoir); the
    // per-minute counters reset so the flush is the minute's delta view.
    s.stamped = 0
    s.delivered = 0
    s.undelivered = 0
  }
  return out
}

// ─── Lifecycle ───────────────────────────────────────────────────────────────

let sweepTimer: ReturnType<typeof setInterval> | null = null

export function startEventLatencyEngine(): void {
  if (sweepTimer) return
  sweepTimer = setInterval(sweepPending, SWEEP_INTERVAL_MS)
  sweepTimer.unref?.()
}

export function stopEventLatencyEngine(): void {
  try { if (sweepTimer) clearInterval(sweepTimer) } catch { /* ignore */ }
  sweepTimer = null
}
