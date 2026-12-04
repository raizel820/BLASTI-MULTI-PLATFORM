/**
 * BLASTI Realtime Emit — Server-side helper for broadcasting Socket.IO events
 *
 * This module is used by Next.js API routes to emit real-time events
 * to the Socket.IO server (mini-service on port 3003).
 *
 * Usage in API routes:
 *   import { emitQueueEvent, emitNotificationEvent, emitReservationEvent, emitAgencyEvent, emitStaffEvent } from '@/lib/realtime-emit'
 *
 *   // After calling next ticket:
 *   await emitQueueEvent('queue:called', agencyId, { ticketNumber, customerName, serviceId })
 *
 *   // After customer joins:
 *   await emitQueueEvent('queue:joined', agencyId, { position, estimatedWait })
 *
 *   // After reservation change:
 *   await emitReservationEvent('reservation:created', agencyId, userId, { ...data })
 *
 *   // Send personal notification:
 *   await emitNotificationEvent('notification:your-turn', userId, { ticketNumber, agencyName })
 *
 *   // Agency settings update:
 *   await emitAgencyEvent('agency:updated', agencyId, { ...data })
 *
 *   // Staff change:
 *   await emitStaffEvent('staff:updated', agencyId, { ...data })
 *
 * Task 55-b: every successful emit fetch records ONE DataUsageEvent
 * (trafficType REALTIME) through lib/data-usage.ts — see recordEmitUsage.
 */

import { recordDataUsage } from './data-usage'
// 0.6.134 — ETA real-time wiring: every queue/reservation mutation event now
// ALSO triggers the debounced ETA recompute + 'eta:update' broadcast (§6 of
// the ETA Engine v2.0 spec). Previously scheduleEtaRecalculation was only
// invoked by the 60-second overtime tick, so pushed ETAs could lag reality
// by up to a minute after join/call/cancel bursts.
import { scheduleEtaRecalculation } from './eta-broadcaster'

const REALTIME_SERVICE_PORT = 3003
// Prefer the env var (set in .env as REALTIME_SERVICE_URL); fall back to localhost
const REALTIME_SERVICE_URL = process.env.REALTIME_SERVICE_URL || `http://localhost:${REALTIME_SERVICE_PORT}`
// Phase 1a: Use INTERNAL_SECRET for service-to-service auth (x-internal-secret header)
const INTERNAL_SECRET = process.env.INTERNAL_SECRET || process.env.REALTIME_SECRET || ''

// ─── Task 55-b — data-usage instrumentation ────────────────────────────────
//
// APPROXIMATION: one DataUsageEvent per successful EMIT (the API → realtime
// service POST), NOT per connected client — a fan-out to N sockets still
// counts as one event. downloadBytes approximates the JSON payload length the
// service will relay to clients (JSON.stringify(...).length per contract
// §2.3); the API's own loopback upload to the realtime service is deliberately
// not metered. Attribution (agencyId/userId) rides along when the helper
// knows it — notification/device emits attribute to the user, room emits to
// the agency, admin emits stay platform-level (null).
function recordEmitUsage(
  payloadJson: string,
  attribution: { agencyId?: string | null; userId?: string | null },
  status: number,
  path: string,
): void {
  recordDataUsage({
    trafficType: 'REALTIME',
    downloadBytes: payloadJson.length,
    agencyId: attribution.agencyId ?? null,
    userId: attribution.userId ?? null,
    path,
    method: 'POST',
    status,
  })
}

/** Shared header builder — keeps every emit fetch identical. */
function emitHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
  }
  if (INTERNAL_SECRET) {
    headers['x-internal-secret'] = INTERNAL_SECRET
  }
  return headers
}

// ─── Types ─────────────────────────────────────────────────────────────────

export type QueueEventType =
  | 'queue:created'
  | 'queue:updated'
  | 'queue:called'
  | 'queue:completed'
  | 'queue:no-show'
  | 'queue:cancelled'
  | 'queue:joined'
  | 'queue:walk-in'
  | 'queue:paused'
  | 'queue:resumed'
  | 'queue:position-changed'
  | 'queue:settings-updated'
  // 0.6.134 — the ETA engine's versioned prediction broadcast (§6 of the ETA
  // Engine v2.0 spec) rides the same agency-room channel. It is emitted by
  // eta-broadcaster.ts through emitQueueEvent, so the union must admit it
  // (this also fixes the long-standing tsc error on that call site).
  | 'eta:update'

