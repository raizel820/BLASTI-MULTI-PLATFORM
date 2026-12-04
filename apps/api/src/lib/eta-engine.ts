/**
 * eta-engine.ts — Cloud ETA orchestrator (ETA Engine v2.0)
 * ─────────────────────────────────────────────────────────────────────────────
 * Assembles the per-agency state (tickets, counters, learned stats), runs
 * @blasti/eta-core and exposes route-shaped helpers:
 *
 *   computeAgencyEta(agencyId, opts)  → per-service + per-ticket predictions
 *   etaForJoin(agencyId, serviceId)   → "wait if you join now" (legacy-shaped)
 *
 * The legacy closed-form calculator (lib/eta-calculator.ts) remains the
 * FALLBACK: if the engine throws, every helper degrades to it so the API
 * contract can never regress (spec invariant 4 — backward compatibility).
 *
 * prediction_source contract (§5):
 *   cloud_probabilistic             — Monte-Carlo with learned stats
 *   cloud_deterministic_fallback    — engine ran, but cold stats (deterministic)
 *   (local_offline is emitted by the desktop engine, never here)
 */

import { db } from '@blasti/db'
import {
  assembleEngine,
  buildComponents,
  type DurationStatsSnapshot,
  type EtaEngineConfig,
  type PredictionSource,
  type SimCounter,
  type SimTicket,
  type TicketEtaPrediction,
} from '@blasti/eta-core'
import { calculateETA, filterGhostTickets, filterImmediateServiceWindow } from './eta-calculator'
import { loadServiceStats, loadStaffStats } from './duration-stats'
import { isCallableNow, scheduledReason, todayLocalDateString } from './queue-waiting'

// ─── Per-agency state_version (§6.2 monotonic guard) ────────────────────────

const stateVersions = new Map<string, number>()

/** Current version for an agency (0 = never computed). */
export function getEtaStateVersion(agencyId: string): number {
  return stateVersions.get(agencyId) ?? 0
}

/** Advance the version (the broadcaster bumps before each recompute). */
export function bumpEtaStateVersion(agencyId: string, delta = 1): number {
  const next = (stateVersions.get(agencyId) ?? 0) + delta
  stateVersions.set(agencyId, next)
  return next
}

// ─── Response shapes (additive to the legacy wire format) ───────────────────

export interface EtaRange {
  minMinutes: number
  maxMinutes: number
  confidence: 'high' | 'medium' | 'low'
}

export interface ServiceEta {
  serviceId: string
  /** Wait for a customer joining this service NOW. */
  p10: number
  p50: number
  p90: number
  /** Legacy fields — min=p10, max=p90 (rounded), so old clients keep working. */
  estimatedWaitRange: EtaRange
  sampleCount: number
  feasibility: string | null
  spillover: boolean
}

export interface AgencyEtaResult {
  agencyId: string
  stateVersion: number
  predictionSource: PredictionSource
  generatedAt: string
  services: ServiceEta[]
  /** Per-ticket predictions (P50 wait minutes keyed by reservation id). */
  tickets: Record<string, TicketEtaPrediction>
  /** True when the legacy fallback produced the result. */
  degraded: boolean
}

// ─── Engine-clock helpers (minutes since midnight, Africa/Algiers-pinned) ──

function minuteOfDayAlgiers(now: Date): number {
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Africa/Algiers',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  const parts = fmt.format(now).split(':')
  const h = Number(parts[0]) % 24
  const m = Number(parts[1])
  return h * 60 + m
}

// ─── State loading ──────────────────────────────────────────────────────────

interface AgencyEtaOptions {
  /** Restrict simulation to one service's component (cheaper). */
  serviceId?: string | null
  /** Skip counters whose CONTROL heartbeat is older than this many minutes. */
  heartbeatGraceMinutes?: number
  /** Attendance probability applied to UNCONFIRMED remote (scheduled) tickets. */
  unconfirmedAttendance?: number
}

const HEARTBEAT_GRACE_MINUTES = 45

