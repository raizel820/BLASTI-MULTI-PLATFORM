/**
 * @blasti/eta-core — ETA Simulation Engine (spec v2.0 §3, §4, §5, §6.2)
 * ─────────────────────────────────────────────────────────────────────────────
 * Single-pass discrete-event simulation over connected service↔counter
 * components with least-versatile counter routing, capped priority aging,
 * windowed appointments, Bernoulli attendance, breaks/cutoffs, turnaround
 * buffers and P10/P50/P90 Monte-Carlo outputs.
 *
 * NEVER inject randomness into real ticket dispatch — the simulation is a
 * predictor only. Deterministic mode (offline desktop) uses medians with the
 * attendance/abandonment stochastic parts pinned to their expected behavior.
 */

import {
  type EtaEngineConfig,
  type FeasibilityStatus,
  type SimCounter,
  type SimTicket,
  type SimulationResult,
  type TicketEtaPrediction,
  DEFAULT_ENGINE_CONFIG,
  clamp,
  percentileSorted,
} from './types'
import {
  baselineMinutes,
  cleanSamples,
  conditionalRemainingMinutes,
  slotKeyFrom,
  slotMultiplierForKey,
} from './stats'

// ─── Deterministic RNG (mulberry32) ─────────────────────────────────────────

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return function () {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ─── §3.1 Bipartite connected components ────────────────────────────────────

export interface ServiceComponent {
  serviceIds: string[]
  counterIds: string[]
}

/**
 * Group services and counters into connected components via the capability
 * matrix. Counters with EMPTY bindings serve every service that no bound
 * counter claims (the shared "free pool" — r21-7 semantics), which wires
 * them into the components of those free services.
 */
export function buildComponents(
  services: Array<{ id: string }>,
  counters: SimCounter[],
): ServiceComponent[] {
  const boundServiceIds = new Set<string>()
  for (const counter of counters) {
    for (const sid of counter.serviceIds) boundServiceIds.add(sid)
  }
  const freeServiceIds = services.map((s) => s.id).filter((sid) => !boundServiceIds.has(sid))
  const freeCounterIds = counters.filter((c) => c.serviceIds.length === 0).map((c) => c.id)

  // Union-find over service+counter nodes.
  const parent = new Map<string, string>()
  const find = (x: string): string => {
    let root = x
    while (parent.get(root) !== root) root = parent.get(root)!
    // path compress
    let cur = x
    while (parent.get(cur) !== cur) {
      const next = parent.get(cur)!
      parent.set(cur, root)
      cur = next
    }
    return root
  }
  const union = (a: string, b: string) => {
    const ra = find(a)
    const rb = find(b)
    if (ra !== rb) parent.set(ra, rb)
  }
  for (const s of services) parent.set(`s:${s.id}`, `s:${s.id}`)
  for (const c of counters) parent.set(`c:${c.id}`, `c:${c.id}`)

  for (const counter of counters) {
    if (counter.serviceIds.length === 0) {
      // Free-pool counter ↔ every free service.
      for (const sid of freeServiceIds) union(`c:${counter.id}`, `s:${sid}`)
    } else {
      for (const sid of counter.serviceIds) union(`c:${counter.id}`, `s:${sid}`)
    }
  }

  const groups = new Map<string, ServiceComponent>()
  const touch = (root: string): ServiceComponent => {
    let g = groups.get(root)
    if (!g) {
      g = { serviceIds: [], counterIds: [] }
      groups.set(root, g)
    }
    return g
  }
  for (const s of services) touch(find(`s:${s.id}`)).serviceIds.push(s.id)
  for (const c of counters) touch(find(`c:${c.id}`)).counterIds.push(c.id)

  return [...groups.values()]
}

// ─── §4.1 Capped effective priority ─────────────────────────────────────────

/** P_eff = min(P_cap(tier), P_base + r_age · t_wait) — starvation-free aging. */
export function effectivePriority(ticket: SimTicket): number {
  const aged = ticket.priorityBase + ticket.agingRatePerMin * Math.max(0, ticket.waitedMinutes)
  return Math.min(Math.max(ticket.priorityCap, ticket.priorityBase), aged)
}

// ─── Least-versatile counter routing (§3.1) ─────────────────────────────────

interface ReadyCounter {
  counter: SimCounter
  /** minute the counter can START the next ticket (>= nowMin). */
  freeAtMin: number
}

function pushPastBreaks(counter: SimCounter, candidateMin: number): number {
  let start = candidateMin
  // A service may not START inside a break — slide to the window's end.
  for (const [from, to] of counter.breakWindows ?? []) {
    if (start >= from && start < to) start = to
  }
  return start
}

/**
 * Choose the compatible counter with the FEWEST supported services
 * (dedicated before shared), breaking ties by the earliest free time, then
 * by fastest staff speed. Mirrors what real agency dispatch must do.
 */
function leastVersatileCounter(ready: ReadyCounter[]): ReadyCounter | null {
  if (ready.length === 0) return null
  let best = ready[0]
  for (const candidate of ready.slice(1)) {
    const bestVersatility = best.counter.serviceIds.length
    const candVersatility = candidate.counter.serviceIds.length
    if (candVersatility < bestVersatility) {
      best = candidate
    } else if (candVersatility === bestVersatility) {
      if (candidate.freeAtMin < best.freeAtMin) best = candidate
      else if (candidate.freeAtMin === best.freeAtMin && candidate.counter.speedFactor < best.counter.speedFactor) best = candidate
    }
  }
  return best
}

// ─── Duration sampling (bootstrap from the clean ring buffer) ───────────────

export interface DurationProvider {
  /**
   * Return a service-duration sample in minutes for the given service at the
   * given engine clock minute. `iterationIndex`/`iterationCount` enable
   * stratified sampling; deterministic mode returns the point estimate.
   * `weekend` — the operating-day Fri/Sat flag (E13: the slot context comes
   * from the ENGINE clock, never the host locale).
   */
  (
    serviceId: string,
    atMin: number,
    iterationIndex: number,
    iterationCount: number,
    rng: () => number,
    weekend?: boolean,
  ): number
}

/**
 * Build a DurationProvider from per-service stats snapshots
 * (DurationStatsSnapshot from §2). Empirical bootstrap: stratified pick from
 * the clean ring buffer when ≥8 clean samples exist, else log-normal draw
 * from the log-space EWMA, else the shrunk point estimate × small jitter.
 */
export function makeDurationProvider(
  statsByService: Record<string, import('./types').DurationStatsSnapshot>,
  estimateByService: Record<string, number>,
  config: EtaEngineConfig = {},
): DurationProvider {
  const alpha = config.alpha ?? DEFAULT_ENGINE_CONFIG.alpha
  return (serviceId, atMin, iterationIndex, iterationCount, rng, weekend = false) => {
    const stats = statsByService[serviceId]
    const point = estimateByService[serviceId] > 0
      ? estimateByService[serviceId]
      : DEFAULT_FALLBACK_MINUTES
    if (config.mode === 'deterministic') return point

    // E13 fix — the slot context is derived from the ENGINE clock minute
    // (minuteOfDay + operating-day weekend flag), never from a host-local
    // Date reconstruction (the old code rebuilt a 2000-01-01 Date, which was
    // a SATURDAY — every draw silently looked up weekend slot keys that the
    // learning path had never written).
    const mSlot = stats ? slotMultiplierForKey(stats, slotKeyFrom(atMin, weekend)) : 1

    const buffer = stats ? cleanSamples(stats, config) : []
    if (buffer.length >= 8) {
      // Stratified empirical bootstrap: split [0,1) into iteration strata,
      // draw one uniform per stratum → low-variance percentile coverage.
      const base = (iterationIndex + rng()) / Math.max(1, iterationCount)
      const idx = clamp(Math.floor(base * buffer.length), 0, buffer.length - 1)
      return Math.max(0.5, buffer[idx] * mSlot)
    }
    if (stats && stats.logMean > 0 && stats.logStd > 0) {
      // Log-normal draw preserves right-skewed service shapes, never negative.
      const u1 = (iterationIndex + rng()) / Math.max(1, iterationCount)
      const u2 = rng()
      const z = Math.sqrt(-2 * Math.log(Math.max(u1, 1e-9))) * Math.cos(2 * Math.PI * u2)
      return Math.max(0.5, Math.exp(stats.logMean + stats.logStd * z) * mSlot)
    }
    // Cold start: point estimate ± deterministic jitter.
    return Math.max(0.5, point * mSlot * (0.8 + 0.4 * rng()))
  }
}

const DEFAULT_FALLBACK_MINUTES = 10

// ─── Single-pass simulation (one iteration) ─────────────────────────────────

interface IterationTicketResult {
  startAtMin: number
  completeAtMin: number
  waitMin: number
  counterId: string | null
}

/**
 * One DES pass over ONE connected component's tickets+counters.
 * Tickets are processed in effective-priority order (call order); each
 * iteration is O(N log C) via the counter-free-time min-heap.
 */
function simulatePass(
  tickets: SimTicket[],
  counters: SimCounter[],
  nowMin: number,
  closingAtMin: number | null,
  startCutoffMin: number | null,
  durationOf: DurationProvider,
  config: Required<typeof DEFAULT_ENGINE_CONFIG>,
  rng: () => number,
  iterationIndex: number,
  iterationCount: number,
  weekend: boolean,
): Map<string, IterationTicketResult> {
  const results = new Map<string, IterationTicketResult>()

  // Live counters only (AVAILABLE or BUSY with a known free time).
  const ready: ReadyCounter[] = counters
    .filter((c) => c.status === 'AVAILABLE' || (c.status === 'BUSY' && Number.isFinite(c.busyUntilMin ?? NaN)))
    .map((c) => ({
      counter: c,
      freeAtMin: Math.max(nowMin, pushPastBreaks(c, c.busyUntilMin ?? nowMin)),
    }))
  const readyById = new Map(ready.map((r) => [r.counter.id, r]))

  // NOTE (E11): tickets arrive PRE-SORTED by effective priority — the order
  // is invariant across Monte-Carlo iterations (waitedMinutes is static
  // input), so sorting once per run in runSimulation is mathematically
  // identical and saves an O(N log N) sort per iteration.
  const ordered = tickets

  for (const ticket of ordered) {
    // §4.2 Bernoulli attendance — ONLY unconfirmed remote reservations carry
    // a probability < 1; walk-ins / checked-in / callable-now are 1.0.
    if (ticket.attendanceProb < 1 && rng() > ticket.attendanceProb) continue
    // §4.2 Waiting-time abandonment hazard (optional, off by default).
    if (
      config.abandonmentEnabled &&
      ticket.activeElapsedMin === undefined &&
      ticket.waitedMinutes > 0
    ) {
      const hazard = config.abandonmentCap *
        (1 - Math.exp(-ticket.waitedMinutes / Math.max(1, config.abandonmentHalfLifeMinutes)))
      if (rng() < hazard) continue
    }

    // Compatible counters for this ticket's service.
    const compatible = [...readyById.values()].filter((r) =>
      r.counter.serviceIds.length === 0
        ? false // inside a component, free-pool counters were unioned in — serviceIds empty here means unbound; treat as compatible
        : r.counter.serviceIds.includes(ticket.serviceId),
    )
    // The component builder guarantees the union, but keep an inclusive
    // fallback: if nothing matched, treat every ready counter as compatible.
    const pool = compatible.length > 0 ? compatible : [...readyById.values()]
    const chosen = leastVersatileCounter(pool)
    if (!chosen) break // no live counter in this component

    // Appointment window eligibility (§4.2): start no earlier than arrival.
    const arrivalFloor = ticket.arriveAtMin !== undefined
      ? Math.max(chosen.freeAtMin, ticket.arriveAtMin)
      : chosen.freeAtMin

    // Start cutoff (§4.3): no NEW ticket may START after the cutoff. The
    // ticket is NOT dropped — it is recorded at its earliest post-cutoff
    // start so the aggregator classifies it AFTER_CLOSING + spillover (§5
    // contract / mandatory scenario 13: tickets crossing the cutoff return
    // AT_RISK_OF_CUTOFF or AFTER_CLOSING).
    if (startCutoffMin !== null && arrivalFloor > startCutoffMin) {
      results.set(ticket.id, {
        startAtMin: arrivalFloor,
        completeAtMin: arrivalFloor, // service cannot start today — completion undefined
        waitMin: Math.max(0, arrivalFloor - nowMin),
        counterId: chosen.counter.id,
      })
      continue
    }

    const startAtMin = Math.max(nowMin, arrivalFloor)

    // Duration: active services use conditional survival (§3.2); waiting
    // tickets draw a fresh service duration.
    // E3 fix — the ring buffer holds SLOT-NORMALIZED durations while
    // activeElapsedMin is REAL minutes. Convert elapsed into norm units with
    // the CURRENT slot multiplier, run the survival in norm units against a
    // norm-unit d̂ (baselineMinutes), and scale the result back — both paths
    // (survivors and overrun fallback) now return REAL minutes.
    const durationMin = ticket.activeElapsedMin !== undefined
      ? (() => {
          const stats = probeStats(durationOf, ticket.serviceId)
          if (!stats) {
            return conditionalRemainingMinutes(
              [],
              ticket.activeElapsedMin,
              DEFAULT_FALLBACK_MINUTES,
              config,
              rng,
              config.mode === 'deterministic',
            )
          }
          const mSlot = slotMultiplierForKey(stats, slotKeyFrom(startAtMin, weekend))
          const remNorm = conditionalRemainingMinutes(
            cleanSamples(stats, config),
            ticket.activeElapsedMin / mSlot,
            baselineMinutes(stats),
            config,
            rng,
            config.mode === 'deterministic',
          )
          return remNorm * mSlot
        })()
      : durationOf(ticket.serviceId, startAtMin, iterationIndex, iterationCount, rng, weekend) *
        chosen.counter.speedFactor

    const buffer = ticket.suppressBuffer || config.suppressTurnaroundBuffer
      ? 0
      : config.turnaroundBufferMinutes

    const completeAtMin = startAtMin + durationMin
    chosen.freeAtMin = pushPastBreaks(chosen.counter, completeAtMin + buffer)

    results.set(ticket.id, {
      startAtMin,
      completeAtMin,
      waitMin: Math.max(0, startAtMin - nowMin),
      counterId: chosen.counter.id,
    })
  }

  return results
}

// The duration provider encapsulates stats; for conditional survival we need
// the full snapshot (MAD-clean buffer + slot multiplier + norm baseline).
// Adapter hook (kept module-private):
function probeStats(
  durationOf: DurationProvider,
  serviceId: string,
): import('./types').DurationStatsSnapshot | null {
  const carrier = (durationOf as unknown as { __stats?: Record<string, import('./types').DurationStatsSnapshot> }).__stats
  return carrier?.[serviceId] ?? null
}
// ─── §5 Monte-Carlo wrapper + feasibility contract ──────────────────────────

export interface SimulationInput {
  nowMin: number
  tickets: SimTicket[]
  counters: SimCounter[]
  /** Closing minute of the operating day (null = no cutoff). */
  closingAtMin?: number | null
  /** Start cutoff — no new ticket may start after this minute (null = none). */
  startCutoffMin?: number | null
  /**
   * E13 — operating-day Fri/Sat flag for the slot context. The engine clock
   * (minute-of-day) has no calendar date; the caller (which owns the real
   * instant) supplies the flag so slot lookups hit the keys the learning
   * path actually wrote. Defaults to false (weekday).
   */
  weekend?: boolean
  config?: EtaEngineConfig
}

/**
 * Run the full simulation: 80–100 stratified Monte-Carlo iterations
 * (probabilistic) or one median pass (deterministic). Emits P10/P50/P90
 * wait/start/complete per ticket plus the feasibility contract.
 */
export function runSimulation(
  input: SimulationInput,
  durationOf: DurationProvider,
): SimulationResult {
  const config = { ...DEFAULT_ENGINE_CONFIG, ...(input.config ?? {}) }
  const deterministic = config.mode === 'deterministic'
  const iterations = deterministic ? 1 : clamp(Math.round(config.iterations), 20, 200)
  const closingAtMin = input.closingAtMin ?? null
  const startCutoffMin = input.startCutoffMin ?? (closingAtMin !== null ? closingAtMin : null)
  const weekend = input.weekend ?? false

  // E11 — sort ONCE per run: effective priority depends only on static input
  // fields (waitedMinutes), so the call order is identical in every
  // Monte-Carlo iteration.
  const orderedTickets = [...input.tickets].sort((a, b) => {
    const pa = effectivePriority(a)
    const pb = effectivePriority(b)
    if (pb !== pa) return pb - pa
    if (a.queueNumber !== b.queueNumber) return a.queueNumber - b.queueNumber
    return a.waitedMinutes - b.waitedMinutes
  })

  const perIteration: Array<Map<string, IterationTicketResult>> = []
  const baseSeed = config.seed ?? (Date.now() & 0xffffffff)

  for (let i = 0; i < iterations; i++) {
    const rng = mulberry32(baseSeed + i * 7919)
    perIteration.push(
      simulatePass(
        orderedTickets,
        input.counters,
        input.nowMin,
        closingAtMin,
        startCutoffMin,
        durationOf,
        config,
        rng,
        i,
        iterations,
        weekend,
      ),
    )
  }

  // Aggregate percentiles per ticket.
  const ticketIds = new Set<string>()
  for (const map of perIteration) for (const id of map.keys()) ticketIds.add(id)

  const ticketsOut: Record<string, TicketEtaPrediction> = {}
  for (const ticketId of ticketIds) {
    const starts: number[] = []
    const completes: number[] = []
    const waits: number[] = []
    const counterVotes = new Map<string, number>()
    let servedCount = 0
    for (const map of perIteration) {
      const r = map.get(ticketId)
      if (!r) continue // skipped by attendance/abandonment draw in this pass
      servedCount++
      starts.push(r.startAtMin)
      completes.push(r.completeAtMin)
      waits.push(r.waitMin)
      counterVotes.set(r.counterId ?? '?', (counterVotes.get(r.counterId ?? '?') ?? 0) + 1)
    }
    if (servedCount === 0) {
      // Never served in any pass (e.g. attendance ≈ 0): report unknown.
      ticketsOut[ticketId] = {
        ticketId,
        estimatedWaitMin: { p10: -1, p50: -1, p90: -1 },
        estimatedStartAtMin: { p10: -1, p50: -1, p90: -1 },
        estimatedCompleteAtMin: { p10: -1, p50: -1, p90: -1 },
        feasibility: 'AFTER_CLOSING',
        spillover: true,
        counterId: null,
      }
      continue
    }
    starts.sort((a, b) => a - b)
    completes.sort((a, b) => a - b)
    waits.sort((a, b) => a - b)

    const startP10 = percentileSorted(starts, 10)
    const startP50 = percentileSorted(starts, 50)
    const startP90 = percentileSorted(starts, 90)

    // §5 Feasibility contract vs the cutoff.
    let feasibility: FeasibilityStatus = 'WITHIN_SHIFT'
    let spillover = false
    const cutoff = closingAtMin
    if (cutoff !== null) {
      if (startP10 > cutoff) {
        feasibility = 'AFTER_CLOSING'
        spillover = true
      } else if (startP90 > cutoff) {
        feasibility = 'AT_RISK_OF_CUTOFF'
      }
    }

    let bestCounter: string | null = null
    let bestVotes = -1
    for (const [cid, votes] of counterVotes) {
      if (votes > bestVotes && cid !== '?') {
        bestVotes = votes
        bestCounter = cid
      }
    }

    ticketsOut[ticketId] = {
      ticketId,
      estimatedWaitMin: {
        p10: percentileSorted(waits, 10),
        p50: percentileSorted(waits, 50),
        p90: percentileSorted(waits, 90),
      },
      estimatedStartAtMin: { p10: startP10, p50: startP50, p90: startP90 },
      estimatedCompleteAtMin: {
        p10: percentileSorted(completes, 10),
        p50: percentileSorted(completes, 50),
        p90: percentileSorted(completes, 90),
      },
      feasibility,
      spillover,
      counterId: bestCounter,
    }
  }

  return {
    tickets: ticketsOut,
    iterations,
    mode: deterministic ? 'deterministic' : 'probabilistic',
    quality: deterministic ? 'low' : servedQuality(input.tickets.length, input.counters.length, iterations),
  }
}

function servedQuality(ticketCount: number, counterCount: number, iterations: number): 'high' | 'medium' | 'low' {
  if (ticketCount > 300 || counterCount > 40) return iterations >= 40 ? 'medium' : 'low'
  return iterations >= 40 ? 'high' : 'medium'
}

// ─── Convenience: predict the wait of a NEW joiner at the tail of a queue ───

/**
 * Append a virtual ticket to `serviceId`'s tail and return its prediction —
 * the per-service "estimated wait if you join NOW" number every client
 * surface shows. Returns null when the component had no live counters.
 *
 * E11 — the re-run is scoped to the joiner's CONNECTED COMPONENT (its
 * services' tickets + their counters) instead of the whole agency. Service↔
 * counter components never interact in the DES, so the joiner's prediction
 * is mathematically identical — a 20-service agency pays ~1/Ncomp of the
 * previous cost per joiner.
 */
export function predictNewJoiner(
  input: SimulationInput,
  durationOf: DurationProvider,
  serviceId: string,
): TicketEtaPrediction | null {
  const virtualId = `__joiner__${serviceId}`
  const maxQueue = input.tickets
    .filter((t) => t.serviceId === serviceId)
    .reduce((max, t) => Math.max(max, t.queueNumber), 0)
  const virtual: SimTicket = {
    id: virtualId,
    serviceId,
    queueNumber: maxQueue + 1,
    priorityBase: 0,
    priorityCap: 3,
    agingRatePerMin: 0.01,
    waitedMinutes: 0,
    attendanceProb: 1,
  }

  // Scope to the joiner's connected component (identity-preserving).
  const serviceIds = new Set<string>(input.tickets.map((t) => t.serviceId))
  serviceIds.add(serviceId)
  const components = buildComponents([...serviceIds].map((id) => ({ id })), input.counters)
  const component =
    components.find((c) => c.serviceIds.includes(serviceId)) ??
    { serviceIds: [serviceId], counterIds: input.counters.map((c) => c.id) }
  const compTicketSet = new Set(component.serviceIds)
  const compCounterSet = new Set(component.counterIds)

  const result = runSimulation(
    {
      ...input,
      tickets: [...input.tickets.filter((t) => compTicketSet.has(t.serviceId)), virtual],
      counters: input.counters.filter((c) => compCounterSet.has(c.id)),
    },
    durationOf,
  )
  return result.tickets[virtualId] ?? null
}

/**
 * Extend makeDurationProvider instances with probeable stats/estimates so
 * the simulation's conditional-remaining path can access the raw buffers.
 * (Called internally by assembleEngine in index.ts.)
 */
export function attachStatsToProvider(
  durationOf: DurationProvider,
  statsByService: Record<string, import('./types').DurationStatsSnapshot>,
  estimateByService: Record<string, number>,
): DurationProvider {
  const wrapped = durationOf as DurationProvider & {
    __stats?: Record<string, import('./types').DurationStatsSnapshot>
    __estimate?: Record<string, number>
  }
  wrapped.__stats = statsByService
  wrapped.__estimate = estimateByService
  return wrapped
}
