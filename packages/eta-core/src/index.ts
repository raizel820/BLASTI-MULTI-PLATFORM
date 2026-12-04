/**
 * @blasti/eta-core — BLASTI Smart ETA Engine v2.0 (pure, zero-I/O)
 * ─────────────────────────────────────────────────────────────────────────────
 * Single authoritative duration math + simulation logic shared by:
 *   - apps/api     (probabilistic online authority  → cloud_probabilistic)
 *   - apps/desktop (deterministic offline fallback  → local_offline)
 *
 * Tier 5 of assembleEngine wires snapshots → estimates → simulation.
 */

export * from './types'
export * from './stats'
export * from './simulate'

import type {
  DurationStatsSnapshot,
  DurationTier,
  EtaEngineConfig,
  SimulationResult,
  SimCounter,
  SimTicket,
} from './types'
import type { SimulationInput } from './simulate'
import {
  cleanSamples,
  estimateMinutes,
  estimateWithLadder,
  medianOf,
  slotKeyFor,
} from './stats'
import {
  attachStatsToProvider,
  buildComponents,
  makeDurationProvider,
  predictNewJoiner,
  runSimulation,
} from './simulate'
import { recordObservation, slotMultiplier } from './stats'
import type { TicketEtaPrediction } from './types'

// ─── Tier 5: full engine assembly ────────────────────────────────────────────

export interface EngineTierStatsInput {
  /** (agency, service, staff?) snapshots keyed by serviceId (+staff variant). */
  serviceStats: Record<string, DurationStatsSnapshot>
  /** Optional staff-tier snapshots keyed `${serviceId}:${staffId}`. */
  staffStats?: Record<string, DurationStatsSnapshot>
  /** Agency-wide aggregate tier (mean across services, weighted by samples). */
  agencyAggregate?: DurationTier | null
  /** Configured business default (Agency.averageServiceTime) — tier 5. */
  businessDefaultMinutes: number
  /** Owner-set per-service duration override (Service.durationMinutes). */
  serviceDefaultMinutes?: Record<string, number | null>
}

export interface AssembledEngine {
  /** d̂ per serviceId (Empirical-Bayes ladder × slot multiplier at `now`). */
  estimateByService: Record<string, number>
  /** Tier diagnostics per serviceId. */
  tierByService: Record<string, DurationTier>
  /** The prediction entry point. */
  run: (input: SimulationInput) => SimulationResult
  /** Wait prediction for a NEW ticket appended at `serviceId`'s tail. */
  predictJoiner: (input: SimulationInput, serviceId: string) => TicketEtaPrediction | null
}

/**
 * Assemble the engine for ONE agency snapshot:
 *  1. Build the Empirical-Bayes ladder per service
 *     (staff → service → [agency aggregate] → business default).
 *  2. Apply the learned slot multiplier at the current instant.
 *  3. Wire stats into the bootstrap duration provider.
 */
export function assembleEngine(
  services: Array<{ id: string }>,
  counters: SimCounter[],
  tiers: EngineTierStatsInput,
  now: Date,
  config: EtaEngineConfig = {},
): AssembledEngine {
  const businessDefault = tiers.businessDefaultMinutes > 0 ? tiers.businessDefaultMinutes : 10

  // Agency aggregate tier fallback: weighted mean of per-service EWMA stats.
  const agencyTier: DurationTier = tiers.agencyAggregate ??
    (() => {
      let count = 0
      let sum = 0
      for (const stats of Object.values(tiers.serviceStats)) {
        const clean = cleanSamples(stats, config)
        if (clean.length > 0) {
          count += clean.length
          sum += medianOf(clean) * clean.length
        }
      }
      return count > 0
        ? { avgMinutes: sum / count, sampleCount: count, name: 'agency-aggregate' }
        : { avgMinutes: businessDefault, sampleCount: 0, name: 'business-default' }
    })()

  const estimateByService: Record<string, number> = {}
  const tierByService: Record<string, DurationTier> = {}

  for (const service of services) {
    const sid = service.id
    const ladder: DurationTier[] = []

    // Tier 1 — staff-specific (best-matching staff snapshot; the caller picks
    // the relevant staffId and passes `staffStats[`${sid}:${staffId}`]` merges
    // externally — here we blend ALL staff snapshots for the service).
    for (const [key, stats] of Object.entries(tiers.staffStats ?? {})) {
      if (!key.startsWith(`${sid}:`)) continue
      const est = estimateMinutes(stats, now, config)
      if (est > 0) ladder.push({ avgMinutes: est, sampleCount: stats.sampleCount, name: `staff:${key}` })
    }

    // Tier 2 — service + agency.
    const svcStats = tiers.serviceStats[sid]
    if (svcStats) {
      const est = estimateMinutes(svcStats, now, config)
      if (est > 0) ladder.push({ avgMinutes: est, sampleCount: svcStats.sampleCount, name: 'service' })
    }

    // Owner-set service duration: an authoritative override tier (P2-10
    // semantics preserved — it sits ABOVE history until samples mature via
    // the shrinkage weight).
    const ownerMinutes = tiers.serviceDefaultMinutes?.[sid]
    if (ownerMinutes != null && ownerMinutes > 0) {
      ladder.push({ avgMinutes: ownerMinutes, sampleCount: 0, name: 'owner-default' })
    }

    // Tiers 4+5 — agency aggregate → business default.
    ladder.push(agencyTier)
    ladder.push({ avgMinutes: businessDefault, sampleCount: 0, name: 'business-default' })

    const blended = estimateWithLadder(ladder, config)
    tierByService[sid] = blended
    const svcStatsForSlot = svcStats ?? null
    const mSlot = svcStatsForSlot ? slotMultiplier(svcStatsForSlot, now) : 1
    // The ladder blend is slot-free when built from EWMA (already
    // de-seasonalized); re-apply m_slot from the service's OWN learned slots
    // so the prediction reflects the current day-part.
    estimateByService[sid] = Math.round(blended.avgMinutes * mSlot * 10) / 10
  }

  const durationOf = attachStatsToProvider(
    makeDurationProvider(tiers.serviceStats, estimateByService, config),
    tiers.serviceStats,
    estimateByService,
  )

  return {
    estimateByService,
    tierByService,
    run: (input: SimulationInput) => runSimulation(input, durationOf),
    predictJoiner: (input: SimulationInput, serviceId: string): TicketEtaPrediction | null =>
      predictNewJoiner(input, durationOf, serviceId),
  }
}

export { recordObservation, slotKeyFor }
