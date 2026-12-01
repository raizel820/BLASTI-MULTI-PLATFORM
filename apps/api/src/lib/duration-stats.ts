/**
 * duration-stats.ts — ServiceDurationStats recorder + reader (ETA Engine v2.0 §2)
 * ─────────────────────────────────────────────────────────────────────────────
 * Cloud-side persistence for the learned duration statistics that
 * @blasti/eta-core consumes. The pure math (hard bounds, MAD gate, EWMA,
 * ring buffer, slot multipliers) lives in the shared package; this module is
 * the thin Prisma adapter:
 *
 *   recordServiceCompletion()  — call at EVERY ticket-completion site
 *   loadServiceStats()         — read one (agency, service) tier snapshot
 *   loadStaffStats()           — read the staff sub-tier snapshots
 *
 * The recorder is fire-and-forget safe: it NEVER throws into the caller's
 * transaction/route — a stats failure must never fail a business write.
 */

import { db } from '@blasti/db'
import {
  EMPTY_DURATION_STATS,
  passesHardBounds,
  recordObservation,
  type DurationStatsSnapshot,
  type DurationTier,
  type SlotKey,
  type SlotStat,
} from '@blasti/eta-core'

function parseSnapshot(row: {
  ewmaMeanMinutes: number
  logMean: number
  logStd: number
  sampleCount: number
  excludedCount: number
  ringBuffer: string
  slotStats: string
}): DurationStatsSnapshot {
  let ring: number[] = []
  let slots: Partial<Record<SlotKey, SlotStat>> = {}
  try { ring = JSON.parse(row.ringBuffer || '[]') } catch { /* keep [] */ }
  try { slots = JSON.parse(row.slotStats || '{}') } catch { /* keep {} */ }
  return {
    ewmaMeanMinutes: row.ewmaMeanMinutes,
    logMean: row.logMean,
    logStd: row.logStd,
    sampleCount: row.sampleCount,
    excludedCount: row.excludedCount,
    ringBuffer: Array.isArray(ring) ? ring : [],
    slotStats: slots && typeof slots === 'object' ? slots : {},
  }
}

/**
 * Record one completed service session into both tiers
 * ((agency, service) always; (agency, service, staff) when staff known).
 * `durationMinutes` is the ACTIVE duration: (completedAt − calledAt) / 60000
 * — queue waiting time and unstarted cancellations must NEVER reach here.
 */
export async function recordServiceCompletion(params: {
  agencyId: string
  serviceId: string
  staffId?: string | null
  businessDefaultMinutes: number
  durationMinutes: number
  completedAt?: Date
}): Promise<void> {
  const { agencyId, serviceId, staffId, businessDefaultMinutes, durationMinutes } = params
  try {
    // §2.4 Stage 1 — hard sanity bounds (instant closures / forgotten tickets).
    if (!passesHardBounds(durationMinutes, businessDefaultMinutes)) return
    const observedAt = params.completedAt ?? new Date()

    const tiers: Array<{ staffId: string | null }> = [{ staffId: null }]
    if (staffId) tiers.push({ staffId })

    for (const tier of tiers) {
      const existing = await db.serviceDurationStats.findFirst({
        where: { agencyId, serviceId, staffId: tier.staffId },
      })
      const snapshot = existing ? parseSnapshot(existing) : EMPTY_DURATION_STATS

      // recordObservation (eta-core) applies the MAD gate + EWMA updates.
      const next = recordObservation(snapshot, durationMinutes, observedAt)

      const payload = {
        ewmaMeanMinutes: next.ewmaMeanMinutes,
        logMean: next.logMean,
        logStd: next.logStd,
        sampleCount: next.sampleCount,
        excludedCount: next.excludedCount,
        ringBuffer: JSON.stringify(next.ringBuffer),
        slotStats: JSON.stringify(next.slotStats),
      }
      if (existing) {
        await db.serviceDurationStats.update({ where: { id: existing.id }, data: payload })
      } else {
        await db.serviceDurationStats.create({ data: { agencyId, serviceId, staffId: tier.staffId, ...payload } })
      }
    }
  } catch (error) {
    // Stats are best-effort: log loudly, never break the queue write.
    console.warn('[ETA-STATS] recordServiceCompletion failed:',
      error instanceof Error ? error.message : error)
  }
}

/** Load the (agency, service) tier snapshot (null when cold). */
export async function loadServiceStats(
  agencyId: string,
  serviceId: string,
): Promise<DurationStatsSnapshot | null> {
  try {
    const row = await db.serviceDurationStats.findFirst({
      where: { agencyId, serviceId, staffId: null },
    })
    return row ? parseSnapshot(row) : null
  } catch {
    return null
  }
}

/** Load every staff sub-tier snapshot for one service. */
export async function loadStaffStats(
  agencyId: string,
  serviceId: string,
): Promise<Record<string, DurationStatsSnapshot>> {
  const out: Record<string, DurationStatsSnapshot> = {}
  try {
    const rows = await db.serviceDurationStats.findMany({
      where: { agencyId, serviceId, staffId: { not: null } },
      take: 100,
    })
    for (const row of rows) {
      if (!row.staffId) continue
      out[`${serviceId}:${row.staffId}`] = parseSnapshot(row)
    }
  } catch { /* cold */ }
  return out
}

/** Aggregated diagnostic: per-service tier ladder head (for admin panels). */
export async function loadServiceTierSummaries(
  agencyId: string,
): Promise<Record<string, DurationTier>> {
  const out: Record<string, DurationTier> = {}
  try {
    const rows = await db.serviceDurationStats.findMany({
      where: { agencyId, staffId: null },
      take: 200,
    })
    for (const row of rows) {
      const snap = parseSnapshot(row)
      out[row.serviceId] = {
        avgMinutes: snap.ewmaMeanMinutes,
        sampleCount: snap.sampleCount,
        name: 'service-stats',
      }
    }
  } catch { /* cold */ }
  return out
}
