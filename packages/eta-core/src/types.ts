/**
 * @blasti/eta-core — Shared types (BLASTI Smart ETA Engine v2.0)
 * ─────────────────────────────────────────────────────────────────────────────
 * ZERO-I/O pure TypeScript: no database, no network, no clock reads. Every
 * function here takes its inputs as parameters and returns plain data, so the
 * SAME formulas run on the cloud API (probabilistic online authority) and on
 * the desktop local API (deterministic offline fallback) without divergence.
 *
 * Spec: "Smart Real-Time ETA & Adaptive Service Duration Engine v2.0"
 *   §2 Duration Engine   → src/stats.ts
 *   §3 Simulation        → src/simulate.ts
 */

// ─── Duration-engine types ───────────────────────────────────────────────────

/** Day-part × weekend slot keys learned strictly from observed durations. */
export type TimeSlot = 'morning' | 'noon' | 'afternoon' | 'evening' | 'night'

/** Per-slot observation accumulator (JSON-serializable — persisted as-is). */
export interface SlotStat {
  count: number
  sumMinutes: number
}

/** slot key = `${TimeSlot}-${weekday|weekend}` e.g. "morning-weekday". */
export type SlotKey = string

/**
 * Persistent statistics snapshot for one estimation tier
 * (e.g. an (agency, service) or (agency, service, staff) pair).
 * Serialized into the ServiceDurationStats tables on both engines.
 */
export interface DurationStatsSnapshot {
  /** De-seasonalized EWMA of clean durations (minutes, slot-free baseline). */
  ewmaMeanMinutes: number
  /** Log-space EWMA mean (ln minutes) — preserves right-skewed shapes. */
  logMean: number
  /** Log-space EWMA std-dev (ln minutes). */
  logStd: number
  /** Reliable completed sample count (post hard-bounds). */
  sampleCount: number
  /** Rows rejected by the MAD gate (audit count — history is never deleted). */
  excludedCount: number
  /** 60-sample clean ring buffer of slot-normalized durations (minutes). */
  ringBuffer: number[]
  /** Per-slot observed totals — the learned time-of-day multipliers. */
  slotStats: Partial<Record<SlotKey, SlotStat>>
}

export const EMPTY_DURATION_STATS: DurationStatsSnapshot = {
  ewmaMeanMinutes: 0,
  logMean: 0,
  logStd: 0,
  sampleCount: 0,
  excludedCount: 0,
  ringBuffer: [],
  slotStats: {},
}

/** One level of the Empirical-Bayes fallback ladder (§2.3). */
export interface DurationTier {
  avgMinutes: number
  sampleCount: number
  /** Human-readable tier name for diagnostics ("service+staff", …). */
  name?: string
}

// ─── Simulation types ────────────────────────────────────────────────────────

export type CounterStatus = 'AVAILABLE' | 'BUSY' | 'BREAK' | 'OFFLINE' | 'DISABLED'

/** Simulatable counter (capability matrix + shift/break contract). */
export interface SimCounter {
  id: string
  /** Capability matrix — the serviceIds this counter can serve. */
  serviceIds: string[]
  status: CounterStatus
  /** Staff speed factor for this service (1 = nominal, <1 = faster). */
  speedFactor: number
  /** Absolute minute (engine clock) when an ACTIVE service frees the counter. */
  busyUntilMin?: number
  /** Break windows [startMin, endMin] — no new ticket may START inside one. */
  breakWindows?: Array<[number, number]>
}

/**
 * Simulatable ticket. All minute fields use the engine's absolute clock
 * (minutes since midnight of the operating day, float).
 */
export interface SimTicket {
  id: string
  serviceId: string
  /** Call order inside the same effective priority (per-service number). */
  queueNumber: number
  /** Base priority (0 = NORMAL). Higher = called earlier. */
  priorityBase: number
  /** Priority ceiling for capped aging — a NORMAL ticket never ages past URGENT. */
  priorityCap: number
  /** Aging rate: priority points gained per waiting minute. */
  agingRatePerMin: number
  /** Minutes already waited (for aging). */
  waitedMinutes: number
  /** Windowed appointment: earliest minute this ticket may START (if any). */
  arriveAtMin?: number
  /**
   * Bernoulli attendance probability — 1.0 for walk-ins / checked-in /
   * callable-now tickets; <1 ONLY for unconfirmed remote reservations (§4.2).
   */
  attendanceProb: number
  /** Currently being served: minutes of ACTIVE service already elapsed. */
  activeElapsedMin?: number
  /** Turnaround buffer already included in the duration log (§4.3) — suppress. */
  suppressBuffer?: boolean
}

