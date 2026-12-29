/**
 * @blasti/eta-core — Duration Engine (spec v2.0 §2)
 * ─────────────────────────────────────────────────────────────────────────────
 * Pure statistical primitives shared verbatim by cloud + desktop:
 *
 *   §2.2  De-seasonalized EWMA + learned time-of-day multipliers
 *   §2.3  Empirical-Bayes hierarchical shrinkage (w = n/(n+k)) across 5 tiers
 *   §2.4  Two-stage outlier gate + 60-sample clean ring buffer + log-space EWMA
 *   §3.2  Conditional remaining time for ACTIVE services (survival from buffer)
 */

import {
  type DurationStatsSnapshot,
  type DurationTier,
  type EtaEngineConfig,
  type SlotKey,
  type TimeSlot,
  clamp,
  percentileSorted,
} from './types'

// ─── §2.4 Stage 1 — Hard sanity bounds ──────────────────────────────────────

/**
 * Hard sanity gate applied at RECORD time: rejects accidental instant
 * closures (< min_seconds, default 20 s) and forgotten open tickets
 * (> max(4 × businessDefault, 180 min)).
 */
export function passesHardBounds(
  durationMinutes: number,
  businessDefaultMinutes: number,
  config: EtaEngineConfig = {},
): boolean {
  const minSeconds = config.minDurationSeconds ?? 20
  const hardMax = Math.max(
    4 * (businessDefaultMinutes > 0 ? businessDefaultMinutes : 10),
    config.maxDurationMinutes ?? 180,
  )
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) return false
  if (durationMinutes * 60 < minSeconds) return false
  if (durationMinutes > hardMax) return false
  return true
}

// ─── §2.4 Stage 2 — Robust MAD filter ───────────────────────────────────────

