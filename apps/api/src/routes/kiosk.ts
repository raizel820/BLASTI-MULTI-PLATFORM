import { todayLocalDateString } from '../lib/queue-waiting'
import { Hono } from 'hono'
import { db } from '@blasti/db'
import { validateBody, kioskJoinSchema } from '../lib/validations'
import { emitQueueEvent, emitKioskEvent } from '../lib/realtime-emit'
import { enforceRateLimit, KIOSK_RATE_LIMIT, KIOSK_READ_RATE_LIMIT, isRateLimitError, rateLimitErrorResponse, recordSuccessfulRequest, recordFailedRequest } from '../lib/rate-limit'
import { calculateETA, getEffectiveServiceTime, filterGhostTickets } from '../lib/eta-calculator'
// 0.6.134 — kiosk walk-in joins take their initial estimate from the v2 engine
// (same brain as the pushed 'eta:update' stream); display refreshes stay legacy.
import { etaForJoin } from '../lib/eta-engine'
import { checkClosingTimeGate, evaluateAndUpdateClosingAutoStop } from '../lib/closing-time-gate'
import { recordSyncChange } from '../lib/sync-helpers'
// Task 2-a — kiosk joins create reservations → invalidate cached public GETs
// that expose reservation-derived numbers (/api/stats, /api/agencies).
import { invalidateResponseCacheTag } from '../lib/response-cache'
// Task 4-a — authoritative queue mutations land in the unified queue event
// stream (appendQueueEvent never throws; additive logging only).
import { appendQueueEvent } from '../lib/queue-event-log'
// 0.6.108 — the import token MUST use the cloud-verifiable HMAC format
// (base64url payload + hex sig, NEXTAUTH_SECRET) — the same format minted by
// /api/agency-devices/public/join-queue and verified by /import-walk-in and
// the desktop local API. The old raw randomBytes(24).hex token could NEVER
// be verified by any import endpoint, so those ticket QRs were dead weight.
import { generateImportToken } from '../lib/qr-token-service'
// 0.6.142 — subscription BENEFITS ENGINE gates on the kiosk dispensing path.
import { assertOperational, checkPlanBenefit, planLimitResponse, resolveAgencyPlan } from '../lib/plan-benefits'

const app = new Hono()