export async function computeAgencyEta(
  agencyId: string,
  options: AgencyEtaOptions = {},
): Promise<AgencyEtaResult> {
  const stateVersion = getEtaStateVersion(agencyId)
  try {
    return await computeAgencyEtaInner(agencyId, options, stateVersion)
  } catch (error) {
    console.warn('[ETA-ENGINE] engine failed — legacy fallback:',
      error instanceof Error ? error.message : error)
    return legacyFallback(agencyId, options, stateVersion)
  }
}

async function computeAgencyEtaInner(
  agencyId: string,
  options: AgencyEtaOptions,
  stateVersion: number,
): Promise<AgencyEtaResult> {
  const graceMs = (options.heartbeatGraceMinutes ?? HEARTBEAT_GRACE_MINUTES) * 60 * 1000
  const graceDate = new Date(Date.now() - graceMs)
  const now = new Date()
  const nowMin = minuteOfDayAlgiers(now)

  const [agency, services, counters, queueSettings] = await Promise.all([
    db.agency.findUnique({
      where: { id: agencyId },
      select: { id: true, averageServiceTime: true, isQueueOpen: true },
    }),
    db.service.findMany({
      where: { agencyId, isActive: true },
      select: { id: true, durationMinutes: true, priority: true },
    }),
    db.counter.findMany({
      where: { isActive: true, branch: { agencyId, isActive: true } },
      select: {
        id: true,
        staffId: true,
        occupiedAt: true,
        controlHeartbeatAt: true,
        currentReservationId: true,
        counterServices: { select: { serviceId: true } },
      },
    }),
    db.queueSettings.findFirst({ where: { agencyId }, select: { isPaused: true } }),
  ])
  if (!agency) throw new Error('AGENCY_NOT_FOUND')

  // ── Tickets: WAITING (callable + scheduled) and ACTIVE (CALLED/SERVING) ──
  const [waitingRows, activeRows] = await Promise.all([
    db.reservation.findMany({
      where: { agencyId, status: 'WAITING' },
      select: {
        id: true, serviceId: true, queueNumber: true,
        joinedAt: true, preferredTime: true, fixedTimeEnabled: true,
        reservedDate: true, skippedForNoShow: true,
      },
      take: 600,
    }),
    db.reservation.findMany({
      where: { agencyId, status: { in: ['CALLED', 'SERVING'] }, calledAt: { not: null } },
      select: { id: true, serviceId: true, queueNumber: true, calledAt: true, counterId: true },
      take: 100,
    }),
  ])

  // P2-10 — ticket priority rides the SERVICE priority (Reservation has no
  // priority column): call-next orders by (service priority DESC, number ASC).
  const servicePriority = new Map<string, number>()
  for (const svc of services) servicePriority.set(svc.id, svc.priority ?? 0)

  const isPaused = queueSettings?.isPaused ?? false

  // ── Counters → SimCounter (fresh-heartbeat only: phantom protection) ──
  const activeCounters = counters.filter(
    (c) => (c.controlHeartbeatAt && c.controlHeartbeatAt >= graceDate) ||
           (c.staffId && c.occupiedAt && c.occupiedAt >= graceDate),
  )
  const activeReservationIds = new Set(activeRows.map((r) => r.id))
  const simCounters: SimCounter[] = activeCounters.map((c) => ({
    id: c.id,
    serviceIds: c.counterServices.map((b) => b.serviceId),
    status: c.currentReservationId && activeReservationIds.has(c.currentReservationId)
      ? 'BUSY'
      : 'AVAILABLE',
    speedFactor: 1,
  }))

  // ── Per-service stats + duration ladder ──
  const serviceStats: Record<string, DurationStatsSnapshot> = {}
  let staffStats: Record<string, DurationStatsSnapshot> = {}
  const servicesForEngine = options.serviceId
    ? services.filter((s) => s.id === options.serviceId)
    : services
  for (const svc of servicesForEngine) {
    const stats = await loadServiceStats(agencyId, svc.id)
    if (stats && stats.sampleCount > 0) serviceStats[svc.id] = stats
  }
  if (Object.keys(serviceStats).length > 0) {
    try {
      const staff = await loadStaffStatsAll(agencyId, servicesForEngine.map((s) => s.id))
      staffStats = staff
    } catch { /* tier 1 optional */ }
  }

  const serviceDefaults: Record<string, number | null> = {}
  for (const svc of services) serviceDefaults[svc.id] = svc.durationMinutes

  const config: EtaEngineConfig = { mode: 'probabilistic' }
  const engine = assembleEngine(servicesForEngine, simCounters, {
    serviceStats,
    staffStats,
    businessDefaultMinutes: agency.averageServiceTime || 10,
    serviceDefaultMinutes: serviceDefaults,
  }, now, config)

  // ── Waiting tickets → SimTicket ──
  const unconfirmedAttendance = options.unconfirmedAttendance ?? 0.9
  const today = todayLocalDateString(now)
  const simTickets: SimTicket[] = waitingRows
    .filter((r) => !r.skippedForNoShow)
    .filter((r) => servicesForEngine.some((s) => s.id === r.serviceId))
    .map((r) => {
      const reason = scheduledReason(r, now)
      let arriveAtMin: number | undefined
      let attendanceProb = 1 // walk-ins / checked-in / callable = 1.0 (§4.2)
      if (reason === 'FUTURE_DATE') {
        arriveAtMin = Number.POSITIVE_INFINITY // never today — excluded from start
        attendanceProb = unconfirmedAttendance
      } else if (reason === 'FIXED_TIME_LATER' && r.preferredTime) {
        const [h, m] = r.preferredTime.split(':').map(Number)
        arriveAtMin = (h * 60 + m) + (r.reservedDate && r.reservedDate > today ? 1440 : 0)
      }
      return {
        id: r.id,
        serviceId: r.serviceId,
        queueNumber: r.queueNumber,
        priorityBase: servicePriority.get(r.serviceId) ?? 0,
        priorityCap: 3, // NORMAL may age to ELEVATED, never past URGENT (§4.1)
        agingRatePerMin: 0.01,
        waitedMinutes: (now.getTime() - new Date(r.joinedAt).getTime()) / 60000,
        arriveAtMin: arriveAtMin === Number.POSITIVE_INFINITY ? undefined : arriveAtMin,
        attendanceProb,
        ...(arriveAtMin === Number.POSITIVE_INFINITY ? { excludedFuture: true } : {}),
      } as SimTicket & { excludedFuture?: boolean }
    })

  // Future-DATE tickets leave today's simulation entirely (spillover domain).
  const futureIds = new Set(
    waitingRows
      .filter((r) => r.reservedDate && r.reservedDate > today)
      .map((r) => r.id),
  )
  const todayTickets = simTickets.filter((t) => !futureIds.has(t.id))

  // ── Active (being-served) tickets pin their counter with conditional remaining ──
  const activeByCounter = new Map<string, { elapsedMin: number; serviceId: string }>()
  for (const r of activeRows) {
    if (!r.counterId) continue
    const elapsedMin = (now.getTime() - new Date(r.calledAt!).getTime()) / 60000
    activeByCounter.set(r.counterId, { elapsedMin, serviceId: r.serviceId })
    todayTickets.push({
      id: r.id,
      serviceId: r.serviceId,
      queueNumber: r.queueNumber,
      priorityBase: 10, // being served — finishes before any waiter
      priorityCap: 10,
      agingRatePerMin: 0,
      waitedMinutes: 0,
      attendanceProb: 1,
      activeElapsedMin: Math.max(0, elapsedMin),
    })
  }
  for (const counter of simCounters) {
    const active = activeByCounter.get(counter.id)
    if (active) counter.busyUntilMin = nowMin // real free time comes from conditional survival
  }

  // ── Simulation scope: the requested service's component (or all) ──
  const components = buildComponents(servicesForEngine, simCounters)
  const relevantComponent = options.serviceId
    ? components.find((c) => c.serviceIds.includes(options.serviceId!))
    : null
  const scopeServiceIds = new Set(relevantComponent ? relevantComponent.serviceIds : servicesForEngine.map((s) => s.id))
  const scopeCounterIds = new Set(relevantComponent ? relevantComponent.counterIds : simCounters.map((c) => c.id))

  const simInput = {
    nowMin,
    tickets: todayTickets.filter((t) => scopeServiceIds.has(t.serviceId)),
    counters: simCounters.filter((c) => scopeCounterIds.has(c.id)),
    closingAtMin: null, // wired when agencies expose working-hours cutoffs
    startCutoffMin: null,
    config,
  }

  const hasLearnedStats = Object.keys(serviceStats).length > 0
  const runConfig: EtaEngineConfig = hasLearnedStats ? config : { ...config, mode: 'deterministic' }
  const result = engine.run({ ...simInput, config: runConfig })

  // ── Per-service "join now" prediction ──
  const outServices: ServiceEta[] = []
  for (const svc of servicesForEngine) {
    if (!scopeServiceIds.has(svc.id)) continue
    const joiner = engine.predictJoiner({ ...simInput, config: runConfig }, svc.id)
    if (!joiner) continue
    const sampleCount = serviceStats[svc.id]?.sampleCount ?? 0
    const wait = joiner.estimatedWaitMin
    if (wait.p50 < 0) continue // component had no live counters
    outServices.push({
      serviceId: svc.id,
      p10: Math.round(wait.p10),
      p50: Math.round(wait.p50),
      p90: Math.round(wait.p90),
      estimatedWaitRange: {
        minMinutes: Math.max(0, Math.round(wait.p10)),
        maxMinutes: Math.max(1, Math.round(wait.p90)),
        confidence: sampleCount >= 50 ? 'high' : sampleCount >= 10 ? 'medium' : 'low',
      },
      sampleCount,
      feasibility: joiner.feasibility,
      spillover: joiner.spillover,
    })
  }

  const predictionSource: PredictionSource =
    result.mode === 'probabilistic' ? 'cloud_probabilistic' : 'cloud_deterministic_fallback'

  return {
    agencyId,
    stateVersion,
    predictionSource,
    generatedAt: now.toISOString(),
    services: outServices,
    tickets: result.tickets,
    degraded: false,
  }
}

