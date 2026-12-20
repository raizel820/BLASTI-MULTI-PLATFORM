/**
 * eta-year-simulation.ts — Year-long validation of the BLASTI ETA engine
 * ═══════════════════════════════════════════════════════════════════════════
 * Question the user asked: does the ETA algorithm stay optimal for a doctor's
 * DAILY WORKLOAD over a full YEAR, under every realistic scenario, and does
 * it get MORE ACCURATE as it accumulates data and understand real work days?
 *
 * Method — ONLINE (no lookahead) simulation:
 *   • A ground-truth discrete-event world generates the clinic's real days:
 *     appointments + walk-ins, no-shows, late arrivals, emergencies, lunch
 *     breaks, Fri/Sat weekends, holidays, seasonal regimes, forgotten-closure
 *     outliers, paused queues, queue carry-over.
 *   • Twice a working day (09:30 + 14:00) the production engine
 *     (@blasti/eta-core assembleEngine) predicts from the stats learned SO
 *     FAR — exactly what the cloud/desktop engines do — then the world
 *     advances and the engine records each completion (calledAt →
 *     completedAt) into the same EWMA/MAD/slot pipeline as production.
 *   • Accuracy = predicted P50 remaining wait vs ACTUAL remaining wait of
 *     every waiting ticket, plus a "join now" test: predicted per-service
 *     joiner wait vs the ACTUAL wait of the next real walk-in for that
 *     service. Calibration = P10–P90 coverage (target ≈ 80%).
 *   • Baselines: legacy closed-form calculator (7-day trimmed mean) and the
 *     naive peopleAhead × nominal / counters formula.
 *
 * Run:  bun scripts/eta-year-simulation.ts [--quick]
 * Out:  download/eta-year-simulation-results.json + report tables (stdout)
 */
import {
  assembleEngine,
  EMPTY_DURATION_STATS,
  passesHardBounds,
  recordObservation,
  type DurationStatsSnapshot,
  type SimCounter,
  type SimTicket,
  type TicketEtaPrediction,
} from '../packages/eta-core/src/index'

// ─── Seeded RNG (same family as the engine) ─────────────────────────────────

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return function () {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// ─── Constants ──────────────────────────────────────────────────────────────

const YEAR_START_UTC = Date.UTC(2025, 0, 1) // Wed Jan 1 2025
const ALGIERS_OFFSET_MS = 60 * 60 * 1000 // UTC+1, no DST
const DAY_MS = 24 * 3600 * 1000
const OPEN = 8 * 60 // 08:00
const CLOSE = 17 * 60 // 17:00
const LUNCH: [number, number] = [12 * 60 + 30, 13 * 60 + 30]
const MOMENTS = [9 * 60 + 30, 14 * 60] // 09:30, 14:00
const TZ = 'Africa/Algiers'

/** dayIdx → Algiers-midnight-anchored epoch ms for minute-of-day `min`. */
function dayMinuteMs(dayIdx: number, min: number): number {
  return YEAR_START_UTC - ALGIERS_OFFSET_MS + dayIdx * DAY_MS + min * 60 * 1000
}
function dayIndexOfDate(dayIdx: number): number {
  const d = new Date(YEAR_START_UTC + dayIdx * DAY_MS + 12 * 3600 * 1000)
  return d.getUTCDay()
}

const SERVICES = [
  { id: 'consult', nominal: 12, sigma: 0.35, apptShare: 0.50 },
  { id: 'followup', nominal: 6, sigma: 0.40, apptShare: 0.35 },
  { id: 'procedure', nominal: 20, sigma: 0.30, apptShare: 0.15 },
]
const WALKIN_MIX = [0.55, 0.30, 0.15] // consult / followup / procedure

/** Normal quantile for lognormal draws (Box-Muller from two uniforms). */
function lognormal(rng: () => number, mu: number, sigma: number): number {
  const u1 = Math.max(rng(), 1e-9)
  const u2 = rng()
  const z = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2)
  return Math.exp(mu + sigma * z)
}

// ─── Scenario definitions ───────────────────────────────────────────────────

interface Scenario {
  name: string
  description: string
  doctors: number
  apptsPerDay: number
  walkInIntensity: (min: number) => number // customers/hour
  noShowProb: number
  lateArrivalProb: number
  outlierProb: number
  emergenciesPerDay: number
  holidays: number[] // day-of-year indices (0-based)
  pauseDays: Set<number>
  regimeFactor: (dayIdx: number) => number // duration drift multiplier
  volumeFactor: number
}

const BASE_INTENSITY = (min: number): number => {
  const h = min / 60
  if (h < 11) return 3.2 // morning rush
  if (h < 14) return 1.8 // lunch dip
  if (h < 16) return 2.2
  return 2.8 // after-work bump
}
const RUSH_INTENSITY = (min: number): number => {
  const h = min / 60
  if (h < 10) return 6.0
  if (h < 14) return 1.2
  if (h < 15.5) return 1.0
  if (h < 17) return 5.0
  return 2.0
}

