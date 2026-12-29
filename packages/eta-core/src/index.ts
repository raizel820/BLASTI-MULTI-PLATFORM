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
  baselineMinutes,
  cleanSamples,
  estimateWithLadder,
  medianOf,
  slotMultiplier,
} from './stats'
import {
  attachStatsToProvider,
  buildComponents,
  makeDurationProvider,
  predictNewJoiner,
  runSimulation,
} from './simulate'
import { recordObservation, slotKeyFor } from './stats'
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
  /**
   * Batch "join now" for EVERY listed service in ONE simulation run — one
   * virtual joiner per service appended simultaneously, then each joiner's
   * prediction extracted. Matches a world where one walk-in per service
   * appears at the same minute (the ground truth the year validation
   * probes), and costs ONE run instead of N.
   */
  predictJoiners: (input: SimulationInput, serviceIds: string[]) => Map<string, TicketEtaPrediction | null>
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
    // E1 fix — SLOT-FREE baselines: estimateMinutes re-applies m_slot, and the
    // final multiply below applies the service m_slot once — using it here
    // squared the multiplier on warm tiers (up to 4× at busy day-parts).
    for (const [key, stats] of Object.entries(tiers.staffStats ?? {})) {
      if (!key.startsWith(`${sid}:`)) continue
      const est = baselineMinutes(stats)
      if (est > 0) ladder.push({ avgMinutes: est, sampleCount: stats.sampleCount, name: `staff:${key}` })
    }

    // Tier 2 — service + agency (slot-free baseline, see E1 above).
    const svcStats = tiers.serviceStats[sid]
    if (svcStats) {
      const est = baselineMinutes(svcStats)
      if (est > 0) ladder.push({ avgMinutes: est, sampleCount: svcStats.sampleCount, name: 'service' })
    }

    // Owner-set service duration: authoritative cold-start prior (preserved
    // verbatim until learned samples mature via Empirical-Bayes shrinkage).
    const ownerMinutes = tiers.serviceDefaultMinutes?.[sid]
    if (ownerMinutes != null && ownerMinutes > 0) {
      ladder.push({ avgMinutes: ownerMinutes, sampleCount: 0, name: 'owner-default' })
    } else {
      // Tiers 4+5 — agency aggregate → business default (when no owner default).
      ladder.push(agencyTier)
      ladder.push({ avgMinutes: businessDefault, sampleCount: 0, name: 'business-default' })
    }

    const blended = estimateWithLadder(ladder, config)
    tierByService[sid] = blended
    const svcStatsForSlot = svcStats ?? null
    const mSlot = svcStatsForSlot ? slotMultiplier(svcStatsForSlot, now) : 1
    // The ladder blend is now genuinely slot-free (E1 fix — every tier above
    // is built from de-seasonalized baselines); apply m_slot from the
    // service's OWN learned slots EXACTLY ONCE so the prediction reflects the
    // current day-part.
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
    predictJoiners: (
      input: SimulationInput,
      serviceIds: string[],
    ): Map<string, TicketEtaPrediction | null> => {
      const maxByService = new Map<string, number>()
      for (const sid of serviceIds) {
        const max = input.tickets
          .filter((t) => t.serviceId === sid)
          .reduce((m, t) => Math.max(m, t.queueNumber), 0)
        maxByService.set(sid, max)
      }
      const joiners: SimTicket[] = serviceIds.map((sid) => ({
        id: `__joiner__${sid}`,
        serviceId: sid,
        queueNumber: (maxByService.get(sid) ?? 0) + 1,
        priorityBase: 0,
        priorityCap: 3,
        agingRatePerMin: 0.01,
        waitedMinutes: 0,
        attendanceProb: 1,
      }))
      const result = runSimulation({ ...input, tickets: [...input.tickets, ...joiners] }, durationOf)
      const out = new Map<string, TicketEtaPrediction | null>()
      for (const sid of serviceIds) out.set(sid, result.tickets[`__joiner__${sid}`] ?? null)
      return out
    },
  }
}

export { recordObservation, slotKeyFor }