// POST /kiosk/join — Kiosk join queue (requires valid paired device token)
app.post('/join', async (c) => {
  let clientIp: string | undefined
  // Task 4-a — captured early so the catch-block failure event can carry the
  // agency scope even when the error fires after validation.
  let kioskJoinAgencyId: string | null = null
  try {
    clientIp = enforceRateLimit(c, KIOSK_RATE_LIMIT)

    // 0.8.00 SECURITY: /kiosk/join previously bypassed ALL device pairing/auth
    // checks enforced on /api/agency-devices/public/join-queue. Require a
    // valid non-disabled paired device token bound to the target agency.
    const rawToken =
      c.req.header('X-Device-Token') ||
      (c.req.header('Authorization') || '').replace(/^Bearer\s+/i, '').trim()
    if (!rawToken) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Device authentication required' }, 401)
    }
    const authDevice = await db.agencyDevice.findUnique({
      where: { deviceToken: rawToken },
      select: { id: true, agencyId: true, status: true },
    })
    if (!authDevice || !authDevice.agencyId || authDevice.status === 'DISABLED') {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Invalid or revoked device token' }, 401)
    }

    const body = await c.req.json()
    const validation = validateBody(kioskJoinSchema, body)
    if (validation.error) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId, serviceId, customerName } = validation.data
    if (authDevice.agencyId !== agencyId) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Device does not belong to this agency' }, 403)
    }
    kioskJoinAgencyId = agencyId

    const agency = await db.agency.findUnique({
      where: { id: agencyId, isActive: true },
      include: { queueSettings: { take: 1, orderBy: { updatedAt: 'desc' } } },
    })

    if (!agency) return c.json({ success: false, error: 'Agency not found' }, 404)
    if (!agency.isQueueOpen) return c.json({ success: false, error: 'Queue is currently closed' }, 400)
    if (agency.queueSettings.length > 0 && agency.queueSettings[0].isPaused) return c.json({ success: false, error: 'Queue is currently paused' }, 400)

    // 0.6.142 benefits engine — a kiosk session is operational: dormant
    // agencies cannot dispense. Kiosk tickets are walk-ins → the plan's
    // walk-in switch + the whole-agency monthly ticket cap apply.
    // 0.6.163 — FREE-TIER TICKETING ALLOWANCE: kiosk dispensing is ticket
    // creation → the dormant gate admits a never-paid FREE agency (the
    // walk-in + monthly-cap checks below still apply). Paid tiers stay
    // dormant-gated as before.
    const kioskPlanRes = await resolveAgencyPlan(agencyId)
    const kioskOp = assertOperational(agency, kioskPlanRes?.plan ?? null)
    if (!kioskOp.ok) {
      return planLimitResponse(kioskOp)
    }
    const kioskWalkIn = await checkPlanBenefit(agencyId, 'walkInReservation')
    if (!kioskWalkIn.ok) {
      return planLimitResponse(kioskWalkIn)
    }
    const kioskTickets = await checkPlanBenefit(agencyId, 'monthlyTickets')
    if (!kioskTickets.ok) {
      return planLimitResponse(kioskTickets)
    }

    const service = await db.service.findUnique({ where: { id: serviceId, agencyId } })
    if (!service || !service.isActive) return c.json({ success: false, error: 'Service not found or inactive' }, 404)

    // 0.8.10 feature: closing-time auto-stop gate (default +20 min grace)
    const closingGate = await checkClosingTimeGate(agencyId, serviceId)
    if (!closingGate.allowed) {
      void evaluateAndUpdateClosingAutoStop(agencyId).catch(() => {})
      return c.json({
        success: false,
        error: closingGate.message || 'Queue closing soon — reservations stopped',
        code: closingGate.code,
        projectedCompleteAt: closingGate.projectedCompleteAt,
        closingTime: closingGate.closingTime,
        graceMinutes: closingGate.graceMinutes,
      }, 400)
    }

    const activeCount = await db.reservation.count({ where: { agencyId, status: { in: ['WAITING', 'CALLED'] } } })
    if (activeCount >= agency.maxActiveReservations) return c.json({ success: false, error: 'Queue is full' }, 400)

    // 0.6.134 — the waiting count now lives inside etaForJoin (peopleAhead);
    // the join path no longer needs its own query.

    // ── Unified ETA (0.6.134) — the v2 engine (same brain as the mobile app
    // AND the pushed 'eta:update' stream) drives the kiosk join estimate.
    // etaForJoin degrades internally to the legacy closed-form and never
    // throws, so a cold/failed engine cannot break a kiosk dispensing.
    const joinEta = await etaForJoin(agencyId, serviceId)
    // Use the max of the range as the single persisted estimate (matches mobile display)
    const estimatedWait = Math.max(1, joinEta.estimatedMaxMinutes)

    const reservation = await db.$transaction(async (tx) => {
      const cnt = await tx.reservation.count({ where: { agencyId, status: { in: ['WAITING', 'CALLED'] } } })
      if (cnt >= agency.maxActiveReservations) throw new Error('FULL')

      const lastReservation = await tx.reservation.findFirst({ where: { serviceId }, orderBy: { queueNumber: 'desc' } })
      const nextNumber = (lastReservation?.queueNumber || 0) + 1
      const displayNumber = `${service.prefix}-${String(nextNumber).padStart(3, '0')}`

      const res = await tx.reservation.create({
        data: { agencyId, serviceId, queueNumber: nextNumber, displayNumber, status: 'WAITING', estimatedWait, isWalkIn: true, walkInCustomerName: customerName?.trim() || 'Anonymous', userId: null, reservedDate: todayLocalDateString() },
      })
      // Spec Part O: tx ops are invisible to the auto-tracking extension.
      await recordSyncChange({ tx, agencyId, model: 'Reservation', recordId: res.id, operation: 'create' })

      if (agency.queueSettings.length > 0) {
        await tx.queueSettings.update({ where: { id: agency.queueSettings[0].id }, data: { lastIssuedNumber: nextNumber } })
        await recordSyncChange({ tx, agencyId, model: 'QueueSettings', recordId: agency.queueSettings[0].id, operation: 'update' })
      }

      const importToken = generateImportToken(res.id, agencyId, customerName?.trim() || 'Anonymous')
      await tx.reservation.update({
        where: { id: res.id },
        data: { importToken },
      })
      await recordSyncChange({ tx, agencyId, model: 'Reservation', recordId: res.id, operation: 'update' })

      return res
    })

    const position = await db.reservation.count({
      where: { agencyId, serviceId, status: 'WAITING', joinedAt: { lte: reservation.joinedAt } },
    })

    emitQueueEvent('queue:walk-in', agencyId, { reservationId: reservation.id, displayNumber: reservation.displayNumber, customerName: customerName || 'Anonymous', serviceId, estimatedWait })
    emitKioskEvent(agencyId, { action: 'kiosk-join', displayNumber: reservation.displayNumber })

    // Task 4-a — kiosk dispensing → queue event stream. deviceId comes from
    // the x-blasti-device header when the kiosk webview sends it (this route
    // is public/unauthenticated — there is no kiosk auth context).
    appendQueueEvent({
      event: 'ticket_created_kiosk',
      message: `Kiosk ticket ${reservation.displayNumber} created for ${service.name}`,
      level: 'info',
      origin: 'server',
      platform: 'server',
      agencyId,
      serviceId,
      serviceName: service.name,
      ticketId: reservation.id,
      ticketNumber: reservation.displayNumber,
      source: 'kiosk',
      status: 'WAITING',
      deviceId: c.req.header('x-blasti-device') || null,
      data: { position, estimatedWait },
    })

    // Task 2-a — kiosk join is a reservation create.
    invalidateResponseCacheTag('stats', 'agencies')

    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({ success: true, reservation: { id: reservation.id, ticketNumber: reservation.displayNumber, position, estimatedWaitMinutes: estimatedWait, importToken: reservation.importToken } }, 201)
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      return c.json(rateLimitErrorResponse(error).data, 429)
    }
    if (clientIp) recordFailedRequest(clientIp)
    if (error instanceof Error && error.message === 'FULL') {
      return c.json({ success: false, error: 'Queue is full' }, 400)
    }
    // Task 4-a — unexpected kiosk join failure (DB error, 5xx) → queue stream.
    appendQueueEvent({
      event: 'ticket_created_kiosk',
      message: `Kiosk join failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
      level: 'error',
      origin: 'server',
      platform: 'server',
      agencyId: kioskJoinAgencyId,
      data: { route: 'POST /kiosk/join' },
    })
    const message = 'Internal server error'
    return c.json({ success: false, error: message }, 500)
  }
})

// GET /kiosk/status — Get kiosk status for an agency
app.get('/status', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, KIOSK_READ_RATE_LIMIT)

    const agencyId = c.req.query('agencyId')
    if (!agencyId) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Agency ID is required' }, 400)
    }

    const agency = await db.agency.findUnique({
      where: { id: agencyId, isActive: true },
      include: {
        services: { where: { isActive: true }, select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true } },
        queueSettings: { select: { isPaused: true, currentServingNumber: true }, take: 1, orderBy: { updatedAt: 'desc' } },
      },
    })

    if (!agency) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Agency not found' }, 404)
    }

    const isPaused = agency.queueSettings.length > 0 ? agency.queueSettings[0].isPaused : false

    // ── Unified ETA: historical data + phantom counter protection ──
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    const recentCompletedForAgency = await db.reservation.findMany({
      where: {
        agencyId,
        status: 'COMPLETED',
        calledAt: { not: null },
        completedAt: { gte: sevenDaysAgo },
      },
      select: { calledAt: true, completedAt: true, joinedAt: true, serviceId: true },
      take: 200,
    })
    const effective = getEffectiveServiceTime(recentCompletedForAgency, agency.averageServiceTime)

    const fortyFiveMinsAgo = new Date(Date.now() - 45 * 60 * 1000)
    const totalActiveCounters = await db.counter.count({
      where: {
        isActive: true,
        staffId: { not: null },
        branch: { agencyId, isActive: true },
        updatedAt: { gte: fortyFiveMinsAgo },
      },
    })

    const servingReservations = await db.reservation.findMany({
      where: { agencyId, status: { in: ['CALLED', 'SERVING'] } },
      select: { id: true, displayNumber: true, status: true, serviceId: true, calledAt: true, service: { select: { id: true, name: true, prefix: true } }, counter: { select: { id: true, name: true, number: true } } },
      orderBy: { calledAt: 'desc' },
    })

    // 0.6.127 perf — ONE GROUP BY instead of one COUNT per service. Kiosk
    // status is polled regularly by wall devices; the old loop issued a
    // separate reservation.count per active service on every poll.
    const waitingByService = new Map<string, number>(
      (
        await db.reservation.groupBy({
          by: ['serviceId'],
          where: { agencyId, status: 'WAITING' },
          _count: { _all: true },
        })
      ).map((g) => [g.serviceId, g._count._all])
    )

    const serviceStats = await Promise.all(
      agency.services.map(async (service) => {
        const waiting = waitingByService.get(service.id) ?? 0
        // Unified ETA per service
        const svcCompleted = recentCompletedForAgency.filter(r => r.serviceId === service.id)
        const svcEffective = getEffectiveServiceTime(svcCompleted, agency.averageServiceTime)
        const svcEta = calculateETA({
          peopleAhead: waiting,
          avgServiceTimeMinutes: svcEffective.avgMinutes,
          activeCounters: totalActiveCounters || 1,
          historicalVarianceFactor: svcEffective.varianceFactor,
          isPaused,
          historicalSampleSize: svcEffective.sampleSize,
        })
        return { serviceId: service.id, serviceName: service.name, serviceNameAr: service.nameAr, serviceNameFr: service.nameFr, prefix: service.prefix, waiting, estimatedWait: svcEta.estimatedMaxMinutes }
      })
    )

    const recentCalls = await db.reservation.findMany({
      where: { agencyId, status: { in: ['CALLED', 'SERVING', 'COMPLETED'] }, calledAt: { not: null } },
      select: { id: true, displayNumber: true, status: true, calledAt: true, service: { select: { prefix: true, name: true } } },
      orderBy: { calledAt: 'desc' },
      take: 5,
    })

    const totalWaiting = serviceStats.reduce((sum, s) => sum + s.waiting, 0)

    // Count total served today (COMPLETED reservations with completedAt today)
    const startOfDay = new Date()
    startOfDay.setHours(0, 0, 0, 0)
    const totalServedToday = await db.reservation.count({
      where: {
        agencyId,
        status: 'COMPLETED',
        completedAt: { gte: startOfDay },
      },
    })
    // Overall ETA from advanced engine
    const overallEta = calculateETA({
      peopleAhead: totalWaiting,
      avgServiceTimeMinutes: effective.avgMinutes,
      activeCounters: totalActiveCounters || 1,
      historicalVarianceFactor: effective.varianceFactor,
      isPaused,
      historicalSampleSize: effective.sampleSize,
    })
    const totalEstimatedWait = overallEta.estimatedMaxMinutes

    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({
      success: true,
      agency: { id: agency.id, name: agency.name, nameAr: agency.nameAr, nameFr: agency.nameFr, isQueueOpen: agency.isQueueOpen, isPaused },
      currentlyServing: servingReservations.map((r) => ({ id: r.id, ticketNumber: r.displayNumber, serviceId: r.serviceId, serviceName: r.service.name, status: r.status, calledAt: r.calledAt, counterName: r.counter?.name ?? null })),
      serviceStats,
      totalWaiting,
      totalServedToday,
      totalEstimatedWait,
      activeCounters: totalActiveCounters,
      recentCalls: recentCalls.map((r) => ({ id: r.id, ticketNumber: r.displayNumber, status: r.status, calledAt: r.calledAt })),
    })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      return c.json(rateLimitErrorResponse(error).data, 429)
    }
    if (clientIp) recordFailedRequest(clientIp)
    const message = 'Internal server error'
    return c.json({ success: false, error: message }, 500)
  }
})

// GET /kiosk/agency — Get kiosk agency info by code
app.get('/agency', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, KIOSK_READ_RATE_LIMIT)

    const code = c.req.query('code')
    if (!code) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Agency code is required' }, 400)
    }

    const agency = await db.agency.findUnique({
      where: { customCode: code, isActive: true },
      include: {
        services: { where: { isActive: true }, select: { id: true, name: true, nameFr: true, nameAr: true, prefix: true, durationMinutes: true } },
        queueSettings: { select: { id: true, currentServingNumber: true, lastIssuedNumber: true, isPaused: true }, take: 1, orderBy: { updatedAt: 'desc' } },
      },
    })

    if (!agency) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Agency not found' }, 404)
    }

    const waiting = await db.reservation.count({ where: { agencyId: agency.id, status: 'WAITING' } })

    const currentServing = await db.reservation.findFirst({
      where: { agencyId: agency.id, status: { in: ['CALLED', 'SERVING'] } },
      select: { displayNumber: true, service: { select: { prefix: true } } },
      orderBy: { calledAt: 'desc' },
    })

    // Unified ETA from advanced engine
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    const recentCompleted = await db.reservation.findMany({
      where: {
        agencyId: agency.id,
        status: 'COMPLETED',
        calledAt: { not: null },
        completedAt: { gte: sevenDaysAgo },
      },
      select: { calledAt: true, completedAt: true, joinedAt: true },
      take: 200,
    })
    const effective = getEffectiveServiceTime(recentCompleted, agency.averageServiceTime)
    const fortyFiveMinsAgo = new Date(Date.now() - 45 * 60 * 1000)
    const activeCounters = await db.counter.count({
      where: {
        isActive: true,
        staffId: { not: null },
        branch: { agencyId: agency.id, isActive: true },
        updatedAt: { gte: fortyFiveMinsAgo },
      },
    })
    const isPausedAgency = agency.queueSettings.length > 0 ? agency.queueSettings[0].isPaused : false
    const eta = calculateETA({
      peopleAhead: waiting,
      avgServiceTimeMinutes: effective.avgMinutes,
      activeCounters: activeCounters || 1,
      historicalVarianceFactor: effective.varianceFactor,
      isPaused: isPausedAgency,
      historicalSampleSize: effective.sampleSize,
    })
    const estimatedWait = eta.estimatedMaxMinutes
    // P2-10 — per-service avgTime honors the owner-set duration first.
    const services = agency.services.map((s) => ({ ...s, avgTime: s.durationMinutes ?? agency.averageServiceTime }))

    if (clientIp) recordSuccessfulRequest(clientIp)
    return c.json({
      success: true,
      agency: {
        id: agency.id, name: agency.name, nameAr: agency.nameAr, nameFr: agency.nameFr, category: agency.category, logoUrl: agency.logoUrl,
        workingHoursStart: agency.workingHoursStart, workingHoursEnd: agency.workingHoursEnd, isQueueOpen: agency.isQueueOpen,
        isPaused: agency.queueSettings.length > 0 ? agency.queueSettings[0].isPaused : false,
      },
      services,
      queueStats: { waiting, currentServing: currentServing?.displayNumber || null, estimatedWait },
    })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      return c.json(rateLimitErrorResponse(error).data, 429)
    }
    if (clientIp) recordFailedRequest(clientIp)
    const message = 'Internal server error'
    return c.json({ success: false, error: message }, 500)
  }
})

export const kioskRoutes = app