function scenarioSet(): Scenario[] {
  const defaultHolidays = [0, 11, 40, 100, 121, 130, 152, 200, 240, 290, 335, 359]
  const heavyHolidays = [0, 1, 11, 12, 40, 100, 101, 121, 130, 152, 153, 200, 240, 290, 335, 336, 358, 359, 360]
  const pauseDays = new Set<number>()
  for (let d = 10; d < 360; d += 37) pauseDays.add(d)

  return [
    {
      name: 'baseline',
      description: '2 doctors, mixed appointments + walk-ins, standard year',
      doctors: 2, apptsPerDay: 18, walkInIntensity: BASE_INTENSITY,
      noShowProb: 0.10, lateArrivalProb: 0.15, outlierProb: 0.008,
      emergenciesPerDay: 0.4, holidays: defaultHolidays, pauseDays: new Set(),
      regimeFactor: () => 1, volumeFactor: 1,
    },
    {
      name: 'walkin-heavy',
      description: '75% walk-in share (few appointments)',
      doctors: 2, apptsPerDay: 6, walkInIntensity: (m) => BASE_INTENSITY(m) * 1.9,
      noShowProb: 0.10, lateArrivalProb: 0.15, outlierProb: 0.008,
      emergenciesPerDay: 0.4, holidays: defaultHolidays, pauseDays: new Set(),
      regimeFactor: () => 1, volumeFactor: 1,
    },
    {
      name: 'appointment-heavy',
      description: '85% booked appointments (40/day), 25% no-show',
      doctors: 2, apptsPerDay: 40, walkInIntensity: (m) => BASE_INTENSITY(m) * 0.28,
      noShowProb: 0.25, lateArrivalProb: 0.2, outlierProb: 0.008,
      emergenciesPerDay: 0.4, holidays: defaultHolidays, pauseDays: new Set(),
      regimeFactor: () => 1, volumeFactor: 1,
    },
    {
      name: 'single-doctor',
      description: '1 doctor only (no parallelism)',
      doctors: 1, apptsPerDay: 14, walkInIntensity: (m) => BASE_INTENSITY(m) * 0.85,
      noShowProb: 0.10, lateArrivalProb: 0.15, outlierProb: 0.008,
      emergenciesPerDay: 0.3, holidays: defaultHolidays, pauseDays: new Set(),
      regimeFactor: () => 1, volumeFactor: 1,
    },
    {
      name: 'rush-peaks',
      description: 'Extreme bimodal peaks (6/h morning + 5/h evening)',
      doctors: 2, apptsPerDay: 16, walkInIntensity: RUSH_INTENSITY,
      noShowProb: 0.10, lateArrivalProb: 0.15, outlierProb: 0.008,
      emergenciesPerDay: 0.5, holidays: defaultHolidays, pauseDays: new Set(),
      regimeFactor: () => 1, volumeFactor: 1,
    },
    {
      name: 'high-noshow',
      description: '30% of appointments never show up',
      doctors: 2, apptsPerDay: 24, walkInIntensity: (m) => BASE_INTENSITY(m) * 0.55,
      noShowProb: 0.30, lateArrivalProb: 0.2, outlierProb: 0.008,
      emergenciesPerDay: 0.4, holidays: defaultHolidays, pauseDays: new Set(),
      regimeFactor: () => 1, volumeFactor: 1,
    },
    {
      name: 'drift-slowdown',
      description: 'Durations grow +30% from day 183 (seasonal workload)',
      doctors: 2, apptsPerDay: 18, walkInIntensity: BASE_INTENSITY,
      noShowProb: 0.10, lateArrivalProb: 0.15, outlierProb: 0.008,
      emergenciesPerDay: 0.4, holidays: defaultHolidays, pauseDays: new Set(),
      regimeFactor: (d) => (d >= 183 ? 1.30 : 1), volumeFactor: 1,
    },
    {
      name: 'drift-speedup',
      description: 'Doctor speeds up −30% from day 183 (experience gain)',
      doctors: 2, apptsPerDay: 18, walkInIntensity: BASE_INTENSITY,
      noShowProb: 0.10, lateArrivalProb: 0.15, outlierProb: 0.008,
      emergenciesPerDay: 0.4, holidays: defaultHolidays, pauseDays: new Set(),
      regimeFactor: (d) => (d >= 183 ? 0.70 : 1), volumeFactor: 1,
    },
    {
      name: 'chaos-calendar',
      description: '19 holidays + paused queues + late arrivals + lunch',
      doctors: 2, apptsPerDay: 18, walkInIntensity: BASE_INTENSITY,
      noShowProb: 0.10, lateArrivalProb: 0.35, outlierProb: 0.01,
      emergenciesPerDay: 0.5, holidays: heavyHolidays, pauseDays,
      regimeFactor: () => 1, volumeFactor: 1,
    },
    {
      name: 'low-volume',
      description: '30% volume — cold-statistics stress',
      doctors: 2, apptsPerDay: 6, walkInIntensity: (m) => BASE_INTENSITY(m) * 0.3,
      noShowProb: 0.10, lateArrivalProb: 0.15, outlierProb: 0.008,
      emergenciesPerDay: 0.1, holidays: defaultHolidays, pauseDays: new Set(),
      regimeFactor: () => 1, volumeFactor: 1,
    },
    {
      name: 'overload',
      description: '200% volume — daily overflow, cutoff pressure, carry-over',
      doctors: 2, apptsPerDay: 26, walkInIntensity: (m) => BASE_INTENSITY(m) * 2.2,
      noShowProb: 0.10, lateArrivalProb: 0.15, outlierProb: 0.008,
      emergenciesPerDay: 1.0, holidays: defaultHolidays, pauseDays: new Set(),
      regimeFactor: () => 1, volumeFactor: 1,
    },
    {
      name: 'chaotic',
      description: '3% forgotten closures, 2 emergencies/day, 25% late',
      doctors: 2, apptsPerDay: 18, walkInIntensity: BASE_INTENSITY,
      noShowProb: 0.10, lateArrivalProb: 0.25, outlierProb: 0.03,
      emergenciesPerDay: 2.0, holidays: defaultHolidays, pauseDays: new Set(),
      regimeFactor: () => 1, volumeFactor: 1,
    },
  ]
}

// ─── Ground-truth world ─────────────────────────────────────────────────────

interface WorldTicket {
  id: string
  serviceId: string
  isWalkIn: boolean
  isEmergency: boolean
  windowMin: number | null // appointment window (engine arriveAtMin)
  arrivalMin: number // actual arrival at the clinic (after lateness)
  joinedAbsMin: number // absolute minute (for engine waitedMinutes)
  noShow: boolean
  startMin: number | null
  completeMin: number | null
  durationMin: number | null
  staffId: string | null
  carriedFrom: number | null // previous day index when carried over
  _fed?: boolean // stats-recorder bookkeeping (completions fed exactly once)
  probe?: string // set when this is a synthetic "join now" probe (svcId)
}

interface DayResult {
  tickets: WorldTicket[]
}