export type ReservationEventType =
  | 'reservation:created'
  | 'reservation:updated'
  | 'reservation:cancelled'

export type NotificationEventType =
  | 'notification:new'
  | 'notification:turn-approaching'
  | 'notification:your-turn'
  | 'notification:ticket-reply'
  | 'notification:ticket-status'

export type KioskEventType = 'kiosk:update'

export type AgencyEventType =
  | 'agency:updated'

/** r21-7 — counter control lifecycle events (routed to the agency room). */
export type CounterEventType =
  | 'counter:claimed'
  | 'counter:released'
  | 'counter:lost'
  | 'counter:request-created'
  | 'counter:request-approved'
  | 'counter:request-rejected'
  | 'counter:request-expired'

export type StaffEventType =
  | 'staff:updated'

export type DeviceEventType =
  | 'device:registered'
  | 'agency-device:connected'
  | 'agency-device:disconnected'
  | 'agency-device:updated'
  // 0.6.105 — background receipt printing: a cloud-registered kiosk relays
  // its print job through the agency room to the active BLASTI desktop app
  // on the printer-host machine.
  | 'agency-device:print-job'
  // 0.6.126 — REVOCATION PROPAGATION: a device deleted/unpaired in the CLOUD
  // registry must die on the LAN too. The desktop's local store keeps its
  // own mirror row (with the same canonical token) — without this event the
  // deleted kiosk kept beating to the desktop and issuing tickets forever
  // (field fault: "deleted devices still can connect and create reservations").
  | 'agency-device:revoked'

export type AdminEventType =
  | 'admin:stats-updated'
  | 'admin:user-created'
  | 'admin:ticket-created'
  | 'admin:ticket-updated'

export interface QueueEventPayload {
  type: QueueEventType
  agencyId: string
  data: Record<string, unknown>
}

export interface ReservationEventPayload {
  type: ReservationEventType
  agencyId: string
  userId?: string
  data: Record<string, unknown>
}

export interface NotificationEventPayload {
  type: NotificationEventType
  userId: string
  data: Record<string, unknown>
}

export interface KioskEventPayload {
  type: KioskEventType
  agencyId: string
  data: Record<string, unknown>
}

export interface AgencyEventPayload {
  type: AgencyEventType
  agencyId: string
  data: Record<string, unknown>
}

export interface CounterEventPayload {
  type: CounterEventType
  agencyId: string
  data: Record<string, unknown>
}

export interface StaffEventPayload {
  type: StaffEventType
  agencyId: string
  data: Record<string, unknown>
}

export interface DeviceEventPayload {
  type: DeviceEventType
  userId: string
  data: Record<string, unknown>
}

export interface AdminEventPayload {
  type: AdminEventType
  data: Record<string, unknown>
}

// ─── Emit Functions ────────────────────────────────────────────────────────

/**
 * Emit a queue event to all clients in an agency room.
 * Used when queue state changes (call next, complete, join, pause, etc.)
 *
 * 0.6.134 — queue-mutation events additionally schedule the coalesced ETA
 * recompute (250 ms debounce, in-flight guard, stale-output guard inside
 * eta-broadcaster.ts) so every display/mobile/kiosk client receives an
 * 'eta:update' push reflecting the new state within ~250 ms instead of
 * waiting for the 60 s overtime tick.
 */
export async function emitQueueEvent(
  type: QueueEventType,
  agencyId: string,
  data: Record<string, unknown> = {}
): Promise<boolean> {
  try {
    // ETA-relevant mutations — every event except pure passthroughs. All of
    // them change either the waiting set, counter availability or pause state.
    scheduleEtaRecalculation(agencyId)
    const body = JSON.stringify({ type, agencyId, data })
    const response = await fetch(`${REALTIME_SERVICE_URL}/emit`, {
      method: 'POST',
      headers: emitHeaders(),
      body,
      signal: AbortSignal.timeout(3000),
    })
    if (response.ok) recordEmitUsage(body, { agencyId }, response.status, '/realtime/emit')
    return response.ok
  } catch (error) {
    console.warn(`[Realtime] Failed to emit ${type} for agency ${agencyId}:`, error instanceof Error ? error.message : error)
    return false
  }
}

/**
 * Emit a reservation event to the agency room and optionally to a specific customer.
 *
 * 0.6.134 — reservation create/update/cancel changes the scheduled-ticket set
 * the simulation consumes (FIXED_TIME_LATER / FUTURE_DATE arrivals with
 * attendance probabilities) — schedule the same coalesced ETA recompute.
 */