export function median(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1
    ? sorted[mid]
    : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * MAD outlier gate (spec: flag when |d − median| > threshold × 1.4826 × MAD,
 * only evaluated once n ≥ 15). Returns per-sample exclusion flags — the
 * caller RETAINS flagged rows (excluded_from_stats) and never deletes history.
 */
export function madOutlierFlags(samples: number[], config: EtaEngineConfig = {}): boolean[] {
  const threshold = config.madThreshold ?? 3.5
  const n = samples.length
  if (n < 15) return samples.map(() => false) // gate inert below 15 samples
  const med = median(samples)
  const absDeviations = samples.map((d) => Math.abs(d - med))
  const mad = median(absDeviations)
  if (mad <= 0) {
    // Degenerate spread (identical durations): flag nothing — the hard gate
    // already handled absurd values.
    return samples.map(() => false)
  }
  const scaled = threshold * 1.4826 * mad
  return absDeviations.map((dev) => dev > scaled)
}

/**
 * The clean subset of the ring buffer (MAD-flagged rows excluded from stats,
 * but preserved in the audit store by the recorder).
 */
export function cleanSamples(stats: DurationStatsSnapshot, config: EtaEngineConfig = {}): number[] {
  const flags = madOutlierFlags(stats.ringBuffer, config)
  return stats.ringBuffer.filter((_, i) => !flags[i])
}

// ─── §2.2 Time-slot multipliers (learned from observed durations) ───────────

/** Engine-clock minute-of-day → day-part slot. */
export function slotForMinuteOfDay(minuteOfDay: number): TimeSlot {
  const h = Math.floor(((minuteOfDay % 1440) + 1440) % 1440 / 60)
  if (h >= 5 && h < 11) return 'morning'
  if (h >= 11 && h < 14) return 'noon'
  if (h >= 14 && h < 18) return 'afternoon'
  if (h >= 18 && h < 23) return 'evening'
  return 'night'
}

/**
 * slotKeyFor — E13 fix: the engine clock is pinned to Africa/Algiers while
 * getHours() reads the HOST timezone, so on a UTC VPS the slot classification
 * of boundary hours drifted by one hour. Callers that own an engine-clock
 * minute-of-day pass it as the second argument; the weekday is then derived
 * from the epoch shifted by the caller-supplied tz offset (Africa/Algiers is
 * UTC+1 year-round, no DST). Without an override the behavior is unchanged
 * (host-local — legacy callers).
 */
export function slotKeyFor(date: Date, minuteOfDayOverride?: number, tzOffsetMinutes = 60): SlotKey {
  let minuteOfDay: number
  let day: number
  if (minuteOfDayOverride !== undefined) {
    minuteOfDay = ((Math.floor(minuteOfDayOverride) % 1440) + 1440) % 1440
    // Weekday of the ALGIERS wall clock: shift the epoch by the tz offset and
    // read UTC fields — pure epoch math, no host-locale dependence.
    const shifted = new Date(date.getTime() + tzOffsetMinutes * 60_000)
    day = shifted.getUTCDay()
  } else {
    minuteOfDay = date.getHours() * 60 + date.getMinutes()
    day = date.getDay() // 0 = Sunday
  }
  const weekend = day === 5 || day === 6 // Fri/Sat — the product's market weekend
  return `${slotForMinuteOfDay(minuteOfDay)}-${weekend ? 'weekend' : 'weekday'}`
}

/**
 * E13 helper — build a slot key directly from ENGINE-clock inputs
 * (minute-of-day + operating-day Fri/Sat flag) with ZERO dependence on the
 * host locale. The simulation's draw path and conditional-remaining path use
 * this; the learning path (recordObservation with real instants) keeps
 * slotKeyFor.
 */
export function slotKeyFrom(minuteOfDay: number, weekend: boolean): SlotKey {
  const norm = ((Math.floor(minuteOfDay) % 1440) + 1440) % 1440
  return `${slotForMinuteOfDay(norm)}-${weekend ? 'weekend' : 'weekday'}`
}

/**
 * Raw slot ratio for a precomputed key: slot mean ÷ overall mean, with the
 * same neutrality/clamp contract as slotMultiplier. (E13 companion of
 * slotKeyFrom.)
 */
export function slotMultiplierForKey(stats: DurationStatsSnapshot, key: SlotKey): number {
  let totalCount = 0
  let totalSum = 0
  for (const stat of Object.values(stats.slotStats)) {
    if (!stat) continue
    totalCount += stat.count
    totalSum += stat.sumMinutes
  }
  if (totalCount < 20) return 1
  const overallMean = totalSum / totalCount
  if (overallMean <= 0) return 1
  const slot = stats.slotStats[key]
  if (!slot || slot.count < 8) return 1
  const raw = slot.sumMinutes / slot.count / overallMean
  return clamp(raw, 0.5, 2.0)
}

/**
 * Learned multiplier m_slot for the given instant: slot mean ÷ overall mean.
 * Insufficient data (< 8 slot observations or < 20 overall) → 1.0 (neutral).
 * Clamped to [0.5, 2.0] so a quiet slot can never halve/quad the estimate.
 * (E13: optional engine-clock minute-of-day override — see slotKeyFor.)
 */
export function slotMultiplier(
  stats: DurationStatsSnapshot,
  at: Date,
  minuteOfDayOverride?: number,
): number {
  const key = slotKeyFor(at, minuteOfDayOverride)
  return slotMultiplierForKey(stats, key)
}

// ─── §2.2 De-seasonalized EWMA update ───────────────────────────────────────

function updateLogEwma(
  prevMean: number,
  prevStd: number,
  sampleMinutes: number,
  alpha: number,
): { mean: number; std: number } {
  const ln = Math.log(Math.max(sampleMinutes, 0.01))
  if (prevMean <= 0 || !Number.isFinite(prevMean)) {
    return { mean: ln, std: 0 }
  }
  const mean = alpha * ln + (1 - alpha) * prevMean
  // Welford-style EWMA of squared deviations: (ln - prevMean) * (ln - mean).
  const prevVar = prevStd * prevStd
  const variance = alpha * (ln - prevMean) * (ln - mean) + (1 - alpha) * prevVar
  return { mean, std: Math.sqrt(Math.max(variance, 0)) }
}

/**
 * 0.8.10 fix — raised from 0.96 (effective window ~25, which starved
 * slot.count >= 8 across multiple day-parts) to 0.985 (window ~67).
 */
const SLOT_DECAY = 0.985

/**
 * Record ONE clean observed duration into the stats snapshot (immutable —
 * returns the next snapshot). Caller MUST apply hard bounds FIRST (§2.4
 * stage 1); this function applies stage 2 (MAD gate against the buffer),
 * then updates: ring buffer, de-seasonalized EWMA, log-space EWMA, slots.
 * (E13: `observedAtMinuteOfDay` — when the caller owns an engine-clock
 * minute-of-day (Africa/Algiers), pass it so slot learning never depends on
 * the host timezone.)
 */
export function recordObservation(
  stats: DurationStatsSnapshot,
  durationMinutes: number,
  observedAt: Date,
  config: EtaEngineConfig = {},
  observedAtMinuteOfDay?: number,
): DurationStatsSnapshot {
  const alpha = config.alpha ?? 0.25
  const ringSize = config.ringSize ?? 60

  const mSlot = slotMultiplier(stats, observedAt, observedAtMinuteOfDay)
  const dNorm = durationMinutes / mSlot // de-seasonalize BEFORE the baseline EWMA

  const nextRing = [...stats.ringBuffer, dNorm].slice(-ringSize)
  const flags = madOutlierFlags(nextRing, config)
  const cleanRing = nextRing.filter((_, i) => !flags[i])

  // The EWMA baseline only learns from CLEAN samples (MAD gate, §2.4).
  const isOutlier = flags[flags.length - 1] === true
  const nextEwma = isOutlier
    ? stats.ewmaMeanMinutes
    : (stats.ewmaMeanMinutes > 0 && stats.sampleCount > 0
        ? alpha * dNorm + (1 - alpha) * stats.ewmaMeanMinutes
        : dNorm)

  const log = isOutlier
    ? { mean: stats.logMean, std: stats.logStd }
    : updateLogEwma(stats.logMean, stats.logStd, dNorm, alpha)

  // 0.8.10 fix: skip MAD-flagged outliers when updating slot accumulators so a
  // single forgotten/abandoned ticket does not skew the time-of-day factor.
  const nextSlotStats: DurationStatsSnapshot['slotStats'] = {}
  for (const [k, stat] of Object.entries(stats.slotStats)) {
    if (!stat) continue
    nextSlotStats[k] = {
      count: stat.count * (isOutlier ? 1 : SLOT_DECAY),
      sumMinutes: stat.sumMinutes * (isOutlier ? 1 : SLOT_DECAY),
    }
  }
  if (!isOutlier) {
    const key = slotKeyFor(observedAt, observedAtMinuteOfDay)
    const prevSlot = nextSlotStats[key] ?? { count: 0, sumMinutes: 0 }
    nextSlotStats[key] = {
      count: prevSlot.count + 1,
      sumMinutes: prevSlot.sumMinutes + durationMinutes,
    }
  }

  return {
    ewmaMeanMinutes: nextEwma,
    logMean: log.mean,
    logStd: log.std,
    sampleCount: stats.sampleCount + 1,
    excludedCount: stats.excludedCount + (isOutlier ? 1 : 0),
    ringBuffer: nextRing,
    slotStats: nextSlotStats,
  }
}

/**
 * The point duration estimate d̂ for a prediction at instant `at`:
 * baseline EWMA (Empirical-Bayes shrunk by the caller) × m_slot — the
 * time-of-day factor is RE-APPLIED here (never double-counted, §2.2).
 * Falls back to the log-space mean when the linear EWMA is still cold.
 */
export function estimateMinutes(
  stats: DurationStatsSnapshot,
  at: Date,
  config: EtaEngineConfig = {},
): number {
  return baselineMinutes(stats) * slotMultiplier(stats, at)
}

/**
 * E1 fix — the SLOT-FREE point estimate: de-seasonalized EWMA baseline,
 * log-space fallback, 0 when cold. The assembly ladder must be built from
 * THIS (never estimateMinutes) so m_slot is applied exactly ONCE at the end
 * of assembleEngine. Used by the simulation's conditional-remaining path as
 * the norm-unit d̂ too.
 */
export function baselineMinutes(stats: DurationStatsSnapshot): number {
  if (stats.ewmaMeanMinutes > 0) return stats.ewmaMeanMinutes
  if (stats.logMean > 0) return Math.exp(stats.logMean + (stats.logStd * stats.logStd) / 2)
  return 0
}

// ─── §2.3 Empirical-Bayes hierarchical shrinkage ────────────────────────────

/**
 * Blend a local estimate with its parent: w = n/(n+k);
 * d̂est = w·d̂local + (1−w)·d̂parent. Walk the tier ladder upward — each
 * level blends with the ALREADY-BLENDED parent so cold tiers lean on the
 * ladder smoothly (fewer than 5 samples → mostly defaults; 15+ → history).
 */
export function shrinkageBlend(
  local: DurationTier,
  parent: DurationTier,
  config: EtaEngineConfig = {},
): DurationTier {
  const k = config.priorStrengthK ?? 10
  if (local.sampleCount <= 0 && local.avgMinutes <= 0) return parent
  if (parent.sampleCount <= 0 && parent.avgMinutes <= 0) return local
  const n = Math.max(0, local.sampleCount)
  const w = n / (n + k)
  const avgMinutes = w * local.avgMinutes + (1 - w) * parent.avgMinutes
  return {
    avgMinutes,
    sampleCount: local.sampleCount,
    name: local.name ?? parent.name,
  }
}

/**
 * Walk the full fallback ladder (spec §2.3):
 *   (1) Service+Staff → (2) Service+Agency → (3) Parent Category+Agency →
 *   (4) General Agency Average → (5) Configured Business Default.
 * Tiers are supplied strongest-first; missing tiers (sampleCount 0 AND
 * avgMinutes 0) are skipped. Every level is Empirical-Bayes shrunk into the
 * blend of the levels above it.
 */
export function estimateWithLadder(
  tiers: DurationTier[],
  config: EtaEngineConfig = {},
): DurationTier {
  const usable = tiers.filter((t) => t && (t.sampleCount > 0 || t.avgMinutes > 0))
  if (usable.length === 0) return { avgMinutes: 0, sampleCount: 0, name: 'none' }
  let blended = usable[0]
  // E4 fix — duplicate-parent guard: cold parents (agency aggregate, business
  // default) frequently carry the SAME value when a service has no learned
  // stats. Blending the identical value once per tier re-applies the same
  // shrinkage weight repeatedly (probe 4: 8 min @ n=3 measured 9.89 instead
  // of the documented 9.54). A cold tier whose value was already contributed
  // by an earlier tier is skipped; warm tiers always blend.
  const seenColdValues: number[] = []
  for (let i = 1; i < usable.length; i++) {
    const tier = usable[i]
    // 0.8.10 fix: an explicit cold owner-default tier must NOT be wiped out
    // (w = 0/(0+10) = 0) by a generic lower cold parent (agency/business default).
    if (blended.name === 'owner-default' && blended.sampleCount <= 0 && tier.sampleCount <= 0) {
      continue
    }
    if (tier.sampleCount <= 0) {
      const duplicate =
        seenColdValues.some((v) => Math.abs(v - tier.avgMinutes) < 1e-9) ||
        Math.abs(blended.avgMinutes - tier.avgMinutes) < 1e-9
      if (duplicate) continue
      seenColdValues.push(tier.avgMinutes)
    }
    blended = shrinkageBlend(blended, tier, config)
  }
  return blended
}

// ─── §3.2 Conditional remaining time for ACTIVE services ────────────────────

/**
 * An active service that already exceeded its average rarely finishes
 * immediately. Given the elapsed active time e and the clean ring buffer:
 *   S = { dᵢ ∈ buffer : dᵢ > e }
 *   |S| ≥ conditionalMinSamples → remaining = median(S − e)   (deterministic)
 *                                  or sample(S − e)           (Monte Carlo)
 *   |S| < min                    → remaining = max(t_min, 0.25 × d̂)
 */
export function conditionalRemainingMinutes(
  buffer: number[],
  elapsedMinutes: number,
  dhatMinutes: number,
  config: EtaEngineConfig = {},
  rng: () => number = Math.random,
  deterministic = false,
): number {
  const tMin = config.minRemainingMinutes ?? 2
  const minSamples = config.conditionalMinSamples ?? 5
  const survivors = buffer.filter((d) => d > elapsedMinutes)
  if (survivors.length >= minSamples) {
    const remainders = survivors.map((d) => d - elapsedMinutes)
    if (deterministic) return Math.max(tMin, median(remainders))
    // Empirical bootstrap: pick one remainder (right tail preserved).
    const pick = remainders[Math.min(remainders.length - 1, Math.floor(rng() * remainders.length))]
    return Math.max(tMin, pick)
  }
  // Extreme overrun — safe fallback (spec §3.2).
  return Math.max(tMin, 0.25 * Math.max(dhatMinutes, 1))
}

// ─── Legacy-bridge helper ────────────────────────────────────────────────────

/**
 * Map a P10–P90 interval onto the legacy {min, max, confidence} shape the
 * existing API responses expose, so callers can keep their wire format.
 */
export function legacyRangeFromPrediction(
  p10: number,
  p50: number,
  p90: number,
  sampleCount: number,
): { minMinutes: number; maxMinutes: number; confidence: 'high' | 'medium' | 'low' } {
  const confidence: 'high' | 'medium' | 'low' =
    sampleCount >= 50 ? 'high' : sampleCount >= 10 ? 'medium' : 'low'
  return {
    minMinutes: Math.max(0, Math.round(p10)),
    maxMinutes: Math.max(1, Math.round(p90)),
    confidence,
  }
}

/** Convenience: median of an arbitrary (unsorted) array. */
export { median as medianOf }

// re-export percentileSorted for consumers of this module
export { percentileSorted }