function poisson(rng: () => number, lambda: number): number {
  if (lambda < 1e-6) return 0
  // Knuth for small lambdas (our per-minute λ ≤ 0.12)
  let l = Math.exp(-lambda)
  let k = 0
  let p = 1
  do { k++; p *= rng() } while (p > l)
  return k - 1
}

function generateDayTickets(scn: Scenario, dayIdx: number, rng: () => number, carried: WorldTicket[]): WorldTicket[] {
  const tickets: WorldTicket[] = []
  let idn = 0
  const nid = () => `d${dayIdx}-t${idn++}`

  // Appointments: evenly spaced windows 08:30 → 16:30
  const nAppt = scn.apptsPerDay
  for (let i = 0; i < nAppt; i++) {
    const r = rng()
    let acc = 0
    let svc = SERVICES[0]
    for (let si = 0; si < SERVICES.length; si++) {
      acc += SERVICES[si].apptShare
      if (r <= acc) { svc = SERVICES[si]; break }
    }
    const window = 8 * 60 + 30 + (i * (8 * 60)) / Math.max(1, nAppt)
    const jitter = (rng() - 0.5) * 8
    const late = rng() < scn.lateArrivalProb ? 5 + rng() * 20 : 0
    const noShow = rng() < scn.noShowProb
    tickets.push({
      id: nid(), serviceId: svc.id, isWalkIn: false, isEmergency: false,
      windowMin: Math.round(window + jitter),
      arrivalMin: Math.round(window + jitter + late),
      joinedAbsMin: dayIdx * 1440 + Math.round(window + jitter),
      noShow, startMin: null, completeMin: null, durationMin: null,
      staffId: null, carriedFrom: null,
    })
  }

  // Walk-ins: 1-minute Poisson thinning of the intensity curve
  for (let min = OPEN; min < CLOSE; min++) {
    const lambda = (scn.walkInIntensity(min) * scn.volumeFactor) / 60
    const n = poisson(rng, lambda)
    for (let k = 0; k < n; k++) {
      const r = rng()
      let acc = 0
      let svc = SERVICES[0]
      for (let si = 0; si < WALKIN_MIX.length; si++) {
        acc += WALKIN_MIX[si]
        if (r <= acc) { svc = SERVICES[si]; break }
      }
      const at = min + rng() // uniform inside the minute
      tickets.push({
        id: nid(), serviceId: svc.id, isWalkIn: true, isEmergency: false,
        windowMin: null, arrivalMin: Math.round(at),
        joinedAbsMin: dayIdx * 1440 + Math.round(at),
        noShow: false, startMin: null, completeMin: null, durationMin: null,
        staffId: null, carriedFrom: null,
      })
    }
  }

  // Emergencies (jump the queue; engine sees them as ordinary walk-ins)
  const nEmg = poisson(rng, scn.emergenciesPerDay)
  for (let k = 0; k < nEmg; k++) {
    const at = Math.round(OPEN + rng() * (CLOSE - OPEN - 30))
    tickets.push({
      id: nid(), serviceId: rng() < 0.7 ? 'consult' : 'procedure',
      isWalkIn: true, isEmergency: true, windowMin: null,
      arrivalMin: at, joinedAbsMin: dayIdx * 1440 + at,
      noShow: false, startMin: null, completeMin: null, durationMin: null,
      staffId: null, carriedFrom: null,
    })
  }

  // Carried-over tickets from yesterday: arrive shortly after opening
  for (const t of carried) {
    tickets.push({
      ...t,
      arrivalMin: OPEN + Math.round(rng() * 10),
      carriedFrom: dayIdx - 1,
      startMin: null, completeMin: null, durationMin: null, staffId: null,
    })
  }

  tickets.sort((a, b) => a.arrivalMin - b.arrivalMin)
  return tickets
}

/** One pass of the ground-truth DES for the day. */
function runDay(scn: Scenario, dayIdx: number, ticketsIn: WorldTicket[]): DayResult {
  const rng = mulberry32(0xC0FFEE ^ ((dayIdx * 2654435761) | 0))
  const tickets = ticketsIn
  const nDoctors = scn.doctors
  const doctorFree = Array.from({ length: nDoctors }, () => OPEN)
  const doctorId = (i: number) => `doc${i}`
  const pause = scn.pauseDays.has(dayIdx)
    ? { start: 11 * 60 + Math.floor((dayIdx * 7) % 240), dur: 15 }
    : null

  const waiting: WorldTicket[] = []
  let nextArr = 0
  const pushPastBreaksAndPause = (start: number): number => {
    let s = start
    if (s >= LUNCH[0] && s < LUNCH[1]) s = LUNCH[1]
    if (pause && s >= pause.start && s < pause.start + pause.dur) s = pause.start + pause.dur
    return s
  }

  const pending = [...tickets]
  pending.sort((a, b) => a.arrivalMin - b.arrivalMin)

  while (nextArr < pending.length || waiting.length > 0) {
    // move arrivals up to the current frontier
    const t = doctorFree.reduce((a, b) => Math.min(a, b), Infinity)
    while (nextArr < pending.length && pending[nextArr].arrivalMin <= t) {
      const tk = pending[nextArr++]
      if (!tk.noShow) waiting.push(tk)
    }
    if (waiting.length === 0) {
      if (nextArr >= pending.length) break // everyone served or dropped
      const free = doctorFree.reduce((a, b) => Math.min(a, b), Infinity)
      const target = Math.max(pending[nextArr].arrivalMin, free)
      for (let i = 0; i < nDoctors; i++) {
        if (doctorFree[i] < target) doctorFree[i] = pushPastBreaksAndPause(target)
      }
      continue
    }
    // pick a doctor that is free at t (earliest-free first)
    let di = -1
    let bestFree = Infinity
    for (let i = 0; i < nDoctors; i++) {
      if (doctorFree[i] < bestFree) { bestFree = doctorFree[i]; di = i }
    }
    // priority: emergencies first, then FCFS by arrival
    waiting.sort((a, b) => {
      if (a.isEmergency !== b.isEmergency) return a.isEmergency ? -1 : 1
      return a.arrivalMin - b.arrivalMin
    })
    const tk = waiting.shift()!
    const svc = SERVICES.find((s) => s.id === tk.serviceId)!
    const startRaw = Math.max(bestFree, tk.arrivalMin, OPEN)
    const start = pushPastBreaksAndPause(startRaw)
    if (start >= CLOSE) continue // cannot start today — dropped (cutoff)
    // duration: lognormal around the CURRENT regime's mean; outliers model
    // forgotten closures (doctor blocked, ticket inflated)
    const mu = Math.log(svc.nominal * scn.regimeFactor(dayIdx))
    let duration = lognormal(rng, mu, svc.sigma)
    if (rng() < scn.outlierProb) duration = Math.min(duration * 8, 90)
    const complete = start + duration
    tk.startMin = start
    tk.completeMin = complete
    tk.durationMin = duration
    tk.staffId = doctorId(di)
    // inter-patient transition (notes/cleaning) 0.3–1.5 min — real clinics
    // never serve back-to-back; the engine's turnaround buffer models this
    const transition = 0.3 + rng() * 1.2
    doctorFree[di] = pushPastBreaksAndPause(complete + transition)
    // guard: doctor free time beyond close just ends their day
    if (doctorFree[di] > CLOSE + 240) doctorFree[di] = CLOSE + 240
  }
  return { tickets }
}