/** Load staff-tier snapshots across several services (bounded). */
async function loadStaffStatsAll(agencyId: string, serviceIds: string[]): Promise<Record<string, DurationStatsSnapshot>> {
  const merged: Record<string, DurationStatsSnapshot> = {}
  for (const sid of serviceIds.slice(0, 30)) {
    Object.assign(merged, await loadStaffStats(agencyId, sid))
  }
  return merged
}

// ─── Legacy fallback (never throws) ─────────────────────────────────────────

async function legacyFallback(
  agencyId: string,
  options: AgencyEtaOptions,
  stateVersion: number,
): Promise<AgencyEtaResult> {
  const now = new Date()
  try {
    const [agency, services] = await Promise.all([
      db.agency.findUnique({
        where: { id: agencyId },
        select: { id: true, averageServiceTime: true },
      }),
      db.service.findMany({
        where: { agencyId, isActive: true },
        select: { id: true, durationMinutes: true },
      }),
    ])
    if (!agency) throw new Error('AGENCY_NOT_FOUND')

    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    const recentCompleted = await db.reservation.findMany({
      where: {
        agencyId,
        status: 'COMPLETED',
        calledAt: { not: null },
        completedAt: { gte: sevenDaysAgo },
      },
      select: { calledAt: true, completedAt: true, joinedAt: true },
      take: 200,
    })
    const { getEffectiveServiceTime } = await import('./eta-calculator')
    const effective = getEffectiveServiceTime(recentCompleted, agency.averageServiceTime || 10)

    const graceDate = new Date(Date.now() - HEARTBEAT_GRACE_MINUTES * 60 * 1000)
    const activeCounters = await db.counter.count({
      where: {
        isActive: true,
        branch: { agencyId, isActive: true },
        OR: [
          { controlHeartbeatAt: { gte: graceDate } },
          { staffId: { not: null }, updatedAt: { gte: graceDate } },
        ],
      },
    })
    const qs = await db.queueSettings.findFirst({ where: { agencyId }, select: { isPaused: true } })

    const outServices: ServiceEta[] = []
    for (const svc of services) {
      if (options.serviceId && svc.id !== options.serviceId) continue
      const waitingCount = await db.reservation.count({
        where: { agencyId, serviceId: svc.id, status: 'WAITING' },
      })
      const effectiveSvc = svc.durationMinutes != null && svc.durationMinutes > 0
        ? { ...effective, avgMinutes: svc.durationMinutes }
        : effective
      const eta = calculateETA({
        peopleAhead: waitingCount,
        avgServiceTimeMinutes: effectiveSvc.avgMinutes,
        activeCounters: activeCounters || 1,
        historicalVarianceFactor: effectiveSvc.varianceFactor,
        isPaused: qs?.isPaused ?? false,
        historicalSampleSize: effectiveSvc.sampleSize,
      })
      outServices.push({
        serviceId: svc.id,
        p10: eta.estimatedMinMinutes,
        p50: Math.round((eta.estimatedMinMinutes + eta.estimatedMaxMinutes) / 2),
        p90: eta.estimatedMaxMinutes,
        estimatedWaitRange: {
          minMinutes: eta.estimatedMinMinutes,
          maxMinutes: eta.estimatedMaxMinutes,
          confidence: eta.confidence,
        },
        sampleCount: effectiveSvc.sampleSize,
        feasibility: null,
        spillover: false,
      })
    }

    return {
      agencyId,
      stateVersion,
      predictionSource: 'cloud_deterministic_fallback',
      generatedAt: now.toISOString(),
      services: outServices,
      tickets: {},
      degraded: true,
    }
  } catch (error) {
    console.error('[ETA-ENGINE] legacy fallback also failed:', error)
    return {
      agencyId,
      stateVersion,
      predictionSource: 'cloud_deterministic_fallback',
      generatedAt: now.toISOString(),
      services: [],
      tickets: {},
      degraded: true,
    }
  }
}

