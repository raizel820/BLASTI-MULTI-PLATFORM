// ─── connection-monitor — client connection stability (super-admin console) ──
//
// Tracks the Socket.IO connection lifecycle per client kind (device / admin /
// owner / staff / customer / anon-kiosk):
//
//   - noteConnect() / noteDisconnect() called from the io.on('connection') /
//     disconnect handlers in index.ts
//   - per-minute counters (connects, disconnects, unexpected) drained by the
//     perf-monitor flush into PerfSample (connConnects/connDisconnects/
//     connUnexpected + connByKind JSON)
//   - a bounded ring of the most recent disconnect events (kind, reason,
//     session duration, expected/unexpected classification) for the console
//
// "Expected" disconnects (NOT counted as client-side connection problems):
//   - the server namespace / client namespace closed the socket itself
//   - an ADMIN-DECLARED MAINTENANCE WINDOW is active (setMaintenance() —
//     persisted in SystemSetting so it survives restarts; while active, all
//     disconnects are expected, e.g. a planned VPS outage or deploy restart)
//   - the API shutdown path (SIGTERM) — sockets die with the process, the
//     boot outage record covers the gap instead
//
// Everything is fire-and-forget: a monitor bug must never affect sockets.

import { db } from '@blasti/db'
import { appendMonitoringEvent } from './monitoring-event-log'

// ─── Client kind ─────────────────────────────────────────────────────────────

export type ConnKind = 'device' | 'admin' | 'owner' | 'staff' | 'customer' | 'anon'

/**
 * Classify a socket at connect time. Index.ts calls this AFTER the device /
 * auth handlers may have enriched the socket, and again on disconnect is NOT
 * needed — the kind is captured at connect and stored per socket id.
 * `authUser` shape = the SessionToken payload (role/id) or null for kiosks.
 */
export function classifySocketKind(opts: {
  isDevice: boolean
  authRole: string | null
  hasAgencyRoom: boolean
}): ConnKind {
  if (opts.isDevice) return 'device'
  if (opts.authRole === 'SUPER_ADMIN') return 'admin'
  if (opts.authRole === 'OWNER') return 'owner'
  if (opts.authRole === 'STAFF') return 'staff'
  if (opts.authRole === 'CUSTOMER') return 'customer'
  return 'anon'
}

// ─── State ───────────────────────────────────────────────────────────────────

interface SocketEntry {
  kind: ConnKind
  connectedAt: number
}

const activeSockets = new Map<string, SocketEntry>()

export interface ConnMinute {
  connects: number
  disconnects: number
  unexpected: number
  byKind: Record<string, { connects: number; disconnects: number; unexpected: number }>
}

let minute: ConnMinute = freshMinute()

function freshMinute(): ConnMinute {
  return { connects: 0, disconnects: 0, unexpected: 0, byKind: {} }
}

function kindCounter(m: ConnMinute, kind: string): { connects: number; disconnects: number; unexpected: number } {
  let k = m.byKind[kind]
  if (!k) {
    k = { connects: 0, disconnects: 0, unexpected: 0 }
    m.byKind[kind] = k
  }
  return k
}

export interface ConnDisconnectEvent {
  at: string
  kind: ConnKind
  reason: string
  durationSec: number
  unexpected: boolean
}

const DISCONNECT_RING_CAP = 120
const disconnectRing: ConnDisconnectEvent[] = []

// ─── Maintenance window (admin-declared) ─────────────────────────────────────

export interface MaintenanceState {
  enabled: boolean
  note: string
  updatedAt: string | null
}

const MAINTENANCE_KEY = 'monitoring.maintenance'
let maintenance: MaintenanceState = { enabled: false, note: '', updatedAt: null }
let maintenanceLoaded = false

export async function loadMaintenanceState(): Promise<void> {
  if (maintenanceLoaded) return
  maintenanceLoaded = true
  try {
    const row = await db.systemSetting.findUnique({ where: { key: MAINTENANCE_KEY }, select: { value: true } })
    if (row) {
      const parsed = JSON.parse(row.value) as MaintenanceState
      if (parsed && typeof parsed.enabled === 'boolean') maintenance = parsed
    }
  } catch {
    // unreadable state → default off
  }
}

export function isMaintenanceActive(): boolean {
  return maintenance.enabled
}

export function getMaintenanceState(): MaintenanceState {
  return { ...maintenance }
}