// ─── Stats store (production-shaped persistence) ────────────────────────────

class StatsStore {
  private map = new Map<string, DurationStatsSnapshot>()
  key(serviceId: string, staffId: string | null): string {
    return `${serviceId}|${staffId ?? ''}`
  }
  /** Production contract (duration-stats.ts): feed BOTH tiers. */
  record(serviceId: string, staffId: string | null, duration: number, completedAtMs: number): void {
    const at = new Date(completedAtMs)
    if (!passesHardBounds(duration, 12)) return
    const tiers: Array<string | null> = [null]
    if (staffId) tiers.push(staffId)
    for (const tier of tiers) {
      const key = this.key(serviceId, tier)
      const prev = this.map.get(key) ?? EMPTY_DURATION_STATS
      this.map.set(key, recordObservation(prev, duration, at, { timeZone: TZ }))
    }
  }
  get(serviceId: string, staffId: string | null): DurationStatsSnapshot | null {
    return this.map.get(this.key(serviceId, staffId)) ?? null
  }
  sampleCount(serviceId: string): number {
    return this.get(serviceId, null)?.sampleCount ?? 0
  }
}

// ─── Metrics ────────────────────────────────────────────────────────────────

interface ErrRec {
  dayIdx: number
  err: number // p50 - actual
  absErr: number
  actual: number // true remaining wait (ground truth)
  covered: boolean // actual ∈ [p10, p90]
  joiner: boolean
  serviceId: string
}
interface BaselineErrRec {
  dayIdx: number
  err: number
  absErr: number
  actual: number
  joiner: boolean
}

function summarize(recs: ErrRec[]): { mae: number; rmse: number; bias: number; coverage: number; wape: number; meanActual: number; n: number } {
  if (recs.length === 0) return { mae: NaN, rmse: NaN, bias: NaN, coverage: NaN, wape: NaN, meanActual: NaN, n: 0 }
  const n = recs.length
  const mae = recs.reduce((a, r) => a + r.absErr, 0) / n
  const rmse = Math.sqrt(recs.reduce((a, r) => a + r.err * r.err, 0) / n)
  const bias = recs.reduce((a, r) => a + r.err, 0) / n
  const coverage = (recs.filter((r) => r.covered).length / n) * 100
  const sumActual = recs.reduce((a, r) => a + r.actual, 0)
  const wape = sumActual > 0 ? (recs.reduce((a, r) => a + r.absErr, 0) / sumActual) * 100 : NaN
  const meanActual = sumActual / n
  return { mae, rmse, bias, coverage, wape, meanActual, n }
}

function summarizeBaseline(recs: BaselineErrRec[]): { mae: number; rmse: number; bias: number; wape: number; meanActual: number; n: number } {
  if (recs.length === 0) return { mae: NaN, rmse: NaN, bias: NaN, wape: NaN, meanActual: NaN, n: 0 }
  const n = recs.length
  const sumActual = recs.reduce((a, r) => a + r.actual, 0)
  return {
    mae: recs.reduce((a, r) => a + r.absErr, 0) / n,
    rmse: Math.sqrt(recs.reduce((a, r) => a + r.err * r.err, 0) / n),
    bias: recs.reduce((a, r) => a + r.err, 0) / n,
    wape: sumActual > 0 ? (recs.reduce((a, r) => a + r.absErr, 0) / sumActual) * 100 : NaN,
    meanActual: sumActual / n,
    n,
  }
}

// ─── Per-day prediction pass ────────────────────────────────────────────────

interface PredictionSample {
  dayIdx: number
  engineRecs: ErrRec[]
  engineJoinerRecs: ErrRec[]
  legacyRecs: BaselineErrRec[]
  legacyJoinerRecs: BaselineErrRec[]
  naiveJoinerRecs: BaselineErrRec[]
  sampleCount: number
  estimateByService: Record<string, number>
}