export async function emitReservationEvent(
  type: ReservationEventType,
  agencyId: string,
  userId: string | undefined,
  data: Record<string, unknown> = {}
): Promise<boolean> {
  try {
    scheduleEtaRecalculation(agencyId)
    const body = JSON.stringify({ type, agencyId, userId, data })
    const response = await fetch(`${REALTIME_SERVICE_URL}/emit`, {
      method: 'POST',
      headers: emitHeaders(),
      body,
      signal: AbortSignal.timeout(3000),
    })
    if (response.ok) recordEmitUsage(body, { agencyId, userId: userId ?? null }, response.status, '/realtime/emit')
    return response.ok
  } catch (error) {
    console.warn(`[Realtime] Failed to emit ${type} for agency ${agencyId}:`, error instanceof Error ? error.message : error)
    return false
  }
}

/**
 * Emit a notification event to a specific user.
 * Used for "your turn", "turn approaching", etc.
 */
export async function emitNotificationEvent(
  type: NotificationEventType,
  userId: string,
  data: Record<string, unknown> = {}
): Promise<boolean> {
  try {
    const body = JSON.stringify({ type, userId, data })
    const response = await fetch(`${REALTIME_SERVICE_URL}/emit`, {
      method: 'POST',
      headers: emitHeaders(),
      body,
      signal: AbortSignal.timeout(3000),
    })
    if (response.ok) recordEmitUsage(body, { userId }, response.status, '/realtime/emit')
    return response.ok
  } catch (error) {
    console.warn(`[Realtime] Failed to emit ${type} for user ${userId}:`, error instanceof Error ? error.message : error)
    return false
  }
}

/**
 * Emit a kiosk update event for the kiosk display.
 * Used when the "now serving" display needs updating.
 */
export async function emitKioskEvent(
  agencyId: string,
  data: Record<string, unknown> = {}
): Promise<boolean> {
  try {
    const body = JSON.stringify({ type: 'kiosk:update', agencyId, data })
    const response = await fetch(`${REALTIME_SERVICE_URL}/emit`, {
      method: 'POST',
      headers: emitHeaders(),
      body,
      signal: AbortSignal.timeout(3000),
    })
    if (response.ok) recordEmitUsage(body, { agencyId }, response.status, '/realtime/emit')
    return response.ok
  } catch (error) {
    console.warn(`[Realtime] Failed to emit kiosk:update for agency ${agencyId}:`, error instanceof Error ? error.message : error)
    return false
  }
}

/**
 * Emit an agency update event to all clients in the agency room.
 * Used when agency settings, profile, or working hours change.
 */
export async function emitAgencyEvent(
  type: AgencyEventType,
  agencyId: string,
  data: Record<string, unknown> = {}
): Promise<boolean> {
  try {
    const body = JSON.stringify({ type, agencyId, data })
    const response = await fetch(`${REALTIME_SERVICE_URL}/emit`, {
      method: 'POST',
      headers: emitHeaders(),
      body,
      signal: AbortSignal.timeout(3000),
    })
    if (response.ok) recordEmitUsage(body, { agencyId }, response.status, '/realtime/emit')
    return response.ok
  } catch (error) {
    console.warn(`[Realtime] Failed to emit ${type} for agency ${agencyId}:`, error instanceof Error ? error.message : error)
    return false
  }
}

/**
 * Emit a staff update event to all clients in the agency room.
 * Used when staff is added, removed, or permissions change.
 */
export async function emitStaffEvent(
  type: StaffEventType,
  agencyId: string,
  data: Record<string, unknown> = {}
): Promise<boolean> {
  try {
    const body = JSON.stringify({ type, agencyId, data })
    const response = await fetch(`${REALTIME_SERVICE_URL}/emit`, {
      method: 'POST',
      headers: emitHeaders(),
      body,
      signal: AbortSignal.timeout(3000),
    })
    if (response.ok) recordEmitUsage(body, { agencyId }, response.status, '/realtime/emit')
    return response.ok
  } catch (error) {
    console.warn(`[Realtime] Failed to emit ${type} for agency ${agencyId}:`, error instanceof Error ? error.message : error)
    return false
  }
}

/**
 * r21-7 — Emit a counter control event to the agency room (claim, release,
 * request lifecycle). The socket relay in index.ts routes every `counter:*`
 * type to `agency:${agencyId}`.
 */
