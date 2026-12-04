/**
 * eta-local.js — Offline deterministic ETA engine (desktop local API)
 * ─────────────────────────────────────────────────────────────────────────────
 * Desktop twin of apps/api/src/lib/eta-engine.ts, driven by the SAME
 * @blasti/eta-core math but:
 *   • deterministic mode (single-pass medians — spec invariant 3,
 *     prediction_source 'local_offline')
 *   • stats live in a local SQLite mirror table (ServiceDurationStats,
 *     migration v15) — the desktop SELF-LEARNS offline; no sync traffic.
 *   • every helper degrades to the legacy closed-form estimate when the
 *     engine bundle is missing — the queue never breaks.
 */

const { loadEtaCore } = require('./eta-core-loader')

const ALGIERS_TZ = 'Africa/Algiers'
const HEARTBEAT_GRACE_MS = 45 * 60 * 1000

function todayLocalDateString(now = new Date()) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: ALGIERS_TZ,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(now)
  } catch {
    const pad = (n) => String(n).padStart(2, '0')
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
  }
}

function minuteOfDayAlgiers(now = new Date()) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: ALGIERS_TZ,
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(now).split(':')
    return (Number(parts[0]) % 24) * 60 + Number(parts[1])
  } catch {
    return now.getHours() * 60 + now.getMinutes()
  }
}

// ─── Local stats persistence (raw SQLite — mirror of the cloud table) ──────

function parseSnapshot(row) {
  let ring = []
  let slots = {}
  try { ring = JSON.parse(row.ringBuffer || '[]') } catch { ring = [] }
  try { slots = JSON.parse(row.slotStats || '{}') } catch { slots = {} }
  return {
    ewmaMeanMinutes: row.ewmaMeanMinutes || 0,
    logMean: row.logMean || 0,
    logStd: row.logStd || 0,
    sampleCount: row.sampleCount || 0,
    excludedCount: row.excludedCount || 0,
    ringBuffer: Array.isArray(ring) ? ring : [],
    slotStats: slots && typeof slots === 'object' ? slots : {},
  }
}

/**
 * Record one completed service session into the local mirror
 * ((agency, service) always; staff sub-tier when staffId known).
 * NEVER throws — stats failures must not break queue writes.
 */
async function recordLocalCompletion(db, params) {
  const core = loadEtaCore()
  if (!core) return
  const { agencyId, serviceId, staffId, businessDefaultMinutes, durationMinutes, completedAt } = params
  try {
    if (!core.passesHardBounds(durationMinutes, businessDefaultMinutes || 10)) return
    const observedAt = completedAt || new Date()
    const tiers = [{ staffId: null }]
    if (staffId) tiers.push({ staffId })
    for (const tier of tiers) {
      const rows = await db.$queryRawUnsafe(
        'SELECT "ewmaMeanMinutes","logMean","logStd","sampleCount","excludedCount","ringBuffer","slotStats" FROM "ServiceDurationStats" WHERE "agencyId" = ? AND "serviceId" = ? AND "staffId" IS ? LIMIT 1',
        agencyId, serviceId, tier.staffId,
      )
      const snapshot = rows && rows.length > 0 ? parseSnapshot(rows[0]) : core.EMPTY_DURATION_STATS
      const next = core.recordObservation(snapshot, durationMinutes, observedAt)
      const payload = {
        ewmaMeanMinutes: next.ewmaMeanMinutes,
        logMean: next.logMean,
        logStd: next.logStd,
        sampleCount: next.sampleCount,
        excludedCount: next.excludedCount,
        ringBuffer: JSON.stringify(next.ringBuffer),
        slotStats: JSON.stringify(next.slotStats),
        updatedAt: new Date().toISOString(),
      }
      const existing = await db.$queryRawUnsafe(
        'SELECT id FROM "ServiceDurationStats" WHERE "agencyId" = ? AND "serviceId" = ? AND "staffId" IS ? LIMIT 1',
        agencyId, serviceId, tier.staffId,
      )
      if (existing && existing.length > 0) {
        await db.$executeRawUnsafe(
          'UPDATE "ServiceDurationStats" SET "ewmaMeanMinutes"=?, "logMean"=?, "logStd"=?, "sampleCount"=?, "excludedCount"=?, "ringBuffer"=?, "slotStats"=?, "updatedAt"=? WHERE id = ?',
          payload.ewmaMeanMinutes, payload.logMean, payload.logStd, payload.sampleCount,
          payload.excludedCount, payload.ringBuffer, payload.slotStats, payload.updatedAt,
          existing[0].id,
        )
      } else {
        const id = 'sds_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8)
        await db.$executeRawUnsafe(
          'INSERT INTO "ServiceDurationStats" (id,"agencyId","serviceId","staffId","ewmaMeanMinutes","logMean","logStd","sampleCount","excludedCount","ringBuffer","slotStats","updatedAt") VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
          id, agencyId, serviceId, tier.staffId || null, payload.ewmaMeanMinutes, payload.logMean,
          payload.logStd, payload.sampleCount, payload.excludedCount, payload.ringBuffer,
          payload.slotStats, payload.updatedAt,
        )
      }
    }
  } catch (error) {
    console.warn('[ETA-LOCAL] recordLocalCompletion failed:', error && error.message ? error.message : error)
  }
}