function predictAtMoment(
  scn: Scenario,
  store: StatsStore,
  dayResult: DayResult,
  dayIdx: number,
  nowMin: number,
  probeWaits: Record<string, number>, // svcId → ACTUAL wait of a probe joined at nowMin
): PredictionSample {
  const nowAbsMin = dayIdx * 1440 + nowMin
  const engineRecs: ErrRec[] = []
  const engineJoinerRecs: ErrRec[] = []
  const legacyRecs: BaselineErrRec[] = []
  const legacyJoinerRecs: BaselineErrRec[] = []
  const naiveJoinerRecs: BaselineErrRec[] = []

  // ── Build the engine's view (only information available at `nowMin`) ──
  const waiting: WorldTicket[] = []
  const active: WorldTicket[] = []
  const futureAppts: WorldTicket[] = []
  for (const t of dayResult.tickets) {
    if (t.noShow) continue
    if (t.startMin !== null && t.startMin <= nowMin && (t.completeMin === null || t.completeMin > nowMin)) {
      active.push(t)
    } else if ((t.startMin === null || t.startMin > nowMin) && t.arrivalMin <= nowMin) {
      waiting.push(t)
    } else if (t.startMin === null && t.arrivalMin > nowMin && t.windowMin !== null) {
      futureAppts.push(t)
    }
  }

  const doctorBusy = new Set(active.map((t) => t.staffId))
  const simCounters: SimCounter[] = Array.from({ length: scn.doctors }, (_, i) => ({
    id: `doc${i}`,
    serviceIds: SERVICES.map((s) => s.id),
    status: doctorBusy.has(`doc${i}`) ? 'BUSY' : 'AVAILABLE',
    speedFactor: 1,
    breakWindows: [LUNCH],
  }))
  for (const c of simCounters) {
    if (c.status === 'BUSY') c.busyUntilMin = nowMin
  }

  const servicePriority: Record<string, number> = {}
  for (const s of SERVICES) servicePriority[s.id] = 0

  let qn = 1
  const simTickets: SimTicket[] = waiting.map((t) => ({
    id: t.id,
    serviceId: t.serviceId,
    queueNumber: t.carriedFrom !== null ? t.carriedFrom * 1000 : qn++,
    priorityBase: t.isEmergency ? 5 : servicePriority[t.serviceId] ?? 0,
    priorityCap: t.isEmergency ? 5 : 3,
    agingRatePerMin: 0.01,
    waitedMinutes: Math.max(0, nowAbsMin - t.joinedAbsMin),
    attendanceProb: 1,
  }))
  for (const t of futureAppts) {
    simTickets.push({
      id: t.id,
      serviceId: t.serviceId,
      queueNumber: 900 + Math.round(t.windowMin!),
      priorityBase: servicePriority[t.serviceId] ?? 0,
      priorityCap: 3,
      agingRatePerMin: 0.01,
      waitedMinutes: 0,
      arriveAtMin: t.windowMin!,
      attendanceProb: 1 - scn.noShowProb, // production's unconfirmed-reservation prior
    })
  }
  for (const t of active) {
    simTickets.push({
      id: t.id,
      serviceId: t.serviceId,
      queueNumber: 0,
      priorityBase: 10,
      priorityCap: 10,
      agingRatePerMin: 0,
      waitedMinutes: 0,
      attendanceProb: 1,
      activeElapsedMin: Math.max(0, nowMin - t.startMin!),
    })
  }

  // ── Learned stats → engine tiers (service + staff) ──
  const serviceStats: Record<string, DurationStatsSnapshot> = {}
  const staffStats: Record<string, DurationStatsSnapshot> = {}
  for (const svc of SERVICES) {
    const s = store.get(svc.id, null)
    if (s && s.sampleCount > 0) serviceStats[svc.id] = s
    for (let d = 0; d < scn.doctors; d++) {
      const st = store.get(svc.id, `doc${d}`)
      if (st && st.sampleCount > 0) staffStats[`${svc.id}:doc${d}`] = st
    }
  }

  const now = new Date(dayMinuteMs(dayIdx, nowMin))
  // production parity: the cloud engine runs probabilistic only with learned
  // stats, and falls back to a single deterministic pass when cold
  const hasLearnedStats = Object.keys(serviceStats).length > 0
  const engineConfig = {
    mode: (hasLearnedStats ? 'probabilistic' : 'deterministic') as 'probabilistic' | 'deterministic',
    timeZone: TZ,
    iterations: 60,
    seed: (dayIdx * 977 + nowMin) & 0xffffffff,
  }
  const engine = assembleEngine(
    SERVICES.map((s) => ({ id: s.id })),
    simCounters,
    {
      serviceStats,
      staffStats,
      businessDefaultMinutes: 10,
      serviceDefaultMinutes: Object.fromEntries(SERVICES.map((s) => [s.id, s.nominal])),
    },
    now,
    engineConfig,
  )

  const simInput = {
    nowMin,
    tickets: simTickets,
    counters: simCounters,
    closingAtMin: CLOSE,
    startCutoffMin: CLOSE,
    config: engineConfig,
  }
  const result = engine.run(simInput)

  // ── Score waiting tickets (predicted remaining wait vs actual) ──
  const legacy = legacyBaseline(store, scn, waiting, active, simCounters.length)
  for (const t of waiting) {
    if (t.startMin === null || t.startMin <= nowMin) continue
    const actualWait = t.startMin - nowMin
    const pred: TicketEtaPrediction | undefined = result.tickets[t.id]
    if (!pred) continue
    engineRecs.push({
      dayIdx,
      err: pred.estimatedWaitMin.p50 - actualWait,
      absErr: Math.abs(pred.estimatedWaitMin.p50 - actualWait),
      actual: actualWait,
      covered: actualWait >= pred.estimatedWaitMin.p10 - 0.5 && actualWait <= pred.estimatedWaitMin.p90 + 0.5,
      joiner: false,
      serviceId: t.serviceId,
    })
    const ahead = waiting.filter((w) => w.serviceId === t.serviceId && w.arrivalMin < t.arrivalMin).length
    const leg = legacy.serviceEta[t.serviceId]
    legacyRecs.push({
      dayIdx,
      err: leg.p50 - actualWait,
      absErr: Math.abs(leg.p50 - actualWait),
      actual: actualWait,
      joiner: false,
    })
    void ahead
  }

  // ── "Join now" test: predicted joiner vs a REAL probe that joined the
  // ground-truth queue at exactly this minute (fresh DES copy with one
  // probe per service injected at nowMin — the honest join-now truth). ──
  const joinerMap = engine.predictJoiners(simInput, SERVICES.map((s) => s.id))
  for (const svc of SERVICES) {
    const pred = joinerMap.get(svc.id)
    const probeWait = probeWaits[svc.id]
    if (!pred || probeWait === undefined) continue
    engineJoinerRecs.push({
      dayIdx,
      err: pred.estimatedWaitMin.p50 - probeWait,
      absErr: Math.abs(pred.estimatedWaitMin.p50 - probeWait),
      actual: probeWait,
      covered: probeWait >= pred.estimatedWaitMin.p10 - 0.5 && probeWait <= pred.estimatedWaitMin.p90 + 0.5,
      joiner: true,
      serviceId: svc.id,
    })
    // baselines for the same "customer opens the app" moment
    const peopleAhead = waiting.filter((w) => w.serviceId === svc.id).length
    const leg = legacy.serviceEta[svc.id]
    legacyJoinerRecs.push({
      dayIdx,
      err: leg.p50 - probeWait,
      absErr: Math.abs(leg.p50 - probeWait),
      actual: probeWait,
      joiner: true,
    })
    const naive = (peopleAhead * nominalOf(store, svc.id, scn)) / Math.max(1, simCounters.length)
    naiveJoinerRecs.push({
      dayIdx,
      err: naive - probeWait,
      absErr: Math.abs(naive - probeWait),
      actual: probeWait,
      joiner: true,
    })
  }

  return {
    dayIdx,
    engineRecs,
    engineJoinerRecs,
    legacyRecs,
    legacyJoinerRecs,
    naiveJoinerRecs,
    sampleCount: store.sampleCount('consult'),
    estimateByService: engine.estimateByService,
  }
}