// ─── Legacy-shaped single-service helper (join paths) ───────────────────────

export interface JoinEtaResult {
  estimatedMinMinutes: number
  estimatedMaxMinutes: number
  confidence: 'high' | 'medium' | 'low'
  p50: number
  predictionSource: PredictionSource
  stateVersion: number
  peopleAhead: number
  avgServiceTimeSeconds: number
  lastUpdated: Date
  isPaused: boolean
}

/**
 * The ETA a customer joining `serviceId` right now should see. Uses the v2
 * engine when possible; the result stays wire-compatible with the legacy
 * calculateETA response (min/max/confidence + additive p50/source fields).
 */
export async function etaForJoin(
  agencyId: string,
  serviceId: string,
): Promise<JoinEtaResult> {
  const eta = await computeAgencyEta(agencyId, { serviceId })
  const svcEta = eta.services.find((s) => s.serviceId === serviceId)

  // peopleAhead + avg for the legacy passthrough fields.
  const [waitingCount, service] = await Promise.all([
    db.reservation.count({
      where: { agencyId, serviceId, status: 'WAITING', reservedDate: { lte: todayLocalDateString() } },
    }),
    db.service.findUnique({ where: { id: serviceId }, select: { durationMinutes: true, agencyId: true } }),
  ])
  const avgMinutes = svcEta && svcEta.sampleCount > 0
    ? svcEta.p50
    : (service?.durationMinutes ?? 10)

  return {
    estimatedMinMinutes: svcEta?.estimatedWaitRange.minMinutes ?? 0,
    estimatedMaxMinutes: svcEta?.estimatedWaitRange.maxMinutes ?? Math.max(1, waitingCount * avgMinutes),
    confidence: svcEta?.estimatedWaitRange.confidence ?? 'low',
    p50: svcEta?.p50 ?? waitingCount * avgMinutes,
    predictionSource: eta.predictionSource,
    stateVersion: eta.stateVersion,
    peopleAhead: waitingCount,
    avgServiceTimeSeconds: Math.round(avgMinutes * 60),
    lastUpdated: new Date(),
    isPaused: false,
  }
}

// Re-export the ghost/immediate filters so routes keep their existing imports.
export { filterGhostTickets, filterImmediateServiceWindow, isCallableNow }