export async function setMaintenanceState(enabled: boolean, note: string): Promise<MaintenanceState> {
  maintenance = { enabled, note: String(note ?? '').slice(0, 300), updatedAt: new Date().toISOString() }
  maintenanceLoaded = true
  const value = JSON.stringify(maintenance)
  try {
    await db.systemSetting.upsert({
      where: { key: MAINTENANCE_KEY },
      create: { key: MAINTENANCE_KEY, value },
      update: { value },
    })
  } catch (error) {
    console.error('[CONN-MONITOR] maintenance persist failed:', error instanceof Error ? error.message : error)
  }
  return { ...maintenance }
}

// ─── Connect / Disconnect ────────────────────────────────────────────────────

export function noteConnect(socketId: string, kind: ConnKind): void {
  try {
    activeSockets.set(socketId, { kind, connectedAt: Date.now() })
    minute.connects += 1
    kindCounter(minute, kind).connects += 1
  } catch {
    // monitor bug — never the socket
  }
}

/**
 * Refine a socket's kind AFTER the connect-time provisional classification.
 * The socket arrives unauthenticated ('anon'); the async handshake auth then
 * resolves (index.ts 'auth upgrade' can even promote it MID-SESSION), and a
 * device socket is flagged when join:device runs. Each refinement keeps the
 * ORIGINAL connectedAt — session durations stay honest.
 */
export function updateSocketKind(socketId: string, kind: ConnKind): void {
  try {
    const entry = activeSockets.get(socketId)
    if (!entry || entry.kind === kind) return
    entry.kind = kind
  } catch {
    // monitor bug — never the socket
  }
}

const EXPECTED_REASONS = new Set([
  'client namespace disconnect',
  'server namespace disconnect',
])

export function noteDisconnect(socketId: string, reason: string): void {
  try {
    const entry = activeSockets.get(socketId)
    activeSockets.delete(socketId)
    const kind: ConnKind = entry?.kind ?? 'anon'
    const durationSec = entry ? Math.max(0, Math.round((Date.now() - entry.connectedAt) / 1000)) : 0
    const expected = EXPECTED_REASONS.has(reason) || maintenance.enabled
    minute.disconnects += 1
    kindCounter(minute, kind).disconnects += 1
    if (!expected) {
      minute.unexpected += 1
      kindCounter(minute, kind).unexpected += 1
    }
    // Only transport-level drops of real clients are interesting enough for
    // the ring (admin room churn and anon polling sockets spam otherwise).
    disconnectRing.push({
      at: new Date().toISOString(),
      kind,
      reason: String(reason ?? 'unknown').slice(0, 60),
      durationSec,
      unexpected: !expected,
    })
    if (disconnectRing.length > DISCONNECT_RING_CAP) {
      disconnectRing.splice(0, disconnectRing.length - DISCONNECT_RING_CAP)
    }
    // 0.7.25 — durable audit: UNEXPECTED disconnects land in the Logs
    // Manager “Monitoring” stream (expected ones — namespace closes, and
    // everything during a declared maintenance window — stay out: those are
    // the planned outages the operator already knows about).
    if (!expected) {
      appendMonitoringEvent({
        kind: 'connection',
        stage: 'disconnect_unexpected',
        level: kind === 'device' ? 'warn' : 'info',
        message: `Unexpected disconnect (${kind}): ${String(reason ?? 'unknown').slice(0, 60)}`,
        data: { kind, reason: String(reason ?? 'unknown').slice(0, 60), durationSec },
      })
    }
  } catch {
    // monitor bug — never the socket
  }
}

// ─── Snapshots ───────────────────────────────────────────────────────────────

export function getActiveSocketCount(): number {
  return activeSockets.size
}

export function getConnectionSnapshot(): {
  activeTotal: number
  activeByKind: Record<string, number>
  minute: ConnMinute
  recentDisconnects: ConnDisconnectEvent[]
  maintenance: MaintenanceState
} {
  const activeByKind: Record<string, number> = {}
  for (const entry of activeSockets.values()) {
    activeByKind[entry.kind] = (activeByKind[entry.kind] ?? 0) + 1
  }
  return {
    activeTotal: activeSockets.size,
    activeByKind,
    minute,
    recentDisconnects: disconnectRing.slice(-40).reverse(),
    maintenance: { ...maintenance },
  }
}

export interface ConnectionMinuteFlush extends ConnMinute {}

/** Drain the per-minute counters for the PerfSample flush. */
export function drainConnectionMinute(): ConnectionMinuteFlush {
  const out = minute
  minute = freshMinute()
  return out
}