/**
 * Ground truth for "what wait would a customer who joins THIS MINUTE see?" —
 * re-run the day's DES with one probe per service injected at exactly
 * `nowMin` (marked `probe` so they never pollute stats or the engine view).
 * The probes are real customers: they perturb the queue just like reality.
 */
function probeWaitsFor(scn: Scenario, dayIdx: number, baseTickets: WorldTicket[], nowMin: number): Record<string, number> {
  const probes: WorldTicket[] = SERVICES.map((svc, i) => ({
    id: `probe-${svc.id}`,
    serviceId: svc.id,
    isWalkIn: true,
    isEmergency: false,
    windowMin: null,
    arrivalMin: nowMin + Math.floor(i / 10), // staggered by a few seconds
    joinedAbsMin: dayIdx * 1440 + nowMin,
    noShow: false,
    startMin: null,
    completeMin: null,
    durationMin: null,
    staffId: null,
    carriedFrom: null,
    probe: svc.id,
  }))
  const dayCopy = baseTickets.map((t) => ({ ...t }))
  const withProbes = [...dayCopy, ...probes].sort((a, b) => a.arrivalMin - b.arrivalMin)
  const result = runDay(scn, dayIdx, withProbes)
  const out: Record<string, number> = {}
  for (const t of result.tickets) {
    if (t.probe && t.startMin !== null) out[t.probe] = Math.max(0, t.startMin - t.arrivalMin)
  }
  return out
}

function nominalOf(store: StatsStore, serviceId: string, scn: Scenario): number {
  // naive formula uses the owner-set nominal
  return SERVICES.find((s) => s.id === serviceId)!.nominal
}

/** Faithful emulation of the legacy closed-form fallback (eta-calculator.ts). */
function legacyBaseline(
  store: StatsStore,
  scn: Scenario,
  waiting: WorldTicket[],
  active: WorldTicket[],
  activeCounters: number,
) {
  const serviceEta: Record<string, { p50: number; min: number; max: number }> = {}
  const dayIdx = 0 // variance window handled via store
  void dayIdx
  for (const svc of SERVICES) {
    // recent 7-day window is emulated from the ring buffer (last 60 ≈ last days)
    const snap = store.get(svc.id, null)
    const peopleAhead = waiting.filter((w) => w.serviceId === svc.id).length
    const avg = snap && snap.sampleCount > 0
      ? Math.max(1, Math.round(estimateFromSnapshot(snap) * 10) / 10)
      : svc.nominal
    const variance = snap && snap.sampleCount > 5 ? cvFromSnapshot(snap) : 0.3
    const counters = Math.max(1, Math.min(activeCounters, Math.max(1, peopleAhead)))
    const base = ((peopleAhead * avg) / counters) + (avg / counters)
    const transition = Math.min(peopleAhead * 0.5, 5)
    const min = Math.max(0, Math.round(base * (1 - variance / 2) + transition * 0.5))
    const max = Math.max(min + 1, Math.round(base * (1 + variance) + transition))
    serviceEta[svc.id] = { p50: Math.round((min + max) / 2), min, max }
  }
  void active
  void scn
  return { serviceEta }
}

function estimateFromSnapshot(s: DurationStatsSnapshot): number {
  // trimmed mean of the ring buffer (legacy uses a 5% trimmed mean)
  const buf = [...s.ringBuffer].sort((a, b) => a - b)
  if (buf.length === 0) return 10
  const trim = buf.length > 10 ? Math.max(1, Math.floor(buf.length * 0.05)) : 0
  const kept = buf.slice(trim, buf.length - trim)
  return kept.reduce((a, b) => a + b, 0) / kept.length
}
function cvFromSnapshot(s: DurationStatsSnapshot): number {
  const buf = s.ringBuffer
  if (buf.length < 2) return 0.3
  const mean = buf.reduce((a, b) => a + b, 0) / buf.length
  if (mean <= 0) return 0.3
  const sd = Math.sqrt(buf.reduce((a, b) => a + (b - mean) * (b - mean), 0) / buf.length)
  return Math.max(0.05, Math.min(1.0, sd / mean))
}

// ─── Year run ───────────────────────────────────────────────────────────────

interface ScenarioResult {
  scenario: string
  description: string
  perTicket: ReturnType<typeof summarize>
  joiner: ReturnType<typeof summarize>
  legacyPerTicket: ReturnType<typeof summarizeBaseline>
  legacyJoiner: ReturnType<typeof summarizeBaseline>
  naiveJoiner: ReturnType<typeof summarizeBaseline>
  weeklyMae: number[] // week 1..53 — the learning curve
  weeklyMeanActual: number[] // mean true joiner wait that week (normalizer)
  monthly: Array<{ month: number; mae: number; coverage: number; wape: number; meanActual: number; n: number }>
  finalSampleCount: number
  workingDays: number
}

