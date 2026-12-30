import { todayLocalDateString } from '../lib/queue-waiting'
import { Hono } from 'hono'
import { db } from '@blasti/db'
import { requireAuth, requireResourceOwnership, requireAgencyAccess, authErrorResponse } from '../lib/auth'
import { validateBody, createReservationSchema, updateReservationStatusSchema, rateReservationSchema } from '../lib/validations'
import { emitQueueEvent, emitReservationEvent, emitNotificationEvent, emitKioskEvent, emitAgencyEvent } from '../lib/realtime-emit'
import type { QueueEventType } from '../lib/realtime-emit'
import { calculateETA, getEffectiveServiceTime, filterImmediateServiceWindow } from '../lib/eta-calculator'
import { recordServiceCompletion } from '../lib/duration-stats'
// 0.6.134 — walk-in joins take their initial estimate from the v2 engine
// (the same brain that pushes 'eta:update'); scheduled joins stay legacy.
import { etaForJoin } from '../lib/eta-engine'
import { checkClosingTimeGate, evaluateAndUpdateClosingAutoStop } from '../lib/closing-time-gate'
import type { ETAResult } from '../lib/eta-calculator'
import { z } from 'zod'
import { recordSyncChange, recordSyncChangeNow } from '../lib/sync-helpers'
import { noteSyncChange } from '../lib/sync-notify'
import { tri } from '../lib/notification-copy'
// Task 2-a — reservation-state mutations invalidate the cached public GETs
// that expose reservation-derived numbers (/api/stats, /api/agencies
// waitingCount). Mutations themselves are never cached (GET-only layers).
import { invalidateResponseCacheTag } from '../lib/response-cache'
// r21-7 — the unified queue authority gate (counter CONTROL) closes the
// PUT /:id/status hole for staff-targeted transitions (CALLED/COMPLETED/SERVING).
import { enforceQueueStaffAuthority, queueGateErrorBody } from './agency'
// 0.6.142 — subscription BENEFITS ENGINE gates on the ticket-creation path.
import { assertOperational, checkPlanBenefit, planLimitResponse, resolveAgencyPlan } from '../lib/plan-benefits'
// Task 4-a — authoritative queue mutations land in the unified queue event
// stream (appendQueueEvent never throws; additive logging only).
import { appendQueueEvent } from '../lib/queue-event-log'
import {
  queueCancelledSelfCopy,
  queueCalledCopy,
  queueCompletedCopy,
  queueCancelledAgencyCopy,
  queueNoShowCopy,
  queueServingCopy,
  queueTimeToggleCopy,
  queueJoinedCopy,
  reclaimSuccessCopy,
  queuePostponedCopy,
  missedTurnRealtimeCopy,
} from '../lib/notification-copy'

const app = new Hono()

// Phase 3c: 30-minute window for filtering ghost tickets (future fixed-time appointments)
const THIRTY_MINUTES = 30 * 60 * 1000

// Helper: validation error response
function validationError(validation: { error: { error: string; details: Array<{ field: string; message: string }> } | null }) {
  if (validation.error) {
    return { success: false as const, error: validation.error.error, details: validation.error.details }
  }
  return null
}