// ─── Deterministic engine run ───────────────────────────────────────────────

/**
 * Compute the agency ETA offline. Returns:
 * {
 *   available: boolean,          // false → legacy fallback required
 *   predictionSource: 'local_offline',
 *   degraded: boolean,           // true when cold stats forced point estimates
 *   services: [{ serviceId, p10, p50, p90, estimatedWaitRange, sampleCount }],
 *   tickets: { <reservationId>: { estimatedWaitMin:{p10,p50,p90}, feasibility, spillover } },
 * }
 */
async function computeLocalEta(db, agencyId, options = {}) {
  const core = loadEtaCore()
  if (!core) return { available: false, services: [], tickets: {}, degraded: true }
  try {
    const graceDate = new Date(Date.now() - HEARTBEAT_GRACE_MS)
    const now = new Date()
    const nowMin = minuteOfDayAlgiers(now)

    const [agency, services, counters, queueSettings] = await Promise.all([
      db.agency.findUnique({ where: { id: agencyId }, select: { id: true, averageServiceTime: true } }),
      db.service.findMany({ where: { agencyId, isActive: true }, select: { id: true, durationMinutes: true, priority: true } }),
      db.counter.findMany({
        where: { isActive: true, branch: { agencyId, isActive: true } },
        select: { id: true, staffId: true, occupiedAt: true, controlHeartbeatAt: true, currentReservationId: true, updatedAt: true },
      }),
      db.queueSettings.findFirst({ where: { agencyId }, select: { isPaused: true } }),
    ])
    if (!agency) return { available: false, services: [], tickets: {}, degraded: true }

    // Phantoms out: heartbeat/occupation freshness only.
    const activeCounters = counters.filter(
      (c) => (c.controlHeartbeatAt && new Date(c.controlHeartbeatAt) >= graceDate) ||
             (c.staffId && c.occupiedAt && new Date(c.occupiedAt) >= graceDate) ||
             (c.staffId && new Date(c.updatedAt) >= graceDate),
    )
    const counterBindings = await db.counterService.findMany({
      where: { counterId: { in: activeCounters.map((c) => c.id) } },
      select: { counterId: true, serviceId: true },
    })
    const bindingByCounter = new Map()
    for (const b of counterBindings) {
      if (!bindingByCounter.has(b.counterId)) bindingByCounter.set(b.counterId, [])
      bindingByCounter.get(b.counterId).push(b.serviceId)
    }

    const [waitingRows, activeRows] = await Promise.all([
      db.reservation.findMany({
        where: { agencyId, status: 'WAITING' },
        select: { id: true, serviceId: true, queueNumber: true, priority: true, joinedAt: true, preferredTime: true, fixedTimeEnabled: true, reservedDate: true, skippedForNoShow: true },
        take: 600,
      }),
      db.reservation.findMany({
        where: { agencyId, status: { in: ['CALLED', 'SERVING'] }, calledAt: { not: null } },
        select: { id: true, serviceId: true, queueNumber: true, calledAt: true, counterId: true },
        take: 100,
      }),
    ])

    const isPaused = queueSettings ? queueSettings.isPaused : false
    const isCallableNowLocal = makeIsCallableNowLocal()

    const activeIds = new Set(activeRows.map((r) => r.id))
    const simCounters = activeCounters.map((c) => ({
      id: c.id,
      serviceIds: bindingByCounter.get(c.id) || [],
      status: c.currentReservationId && activeIds.has(c.currentReservationId) ? 'BUSY' : 'AVAILABLE',
      speedFactor: 1,
    }))

    // Per-service stats from the local mirror.
    const serviceStats = {}
    for (const svc of services) {
      try {
        const rows = await db.$queryRawUnsafe(
          'SELECT "ewmaMeanMinutes","logMean","logStd","sampleCount","excludedCount","ringBuffer","slotStats" FROM "ServiceDurationStats" WHERE "agencyId" = ? AND "serviceId" = ? AND "staffId" IS NULL LIMIT 1',
          agencyId, svc.id,
        )
        if (rows && rows.length > 0 && rows[0].sampleCount > 0) serviceStats[svc.id] = parseSnapshot(rows[0])
      } catch { /* table may not exist yet — cold */ }
    }

    const serviceDefaults = {}
    for (const svc of services) serviceDefaults[svc.id] = svc.durationMinutes

    const engine = core.assembleEngine(
      services,
      simCounters,
      {
        serviceStats,
        staffStats: {},
        businessDefaultMinutes: agency.averageServiceTime || 10,
        serviceDefaultMinutes: serviceDefaults,
      },
      now,
      { mode: 'deterministic' },
    )

    const today = todayLocalDateString(now)
    const simTickets = []
    for (const r of waitingRows) {
      if (r.skippedForNoShow) continue
      if (r.reservedDate && r.reservedDate > today) continue // future dates leave today's run
      const callable = isCallableNowLocal(r, now)
      let arriveAtMin
      if (!callable && r.preferredTime && r.fixedTimeEnabled) {
        const parts = String(r.preferredTime).split(':').map(Number)
        if (!Number.isNaN(parts[0]) && !Number.isNaN(parts[1])) arriveAtMin = parts[0] * 60 + parts[1]
      }
      simTickets.push({
        id: r.id,
        serviceId: r.serviceId,
        queueNumber: r.queueNumber,
        priorityBase: r.priority || 0,
        priorityCap: 3,
        agingRatePerMin: 0.01,
        waitedMinutes: (now.getTime() - new Date(r.joinedAt).getTime()) / 60000,
        arriveAtMin,
        attendanceProb: 1, // deterministic offline: everyone shows up
      })
    }

    const activeByCounter = new Map()
    for (const r of activeRows) {
      if (!r.counterId) continue
      activeByCounter.set(r.counterId, true)
      simTickets.push({
        id: r.id,
        serviceId: r.serviceId,
        queueNumber: r.queueNumber,
        priorityBase: 10,
        priorityCap: 10,
        agingRatePerMin: 0,
        waitedMinutes: 0,
        attendanceProb: 1,
        activeElapsedMin: Math.max(0, (now.getTime() - new Date(r.calledAt).getTime()) / 60000),
      })
    }
    for (const counter of simCounters) {
      if (activeByCounter.has(counter.id)) counter.busyUntilMin = nowMin
    }

    const servicesToPredict = options.serviceId
      ? services.filter((s) => s.id === options.serviceId)
      : services

    const simInput = {
      nowMin,
      tickets: simTickets,
      counters: simCounters,
      closingAtMin: null,
      startCutoffMin: null,
      config: { mode: 'deterministic', ...(isPaused ? {} : {}) },
    }

    const result = engine.run(simInput)

    const outServices = []
    for (const svc of servicesToPredict) {
      const joiner = engine.predictJoiner(simInput, svc.id)
      if (!joiner) continue
      const wait = joiner.estimatedWaitMin
      if (wait.p50 < 0) continue
      const sampleCount = serviceStats[svc.id] ? serviceStats[svc.id].sampleCount : 0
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

    return {
      available: true,
      predictionSource: 'local_offline',
      degraded: Object.keys(serviceStats).length === 0,
      stateVersion: 0,
      generatedAt: now.toISOString(),
      services: outServices,
      tickets: result.tickets,
    }
  } catch (error) {
    console.warn('[ETA-LOCAL] computeLocalEta failed:', error && error.message ? error.message : error)
    return { available: false, services: [], tickets: {}, degraded: true }
  }
}

/** Legacy closed-form fallback (mirrors the old device-board helper). */
function legacyEstimateMinutes(waiting, avgServiceTimeMinutes, activeCounters) {
  if (!waiting || waiting <= 0) return 0
  const avg = avgServiceTimeMinutes && avgServiceTimeMinutes > 0 ? avgServiceTimeMinutes : 5
  const counters = activeCounters && activeCounters > 0 ? activeCounters : 1
  return Math.ceil((waiting * avg) / counters)
}

/**
 * Task-24 parity helper — the callable-now predicate pinned to
 * Africa/Algiers (the old copy used the SERVER's local timezone, so a UTC
 * host disagreed with the cloud's day bucketing around midnight).
 */
function makeIsCallableNowLocal() {
  return function isCallableNowLocal(r, now = new Date()) {
    if (!r) return false
    let todayStr
    let nowMinutes
    try {
      const datePart = new Intl.DateTimeFormat('en-CA', {
        timeZone: ALGIERS_TZ, year: 'numeric', month: '2-digit', day: '2-digit',
      }).format(now)
      const timePart = new Intl.DateTimeFormat('en-GB', {
        timeZone: ALGIERS_TZ, hour: '2-digit', minute: '2-digit', hour12: false,
      }).format(now)
      const [h, m] = timePart.split(':').map(Number)
      todayStr = datePart
      nowMinutes = (h % 24) * 60 + m
    } catch {
      const pad = (n) => String(n).padStart(2, '0')
      todayStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
      nowMinutes = now.getHours() * 60 + now.getMinutes()
    }
    if (r.reservedDate && String(r.reservedDate).slice(0, 10) > todayStr) return false
    if (r.preferredTime && r.fixedTimeEnabled) {
      const parts = String(r.preferredTime).split(':').map(Number)
      if (!Number.isNaN(parts[0]) && !Number.isNaN(parts[1])) {
        if (parts[0] * 60 + parts[1] > nowMinutes) return false
      }
    }
    return true
  }
}

module.exports = {
  recordLocalCompletion,
  computeLocalEta,
  legacyEstimateMinutes,
  makeIsCallableNowLocal,
  todayLocalDateString,
  minuteOfDayAlgiers,
}