function runScenario(scn: Scenario, totalDays: number, quick: boolean): ScenarioResult {
  const store = new StatsStore()
  const allEngine: ErrRec[] = []
  const allEngineJoiner: ErrRec[] = []
  const allLegacy: BaselineErrRec[] = []
  const allLegacyJoiner: BaselineErrRec[] = []
  const allNaive: BaselineErrRec[] = []
  let carryOver: WorldTicket[] = []
  let workingDays = 0
  let finalSampleCount = 0

  for (let dayIdx = 0; dayIdx < totalDays; dayIdx++) {
    const weekday = dayIndexOfDate(dayIdx)
    if (scn.holidays.includes(dayIdx % totalDays) || weekday === 5 || weekday === 6) continue
    workingDays++

    const rng = mulberry32(0xA11CE ^ (hashName(scn.name) * 7919 + dayIdx * 104729))
    const tickets = generateDayTickets(scn, dayIdx, rng, carryOver)
    const dayResult = runDay(scn, dayIdx, tickets)

    // carry-over: tickets not started by closing roll into tomorrow
    carryOver = dayResult.tickets.filter(
      (t) => !t.noShow && t.startMin === null && t.carriedFrom === null && t.arrivalMin < CLOSE,
    )

    // feed completions BEFORE each prediction moment (no lookahead)
    const moments = quick ? [MOMENTS[0]] : MOMENTS
    for (const nowMin of moments) {
      for (const t of dayResult.tickets) {
        if (t.completeMin !== null && t.completeMin <= nowMin && t.durationMin !== null) {
          if (t._fed) continue
          t._fed = true
          store.record(t.serviceId, t.staffId, t.durationMin, dayMinuteMs(dayIdx, t.completeMin))
        }
      }
      // honest join-now ground truth: probes injected into a fresh DES copy
      const probeWaits = probeWaitsFor(scn, dayIdx, tickets, nowMin)
      const sample = predictAtMoment(scn, store, dayResult, dayIdx, nowMin, probeWaits)
      allEngine.push(...sample.engineRecs)
      allEngineJoiner.push(...sample.engineJoinerRecs)
      allLegacy.push(...sample.legacyRecs)
      allLegacyJoiner.push(...sample.legacyJoinerRecs)
      allNaive.push(...sample.naiveJoinerRecs)
      finalSampleCount = sample.sampleCount
    }

    // feed the rest of the day's completions (after the last moment)
    for (const t of dayResult.tickets) {
      if (t.completeMin !== null && t.durationMin !== null && !t._fed) {
        store.record(t.serviceId, t.staffId, t.durationMin, dayMinuteMs(dayIdx, t.completeMin))
        t._fed = true
      }
    }
  }

  const weeklyMae: number[] = new Array(53).fill(NaN)
  const weeklyMeanActual: number[] = new Array(53).fill(NaN)
  const buckets: number[][] = Array.from({ length: 53 }, () => [])
  const actualBuckets: number[][] = Array.from({ length: 53 }, () => [])
  for (const r of allEngineJoiner) {
    const week = Math.min(52, Math.floor(r.dayIdx / 7))
    buckets[week].push(r.absErr)
    actualBuckets[week].push(r.actual)
  }
  let lastWeekWithData = 0
  buckets.forEach((b, i) => {
    if (b.length > 0) {
      weeklyMae[i] = b.reduce((a, c) => a + c, 0) / b.length
      weeklyMeanActual[i] = actualBuckets[i].reduce((a, c) => a + c, 0) / b.length
      lastWeekWithData = i
    }
  })

  const monthly = Array.from({ length: 12 }, (_, m) => {
    const recs = allEngineJoiner.filter((r) => Math.floor(r.dayIdx / 30.44) === m)
    const s = summarize(recs)
    return {
      month: m + 1,
      mae: s.mae,
      coverage: s.coverage,
      wape: s.wape,
      meanActual: s.meanActual,
      n: s.n,
    }
  })

  return {
    scenario: scn.name,
    description: scn.description,
    perTicket: summarize(allEngine),
    joiner: summarize(allEngineJoiner),
    legacyPerTicket: summarizeBaseline(allLegacy),
    legacyJoiner: summarizeBaseline(allLegacyJoiner),
    naiveJoiner: summarizeBaseline(allNaive),
    weeklyMae,
    weeklyMeanActual,
    monthly,
    finalSampleCount,
    workingDays,
  }
}

// fast hash for scenario-name seeding
function hashName(name: string): number {
  let h = 5381
  for (let i = 0; i < name.length; i++) h = ((h << 5) + h + name.charCodeAt(i)) | 0
  return h >>> 0
}

// ─── Main ───────────────────────────────────────────────────────────────────

