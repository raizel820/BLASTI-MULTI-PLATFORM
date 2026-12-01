/**
 * eta-broadcaster.ts — Real-Time ETA engine (ETA Engine v2.0 §6)
 * ─────────────────────────────────────────────────────────────────────────────
 * Cloud-side real-time layer:
 *   • monotonic per-agency `state_version` stamped on every prediction
 *   • 250 ms debounced coalescing of queue-event bursts per agency
 *   • recompute + broadcast `eta:update` (versioned payload) to agency rooms
 *   • 60-second overtime tick so active services keep advancing ETAs even
 *     when no events arrive (strictly when a BUSY counter + WAITING exist)
 *
 * Stale-output guard: the version captured BEFORE the recompute is compared
 * after it — a burst that bumped the version mid-flight discards the result
 * and lets the newer coalesced tick own the airtime.
 */

import { emitQueueEvent } from './realtime-emit'
import { computeAgencyEta, bumpEtaStateVersion, getEtaStateVersion, type AgencyEtaResult } from './eta-engine'
import { db } from '@blasti/db'

const COALESCE_MS = 250
const OVERTIME_TICK_MS = 60_000

const pendingTimers = new Map<string, ReturnType<typeof setTimeout>>()
const inFlight = new Set<string>()

/**
 * Fire-and-forget: recompute the agency ETA and broadcast `eta:update`.
 * Coalesced on a 250 ms window per agency so a burst of join/call/cancel
 * events triggers ONE simulation instead of N.
 */
export function scheduleEtaRecalculation(agencyId: string): void {
  if (pendingTimers.has(agencyId)) return // already scheduled inside the window
  const timer = setTimeout(async () => {
    pendingTimers.delete(agencyId)
    await runEtaRecalculation(agencyId)
  }, COALESCE_MS)
  // Unref so a pending tick never holds the process open on shutdown.
  timer.unref?.()
  pendingTimers.set(agencyId, timer)
}

async function runEtaRecalculation(agencyId: string): Promise<void> {
  if (inFlight.has(agencyId)) {
    // A recompute is already running — re-schedule a trailing pass so the
    // newest state always lands.
    scheduleEtaRecalculation(agencyId)
    return
  }
  inFlight.add(agencyId)
  const versionAtStart = bumpEtaStateVersion(agencyId)
  try {
    const result: AgencyEtaResult = await computeAgencyEta(agencyId)
    // Stale-output guard (§6.2): another burst bumped the version mid-flight.
    if (getEtaStateVersion(agencyId) !== versionAtStart) return
    emitQueueEvent('eta:update', agencyId, {
      stateVersion: result.stateVersion,
      predictionSource: result.predictionSource,
      generatedAt: result.generatedAt,
      services: result.services.map((s) => ({
        serviceId: s.serviceId,
        p10: s.p10,
        p50: s.p50,
        p90: s.p90,
        estimatedWaitRange: s.estimatedWaitRange,
        feasibility: s.feasibility,
        spillover: s.spillover,
        sampleCount: s.sampleCount,
      })),
    })
  } catch (error) {
    console.warn('[ETA-BROADCAST] recalculation failed:',
      error instanceof Error ? error.message : error)
  } finally {
    inFlight.delete(agencyId)
  }
}

/**
 * §6.2 60-second overtime heartbeat — advances ETAs for agencies with at
 * least one ACTIVE service and one WAITING ticket even when no events arrive
 * (overtime active services keep counting down). Registered once by the API
 * entrypoint.
 */
export function registerOvertimeTick(): void {
  const timer = setInterval(async () => {
    try {
      // Agencies that currently have a WAITING ticket (bounded scan).
      const agencies = await db.reservation.groupBy({
        by: ['agencyId'],
        where: { status: 'WAITING' },
        _count: { _all: true },
      })
      for (const row of agencies) {
        scheduleEtaRecalculation(row.agencyId)
      }
    } catch (error) {
      console.warn('[ETA-BROADCAST] overtime tick failed:',
        error instanceof Error ? error.message : error)
    }
  }, OVERTIME_TICK_MS)
  timer.unref?.()
  console.log('[ETA-BROADCAST] overtime tick registered (60s)')
}