// POST /reservations — Create reservation (customer joins queue)
app.post('/', async (c) => {
  try {
    const user = await requireAuth(c)
    const userId = user.id

    const body = await c.req.json()
    const validation = validateBody(createReservationSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId, serviceId, preferredTime, reservedDate, fixedTimeEnabled } = validation.data

    // P0-4: join-now (no reservedDate) is stamped with TODAY — a walk-in is
    // date-scoped anyway, and the (serviceId, reservedDate, queueNumber)
    // unique backstop only binds non-null dates (PG NULLS DISTINCT).
    let targetDate: string | null = todayLocalDateString()
    if (reservedDate) {
      const parsed = new Date(reservedDate)
      if (isNaN(parsed.getTime())) {
        return c.json({ success: false, error: 'Invalid date format' }, 400)
      }
      targetDate = parsed.toISOString().split('T')[0]
      // 0.8.10 fix: compare against Africa/Algiers local date (not server UTC)
      const today = todayLocalDateString()
      if (targetDate < today) {
        return c.json({ success: false, error: 'Cannot reserve for a past date' }, 400)
      }
    }

    if (user.role !== 'CUSTOMER') {
      return c.json({ success: false, error: 'Only customers can join queues' }, 403)
    }

    const agency = await db.agency.findUnique({
      where: { id: agencyId },
      include: { queueSettings: { take: 1, orderBy: { updatedAt: 'desc' } } },
    })
    if (!agency) {
      return c.json({ success: false, error: 'Agency not found' }, 404)
    }

    // 0.6.142 benefits engine — dormant gate (also catches ACTIVE past its
    // expiry) + the plan's online-reservation switch + monthly ticket cap.
    // 0.6.163 — FREE-TIER TICKETING ALLOWANCE: the raw `status !== 'ACTIVE'`
    // 403 that used to sit here blocked a never-paid FREE agency from issuing
    // even ONE ticket. The plan contract is "FREE = tickets up to the monthly
    // cap, everything else disabled until a paid plan": the dormant gate now
    // runs WITH the resolved plan row, so a FREE-tier agency is admitted into
    // ticket creation and the checks below (onlineReservation +
    // monthlyTickets) still enforce the free limits. Paid tiers stay fully
    // dormant when inactive/expired — no allowance.
    const onlinePlanRes = await resolveAgencyPlan(agencyId)
    const onlineOp = assertOperational(agency, onlinePlanRes?.plan ?? null)
    if (!onlineOp.ok) {
      return planLimitResponse(onlineOp)
    }
    const onlineAllowed = await checkPlanBenefit(agencyId, 'onlineReservation')
    if (!onlineAllowed.ok) {
      return planLimitResponse(onlineAllowed)
    }
    const onlineTickets = await checkPlanBenefit(agencyId, 'monthlyTickets')
    if (!onlineTickets.ok) {
      return planLimitResponse(onlineTickets)
    }

    if (!agency.isQueueOpen) {
      return c.json({ success: false, error: 'Queue is currently closed' }, 400)
    }

    if (agency.queueSettings.length > 0 && agency.queueSettings[0].isPaused) {
      return c.json({ success: false, error: 'Queue is currently paused' }, 400)
    }

    let resolvedServiceId = serviceId
    if (!resolvedServiceId) {
      // r23 — the service must be EXPLICIT whenever there is a choice. The
      // old silent "first service wins" fallback joined the customer into an
      // arbitrary queue when the agency served several services. One active
      // service still auto-resolves, and a service-less agency still gets its
      // "General" default; more than one → the client must send serviceId.
      const activeServices = await db.service.findMany({
        where: { agencyId, isActive: true },
        select: { id: true },
        orderBy: { createdAt: 'asc' },
      })
      if (activeServices.length === 1) {
        resolvedServiceId = activeServices[0].id
      } else if (activeServices.length === 0) {
        const defaultService = await db.service.create({
          data: { agencyId, name: 'General', nameAr: 'عام', nameFr: 'Général', prefix: 'A' },
        })
        resolvedServiceId = defaultService.id
      } else {
        return c.json({
          success: false,
          error: 'SERVICE_SELECTION_REQUIRED',
          message: 'This agency serves multiple services — a service must be selected before joining the queue.',
        }, 400)
      }
    }

    const service = await db.service.findUnique({ where: { id: resolvedServiceId } })
    if (!service || !service.isActive) {
      return c.json({ success: false, error: 'Service not found or inactive' }, 404)
    }

    const duplicateWhere: Record<string, unknown> = {
      userId,
      agencyId,
      serviceId: resolvedServiceId,
      status: { in: ['WAITING', 'CALLED'] },
    }
    if (targetDate) {
      duplicateWhere.reservedDate = targetDate
    } else {
      duplicateWhere.reservedDate = null
    }
    const activeReservation = await db.reservation.findFirst({ where: duplicateWhere })
    if (activeReservation) {
      return c.json({ success: false, error: 'You already have an active reservation for this service' }, 409)
    }

    const countWhere: Record<string, unknown> = {
      agencyId,
      status: { in: ['WAITING', 'CALLED'] },
    }
    if (targetDate) { countWhere.reservedDate = targetDate } else { countWhere.reservedDate = null }
    const activeCount = await db.reservation.count({ where: countWhere })
    if (activeCount >= agency.maxActiveReservations) {
      return c.json({ success: false, error: 'Queue is full. Please try again later' }, 400)
    }

    const lastWhere: Record<string, unknown> = { serviceId: resolvedServiceId }
    if (targetDate) { lastWhere.reservedDate = targetDate } else { lastWhere.reservedDate = null }
    const waitWhere: Record<string, unknown> = { agencyId, status: 'WAITING' }
    if (targetDate) { waitWhere.reservedDate = targetDate } else { waitWhere.reservedDate = null }
    const waitingCount = await db.reservation.count({ where: waitWhere })

    // ── ETA (0.6.134) — ONE ENGINE EVERYWHERE ────────────────────────────────
    // Walk-in (join-now) tickets get their initial estimate from the SAME v2
    // engine that pushes 'eta:update' to displays/mobiles/kiosks, so the
    // number on the ticket and the number on every screen share one brain.
    // etaForJoin degrades to the legacy closed-form internally (never throws)
    // — a cold engine can never break a join.
    // Scheduled (fixed-time / future-date) joins keep the date-bucketed
    // legacy estimate: the simulation models TODAY's live queue, which is the
    // wrong domain for a ticket booked into another day/slot bucket.
    // 0.8.10 fix: only future-date or fixed-time bookings are scheduledJoin!
    // Previously `!!targetDate` was ALWAYS true (targetDate defaults to today),
    // turning the entire etaForJoin() v2 engine into dead code for online joins.
    const todayLocal = todayLocalDateString()
    const scheduledJoin = Boolean(targetDate && targetDate > todayLocal) || Boolean(preferredTime)

    // 0.8.10 feature: closing-time auto-stop gate (default +20 min grace)
    const closingGate = await checkClosingTimeGate(agencyId, resolvedServiceId, { reservedDate: targetDate })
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
    let estimatedWait: number
    if (scheduledJoin) {
      const sevenDaysAgoForCreate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
      const recentCompletedForCreate = await db.reservation.findMany({
        where: {
          agencyId,
          status: 'COMPLETED',
          calledAt: { not: null },
          completedAt: { gte: sevenDaysAgoForCreate },
        },
        select: { calledAt: true, completedAt: true, joinedAt: true },
        take: 200,
      })
      const effectiveForCreate = getEffectiveServiceTime(recentCompletedForCreate, agency.averageServiceTime)
      // P2-10 — owner-set per-service duration is the authoritative estimate:
      // it overrides the 7-day history (thin/noisy for young services).
      if (service.durationMinutes != null && service.durationMinutes > 0) {
        effectiveForCreate.avgMinutes = service.durationMinutes
      }
      const fortyFiveForCreate = new Date(Date.now() - 45 * 60 * 1000)
      // r21-7 — "active counter" = CONTROL heartbeat within 45min OR the legacy
      // staffId occupation mirror within 45min (pre-r21-7 data keeps working).
      const activeCountersForCreate = await db.counter.count({
        where: {
          isActive: true,
          branch: { agencyId, isActive: true },
          OR: [
            { controlHeartbeatAt: { gte: fortyFiveForCreate } },
            { staffId: { not: null }, updatedAt: { gte: fortyFiveForCreate } },
          ],
        },
      })
      // Task 24: queueSettings is a LIST relation — use the first row (the code
      // above already guards with queueSettings[0].isPaused); the old
      // `agency.queueSettings?.isPaused` read a property off an array → always
      // undefined → the join ETA never accounted for a paused queue.
      const qsForCreate = agency.queueSettings?.[0]
      const isPausedForCreate = qsForCreate?.isPaused ?? false
      const etaForCreate = calculateETA({
        peopleAhead: waitingCount,
        avgServiceTimeMinutes: effectiveForCreate.avgMinutes,
        activeCounters: activeCountersForCreate || 1,
        historicalVarianceFactor: effectiveForCreate.varianceFactor,
        isPaused: isPausedForCreate,
        historicalSampleSize: effectiveForCreate.sampleSize,
      })
      estimatedWait = etaForCreate.estimatedMaxMinutes
    } else {
      // Walk-in join — v2 engine (probabilistic online authority; deterministic
      // ladder when stats are cold; legacy fallback on any internal failure).
      const joinEta = await etaForJoin(agencyId, resolvedServiceId)
      estimatedWait = Math.max(1, joinEta.estimatedMaxMinutes)
    }

    const { reservation, syncNotifs } = await db.$transaction(async (tx) => {
      const syncNotifs: Array<{ model: string; seq: number }> = []
      const dupCheck = await tx.reservation.findFirst({ where: duplicateWhere })
      if (dupCheck) throw new Error('DUPLICATE')

      const cnt = await tx.reservation.count({ where: countWhere })
      if (cnt >= agency.maxActiveReservations) throw new Error('FULL')

      const lastReservation = await tx.reservation.findFirst({
        where: lastWhere,
        orderBy: { queueNumber: 'desc' },
      })
      const nextNumber = (lastReservation?.queueNumber || 0) + 1
      const displayNumber = `${service.prefix}-${String(nextNumber).padStart(3, '0')}`

      const res = await tx.reservation.create({
        data: {
          userId,
          agencyId,
          serviceId: resolvedServiceId,
          queueNumber: nextNumber,
          displayNumber,
          status: 'WAITING',
          estimatedWait,
          reservedDate: targetDate,
          preferredTime: preferredTime || null,
          fixedTimeEnabled: fixedTimeEnabled !== undefined ? fixedTimeEnabled : (preferredTime ? true : false),
        },
        include: {
          agency: { select: { id: true, name: true, nameFr: true, nameAr: true, customCode: true } },
          service: { select: { id: true, name: true, nameFr: true, nameAr: true, prefix: true } },
        },
      })

      // Spec Part O: transactional route mutations record their own SyncChange
      // INSIDE the tx (the extension cannot see tx ops) — the change feed must
      // not miss a customer joining the queue.
      syncNotifs.push({ model: 'Reservation', seq: await recordSyncChange({ tx, agencyId, model: 'Reservation', recordId: res.id, operation: 'create' }) })

      if (agency.queueSettings.length > 0) {
        await tx.queueSettings.update({
          where: { id: agency.queueSettings[0].id },
          data: { lastIssuedNumber: nextNumber },
        })
        syncNotifs.push({ model: 'QueueSettings', seq: await recordSyncChange({ tx, agencyId, model: 'QueueSettings', recordId: agency.queueSettings[0].id, operation: 'update' }) })
      }

      const dateLabel = targetDate ? ` (${targetDate})` : ''
      // 0.7.14 — trilingual copy (ar|fr|en) replaces the hardcoded English.
      const joinedCopy = queueJoinedCopy(agency.name, service.name, displayNumber, dateLabel, estimatedWait)
      const notif = await tx.notification.create({
        data: {
          userId,
          type: 'QUEUE_JOINED',
          title: joinedCopy.title,
          message: joinedCopy.message,
        },
      })
      syncNotifs.push({ model: 'Notification', seq: await recordSyncChange({ tx, agencyId, model: 'Notification', recordId: notif.id, operation: 'create' }) })

      await tx.auditLog.create({
        data: {
          userId,
          action: 'QUEUE_JOIN',
          entityType: 'RESERVATION',
          entityId: res.id,
          details: JSON.stringify({ agencyId, serviceId: resolvedServiceId, displayNumber, estimatedWait, reservedDate: targetDate }),
        },
      })

      return { reservation: res, syncNotifs }
    })

    // 0.8.10 — notify Desktop immediately post-commit (~150 ms flush instead of 6–10 s pull wait)
    for (const n of syncNotifs) noteSyncChange(agencyId, n.model, n.seq)

    // Task 2-a — a new ticket changes the numbers the cached public GETs show.
    invalidateResponseCacheTag('stats', 'agencies')

    emitQueueEvent('queue:joined', agencyId, { reservationId: reservation.id, displayNumber: reservation.displayNumber, userId, serviceId: resolvedServiceId, estimatedWait })
    emitKioskEvent(agencyId, { action: 'app-join', displayNumber: reservation.displayNumber, serviceId: resolvedServiceId })
    emitReservationEvent('reservation:created', agencyId, userId, { reservationId: reservation.id, displayNumber: reservation.displayNumber, serviceId: resolvedServiceId, estimatedWait })
    emitNotificationEvent('notification:new', userId, { type: 'QUEUE_JOINED', ...queueJoinedCopy(agency.name, service.name, reservation.displayNumber, '', estimatedWait) })

    // Task 4-a — customer online booking → queue event stream.
    appendQueueEvent({
      event: 'ticket_created_online',
      message: `Online ticket ${reservation.displayNumber} created for ${service.name}`,
      level: 'info',
      identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId,
      serviceId: resolvedServiceId,
      serviceName: service.name,
      ticketId: reservation.id,
      ticketNumber: reservation.displayNumber,
      source: 'online',
      status: 'WAITING',
      data: {
        ...(preferredTime ? { preferredTime } : {}),
        ...(reservation.fixedTimeEnabled ? { fixedTimeEnabled: true } : {}),
        ...(targetDate ? { reservedDate: targetDate } : {}),
      },
    })

    return c.json({ success: true, reservation }, 201)
  } catch (error: unknown) {
    if (error instanceof Error && error.message === 'DUPLICATE') {
      return c.json({ success: false, error: 'You already have an active reservation for this service' }, 409)
    }
    if (error instanceof Error && error.message === 'FULL') {
      return c.json({ success: false, error: 'Queue is full. Please try again later' }, 400)
    }
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'ticket_created_online',
        message: `Online ticket creation failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /reservations' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /reservations/active — Get user's active reservations (with ETA ranges)
app.get('/active', async (c) => {
  try {
    const user = await requireAuth(c)
    const userId = user.id

    const reservations = await db.reservation.findMany({
      where: { userId, status: { in: ['WAITING', 'CALLED'] } },
      include: {
        agency: {
          select: { id: true, name: true, nameFr: true, nameAr: true, customCode: true, category: true, address: true, logoUrl: true, averageServiceTime: true },
        },
        service: { select: { id: true, name: true, nameFr: true, nameAr: true, prefix: true } },
      },
      orderBy: { joinedAt: 'desc' },
      take: 50,
    })

    if (reservations.length === 0) {
      return c.json({ success: true, reservations: [] })
    }

    const agencyIds = [...new Set(reservations.map((r) => r.agencyId))]

    // Fetch queue settings for pause state
    const queueSettingsList = await db.queueSettings.findMany({
      where: { agencyId: { in: agencyIds } },
    })
    const pausedByAgency = new Map(queueSettingsList.map((qs) => [qs.agencyId, qs.isPaused]))

    // Fetch active counters per agency for ETA calculation
    // Phantom Counter Protection: only count counters with recent activity (≤45 min)
    const fortyFiveMinsAgo = new Date(Date.now() - 45 * 60 * 1000)
    const branches = await db.branch.findMany({
      where: { agencyId: { in: agencyIds }, isActive: true },
      include: { counters: { where: { isActive: true, staffId: { not: null }, updatedAt: { gte: fortyFiveMinsAgo } } } },
    })
    const activeCountersByAgency = new Map<string, number>()
    for (const branch of branches) {
      const current = activeCountersByAgency.get(branch.agencyId) || 0
      activeCountersByAgency.set(branch.agencyId, current + branch.counters.length)
    }

    // Fetch recent completed reservations for historical service time calculation
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    const recentCompleted = await db.reservation.findMany({
      where: {
        agencyId: { in: agencyIds },
        status: 'COMPLETED',
        calledAt: { not: null },
        completedAt: { gte: sevenDaysAgo },
      },
      select: { agencyId: true, calledAt: true, completedAt: true, joinedAt: true },
      take: 200,
    })
    const completedByAgency = new Map<string, Array<{ calledAt: Date | null; completedAt: Date | null; joinedAt: Date }>>()
    for (const rc of recentCompleted) {
      if (!completedByAgency.has(rc.agencyId)) completedByAgency.set(rc.agencyId, [])
      completedByAgency.get(rc.agencyId)!.push(rc)
    }

    const waitingReservations = await db.reservation.findMany({
      where: { agencyId: { in: agencyIds }, status: 'WAITING' },
      orderBy: { joinedAt: 'asc' },
      select: { id: true, agencyId: true, joinedAt: true, fixedTimeEnabled: true, preferredTime: true },
    })

    const currentServings = await db.reservation.findMany({
      // Task 24: 'SERVED' ghost status → 'SERVING' (the real in-progress status)
      where: { agencyId: { in: agencyIds }, status: { in: ['CALLED', 'SERVING'] }, calledAt: { not: null } },
      orderBy: { calledAt: 'desc' },
      distinct: ['agencyId'],
      select: { agencyId: true, displayNumber: true },
    })

    const servingByAgency = new Map(currentServings.map((s) => [s.agencyId, s.displayNumber]))
    const waitingByAgency = new Map<string, { id: string; agencyId: string; joinedAt: Date; fixedTimeEnabled: boolean; preferredTime: string | null }[]>()
    for (const wr of waitingReservations) {
      if (!waitingByAgency.has(wr.agencyId)) waitingByAgency.set(wr.agencyId, [])
      waitingByAgency.get(wr.agencyId)!.push(wr)
    }

    // Pre-compute effective service times per agency
    const effectiveServiceByAgency = new Map<string, { avgMinutes: number; sampleSize: number; varianceFactor: number }>()
    for (const agencyId of agencyIds) {
      const avgServiceTime = reservations.find((r) => r.agencyId === agencyId)?.agency.averageServiceTime || 10
      const historical = completedByAgency.get(agencyId) || []
      effectiveServiceByAgency.set(agencyId, getEffectiveServiceTime(historical, avgServiceTime))
    }

    const enriched = reservations.map((res) => {
      const agencyWaiting = waitingByAgency.get(res.agencyId) ?? []
      // Phase 3c: Filter out future fixed-time appointments outside the 30-min immediate window (ghost tickets)
      const peopleAhead = filterImmediateServiceWindow(
        agencyWaiting.filter((w) => w.joinedAt < res.joinedAt && w.id !== res.id)
      ).length
      const position = res.status === 'CALLED' ? 1 : peopleAhead + 1
      const currentServingNumber = servingByAgency.get(res.agencyId) ?? '0'
      const avgServiceTime = res.agency.averageServiceTime || 10
      const estimatedWait = res.status === 'CALLED' ? 0 : peopleAhead * avgServiceTime

      // Calculate ETA range using the ETA engine
      const effective = effectiveServiceByAgency.get(res.agencyId)!
      const eta: ETAResult = calculateETA({
        peopleAhead: res.status === 'CALLED' ? 0 : peopleAhead,
        avgServiceTimeMinutes: effective.avgMinutes,
        activeCounters: activeCountersByAgency.get(res.agencyId) || 1,
        historicalVarianceFactor: effective.varianceFactor,
        isPaused: pausedByAgency.get(res.agencyId) || false,
        historicalSampleSize: effective.sampleSize,
      })

      return {
        ...res,
        peopleAhead,
        position,
        currentServingNumber,
        estimatedWait,
        estimatedWaitRange: {
          minMinutes: eta.estimatedMinMinutes,
          maxMinutes: eta.estimatedMaxMinutes,
          confidence: eta.confidence,
          isPaused: eta.isPaused,
        },
        eta,
      }
    })

    return c.json({ success: true, reservations: enriched })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /reservations/history — Get user's reservation history
app.get('/history', async (c) => {
  try {
    const user = await requireAuth(c)
    const userId = user.id
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '20', 10), 1), 100)
    const offset = Math.max(parseInt(c.req.query('offset') || '0', 10), 0)

    const completedStatuses = ['COMPLETED', 'CANCELLED', 'NO_SHOW', 'SERVED'] as string[]
    const where = { userId, status: { in: completedStatuses } }

    const [reservations, total] = await Promise.all([
      db.reservation.findMany({
        where,
        include: {
          agency: { select: { id: true, name: true, nameFr: true, nameAr: true, customCode: true, category: true, logoUrl: true } },
          service: { select: { id: true, name: true, nameFr: true, nameAr: true, prefix: true } },
        },
        orderBy: { joinedAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      db.reservation.count({ where }),
    ])

    const mappedReservations = reservations.map(r => {
      const rAny = r as Record<string, unknown>
      return {
        id: r.id, userId: r.userId, agencyId: r.agencyId, serviceId: r.serviceId,
        queueNumber: r.queueNumber, displayNumber: r.displayNumber, status: r.status,
        estimatedWait: r.estimatedWait, reservedDate: r.reservedDate, joinedAt: r.joinedAt,
        calledAt: r.calledAt, completedAt: r.completedAt, cancelledAt: r.cancelledAt,
        rating: r.rating, feedback: (rAny.feedback as string) ?? null, ratedAt: (rAny.ratedAt as Date) ?? null,
        agency: r.agency, service: r.service,
      }
    })

    return c.json({ success: true, reservations: mappedReservations, total, limit, offset })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /reservations/agency — Get reservations for an agency
app.get('/agency', async (c) => {
  try {
    const agencyId = c.req.query('agencyId')
    const status = c.req.query('status')
    const limit = Math.min(Math.max(parseInt(c.req.query('limit') || '50', 10), 1), 100)
    const offset = Math.max(parseInt(c.req.query('offset') || '0', 10), 0)

    if (!agencyId) {
      return c.json({ success: false, error: 'agencyId is required' }, 400)
    }

    await requireAgencyAccess(c, agencyId)

    const where: Record<string, unknown> = { agencyId }
    if (status) where.status = status

    const [reservations, total] = await Promise.all([
      db.reservation.findMany({
        where,
        include: {
          user: { select: { id: true, username: true, fullName: true, phoneNumber: true } },
          service: { select: { id: true, name: true, nameFr: true, nameAr: true, prefix: true } },
        },
        orderBy: { joinedAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      db.reservation.count({ where }),
    ])

    return c.json({ success: true, reservations, total, limit, offset })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /reservations/reclaim — Reclaim a skipped reservation
app.post('/reclaim', async (c) => {
  try {
    const user = await requireAuth(c)
    const body = await c.req.json()
    const reclaimSchema = z.object({ reservationId: z.string().min(1, 'Reservation ID is required') })
    const validation = validateBody(reclaimSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { reservationId } = validation.data

    const reservation = await db.reservation.findUnique({
      where: { id: reservationId },
      include: {
        user: { select: { id: true, language: true } },
        agency: { select: { id: true, name: true, nameAr: true, nameFr: true } },
      },
    })

    if (!reservation) {
      return c.json({ error: 'Reservation not found' }, 404)
    }

    if (!reservation.userId) {
      await requireAgencyAccess(c, reservation.agencyId)
    } else {
      try { await requireResourceOwnership(c, reservation.userId) } catch { await requireAgencyAccess(c, reservation.agencyId) }
    }

    const reservationAny = reservation as Record<string, unknown>
    if (!reservationAny.skippedForNoShow) {
      return c.json({ error: 'Reservation not found or not skipped' }, 404)
    }

    const userLang = reservation.user?.language || 'ar'
    const agencyName = userLang === 'ar' ? reservation.agency.nameAr || reservation.agency.name
      : userLang === 'fr' ? reservation.agency.nameFr || reservation.agency.name
      : reservation.agency.name

    const reclaimSyncNotifs: Array<{ model: string; seq: number }> = []
    await db.$transaction(async (tx) => {
      const currentQueueNumber = await tx.reservation.findFirst({
        where: { agencyId: reservation.agencyId, status: 'CALLED', id: { not: reservation.id } },
        orderBy: { queueNumber: 'asc' },
        select: { queueNumber: true },
      })
      const newStatus = currentQueueNumber ? 'WAITING' : reservation.status

      try {
        await tx.reservation.update({
          where: { id: reservation.id },
          data: { skippedForNoShow: false, skippedAt: null, reclaimRequestedAt: new Date(), status: newStatus },
        })
      } catch {
        await tx.reservation.update({ where: { id: reservation.id }, data: { status: newStatus } })
      }
      reclaimSyncNotifs.push({ model: 'Reservation', seq: await recordSyncChange({ tx, agencyId: reservation.agencyId, model: 'Reservation', recordId: reservation.id, operation: 'update' }) })

      if (reservation.userId) {
        // 0.7.14 — trilingual copy (ar|fr|en).
        const reclaimCopy = reclaimSuccessCopy(reservation.displayNumber, agencyName, newStatus === 'WAITING')
        const notif = await tx.notification.create({
          data: {
            userId: reservation.userId,
            type: 'RECLAIM_SUCCESS',
            title: reclaimCopy.title,
            message: reclaimCopy.message,
          },
        })
        reclaimSyncNotifs.push({ model: 'Notification', seq: await recordSyncChange({ tx, agencyId: reservation.agencyId, model: 'Notification', recordId: notif.id, operation: 'create' }) })
      }

      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: 'RECLAIM_POSITION',
          entityType: 'RESERVATION',
          entityId: reservation.id,
          details: JSON.stringify({ displayNumber: reservation.displayNumber, agencyId: reservation.agencyId, newStatus }),
        },
      })
    })
    for (const n of reclaimSyncNotifs) noteSyncChange(reservation.agencyId, n.model, n.seq)

    emitReservationEvent('reservation:updated', reservation.agencyId, reservation.userId ?? undefined, { reservationId: reservation.id, displayNumber: reservation.displayNumber, action: 'reclaimed' })
    emitQueueEvent('queue:updated', reservation.agencyId, { reservationId: reservation.id, displayNumber: reservation.displayNumber, action: 'reclaimed' })

    // Task 4-a — position reclaim → queue event stream.
    appendQueueEvent({
      event: 'ticket_reclaimed',
      message: `Ticket ${reservation.displayNumber} reclaimed`,
      level: 'info',
      identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId: reservation.agencyId,
      serviceId: reservation.serviceId,
      ticketId: reservation.id,
      ticketNumber: reservation.displayNumber,
    })

    // Task 2-a — reclaim moves a ticket back into the callable set.
    invalidateResponseCacheTag('stats', 'agencies')

    return c.json({ success: true })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'ticket_reclaimed',
        message: `Ticket reclaim failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /reservations/reclaim' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// DELETE /reservations/cancel-active — Cancel user's active reservation
app.delete('/cancel-active', async (c) => {
  try {
    const user = await requireAuth(c)
    const userId = user.id

    const reservation = await db.reservation.findFirst({
      where: { userId, status: { in: ['WAITING', 'CALLED'] } },
      orderBy: { joinedAt: 'desc' },
    })

    if (!reservation) {
      return c.json({ error: 'No active reservation found' }, 404)
    }

    const updated = await db.reservation.update({
      where: { id: reservation.id },
      data: { status: 'CANCELLED', cancelledAt: new Date() },
    })

    // Task 44: explicit SyncChange capture (see agency.ts POST /branches note).
    try {
      await recordSyncChangeNow({ agencyId: updated.agencyId, model: 'Reservation', recordId: updated.id, operation: 'update' })
    } catch { /* capture must never fail the business write */ }

    await db.notification.create({
      data: { userId, type: 'CANCELLED', ...queueCancelledSelfCopy(updated.displayNumber) },
    })

    emitReservationEvent('reservation:cancelled', updated.agencyId, userId, { reservationId: updated.id, displayNumber: updated.displayNumber, agencyId: updated.agencyId })
    emitQueueEvent('queue:updated', updated.agencyId, { reservationId: updated.id, displayNumber: updated.displayNumber, action: 'cancelled' })
    emitKioskEvent(updated.agencyId, { action: 'reservation-cancelled', displayNumber: updated.displayNumber })

    // Task 4-a — customer self-cancel → queue event stream.
    appendQueueEvent({
      event: 'ticket_cancelled',
      message: `Customer self-cancel: ticket ${updated.displayNumber}`,
      level: 'info',
      identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId: updated.agencyId,
      serviceId: updated.serviceId,
      ticketId: updated.id,
      ticketNumber: updated.displayNumber,
      source: 'online',
      status: 'CANCELLED',
    })

    // Task 2-a — cancel removes a ticket from the waiting set.
    invalidateResponseCacheTag('stats', 'agencies')

    return c.json({ success: true, reservation: updated })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'ticket_cancelled',
        message: `Customer self-cancel failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'DELETE /reservations/cancel-active' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /reservations/batch-complete — Batch complete reservations
app.post('/batch-complete', async (c) => {
  try {
    const body = await c.req.json()
    const batchCompleteSchema = z.object({
      reservationIds: z.array(z.string()).min(1, 'At least one reservation ID is required').max(100, 'Maximum 100 reservations per batch'),
      agencyId: z.string().optional(),
    })
    const validation = validateBody(batchCompleteSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { reservationIds, agencyId } = validation.data

    // Task 4-a — caller identity for the batch_completed event (captured at
    // the auth gate below, consumed after the updateMany succeeds).
    let batchCallerIdentity: { uid: string; userId: string; username: string; role: string; agencyId: string | null } | null = null

    let resolvedAgencyId = agencyId
    if (!resolvedAgencyId) {
      const firstRes = await db.reservation.findFirst({ where: { id: { in: reservationIds } }, select: { agencyId: true } })
      if (firstRes) resolvedAgencyId = firstRes.agencyId
    }

    if (resolvedAgencyId) {
      const batchCaller = await requireAgencyAccess(c, resolvedAgencyId)
      // Task 4-a — identity captured for the batch_completed event below.
      batchCallerIdentity = { uid: batchCaller.id, userId: batchCaller.id, username: batchCaller.username, role: batchCaller.role, agencyId: batchCaller.agencyId }
    } else {
      return c.json({ error: 'Could not determine agency for these reservations' }, 400)
    }

    // Phase 3a: Fetch original data before updateMany (updateMany only returns a count)
    const originalReservations = await db.reservation.findMany({
      where: { id: { in: reservationIds }, agencyId: resolvedAgencyId, status: { in: ['WAITING', 'CALLED'] } },
      select: { id: true, displayNumber: true, agencyId: true, serviceId: true, userId: true, status: true, calledAt: true },
    })

    const bulkCompletedAt = new Date()
    const results = await db.reservation.updateMany({
      where: { id: { in: reservationIds }, agencyId: resolvedAgencyId, status: { in: ['WAITING', 'CALLED'] } },
      data: { status: 'COMPLETED', completedAt: bulkCompletedAt },
    })

    // ETA Engine v2.0 §2 — 0.7.00 RESTORE: feed the cloud duration learner for
    // the bulk completion. Grouped per service; fire-and-forget best-effort.
    void (async () => {
      try {
        const serviceIds = [...new Set(originalReservations.map((r) => r.serviceId).filter(Boolean))]
        const services = serviceIds.length
          ? await db.service.findMany({ where: { id: { in: serviceIds } }, select: { id: true, durationMinutes: true } })
          : []
        const durationById = new Map(services.map((s) => [s.id, s.durationMinutes]))
        for (const r of originalReservations) {
          if (!r.serviceId || !r.calledAt) continue
          const durationMinutes = (bulkCompletedAt.getTime() - new Date(r.calledAt).getTime()) / 60000
          if (!(durationMinutes > 0)) continue
          await recordServiceCompletion({
            agencyId: resolvedAgencyId,
            serviceId: r.serviceId,
            staffId: null,
            businessDefaultMinutes: durationById.get(r.serviceId) ?? 10,
            durationMinutes,
            completedAt: bulkCompletedAt,
          })
        }
      } catch (statsError) {
        console.warn('[ETA-STATS] bulk-complete feed failed:', statsError instanceof Error ? statsError.message : statsError)
      }
    })()

    // Task 44: explicit per-record SyncChange capture for the bulk complete
    // (see agency.ts POST /branches note).
    for (const r of originalReservations) {
      try {
        await recordSyncChangeNow({ agencyId: resolvedAgencyId, model: 'Reservation', recordId: r.id, operation: 'update' })
      } catch { /* capture must never fail the business write */ }
    }

    // Phase 3a: Merge original data with the mutation state for complete realtime event data
    const completedNow = new Date()
    const mergedReservations = originalReservations.map(r => ({
      ...r,
      status: 'COMPLETED' as const,
      completedAt: completedNow,
    }))

    emitQueueEvent('queue:completed', resolvedAgencyId, {
      completedCount: results.count,
      reservationIds,
      reservations: mergedReservations.map(r => ({ id: r.id, displayNumber: r.displayNumber, serviceId: r.serviceId })),
    })
    emitQueueEvent('queue:updated', resolvedAgencyId, { action: 'batch-completed', completedCount: results.count })

    // Task 4-a — batch completion → ONE summary event with the count in data
    // (never per-ticket lines inside the loop).
    appendQueueEvent({
      event: 'batch_completed',
      message: `Batch completed ${results.count} ticket(s)${batchCallerIdentity?.username ? ` by ${batchCallerIdentity.username}` : ''}`,
      level: 'info',
      identity: batchCallerIdentity ?? undefined,
      origin: 'server',
      platform: 'server',
      agencyId: resolvedAgencyId,
      status: 'COMPLETED',
      data: { completedCount: results.count },
    })
    // Phase 3a: Emit kiosk events with merged data (original displayNumber + new status)
    for (const merged of mergedReservations) {
      emitKioskEvent(resolvedAgencyId, { action: 'reservation-completed', displayNumber: merged.displayNumber })
    }

    // Task 2-a — batch completion drains the waiting set.
    invalidateResponseCacheTag('stats', 'agencies')

    return c.json({ success: true, updatedCount: results.count })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'batch_completed',
        message: `Batch completion failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /reservations/batch-complete' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /reservations/:id/eta — Get ETA for a specific reservation
app.get('/:id/eta', async (c) => {
  try {
    const id = c.req.param('id')

    const reservation = await db.reservation.findUnique({
      where: { id },
      include: {
        agency: {
          select: { id: true, name: true, averageServiceTime: true },
        },
        service: { select: { id: true, name: true } },
      },
    })

    if (!reservation) {
      return c.json({ success: false, error: 'Reservation not found' }, 404)
    }

    if (!reservation.userId) {
      await requireAgencyAccess(c, reservation.agencyId)
    } else {
      try { await requireResourceOwnership(c, reservation.userId) } catch { await requireAgencyAccess(c, reservation.agencyId) }
    }

    // Only calculate ETA for waiting reservations
    if (reservation.status !== 'WAITING' && reservation.status !== 'CALLED') {
      return c.json({
        success: true,
        eta: {
          estimatedMinMinutes: 0,
          estimatedMaxMinutes: 0,
          confidence: 'high' as const,
          peopleAhead: 0,
          activeCounters: 0,
          avgServiceTimeSeconds: 0,
          lastUpdated: new Date(),
          isPaused: false,
        },
        message: 'Reservation is no longer in queue',
      })
    }

    // If called, ETA is 0
    if (reservation.status === 'CALLED') {
      return c.json({
        success: true,
        eta: {
          estimatedMinMinutes: 0,
          estimatedMaxMinutes: 1,
          confidence: 'high' as const,
          peopleAhead: 0,
          activeCounters: 0,
          avgServiceTimeSeconds: (reservation.agency.averageServiceTime || 10) * 60,
          lastUpdated: new Date(),
          isPaused: false,
        },
      })
    }

    // Get people ahead in queue for this agency
    // Phase 3c: Exclude future fixed-time appointments outside the 30-minute immediate window
    const etaNow = new Date()
    const peopleAheadResult = await db.reservation.count({
      where: {
        agencyId: reservation.agencyId,
        status: 'WAITING',
        joinedAt: { lt: reservation.joinedAt },
        id: { not: reservation.id },
        OR: [
          { fixedTimeEnabled: false },
          {
            fixedTimeEnabled: true,
            preferredTime: { lte: new Date(etaNow.getTime() + THIRTY_MINUTES).toTimeString().slice(0, 5) },
          },
        ],
      },
    })

    // Get queue settings for pause state
    const queueSettings = await db.queueSettings.findFirst({
      where: { agencyId: reservation.agencyId },
    })
    const isPaused = queueSettings?.isPaused || false

    // Get active counters
    const activeCounters = await db.counter.count({
      where: {
        isActive: true,
        staffId: { not: null },
        branch: { agencyId: reservation.agencyId, isActive: true },
      },
    })

    // Get recent completed for historical service time
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    const recentCompleted = await db.reservation.findMany({
      where: {
        agencyId: reservation.agencyId,
        status: 'COMPLETED',
        calledAt: { not: null },
        completedAt: { gte: sevenDaysAgo },
      },
      select: { calledAt: true, completedAt: true, joinedAt: true },
      take: 100,
    })

    const effective = getEffectiveServiceTime(recentCompleted, reservation.agency.averageServiceTime || 10)

    const eta = calculateETA({
      peopleAhead: peopleAheadResult,
      avgServiceTimeMinutes: effective.avgMinutes,
      activeCounters: Math.max(1, activeCounters),
      historicalVarianceFactor: effective.varianceFactor,
      isPaused,
      historicalSampleSize: effective.sampleSize,
    })

    return c.json({ success: true, eta })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /reservations/:id/postpone — Postpone a reservation
app.post('/:id/postpone', async (c) => {
  try {
    const id = c.req.param('id')
    const body = await c.req.json()
    const postponeBodySchema = z.object({ positions: z.number().int().min(1).max(10), reason: z.string().optional() })
    const validation = validateBody(postponeBodySchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { positions } = validation.data

    if (!positions || positions < 1 || positions > 10) {
      return c.json({ success: false, error: 'Positions must be between 1 and 10' }, 400)
    }

    const reservation = await db.reservation.findUnique({ where: { id } })
    if (!reservation) {
      return c.json({ success: false, error: 'Reservation not found' }, 404)
    }
    if (reservation.status !== 'WAITING') {
      return c.json({ success: false, error: 'Can only postpone a waiting reservation' }, 400)
    }

    if (!reservation.userId) {
      await requireAgencyAccess(c, reservation.agencyId)
    } else {
      try { await requireResourceOwnership(c, reservation.userId) } catch { await requireAgencyAccess(c, reservation.agencyId) }
    }

    const laterReservations = await db.reservation.findMany({
      where: {
        agencyId: reservation.agencyId,
        serviceId: reservation.serviceId,
        ...(reservation.reservedDate ? { reservedDate: reservation.reservedDate } : { reservedDate: null }),
        status: 'WAITING',
        queueNumber: { gt: reservation.queueNumber },
      },
      orderBy: { queueNumber: 'asc' },
      take: positions,
    })

    if (laterReservations.length === 0) {
      return c.json({ success: false, error: 'No one to postpone behind' }, 400)
    }

    const targetReservation = laterReservations[laterReservations.length - 1]
    const targetQueueNumber = targetReservation.queueNumber

    const postponeSyncNotifs: Array<{ model: string; seq: number }> = []
    const updated = await db.$transaction(async (tx) => {
      // 0.8.10 fix: scope atomic shift to SAME serviceId & reservedDate, and
      // use a collision-safe negative sentinel based on Date.now() slice.
      const tempQueueNumber = -(Math.abs(reservation.queueNumber) + (Date.now() % 100_000) * 10_000)
      await tx.reservation.update({ where: { id: reservation.id }, data: { queueNumber: tempQueueNumber } })

      await tx.$executeRaw`
        UPDATE "Reservation"
        SET "queueNumber" = "queueNumber" - 1
        WHERE "agencyId" = ${reservation.agencyId}
        AND "serviceId" = ${reservation.serviceId}
        AND "reservedDate" IS NOT DISTINCT FROM ${reservation.reservedDate}
        AND "status" = 'WAITING'
        AND "queueNumber" > ${reservation.queueNumber}
        AND "queueNumber" <= ${targetQueueNumber}
      `

      // Spec Part O: the raw-SQL shift is INVISIBLE to the auto-tracking
      // extension — record a change for every shifted ticket (laterReservations
      // is exactly the affected set: same filters, ordered, take: positions).
      for (const shifted of laterReservations) {
        postponeSyncNotifs.push({ model: 'Reservation', seq: await recordSyncChange({ tx, agencyId: reservation.agencyId, model: 'Reservation', recordId: shifted.id, operation: 'update' }) })
      }

      const newQueueNumber = targetQueueNumber
      const newDisplayNumber = reservation.displayNumber

      const result = await tx.reservation.update({
        where: { id: reservation.id },
        data: { queueNumber: newQueueNumber, postponeCount: reservation.postponeCount + 1 },
      })
      postponeSyncNotifs.push({ model: 'Reservation', seq: await recordSyncChange({ tx, agencyId: reservation.agencyId, model: 'Reservation', recordId: result.id, operation: 'update' }) })

      if (reservation.userId) {
        // 0.7.14 — trilingual copy (ar|fr|en).
        const postponedCopy = queuePostponedCopy(positions, newDisplayNumber)
        const notif = await tx.notification.create({
          data: {
            userId: reservation.userId,
            type: 'QUEUE_POSTPONED',
            title: postponedCopy.title,
            message: postponedCopy.message,
          },
        })
        postponeSyncNotifs.push({ model: 'Notification', seq: await recordSyncChange({ tx, agencyId: reservation.agencyId, model: 'Notification', recordId: notif.id, operation: 'create' }) })
      }

      await tx.auditLog.create({
        data: {
          userId: reservation.userId || undefined,
          action: 'QUEUE_POSTPONE',
          entityType: 'RESERVATION',
          entityId: id,
          details: JSON.stringify({ positions, previousQueueNumber: reservation.queueNumber, newQueueNumber, postponeCount: result.postponeCount }),
        },
      })

      return result
    })
    for (const n of postponeSyncNotifs) noteSyncChange(reservation.agencyId, n.model, n.seq)

    emitReservationEvent('reservation:updated', reservation.agencyId, reservation.userId ?? undefined, { reservationId: id, displayNumber: reservation.displayNumber, action: 'postponed', positions, newQueueNumber: updated.queueNumber })
    emitQueueEvent('queue:position-changed', reservation.agencyId, { reservationId: id, displayNumber: reservation.displayNumber, action: 'postponed', positions })

    // Task 4-a — position postponement → queue event stream.
    appendQueueEvent({
      event: 'ticket_postponed',
      message: `Ticket ${reservation.displayNumber} postponed ${positions} position(s)`,
      level: 'info',
      identity: reservation.userId ? { userId: reservation.userId } : undefined,
      origin: 'server',
      platform: 'server',
      agencyId: reservation.agencyId,
      serviceId: reservation.serviceId,
      ticketId: id,
      ticketNumber: reservation.displayNumber,
      status: 'WAITING',
      data: { positions, newQueueNumber: updated.queueNumber, postponeCount: updated.postponeCount },
    })

    // Task 2-a — postpone re-orders the waiting set.
    invalidateResponseCacheTag('stats', 'agencies')

    return c.json({ success: true, reservation: updated })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'ticket_postponed',
        message: `Ticket postponement failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /reservations/:id/postpone' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /reservations/:id/rate — Rate a completed reservation
app.post('/:id/rate', async (c) => {
  try {
    const id = c.req.param('id')
    const body = await c.req.json()
    const validation = validateBody(rateReservationSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { rating, comment } = validation.data

    const reservation = await db.reservation.findUnique({ where: { id } })
    if (!reservation) return c.json({ error: 'Reservation not found' }, 404)
    if (reservation.status !== 'COMPLETED') return c.json({ error: 'Can only rate completed reservations' }, 400)

    if (!reservation.userId) {
      await requireAgencyAccess(c, reservation.agencyId)
    } else {
      try { await requireResourceOwnership(c, reservation.userId) } catch { await requireAgencyAccess(c, reservation.agencyId) }
    }

    if (reservation.rating) return c.json({ error: 'Reservation already rated' }, 400)

    await db.reservation.update({ where: { id }, data: { rating } })

    const feedbackText = (comment || '').trim()
    try {
      await db.reservation.update({
        where: { id },
        data: { ratedAt: new Date(), ...(feedbackText ? { feedback: feedbackText } : {}) },
      })
    } catch {
      console.warn('[RATE] Could not set feedback/ratedAt, columns may not exist in Prisma Client')
    }

    // Task 44: explicit SyncChange capture (see agency.ts POST /branches note).
    try {
      await recordSyncChangeNow({ agencyId: reservation.agencyId, model: 'Reservation', recordId: id, operation: 'update' })
    } catch { /* capture must never fail the business write */ }

    emitAgencyEvent('agency:updated', reservation.agencyId, { action: 'rating-submitted', reservationId: reservation.id, rating })

    // Task 4-a — service rating → queue event stream.
    appendQueueEvent({
      event: 'ticket_rated',
      message: `Ticket ${reservation.displayNumber} rated ${rating}/5`,
      level: 'info',
      identity: reservation.userId ? { userId: reservation.userId } : undefined,
      origin: 'server',
      platform: 'server',
      agencyId: reservation.agencyId,
      serviceId: reservation.serviceId,
      ticketId: reservation.id,
      ticketNumber: reservation.displayNumber,
      status: 'COMPLETED',
      data: { rating },
    })

    void db.auditLog.create({
      data: {
        userId: reservation.userId ?? undefined,
        action: 'RATING_SUBMITTED',
        entityType: 'Reservation',
        entityId: reservation.id,
        details: JSON.stringify({ rating, feedback: feedbackText || null }),
      },
    }).catch(() => {})

    return c.json({ success: true, rating, feedback: feedbackText || null, ratedAt: new Date().toISOString() })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'ticket_rated',
        message: `Ticket rating failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /reservations/:id/rate' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /reservations/:id/share — Get share info for a reservation
app.get('/:id/share', async (c) => {
  try {
    const id = c.req.param('id')

    const reservation = await db.reservation.findUnique({
      where: { id },
      include: {
        user: { select: { fullName: true } },
        agency: { select: { name: true, nameAr: true, nameFr: true, customCode: true } },
        service: { select: { name: true, nameAr: true, nameFr: true } },
      },
    })

    if (!reservation) return c.json({ error: 'Reservation not found' }, 404)

    if (!reservation.userId) {
      await requireAgencyAccess(c, reservation.agencyId)
    } else {
      try { await requireResourceOwnership(c, reservation.userId) } catch { await requireAgencyAccess(c, reservation.agencyId) }
    }

    // Phase 3c: Include fixedTimeEnabled/preferredTime to filter ghost tickets
    const allAhead = await db.reservation.findMany({
      where: { agencyId: reservation.agencyId, status: 'WAITING', joinedAt: { lt: reservation.joinedAt } },
      select: { id: true, fixedTimeEnabled: true, preferredTime: true },
    })

    // Phase 3c: Filter out future fixed-time appointments outside 30-min window
    const peopleAhead = filterImmediateServiceWindow(
      allAhead.filter(r => {
        const rAny = r as Record<string, unknown>
        return rAny.skippedForNoShow !== true
      })
    ).length

    const position = peopleAhead + 1
    const agency = await db.agency.findUnique({ where: { id: reservation.agencyId }, select: { averageServiceTime: true } })
    const estimatedWait = Math.round(peopleAhead * (agency?.averageServiceTime ?? 10))

    const displayNumber = `${reservation.service?.name?.substring(0, 1).toUpperCase() || ''}-${String(reservation.queueNumber).padStart(3, '0')}`

    return c.json({
      displayNumber,
      agencyName: reservation.agency.name,
      agencyNameAr: reservation.agency.nameAr,
      agencyNameFr: reservation.agency.nameFr,
      serviceName: reservation.service.name,
      serviceNameAr: reservation.service.nameAr,
      serviceNameFr: reservation.service.nameFr,
      position,
      estimatedWait,
      queueUrl: process.env.NEXT_PUBLIC_APP_URL || 'https://blastidz.online',
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /reservations/:id/share — Get share info (POST variant)
app.post('/:id/share', async (c) => {
  try {
    const id = c.req.param('id')

    const reservation = await db.reservation.findUnique({
      where: { id },
      include: {
        user: { select: { fullName: true } },
        agency: { select: { name: true, nameAr: true, nameFr: true, customCode: true } },
        service: { select: { name: true, nameAr: true, nameFr: true } },
      },
    })

    if (!reservation) return c.json({ error: 'Reservation not found' }, 404)

    if (!reservation.userId) {
      await requireAgencyAccess(c, reservation.agencyId)
    } else {
      try { await requireResourceOwnership(c, reservation.userId) } catch { await requireAgencyAccess(c, reservation.agencyId) }
    }

    // Phase 3c: Include fixedTimeEnabled/preferredTime to filter ghost tickets
    const allAhead = await db.reservation.findMany({
      where: { agencyId: reservation.agencyId, status: 'WAITING', joinedAt: { lt: reservation.joinedAt } },
      select: { id: true, fixedTimeEnabled: true, preferredTime: true },
    })

    // Phase 3c: Filter out future fixed-time appointments outside 30-min window
    const peopleAhead = filterImmediateServiceWindow(
      allAhead.filter(r => {
        const rAny = r as Record<string, unknown>
        return rAny.skippedForNoShow !== true
      })
    ).length

    const position = peopleAhead + 1
    const agency = await db.agency.findUnique({ where: { id: reservation.agencyId }, select: { averageServiceTime: true } })
    const estimatedWait = Math.round(peopleAhead * (agency?.averageServiceTime ?? 10))

    const displayNumber = `${reservation.service?.name?.substring(0, 1).toUpperCase() || ''}-${String(reservation.queueNumber).padStart(3, '0')}`

    // Task 4-a — ticket status share → queue event stream (POST variant is the
    // mutating surface clients call when a share link is issued).
    appendQueueEvent({
      event: 'ticket_shared',
      message: `Ticket ${reservation.displayNumber} status shared`,
      level: 'info',
      identity: reservation.userId ? { userId: reservation.userId } : undefined,
      origin: 'server',
      platform: 'server',
      agencyId: reservation.agencyId,
      serviceId: reservation.serviceId,
      ticketId: id,
      ticketNumber: reservation.displayNumber,
      status: reservation.status,
    })

    return c.json({
      displayNumber,
      agencyName: reservation.agency.name,
      agencyNameAr: reservation.agency.nameAr,
      agencyNameFr: reservation.agency.nameFr,
      serviceName: reservation.service.name,
      serviceNameAr: reservation.service.nameAr,
      serviceNameFr: reservation.service.nameFr,
      position,
      estimatedWait,
      queueUrl: process.env.NEXT_PUBLIC_APP_URL || 'https://blastidz.online',
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /reservations/:id/cancel — Cancel a specific reservation
app.post('/:id/cancel', async (c) => {
  try {
    const id = c.req.param('id')

    const reservation = await db.reservation.findUnique({ where: { id } })
    if (!reservation) return c.json({ success: false, error: 'Reservation not found' }, 404)

    if (!reservation.userId) {
      await requireAgencyAccess(c, reservation.agencyId)
    } else {
      try { await requireResourceOwnership(c, reservation.userId) } catch { await requireAgencyAccess(c, reservation.agencyId) }
    }

    if (reservation.status !== 'WAITING') {
      return c.json({ success: false, error: 'Only WAITING reservations can be cancelled' }, 400)
    }

    const cancelSyncNotifs: Array<{ model: string; seq: number }> = []
    await db.$transaction(async (tx) => {
      await tx.reservation.update({ where: { id }, data: { status: 'CANCELLED', cancelledAt: new Date() } })
      cancelSyncNotifs.push({ model: 'Reservation', seq: await recordSyncChange({ tx, agencyId: reservation.agencyId, model: 'Reservation', recordId: id, operation: 'update' }) })

      if (reservation.userId) {
        // 0.7.14 — trilingual copy (ar|fr|en) via the shared builder.
        const cancelCopy = queueCancelledSelfCopy(reservation.displayNumber)
        const notif = await tx.notification.create({
          data: { userId: reservation.userId, type: 'RESERVATION_CANCELLED', title: cancelCopy.title, message: cancelCopy.message },
        })
        cancelSyncNotifs.push({ model: 'Notification', seq: await recordSyncChange({ tx, agencyId: reservation.agencyId, model: 'Notification', recordId: notif.id, operation: 'create' }) })
      }

      await tx.auditLog.create({
        data: {
          userId: reservation.userId || undefined,
          action: 'RESERVATION_CANCEL',
          entityType: 'RESERVATION',
          entityId: id,
          details: JSON.stringify({ displayNumber: reservation.displayNumber, agencyId: reservation.agencyId }),
        },
      })
    })
    for (const n of cancelSyncNotifs) noteSyncChange(reservation.agencyId, n.model, n.seq)

    emitReservationEvent('reservation:cancelled', reservation.agencyId, reservation.userId ?? undefined, { reservationId: id, displayNumber: reservation.displayNumber, agencyId: reservation.agencyId })
    emitQueueEvent('queue:updated', reservation.agencyId, { reservationId: id, displayNumber: reservation.displayNumber, action: 'cancelled' })
    emitKioskEvent(reservation.agencyId, { action: 'reservation-cancelled', displayNumber: reservation.displayNumber })

    // Task 4-a — ticket cancellation (customer self-cancel or staff via the
    // customer surface) → queue event stream.
    appendQueueEvent({
      event: 'ticket_cancelled',
      message: `Ticket ${reservation.displayNumber} cancelled via reservations API`,
      level: 'info',
      identity: reservation.userId ? { userId: reservation.userId } : undefined,
      origin: 'server',
      platform: 'server',
      agencyId: reservation.agencyId,
      serviceId: reservation.serviceId,
      ticketId: id,
      ticketNumber: reservation.displayNumber,
      status: 'CANCELLED',
    })

    // Task 2-a — customer-side cancel removes a ticket from the waiting set.
    invalidateResponseCacheTag('stats', 'agencies')

    return c.json({ success: true })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'ticket_cancelled',
        message: `Ticket cancellation failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /reservations/:id/cancel' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// PUT /reservations/:id/status — Update reservation status
app.put('/:id/status', async (c) => {
  try {
    const id = c.req.param('id')
    const body = await c.req.json()
    const validation = validateBody(updateReservationStatusSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { status } = validation.data

    const VALID_STATUS_TRANSITIONS: Record<string, string[]> = {
      WAITING: ['CALLED', 'CANCELLED'],
      CALLED: ['COMPLETED', 'CANCELLED', 'NO_SHOW'],
      SERVING: ['COMPLETED'],
    }

    const reservation = await db.reservation.findUnique({
      where: { id },
      include: {
        agency: { select: { id: true, name: true } },
        service: { select: { id: true, name: true } },
        // r21-7 — counter identity for the customer "اذهب إلى الشباك" pointer.
        counter: { select: { id: true, name: true, number: true, nameAr: true, nameFr: true } },
      },
    })

    if (!reservation) return c.json({ success: false, error: 'Reservation not found' }, 404)

    if (!reservation.userId) {
      await requireAgencyAccess(c, reservation.agencyId)
    } else {
      try { await requireResourceOwnership(c, reservation.userId) } catch { await requireAgencyAccess(c, reservation.agencyId) }
    }

    // r21-7 — CLOSE THE AUTHORITY HOLE: CALLED / COMPLETED / SERVING are QUEUE
    // operations, not customer self-service. A staff/owner caller must hold
    // the unified queue authority: control of the ticket's counter (or of ANY
    // counter when the ticket has none yet); owner/SUPER_ADMIN pass. Customers
    // keep their own-ticket transitions exactly as before (CANCELLED/NO_SHOW).
    const STAFF_ONLY_STATUSES = ['CALLED', 'COMPLETED', 'SERVING', 'NO_SHOW']
    if (STAFF_ONLY_STATUSES.includes(status)) {
      const memberCaller = await requireAgencyAccess(c, reservation.agencyId)
      const staffGate = await enforceQueueStaffAuthority(memberCaller, reservation.agencyId, reservation.counterId ?? null)
      if (!staffGate.ok) {
        return c.json(queueGateErrorBody(staffGate), staffGate.status as any)
      }
    }

    const allowedTransitions = VALID_STATUS_TRANSITIONS[reservation.status] || []
    if (!allowedTransitions.includes(status)) {
      return c.json({ success: false, error: `Cannot transition from ${reservation.status} to ${status}` }, 400)
    }

    const updateData: Record<string, unknown> = { status }
    const now = new Date()
    switch (status) {
      case 'CALLED': updateData.calledAt = now; break
      case 'COMPLETED': updateData.completedAt = now; break
      case 'CANCELLED': updateData.cancelledAt = now; break
      case 'NO_SHOW': updateData.completedAt = now; break
      // SERVING is an intermediate state — no timestamp to set
    }

    const updatedReservation = await db.reservation.update({ where: { id }, data: updateData })

    // Task 44: explicit SyncChange capture (see agency.ts POST /branches note).
    try {
      await recordSyncChangeNow({ agencyId: reservation.agencyId, model: 'Reservation', recordId: id, operation: 'update' })
    } catch { /* capture must never fail the business write */ }

    if (reservation.userId) {
      const notificationType = `QUEUE_${status}` as const
      // r21-7 — the CALLED text gains the counter pointer ONLY when a counter
      // is known. 0.7.04 — trilingual copy (ar|fr|en, see notification-copy.ts).
      const counterLabel = reservation.counter?.name || (reservation.counter ? `#${reservation.counter.number}` : null)
      const copyMap: Record<string, { title: string; message: string }> = {
        CALLED: queueCalledCopy(reservation.agency.name, reservation.service.name, reservation.displayNumber, counterLabel),
        COMPLETED: queueCompletedCopy(reservation.agency.name),
        CANCELLED: queueCancelledAgencyCopy(reservation.displayNumber, reservation.agency.name),
        NO_SHOW: queueNoShowCopy(reservation.displayNumber, reservation.agency.name),
        SERVING: queueServingCopy(reservation.agency.name, reservation.service.name),
      }
      const fallbackCopy = {
        title: tri('تحديث الحجز', 'Mise à jour de la réservation', 'Reservation Update'),
        message: tri('تمّ تحديث حالة حجزك.', 'Le statut de votre réservation a été mis à jour.', 'Your reservation status has been updated.'),
      }

      await db.notification.create({
        data: { userId: reservation.userId, type: notificationType, ...(copyMap[status] || fallbackCopy) },
      })
    }

    void db.auditLog.create({
      data: {
        userId: reservation.userId ?? undefined,
        action: status === 'COMPLETED' ? 'QUEUE_COMPLETE' : status === 'CANCELLED' ? 'QUEUE_CANCEL' : status === 'NO_SHOW' ? 'QUEUE_NOSHOW' : 'QUEUE_CALL',
        entityType: 'RESERVATION',
        entityId: id,
        details: JSON.stringify({ reservationId: id, previousStatus: reservation.status, newStatus: status, displayNumber: reservation.displayNumber }),
      },
    }).catch(() => {})

    const queueEventTypeMap: Record<string, QueueEventType> = {
      CALLED: 'queue:called', COMPLETED: 'queue:completed', CANCELLED: 'queue:cancelled', NO_SHOW: 'queue:no-show', SERVING: 'queue:updated',
    }
    const queueEventType = queueEventTypeMap[status]
    if (queueEventType) {
      // Task 24: userId inside data so the customer's turn-alert listeners can match it.
      // r21-7 — counter identity rides on the payload.
      const statusCounter = reservation.counter || null
      const statusCounterPayload = statusCounter
        ? {
            id: statusCounter.id,
            name: statusCounter.name,
            number: statusCounter.number,
            nameAr: statusCounter.nameAr ?? null,
            nameFr: statusCounter.nameFr ?? null,
          }
        : null
      emitQueueEvent(queueEventType, reservation.agencyId, { reservationId: id, displayNumber: reservation.displayNumber, previousStatus: reservation.status, newStatus: status, serviceId: reservation.serviceId, userId: reservation.userId || null, counterId: statusCounterPayload?.id ?? null, counterName: statusCounterPayload?.name ?? null, counter: statusCounterPayload })
    }

    const reservationEventType = status === 'CANCELLED' ? 'reservation:cancelled' : 'reservation:updated'
    emitReservationEvent(reservationEventType, reservation.agencyId, reservation.userId ?? undefined, { reservationId: id, displayNumber: reservation.displayNumber, previousStatus: reservation.status, newStatus: status, userId: reservation.userId || null })

    if (reservation.userId && status === 'CALLED') {
      const calledCounter = reservation.counter || null
      const calledCounterPayload = calledCounter
        ? { id: calledCounter.id, name: calledCounter.name, number: calledCounter.number, nameAr: calledCounter.nameAr ?? null, nameFr: calledCounter.nameFr ?? null }
        : null
      emitNotificationEvent('notification:your-turn', reservation.userId, { ticketNumber: reservation.displayNumber, agencyName: reservation.agency.name, userId: reservation.userId, reservationId: id, serviceName: reservation.service.name, counterId: calledCounterPayload?.id ?? null, counterName: calledCounterPayload?.name ?? null, counter: calledCounterPayload })
    } else if (reservation.userId && status === 'NO_SHOW') {
      const missedCopy = missedTurnRealtimeCopy(reservation.displayNumber)
      emitNotificationEvent('notification:new', reservation.userId, { title: missedCopy.title, message: missedCopy.message })
    }

    if (['CALLED', 'COMPLETED', 'NO_SHOW', 'CANCELLED'].includes(status)) {
      emitKioskEvent(reservation.agencyId, { action: `reservation-${status.toLowerCase()}`, displayNumber: reservation.displayNumber })
    }

    // Task 4-a — unified status transition → queue event stream. COMPLETED and
    // NO_SHOW get their canonical slugs; everything else is ticket_status_changed
    // with the from→to transition in the message.
    appendQueueEvent({
      event: status === 'COMPLETED' ? 'ticket_completed'
        : status === 'NO_SHOW' ? 'ticket_no_show'
        : 'ticket_status_changed',
      message: `Ticket ${reservation.displayNumber}: ${reservation.status} → ${status}`,
      level: 'info',
      identity: reservation.userId ? { userId: reservation.userId } : undefined,
      origin: 'server',
      platform: 'server',
      agencyId: reservation.agencyId,
      serviceId: reservation.serviceId,
      serviceName: reservation.service.name,
      counterId: reservation.counterId,
      counterName: reservation.counter?.name ?? null,
      ticketId: id,
      ticketNumber: reservation.displayNumber,
      status,
      serviceMs: status === 'COMPLETED' && reservation.calledAt
        ? Date.now() - new Date(reservation.calledAt).getTime()
        : undefined,
      data: { previousStatus: reservation.status },
    })

    // Task 2-a — status transitions change every reservation-derived count.
    invalidateResponseCacheTag('stats', 'agencies')

    return c.json({ success: true, reservation: updatedReservation })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'ticket_status_changed',
        message: `Ticket status update failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'PUT /reservations/:id/status' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /reservations/:id/toggle-fixed-time — Toggle fixed time for reservation
app.post('/:id/toggle-fixed-time', async (c) => {
  try {
    const id = c.req.param('id')
    const body = await c.req.json()
    const toggleFixedTimeSchema = z.object({ fixedTimeEnabled: z.boolean() })
    const validation = validateBody(toggleFixedTimeSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { fixedTimeEnabled } = validation.data

    const reservation = await db.reservation.findUnique({ where: { id } })
    if (!reservation) return c.json({ success: false, error: 'Reservation not found' }, 404)
    if (reservation.status !== 'WAITING') return c.json({ success: false, error: 'Can only toggle fixed time for waiting reservations' }, 400)

    try { await requireResourceOwnership(c, reservation.userId ?? '') } catch { await requireAgencyAccess(c, reservation.agencyId) }

    if (fixedTimeEnabled && !reservation.preferredTime) {
      return c.json({ success: false, error: 'Cannot enable fixed time without a preferred time' }, 400)
    }

    const updated = await db.reservation.update({ where: { id }, data: { fixedTimeEnabled } })

    // Task 44: explicit SyncChange capture (see agency.ts POST /branches note).
    try {
      await recordSyncChangeNow({ agencyId: reservation.agencyId, model: 'Reservation', recordId: id, operation: 'update' })
    } catch { /* capture must never fail the business write */ }

    if (reservation.userId) {
      await db.notification.create({
        data: {
          userId: reservation.userId,
          type: 'QUEUE_TIME_TOGGLE',
          ...queueTimeToggleCopy(fixedTimeEnabled, reservation.preferredTime),
        },
      })
    }

    void db.auditLog.create({
      data: {
        userId: reservation.userId || undefined,
        action: fixedTimeEnabled ? 'FIXED_TIME_ENABLE' : 'FIXED_TIME_DISABLE',
        entityType: 'RESERVATION',
        entityId: id,
        details: JSON.stringify({ preferredTime: reservation.preferredTime, fixedTimeEnabled }),
      },
    }).catch(() => {})

    emitReservationEvent('reservation:updated', reservation.agencyId, reservation.userId ?? undefined, { reservationId: id, displayNumber: reservation.displayNumber, action: fixedTimeEnabled ? 'fixed-time-enabled' : 'fixed-time-disabled', fixedTimeEnabled, preferredTime: reservation.preferredTime })

    // Task 4-a — fixed-time toggle → queue event stream.
    appendQueueEvent({
      event: 'ticket_fixed_time_toggled',
      message: `Fixed time ${fixedTimeEnabled ? 'enabled' : 'disabled'} for ${reservation.displayNumber}`,
      level: 'info',
      identity: reservation.userId ? { userId: reservation.userId } : undefined,
      origin: 'server',
      platform: 'server',
      agencyId: reservation.agencyId,
      serviceId: reservation.serviceId,
      ticketId: id,
      ticketNumber: reservation.displayNumber,
      status: 'WAITING',
      data: { fixedTimeEnabled, preferredTime: reservation.preferredTime },
    })

    return c.json({ success: true, reservation: updated })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'ticket_fixed_time_toggled',
        message: `Fixed-time toggle failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /reservations/:id/toggle-fixed-time' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /reservations/:id/position-history — Get position history for reservation
app.get('/:id/position-history', async (c) => {
  try {
    const id = c.req.param('id')

    const reservation = await db.reservation.findUnique({
      where: { id },
      select: { id: true, userId: true, agencyId: true, status: true, queueNumber: true, displayNumber: true, joinedAt: true, calledAt: true, service: { select: { name: true, prefix: true } }, agency: { select: { averageServiceTime: true } } },
    })

    if (!reservation) return c.json({ success: false, error: 'Reservation not found' }, 404)

    try { await requireResourceOwnership(c, reservation.userId ?? '') } catch { await requireAgencyAccess(c, reservation.agencyId) }

    // Phase 3c: Exclude future fixed-time appointments outside the 30-minute immediate window
    const posNow = new Date()
    const peopleAhead = await db.reservation.count({
      where: {
        agencyId: reservation.agencyId,
        status: 'WAITING',
        joinedAt: { lt: reservation.joinedAt },
        id: { not: reservation.id },
        OR: [
          { fixedTimeEnabled: false },
          {
            fixedTimeEnabled: true,
            preferredTime: { lte: new Date(posNow.getTime() + THIRTY_MINUTES).toTimeString().slice(0, 5) },
          },
        ],
      },
    })

    const currentPosition = reservation.status === 'CALLED' ? 1 : peopleAhead + 1

    const avgServiceTime = reservation.agency.averageServiceTime || 10
    const joinedAt = new Date(reservation.joinedAt)
    const now = new Date()

    const initialWaiting = await db.reservation.count({
      where: { agencyId: reservation.agencyId, status: { in: ['WAITING', 'CALLED', 'COMPLETED'] }, joinedAt: { lt: reservation.joinedAt } },
    })

    const initialPosition = initialWaiting + 1

    const timeline = []
    let pos = initialPosition
    let currentTime = new Date(joinedAt)

    timeline.push({ position: initialPosition, timestamp: joinedAt.toISOString(), direction: 'joined' as const, label: 'joined' })

    while (pos > currentPosition) {
      pos--
      const minutesElapsed = (initialPosition - pos) * avgServiceTime
      currentTime = new Date(joinedAt.getTime() + minutesElapsed * 60000)
      if (currentTime > now) currentTime = new Date(now)
      timeline.push({ position: pos, timestamp: currentTime.toISOString(), direction: (pos === currentPosition ? 'current' : 'up') as 'current' | 'up', label: pos === currentPosition ? 'current' : 'movedUp' })
    }

    if (timeline.length === 1 && initialPosition === currentPosition) {
      timeline[0].direction = 'current'
    }

    if (reservation.status === 'CALLED' && reservation.calledAt) {
      const lastEntry = timeline[timeline.length - 1]
      if (lastEntry && lastEntry.position === 1) {
        lastEntry.timestamp = reservation.calledAt.toISOString()
        lastEntry.direction = 'current'
        lastEntry.label = 'called'
      }
    }

    return c.json({ success: true, timeline, currentPosition, initialPosition, totalChanges: Math.max(0, initialPosition - currentPosition) })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── POST /import-walk-in — Customer scans a walk-in QR ticket to import it into their account
app.post('/import-walk-in', async (c) => {
  try {
    const user = await requireAuth(c)
    if (!user) return authErrorResponse(c, 'Authentication required')

    const body = await c.req.json()
    const schema = z.object({
      token: z.string().min(1, 'Token is required'),
    })
    const validation = validateBody(schema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { token } = validation.data

    // Verify the QR token — 0.6.108 ACCEPTANCE LADDER. The ticket QR is
    // PRINTED on paper, so the customer may scan it HOURS after the kiosk
    // issued it. The old strict 30-minute check rejected every legitimate
    // printed ticket ("Invalid or expired QR token") and any legacy raw-hex
    // token minted by the old /api/kiosk/join route. Acceptance order:
    //   a) strict HMAC + not expired (app-generated tokens, scanned fresh);
    //   b) everything else resolves by EXACT STORED-TOKEN match — an expired
    //      HMAC token or a legacy raw token is accepted iff the reservation's
    //      persisted importToken equals the presented token. The stored token
    //      was minted by a trusted issuer, so the match is the authenticity
    //      proof and it stays valid for the ticket's whole waiting lifetime.
    //      A regenerated token naturally voids the old one (old QR stops
    //      working the moment a new token is issued).
    const { verifyQRToken } = await import('../lib/qr-token-service')
    const payload = verifyQRToken(token)

    const RESERVATION_INCLUDE = {
      agency: { select: { id: true, name: true, nameAr: true, nameFr: true } },
      service: { select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true } },
    } as const

    const reservation = payload
      ? await db.reservation.findUnique({
          where: { id: payload.reservationId },
          include: RESERVATION_INCLUDE,
        })
      : await db.reservation.findFirst({
          where: { importToken: token },
          include: RESERVATION_INCLUDE,
        })

    if (!reservation) {
      return c.json({ success: false, error: 'Invalid or expired QR token' }, 400)
    }

    // Must be a walk-in
    if (!reservation.isWalkIn) {
      return c.json({ success: false, error: 'This QR is not for a walk-in reservation' }, 400)
    }

    // Must already have the import token saved (exact stored match — the
    // presented QR must be the CURRENT token of THIS reservation)
    if (reservation.importToken !== token) {
      return c.json({ success: false, error: 'Token does not match this reservation' }, 400)
    }

    // Already linked to a user
    if (reservation.userId) {
      return c.json({
        success: false,
        error: 'already_linked',
        message: 'This ticket is already linked to an account',
        reservation: {
          id: reservation.id,
          displayNumber: reservation.displayNumber,
          status: reservation.status,
          queueNumber: reservation.queueNumber,
          agency: reservation.agency,
          service: reservation.service,
        },
      }, 409)
    }

    // Check status is eligible (still waiting)
    if (!['WAITING'].includes(reservation.status)) {
      return c.json({
        success: false,
        error: `Reservation status '${reservation.status}' cannot be imported`,
      }, 400)
    }

    // Fetch the customer's account data to update the reservation
    const customerAccount = await db.user.findUnique({
      where: { id: user.id },
      select: { fullName: true, phoneNumber: true, avatarUrl: true },
    })

    // Link the reservation to the authenticated user and update customer data
    // Keep status as WAITING so it stays visible in both agency queue and customer queue
    await db.reservation.update({
      where: { id: reservation.id },
      data: {
        userId: user.id,
        walkInCustomerName: customerAccount?.fullName || user.fullName,
        qrClaimedAt: new Date(),
      },
    })

    // Task 44: explicit SyncChange capture (see agency.ts POST /branches note).
    try {
      await recordSyncChangeNow({ agencyId: reservation.agencyId, model: 'Reservation', recordId: reservation.id, operation: 'update' })
    } catch { /* capture must never fail the business write */ }

    // Emit realtime events
    // 0.6.127 — fire-and-forget: each emit is a loopback HTTP POST with its
    // own 3s timeout; the ticket is already committed, so a stalled realtime
    // service must not hold the HTTP response hostage (up to 9s waits were
    // possible when two emits were awaited).
    void Promise.all([
      emitReservationEvent('reservation:updated', reservation.agencyId, user.id, {
        reservationId: reservation.id,
        status: reservation.status,
        importedByUser: true,
      }),
      emitQueueEvent('queue:updated', reservation.agencyId, {
        action: 'walk_in_imported',
        reservationId: reservation.id,
        userId: user.id,
        displayNumber: reservation.displayNumber,
      }),
    ]).catch((emitErr) => {
      console.warn('[Import-WalkIn] Failed to emit realtime event:', emitErr)
    })

    // Task 4-a — QR walk-in import → queue event stream.
    appendQueueEvent({
      event: 'ticket_imported',
      message: `Walk-in ticket ${reservation.displayNumber} imported to customer account`,
      level: 'info',
      identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId: reservation.agencyId,
      serviceId: reservation.serviceId,
      serviceName: reservation.service.name,
      ticketId: reservation.id,
      ticketNumber: reservation.displayNumber,
      source: 'import',
      status: reservation.status,
    })

    return c.json({
      success: true,
      message: 'Walk-in reservation imported to your queue',
      reservation: {
        id: reservation.id,
        displayNumber: reservation.displayNumber,
        status: reservation.status,
        queueNumber: reservation.queueNumber,
        agency: reservation.agency,
        service: reservation.service,
        isWalkIn: true,
        walkInCustomerName: customerAccount?.fullName || user.fullName,
        joinedAt: reservation.joinedAt,
      },
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'ticket_imported',
        message: `Walk-in import failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /reservations/import-walk-in' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

export const reservationsRoutes = app