async function main() {
  const quick = process.argv.includes('--quick')
  const totalDays = quick ? 120 : 365
  const scenarios = quick ? [scenarioSet()[0], scenarioSet()[6]] : scenarioSet()

  console.log(`ETA engine year-long validation — ${totalDays} days × ${scenarios.length} scenarios (quick=${quick})`)
  console.log(`world: clinic 08:00-17:00 Sun-Thu, Fri/Sat weekend, lunch 12:30-13:30, Algiers TZ`)
  console.log(`services: ${SERVICES.map((s) => `${s.id}=${s.nominal}min`).join(', ')} | moments: ${MOMENTS.map((m) => `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`).join(', ')}`)
  console.log('')

  const results: ScenarioResult[] = []
  const t0 = Date.now()
  for (const scn of scenarios) {
    const r = runScenario(scn, totalDays, quick)
    results.push(r)
    const pct = (a: number, b: number) => (b > 0 ? `${((a / b - 1) * 100).toFixed(0)}%` : '—')
    console.log(`■ ${r.scenario} — ${r.description}`)
    console.log(`  working days: ${r.workingDays} | final learned samples (consult): ${r.finalSampleCount}`)
    console.log(`  ENGINE  per-ticket P50 MAE = ${r.perTicket.mae?.toFixed(2)} min (RMSE ${r.perTicket.rmse?.toFixed(1)}, bias ${r.perTicket.bias?.toFixed(1)}, coverage ${r.perTicket.coverage?.toFixed(1)}%, n=${r.perTicket.n})`)
    console.log(`  ENGINE  join-now   P50 MAE = ${r.joiner.mae?.toFixed(2)} min (WAPE ${r.joiner.wape?.toFixed(1)}%, coverage ${r.joiner.coverage?.toFixed(1)}%, n=${r.joiner.n})`)
    console.log(`  LEGACY  join-now   P50 MAE = ${r.legacyJoiner.mae?.toFixed(2)} min (WAPE ${r.legacyJoiner.wape?.toFixed(1)}%)  → engine improvement ${pct(r.legacyJoiner.mae, r.joiner.mae)}`)
    console.log(`  NAIVE   join-now   MAE    = ${r.naiveJoiner.mae?.toFixed(2)} min (WAPE ${r.naiveJoiner.wape?.toFixed(1)}%)  → engine improvement ${pct(r.naiveJoiner.mae, r.joiner.mae)}`)
    // normalized learning curve: WAPE per 8-week block (error scales with
    // wait magnitude, so blocks are compared relative, not absolute)
    const lw = lastWeek(r.weeklyMae)
    const block = (from: number, to: number) => {
      let e = 0; let a = 0
      for (let i = Math.max(0, from); i <= Math.min(lw, to); i++) {
        if (Number.isFinite(r.weeklyMae[i])) { e += r.weeklyMae[i]; a += r.weeklyMeanActual[i] }
      }
      return a > 0 ? (e / a) * 100 : NaN
    }
    const b1 = block(0, 7)
    const b2 = block(8, 15)
    const b3 = block(16, 23)
    const b4 = block(24, 31)
    const b6 = block(Math.max(0, lw - 7), lw)
    console.log(`  learning curve (WAPE by 8-week block): w1-8 ${b1.toFixed(1)}% → w9-16 ${b2.toFixed(1)}% → w17-24 ${b3.toFixed(1)}% → w25-32 ${b4.toFixed(1)}% → final-8w ${b6.toFixed(1)}%`)
    console.log('')
  }

  // ── Cross-scenario summary ──
  const fmt = (v: number | undefined) => (v === undefined || Number.isNaN(v) ? '—' : v.toFixed(2))
  console.log('═══ SUMMARY (join-now P50 MAE, minutes) ═══')
  console.log('scenario          | engine MAE/WAPE | legacy MAE/WAPE | naive MAE/WAPE | engine wins | coverage')
  console.log('------------------|-----------------|-----------------|----------------|-------------|---------')
  for (const r of results) {
    console.log(
      `${r.scenario.padEnd(17)} | ${fmt(r.joiner.mae).padStart(5)} /${r.joiner.wape?.toFixed(0).padStart(3)}% | ${fmt(r.legacyJoiner.mae).padStart(5)} /${r.legacyJoiner.wape?.toFixed(0).padStart(3)}% | ${fmt(r.naiveJoiner.mae).padStart(6)} /${r.naiveJoiner.wape?.toFixed(0).padStart(3)}% | ${String(
        Math.round(((r.naiveJoiner.mae / r.joiner.mae - 1) * 100)),
      ).padStart(10)}% | ${r.joiner.coverage?.toFixed(0)}%`,
    )
  }
  const gm = (xs: number[]) => Math.exp(xs.filter((x) => Number.isFinite(x) && x > 0).reduce((a, b) => a + Math.log(b), 0) / xs.filter((x) => Number.isFinite(x) && x > 0).length)
  console.log('')
  console.log(`GEOMEAN engine ${gm(results.map((r) => r.joiner.mae)).toFixed(2)} vs legacy ${gm(results.map((r) => r.legacyJoiner.mae)).toFixed(2)} vs naive ${gm(results.map((r) => r.naiveJoiner.mae)).toFixed(2)}`)

  // ── Save JSON ──
  const outDir = '/home/z/my-project/download'
  await import('node:fs').then((fs) => fs.mkdirSync(outDir, { recursive: true }))
  const payload = {
    generatedAt: new Date().toISOString(),
    config: { totalDays, scenarios: scenarios.length, moments: MOMENTS, iterations: 60, tz: TZ },
    results: results.map((r) => ({
      ...r,
      weeklyMae: r.weeklyMae.map((v) => (Number.isNaN(v) ? null : Math.round(v * 100) / 100)),
      weeklyMeanActual: r.weeklyMeanActual.map((v) => (Number.isNaN(v) ? null : Math.round(v * 100) / 100)),
      monthly: r.monthly.map((m) => ({ ...m, mae: Number.isNaN(m.mae) ? null : Math.round(m.mae * 100) / 100, coverage: Number.isNaN(m.coverage) ? null : Math.round(m.coverage * 10) / 10, wape: Number.isNaN(m.wape) ? null : Math.round(m.wape * 10) / 10, meanActual: Number.isNaN(m.meanActual) ? null : Math.round(m.meanActual * 100) / 100 })),
    })),
  }
  const fs = await import('node:fs')
  fs.writeFileSync(`${outDir}/eta-year-simulation-results.json`, JSON.stringify(payload, null, 2))
  console.log(`\nsaved → ${outDir}/eta-year-simulation-results.json`)
  console.log(`total wall time: ${((Date.now() - t0) / 1000).toFixed(1)}s`)
}

function avg(xs: number[]): number | undefined {
  if (xs.length === 0) return undefined
  return xs.reduce((a, b) => a + b, 0) / xs.length
}

function lastWeek(w: number[]): number {
  for (let i = w.length - 1; i >= 0; i--) if (Number.isFinite(w[i])) return i
  return 0
}

main().catch((e) => {
  console.error(e)
  process.exit(1)
})