export async function emitCounterEvent(
  type: CounterEventType,
  agencyId: string,
  data: Record<string, unknown> = {}
): Promise<boolean> {
  try {
    const body = JSON.stringify({ type, agencyId, data })
    const response = await fetch(`${REALTIME_SERVICE_URL}/emit`, {
      method: 'POST',
      headers: emitHeaders(),
      body,
      signal: AbortSignal.timeout(3000),
    })
    if (response.ok) recordEmitUsage(body, { agencyId }, response.status, '/realtime/emit')
    return response.ok
  } catch (error) {
    console.warn(`[Realtime] Failed to emit ${type} for agency ${agencyId}:`, error instanceof Error ? error.message : error)
    return false
  }
}

/**
 * Emit a device event to a specific customer room.
 * Used when a device is registered for a user.
 */
export async function emitDeviceEvent(
  type: DeviceEventType,
  userId: string,
  data: Record<string, unknown> = {}
): Promise<boolean> {
  try {
    const body = JSON.stringify({ type, userId, data })
    const response = await fetch(`${REALTIME_SERVICE_URL}/emit`, {
      method: 'POST',
      headers: emitHeaders(),
      body,
      signal: AbortSignal.timeout(3000),
    })
    if (response.ok) recordEmitUsage(body, { userId }, response.status, '/realtime/emit')
    return response.ok
  } catch (error) {
    console.warn(`[Realtime] Failed to emit ${type} for user ${userId}:`, error instanceof Error ? error.message : error)
    return false
  }
}

/**
 * 0.6.101 — Push a PAIRING REQUEST into the waiting device's pre-pairing
 * socket room(s). The historic flow only wrote a DeviceCommand row and let
 * the device's 5-second /device-status poll discover it — and whenever the
 * device polled a DIFFERENT store (or the poll raced the write) the request
 * never arrived ("pairing request is not reaching to the kiosk device").
 * The payload matches the poll's pairingRequests shape so the kiosk handles
 * both channels with one code path.
 */
export async function emitPairingWaitEvent(
  data: {
    id: string
    deviceId: string
    fingerprint?: string | null
    agencyId?: string
    agencyName?: string
    agencyNameAr?: string
    agencyNameFr?: string
    sentByName?: string
    deviceToken?: string
    sentAt?: string
  },
): Promise<boolean> {
  try {
    const body = JSON.stringify({ type: 'pairing-request', data })
    const response = await fetch(`${REALTIME_SERVICE_URL}/emit`, {
      method: 'POST',
      headers: emitHeaders(),
      body,
      signal: AbortSignal.timeout(3000),
    })
    if (response.ok) recordEmitUsage(body, { agencyId: data.agencyId ?? null }, response.status, '/realtime/emit')
    return response.ok
  } catch (error) {
    console.warn(`[Realtime] Failed to emit pairing-request for device ${data.deviceId}:`, error instanceof Error ? error.message : error)
    return false
  }
}

/**
 * Emit an agency device event to the agency room.
 * Used when a TV/Kiosk/Display device connects, disconnects, or is updated.
 */
export async function emitAgencyDeviceEvent(
  type: DeviceEventType,
  agencyId: string,
  data: Record<string, unknown> = {}
): Promise<boolean> {
  try {
    const body = JSON.stringify({ type, agencyId, data })
    const response = await fetch(`${REALTIME_SERVICE_URL}/emit`, {
      method: 'POST',
      headers: emitHeaders(),
      body,
      signal: AbortSignal.timeout(3000),
    })
    if (response.ok) recordEmitUsage(body, { agencyId }, response.status, '/realtime/emit')
    return response.ok
  } catch (error) {
    console.warn(`[Realtime] Failed to emit ${type} for agency ${agencyId}:`, error instanceof Error ? error.message : error)
    return false
  }
}

/**
 * Emit an admin event to the admin:global room.
 * Used for admin dashboard updates.
 */
export async function emitAdminEvent(
  type: AdminEventType,
  data: Record<string, unknown> = {}
): Promise<boolean> {
  try {
    const body = JSON.stringify({ type, data })
    const response = await fetch(`${REALTIME_SERVICE_URL}/emit`, {
      method: 'POST',
      headers: emitHeaders(),
      body,
      signal: AbortSignal.timeout(3000),
    })
    if (response.ok) recordEmitUsage(body, {}, response.status, '/realtime/emit')
    return response.ok
  } catch (error) {
    console.warn(`[Realtime] Failed to emit ${type}:`, error instanceof Error ? error.message : error)
    return false
  }
}