/** Engine-wide knobs (all optional — sensible defaults hidden from clients). */
export interface EtaEngineConfig {
  /** EWMA smoothing factor (0.20–0.30 per spec; default 0.25). */
  alpha?: number
  /** Empirical-Bayes prior strength k (default 10). */
  priorStrengthK?: number
  /** MAD gate multiplier (default 3.5). */
  madThreshold?: number
  /** Hard sanity minimum seconds (default 20). */
  minDurationSeconds?: number
  /** Hard sanity max minutes = max(4 × default, this) (default 180). */
  maxDurationMinutes?: number
  /** Ring-buffer size (default 60). */
  ringSize?: number
  /** Monte-Carlo iterations (default 80, spec 80–100). */
  iterations?: number
  /** Turnaround buffer minutes (1–3 default 1.5). */
  turnaroundBufferMinutes?: number
  /** Suppress buffer when duration logging spans call→reset (no double-count). */
  suppressTurnaroundBuffer?: boolean
  /** Conditional-remaining floor minutes t_min (default 2). */
  minRemainingMinutes?: number
  /** Min samples needed before conditional survival kicks in (default 5). */
  conditionalMinSamples?: number
  /** Waiting-time abandonment modelling (default false). */
  abandonmentEnabled?: boolean
  /** Mean minutes of waiting before abandonment hazard reaches its cap. */
  abandonmentHalfLifeMinutes?: number
  /** Abandonment hazard cap (0–1, default 0.35). */
  abandonmentCap?: number
  /** Fixed rng seed for reproducible runs (tests). */
  seed?: number
  /** 'probabilistic' (Monte Carlo) | 'deterministic' (offline single-pass). */
  mode?: 'probabilistic' | 'deterministic'
}

export const DEFAULT_ENGINE_CONFIG: Required<Pick<EtaEngineConfig,
  'alpha' | 'priorStrengthK' | 'madThreshold' | 'minDurationSeconds' | 'maxDurationMinutes' |
  'ringSize' | 'iterations' | 'turnaroundBufferMinutes' | 'suppressTurnaroundBuffer' |
  'minRemainingMinutes' | 'conditionalMinSamples' | 'abandonmentEnabled' |
  'abandonmentHalfLifeMinutes' | 'abandonmentCap' | 'mode'>> = {
  alpha: 0.25,
  priorStrengthK: 10,
  madThreshold: 3.5,
  minDurationSeconds: 20,
  maxDurationMinutes: 180,
  ringSize: 60,
  iterations: 80,
  turnaroundBufferMinutes: 1.5,
  suppressTurnaroundBuffer: false,
  minRemainingMinutes: 2,
  conditionalMinSamples: 5,
  abandonmentEnabled: false,
  abandonmentHalfLifeMinutes: 60,
  abandonmentCap: 0.35,
  mode: 'probabilistic',
}

// ─── Output types ────────────────────────────────────────────────────────────

export interface PercentileTriple {
  p10: number
  p50: number
  p90: number
}

export type FeasibilityStatus =
  | 'WITHIN_SHIFT'       // P90 fits before cutoff
  | 'AT_RISK_OF_CUTOFF'  // P50 fits, P90 crosses cutoff
  | 'AFTER_CLOSING'      // P10 crosses cutoff — spillover contract

export interface TicketEtaPrediction {
  ticketId: string
  /** Waiting minutes until service BEGINS (P50 median + 80% interval). */
  estimatedWaitMin: PercentileTriple
  /** Absolute engine-clock minute when the counter starts serving. */
  estimatedStartAtMin: PercentileTriple
  /** Absolute engine-clock minute when service completes (kept separate). */
  estimatedCompleteAtMin: PercentileTriple
  feasibility: FeasibilityStatus
  spillover: boolean
  /** Counter the simulation routed the ticket to (median iteration). */
  counterId: string | null
}

export type PredictionSource =
  | 'cloud_probabilistic'
  | 'cloud_deterministic_fallback'
  | 'local_offline'

export interface SimulationResult {
  tickets: Record<string, TicketEtaPrediction>
  iterations: number
  mode: 'probabilistic' | 'deterministic'
  /** Estimated per-iteration compute cost signal for the fallback ladder. */
  quality: 'high' | 'medium' | 'low'
}

// ─── Small helpers ───────────────────────────────────────────────────────────

export function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function round1(value: number): number {
  return Math.round(value * 10) / 10
}

/** Deterministic percentile from an ascending-sorted sample array. */
export function percentileSorted(sortedAsc: number[], p: number): number {
  if (sortedAsc.length === 0) return 0
  if (sortedAsc.length === 1) return sortedAsc[0]
  const idx = clamp((p / 100) * (sortedAsc.length - 1), 0, sortedAsc.length - 1)
  const lo = Math.floor(idx)
  const hi = Math.ceil(idx)
  const frac = idx - lo
  return sortedAsc[lo] * (1 - frac) + sortedAsc[hi] * frac
}
