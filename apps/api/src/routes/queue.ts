import { enforceQueueStaffAuthority, queueGateErrorBody } from './agency'
// 0.6.142 — subscription BENEFITS ENGINE: dormant gate on the call surface.
import { assertOperational, planLimitResponse, resolveAgencyPlan } from '../lib/plan-benefits'
import { Hono } from 'hono'
import { db } from '@blasti/db'
import { requireAuth, requireAgencyAccess, authErrorResponse } from '../lib/auth'
import { validateBody } from '../lib/validations'
import { emitQueueEvent, emitNotificationEvent, emitKioskEvent } from '../lib/realtime-emit'
import { enforceRateLimit, PUBLIC_RATE_LIMIT, isRateLimitError, rateLimitErrorResponse, recordSuccessfulRequest, recordFailedRequest } from '../lib/rate-limit'
import { calculateETA, getEffectiveServiceTime, filterImmediateServiceWindow, filterGhostTickets } from '../lib/eta-calculator'
// Task 2-a — the shared callable criteria live in lib/queue-waiting.ts and
// are consumed INSIDE lib/queue-claim.ts (one definition of "callable"; this
// route no longer selects candidates itself).
// Task 2-a — reservation-state mutations must invalidate the cached public
// GETs that expose reservation-derived numbers (/api/stats, /api/agencies).
import { invalidateResponseCacheTag } from '../lib/response-cache'
import { cancelPendingCustomerAlerts } from '../lib/cancel-pending-alerts'
// 0.6.126 — data-only FCM (call-style lock-screen alert) replaces the
// notification-message push: system-rendered tray entries cannot carry the
// full-screen intent / CallStyle layout / Stop action the audit requires.
import { sendTurnCallPush } from '../lib/notification-router'
import { z } from 'zod'
import { recordSyncChange } from '../lib/sync-helpers'
// UNIFIED QUEUE — both call-next surfaces share ONE atomic implementation
// (DB-level mutual exclusion + staff/counter assignment in a single tx +
// automatic concurrent-operation retry). The legacy route delegates to it.
import { claimNextTicket } from '../lib/queue-claim'
// Task 4-a — server-authoritative queue mutations land in the unified queue
// event stream (appendQueueEvent never throws; additive logging only).
import { appendQueueEvent } from '../lib/queue-event-log'

const app = new Hono()

// NOTE (UNIFIED QUEUE): the former route-local withTxRetry + OCC-update block
// was promoted to the shared lib/tx-retry.ts + lib/queue-claim.ts — both
// call-next surfaces (this legacy route and the canonical /api/agency/queue
// route) now run the SAME atomic claim, so retry/mutual-exclusion behavior
// can never drift between them again.

// POST /queue/call-next — Call the next customer
// Phase 3: Uses queueNumber-based sorting + optimistic concurrency + preferred time logic
app.post('/call-next', async (c) => {
  // Task 4-a — captured early so the catch-block failure event can carry the
  // agency scope even when the error fires after validation.
  let callNextAgencyId: string | null = null
  try {
    const body = await c.req.json()
    const callNextSchema = z.object({
      agencyId: z.string().min(1, 'Agency ID is required'),
      serviceId: z.string().min(1, 'Service ID is required'),
      counterId: z.string().optional(), // Phase 2: Multi-desk tracking
    })
    const validation = validateBody(callNextSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId, serviceId, counterId } = validation.data
    callNextAgencyId = agencyId
    const user = await requireAgencyAccess(c, agencyId)

    const agencyCheck = await db.agency.findUnique({ where: { id: agencyId } })
    if (!agencyCheck) return c.json({ success: false, error: 'Agency not found' }, 404)
    // 0.6.164 — plan-driven gate (mirrors the canonical /api/agency/queue/call-next):
    // ACTIVE subscription, or a plan whose dormantOperations flag is ON — a
    // never-paid FREE agency serves its tickets instead of hitting a dead 403.
    const callNextSubGate = await (async () => {
      const resolved = await resolveAgencyPlan(agencyId)
      const plan = resolved?.plan ?? null
      const status = String(resolved?.agency.subscriptionStatus || '').toUpperCase()
      const operational = (status === 'ACTIVE' || status === 'TRIAL')
        && (!resolved?.agency.subscriptionExpiresAt || resolved.agency.subscriptionExpiresAt.getTime() > Date.now())
      if (operational || (plan && plan.dormantOperations)) return null
      return c.json({ success: false, error: 'An active subscription is required to use queue features', code: 'SUBSCRIPTION_DORMANT' }, 403)
    })()
    if (callNextSubGate) return callNextSubGate

    // 0.6.142 benefits engine — dormant gate (also catches a status still
    // reading ACTIVE after its expiry date passed). 0.6.164 — plan-aware:
    // dormantOperations plans keep the queue workflow available.
    const callNextPlanRes = await resolveAgencyPlan(agencyId)
    const callNextOp = assertOperational(agencyCheck, callNextPlanRes?.plan ?? null)
    if (!callNextOp.ok) {
      return planLimitResponse(callNextOp)
    }

    // P0-5 + r23: parity gate — the legacy route enforces the SAME staff
    // authority as the canonical /api/agency/queue/call-next: EVERY account
    // (owner included) needs a CONTROLLED counter (SUPER_ADMIN excepted);
    // COUNTER_SETUP_REQUIRED when the agency has no active counter.
    const queueGate = await enforceQueueStaffAuthority(user, agencyId, counterId ?? null)
    if (!queueGate.ok) {
      return c.json(queueGateErrorBody(queueGate), queueGate.status as any)
    }
    // r23 — bind the ticket to the caller's controlled counter when the
    // request omitted one (same parity as the canonical route).
    const effectiveCounterId = counterId || queueGate.controlledCounterId || null

    // ── UNIFIED QUEUE: delegate to the shared atomic claim core
    // (lib/queue-claim.ts) — the same DB-level mutual exclusion, candidate
    // retry loop, transaction retry and Spec Part O SyncChange capture as the
    // canonical /api/agency/queue/call-next. This legacy surface previously
    // raced against it (read-then-blind-update); both now share ONE
    // implementation, so a ticket can never be called by two desks no matter
    // which route a workstation uses.
    // Parity gate (was missing here): the pause check.
    const pauseGate = await db.queueSettings.findFirst({ where: { agencyId } })
    if (pauseGate?.isPaused) {
      return c.json({ success: false, error: 'Queue is paused' }, 400)
    }

    const claim = await claimNextTicket({
      agencyId,
      serviceId,
      counterId: effectiveCounterId,
      actorUserId: user.id,
      // Task 4-a — identity rides into the shared claim lib so the ONE
      // ticket_claimed event (emitted there) carries the acting staff.
      identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
    })

    if (!claim.ok) {
      if (claim.kind === 'CONFLICT') {
        // Every callable candidate was taken by concurrent desks
        // mid-transaction — the caller retries and claims the next ticket.
        return c.json({ success: false, error: 'Concurrent call detected. Please try again.', shouldRetry: true }, 409)
      }
      // 0.7.11 — س1-09 (audit): the pause gate now also fires from INSIDE
      // the claim transaction (a pause landing between this route's pre-check
      // and the atomic claim can no longer call one ticket through).
      if (claim.kind === 'QUEUE_PAUSED') {
        return c.json({ success: false, error: 'Queue is paused' }, 400)
      }
      // NO_CALLABLE — truthful counts with the canonical names, identical
      // meaning to the list/stats contract (lib/queue-waiting.ts):
      // waitingCount = callableCount + scheduledCount.
      if (claim.counts.waitingCount > 0) {
        return c.json({
          success: false,
          error: 'All waiting reservations have preferred times in the future. No one to call yet.',
          errorKey: 'ONLY_SCHEDULED_WAITING',
          hasPreferredTimeOnly: true,
          waitingCount: claim.counts.waitingCount,
          scheduledCount: claim.counts.scheduledCount,
          callableCount: claim.counts.callableCount,
        }, 200)
      }
      return c.json({ success: false, error: 'No waiting reservations for this service' }, 404)
    }

    const updatedReservation = claim.reservation as any

    // Task 2-a — invalidate the cached public GETs that expose reservation-
    // derived numbers (/api/stats, /api/agencies waitingCount). POSTs are
    // never served from cache, but the READS that follow this mutation must
    // not come from a stale TTL entry.
    invalidateResponseCacheTag('stats', 'agencies')

    // Phase 3a: the claimed row already carries the mutation state + relations
    // (claim.reservation includes agency/service/user/counter and is CALLED).
    const mergedCallData = updatedReservation

    // r21-7 — counter identity rides on the claim; customer surfaces use it
    // for the "اذهب إلى الشباك" pointer.
    const legacyCallCounter = (mergedCallData as any)?.counter || null
    const legacyCounterPayload = legacyCallCounter
      ? {
          id: legacyCallCounter.id,
          name: legacyCallCounter.name,
          number: legacyCallCounter.number,
          nameAr: legacyCallCounter.nameAr ?? null,
          nameFr: legacyCallCounter.nameFr ?? null,
        }
      : null

    emitQueueEvent('queue:called', agencyId, {
      reservationId: mergedCallData.id,
      displayNumber: mergedCallData.displayNumber,
      serviceId,
      // Task 24: userId inside data so the customer's full-screen turn alert
      // (useTurnAlert checks data.userId) can fire — the envelope alone is not read there
      userId: mergedCallData.userId || null,
      customerName: mergedCallData.user?.fullName || '',
      agencyName: mergedCallData.agency?.name,
      counterId: counterId ?? legacyCallCounter?.id ?? null,
      counterName: legacyCallCounter?.name ?? null,
      counter: legacyCounterPayload,
    })
    if (mergedCallData.userId) {
      emitNotificationEvent('notification:your-turn', mergedCallData.userId, { ticketNumber: mergedCallData.displayNumber, agencyName: mergedCallData.agency.name, serviceName: mergedCallData.service.name, userId: mergedCallData.userId, reservationId: mergedCallData.id, counterId: legacyCounterPayload?.id ?? null, counterName: legacyCounterPayload?.name ?? null, counter: legacyCounterPayload })

      // ── Lock-screen delivery when the app is CLOSED/backgrounded ──
      // 0.6.126 — data-only FCM (see sendTurnCallPush): the message reaches
      // BlastiFirebaseMessagingService even with the app process dead, which
      // renders the INCOMING-CALL notification (CallStyle shade layout,
      // full-screen intent over the keyguard, repeating alarm, Stop button
      // + swipe-to-stop). The socket event above only reaches a LIVE webview.
      const fcmToken = mergedCallData.user?.fcmToken
      if (fcmToken) {
        void sendTurnCallPush(fcmToken, {
          userId: mergedCallData.userId,
          reservationId: mergedCallData.id,
          agencyId,
          ticketNumber: mergedCallData.displayNumber,
          agencyName: mergedCallData.agency?.name || '',
          agencyNameAr: mergedCallData.agency?.nameAr ?? null,
          agencyNameFr: mergedCallData.agency?.nameFr ?? null,
          counterName: legacyCallCounter?.name ?? null,
          language: mergedCallData.user?.language,
        }).catch(() => { /* push is best-effort — the in-app alert already exists */ })
      }
    }
    emitKioskEvent(agencyId, { action: 'call-next', displayNumber: mergedCallData.displayNumber, counterId })

    return c.json({ success: true, reservation: updatedReservation })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    // Task 4-a — unexpected failures (DB errors, 5xx) land in the queue event
    // stream; auth/validation rejections are not logged (no spam).
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'claim_failed',
        message: `Legacy call-next failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        agencyId: callNextAgencyId,
        data: { route: 'POST /queue/call-next' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// PUT /queue/pause — Pause the queue
app.put('/pause', async (c) => {
  let pauseAgencyId: string | null = null
  try {
    const body = await c.req.json()
    const agencyIdSchema = z.object({ agencyId: z.string().min(1, 'Agency ID is required') })
    const validation = validateBody(agencyIdSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId } = validation.data
    pauseAgencyId = agencyId
    const user = await requireAgencyAccess(c, agencyId)

    // r23 — pause IS queue management: same counter-CONTROL gate as call-next
    // (owner included; SUPER_ADMIN excepted). Parity with the canonical
    // /api/agency/queue/toggle-pause.
    const queueGate = await enforceQueueStaffAuthority(user, agencyId)
    if (!queueGate.ok) {
      return c.json(queueGateErrorBody(queueGate), queueGate.status as any)
    }

    const queueSettings = await db.queueSettings.findFirst({ where: { agencyId }, orderBy: { updatedAt: 'desc' } })
    if (!queueSettings) return c.json({ success: false, error: 'No queue settings found for this agency' }, 404)

    const updatedSettings = await db.queueSettings.update({
      where: { id: queueSettings.id },
      data: { isPaused: true, pausedAt: new Date() },
    })

    void db.auditLog.create({
      data: { userId: user.id, action: 'SETTINGS_UPDATE', entityType: 'AGENCY', entityId: agencyId, details: JSON.stringify({ action: 'PAUSE_QUEUE' }) },
    }).catch(() => {})

    emitQueueEvent('queue:paused', agencyId, { action: 'pause' })
    emitKioskEvent(agencyId, { action: 'queue-paused' })

    // Task 4-a — queue-engine state change → queue event stream.
    appendQueueEvent({
      event: 'queue_paused',
      message: `Queue paused by ${user.username}`,
      level: 'info',
      identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId,
    })

    return c.json({ success: true, queueSettings: updatedSettings })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'queue_paused',
        message: `Queue pause failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        agencyId: pauseAgencyId,
        data: { route: 'PUT /queue/pause' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// PUT /queue/resume — Resume the queue
app.put('/resume', async (c) => {
  let resumeAgencyId: string | null = null
  try {
    const body = await c.req.json()
    const agencyIdSchema = z.object({ agencyId: z.string().min(1, 'Agency ID is required') })
    const validation = validateBody(agencyIdSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId } = validation.data
    resumeAgencyId = agencyId
    const user = await requireAgencyAccess(c, agencyId)

    // r23 — resume IS queue management: same counter-CONTROL gate as pause.
    const queueGate = await enforceQueueStaffAuthority(user, agencyId)
    if (!queueGate.ok) {
      return c.json(queueGateErrorBody(queueGate), queueGate.status as any)
    }

    const queueSettings = await db.queueSettings.findFirst({ where: { agencyId }, orderBy: { updatedAt: 'desc' } })
    if (!queueSettings) return c.json({ success: false, error: 'No queue settings found for this agency' }, 404)

    const updatedSettings = await db.queueSettings.update({
      where: { id: queueSettings.id },
      data: { isPaused: false, pausedAt: null },
    })

    void db.auditLog.create({
      data: { userId: user.id, action: 'SETTINGS_UPDATE', entityType: 'AGENCY', entityId: agencyId, details: JSON.stringify({ action: 'RESUME_QUEUE' }) },
    }).catch(() => {})

    emitQueueEvent('queue:resumed', agencyId, { action: 'resume' })
    emitKioskEvent(agencyId, { action: 'queue-resumed' })

    // Task 4-a — queue-engine state change → queue event stream.
    appendQueueEvent({
      event: 'queue_resumed',
      message: `Queue resumed by ${user.username}`,
      level: 'info',
      identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId,
    })

    return c.json({ success: true, queueSettings: updatedSettings })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'queue_resumed',
        message: `Queue resume failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        agencyId: resumeAgencyId,
        data: { route: 'PUT /queue/resume' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// PUT /queue/settings — Update queue settings
app.put('/settings', async (c) => {
  let settingsAgencyId: string | null = null
  try {
    const body = await c.req.json()
    const queueSettingsBodySchema = z.object({
      agencyId: z.string().min(1, 'Agency ID is required'),
      averageServiceTime: z.number().int().min(1).max(480).optional(),
      maxActiveReservations: z.number().int().min(1).max(1000).optional(),
      isQueueOpen: z.boolean().optional(),
    })
    const validation = validateBody(queueSettingsBodySchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId, averageServiceTime, maxActiveReservations, isQueueOpen } = validation.data
    settingsAgencyId = agencyId
    const user = await requireAgencyAccess(c, agencyId)

    const agency = await db.agency.findUnique({ where: { id: agencyId } })
    if (!agency) return c.json({ success: false, error: 'Agency not found' }, 404)

    const updateData: Record<string, unknown> = {}
    if (averageServiceTime !== undefined) updateData.averageServiceTime = averageServiceTime
    if (maxActiveReservations !== undefined) updateData.maxActiveReservations = maxActiveReservations
    if (isQueueOpen !== undefined) updateData.isQueueOpen = isQueueOpen

    const updatedAgency = await db.agency.update({ where: { id: agencyId }, data: updateData })

    void db.auditLog.create({
      data: { userId: user.id, action: 'SETTINGS_UPDATE', entityType: 'AGENCY', entityId: agencyId, details: JSON.stringify({ averageServiceTime, maxActiveReservations, isQueueOpen }) },
    }).catch(() => {})

    emitQueueEvent('queue:settings-updated', agencyId, { action: 'settings-updated', averageServiceTime, maxActiveReservations, isQueueOpen })

    // Task 4-a — queue-engine settings change → queue event stream (the
    // changed fields ride in data; this route has no service/counter scope).
    appendQueueEvent({
      event: 'queue_settings_updated',
      message: `Queue settings updated by ${user.username}`,
      level: 'info',
      identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId,
      data: {
        ...(averageServiceTime !== undefined ? { averageServiceTime } : {}),
        ...(maxActiveReservations !== undefined ? { maxActiveReservations } : {}),
        ...(isQueueOpen !== undefined ? { isQueueOpen } : {}),
      },
    })

    return c.json({ success: true, agency: updatedAgency })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'queue_settings_updated',
        message: `Queue settings update failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        agencyId: settingsAgencyId,
        data: { route: 'PUT /queue/settings' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /queue/status — Public queue status (with ETA ranges per service)
// Phase 3: Fixed global ETA math — groups active counters by serviceId
app.get('/status', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, PUBLIC_RATE_LIMIT)

    const agencyId = c.req.query('agencyId')
    if (!agencyId) return c.json({ success: false, error: 'agencyId is required' }, 400)

    const agency = await db.agency.findUnique({
      where: { id: agencyId },
      select: { id: true, name: true, isQueueOpen: true, averageServiceTime: true, maxActiveReservations: true },
    })

    if (!agency) return c.json({ success: false, error: 'Agency not found' }, 404)

    const queueSettings = await db.queueSettings.findFirst({ where: { agencyId }, orderBy: { updatedAt: 'desc' } })
    const isPaused = queueSettings?.isPaused || false

    // Get ALL active counters for the agency (across all branches)
    // Phantom Counter Protection: only count counters with recent activity
    // (≤45 min). r21-7 — "active" = CONTROL heartbeat within 45min (the new
    // control model) OR the legacy staffId/updatedAt occupation mirror, so
    // pre-r21-7 occupation data keeps counting.
    const fortyFiveMinsAgo = new Date(Date.now() - 45 * 60 * 1000)
    const allActiveCounters = await db.counter.findMany({
      where: {
        isActive: true,
        branch: { agencyId, isActive: true },
        OR: [
          { controlHeartbeatAt: { gte: fortyFiveMinsAgo } },
          { staffId: { not: null }, updatedAt: { gte: fortyFiveMinsAgo } },
        ],
      },
      select: { id: true, branch: { select: { agencyId: true } } },
    })

    // Phase 3: Group active counters by service
    // Counters serving a specific service are determined by the currentReservation's serviceId
    // For now, we use the total active counters divided across services as a rough estimate
    const totalActiveCounters = allActiveCounters.length

    // Get recent completed reservations for historical service time
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    const recentCompleted = await db.reservation.findMany({
      where: {
        agencyId,
        status: 'COMPLETED',
        calledAt: { not: null },
        completedAt: { gte: sevenDaysAgo },
      },
      select: { calledAt: true, completedAt: true, joinedAt: true, serviceId: true },
      take: 200,
    })

    // Calculate effective service time for the whole agency
    const effectiveService = getEffectiveServiceTime(recentCompleted, agency.averageServiceTime)

    // Per-service historical data
    const completedByService = new Map<string, Array<{ calledAt: Date | null; completedAt: Date | null; joinedAt: Date }>>()
    for (const rc of recentCompleted) {
      if (!completedByService.has(rc.serviceId)) completedByService.set(rc.serviceId, [])
      completedByService.get(rc.serviceId)!.push(rc)
    }

    // Phase 3: Get active counters per service (counters currently serving each service)
    const countersPerService = new Map<string, number>()
    const activeServiceReservations = await db.reservation.findMany({
      where: {
        agencyId,
        status: { in: ['CALLED', 'SERVING'] },
      },
      select: { serviceId: true, counterId: true },
    })
    for (const ar of activeServiceReservations) {
      const current = countersPerService.get(ar.serviceId) || 0
      countersPerService.set(ar.serviceId, current + 1)
    }

    // Phase 3c: Get waiting reservations with fixedTimeEnabled/preferredTime/joinedAt for ghost ticket filtering
    // Task 24 RUNTIME FIX: `createdAt` is not a Reservation field — Prisma threw
    // "Invalid findMany invocation" and /api/queue/status 500'd on every call.
    const allWaitingReservations = await db.reservation.findMany({
      where: { agencyId, status: 'WAITING' },
      select: { id: true, serviceId: true, fixedTimeEnabled: true, preferredTime: true, reservedDate: true, joinedAt: true },
    })

    // Phase 3c: Filter out ghost tickets (WAITING > 2 hours — likely no-shows)
    const activeWaitingReservations = filterGhostTickets(allWaitingReservations)

    // Phase 3c: Filter out future fixed-time appointments outside 30-min immediate window
    const immediateWaitingReservations = filterImmediateServiceWindow(activeWaitingReservations)

    // Group by serviceId after filtering ghost tickets
    const waitingByService = new Map<string, number>()
    for (const r of immediateWaitingReservations) {
      const current = waitingByService.get(r.serviceId) || 0
      waitingByService.set(r.serviceId, current + 1)
    }

    const serviceIds = [...waitingByService.keys()]
    const services = serviceIds.length > 0
      ? await db.service.findMany({ where: { id: { in: serviceIds } }, select: { id: true, name: true, nameFr: true, nameAr: true, prefix: true, durationMinutes: true } })
      : []

    const serviceMap = new Map(services.map((s) => [s.id, s]))

    // Phase 3: Fix Global ETA Math — divide wait times by service-specific counter counts
    const serviceWaitCounts = [...waitingByService.entries()].map(([serviceId, waitingCount]) => {
      const serviceEffective = getEffectiveServiceTime(
        completedByService.get(serviceId) || [],
        agency.averageServiceTime,
      )
      // P2-10 — owner-set per-service duration overrides the 7-day history.
      const svcDuration = serviceMap.get(serviceId)?.durationMinutes
      if (svcDuration != null && svcDuration > 0) serviceEffective.avgMinutes = svcDuration

      // Phase 3: Use service-specific counter count instead of total agency counters
      const serviceCounters = countersPerService.get(serviceId) || Math.max(1, Math.ceil(totalActiveCounters / Math.max(1, waitingByService.size)))

      const eta = calculateETA({
        peopleAhead: waitingCount,
        avgServiceTimeMinutes: serviceEffective.avgMinutes,
        activeCounters: Math.max(1, serviceCounters),
        historicalVarianceFactor: serviceEffective.varianceFactor,
        isPaused,
        historicalSampleSize: serviceEffective.sampleSize,
      })
      return {
        serviceId,
        serviceName: serviceMap.get(serviceId)?.name || 'Unknown',
        servicePrefix: serviceMap.get(serviceId)?.prefix || '?',
        waitingCount,
        activeCounters: serviceCounters,
        estimatedWaitRange: {
          minMinutes: eta.estimatedMinMinutes,
          maxMinutes: eta.estimatedMaxMinutes,
          confidence: eta.confidence,
        },
      }
    })

    const totalWaiting = await db.reservation.count({ where: { agencyId, status: 'WAITING' } })
    const totalActive = await db.reservation.count({ where: { agencyId, status: { in: ['WAITING', 'CALLED'] } } })

    // Phase 3c: Active waiting count (excluding ghost tickets) for ETA calculation
    const activeWaitingTotal = serviceWaitCounts.reduce((sum, s) => sum + s.waitingCount, 0)

    // Calculate overall ETA range for the queue (using ghost-filtered count)
    const overallEta = calculateETA({
      peopleAhead: activeWaitingTotal,
      avgServiceTimeMinutes: effectiveService.avgMinutes,
      activeCounters: Math.max(1, totalActiveCounters),
      historicalVarianceFactor: effectiveService.varianceFactor,
      isPaused,
      historicalSampleSize: effectiveService.sampleSize,
    })

    if (clientIp) recordSuccessfulRequest(clientIp)

    return c.json({
      success: true,
      status: {
        agencyId: agency.id,
        agencyName: agency.name,
        isQueueOpen: agency.isQueueOpen,
        isPaused,
        currentServingNumber: queueSettings?.currentServingNumber || 0,
        lastIssuedNumber: queueSettings?.lastIssuedNumber || 0,
        averageServiceTime: agency.averageServiceTime,
        maxActiveReservations: agency.maxActiveReservations,
        totalWaiting,
        totalActive,
        activeCounters: totalActiveCounters,
        estimatedWaitRange: {
          minMinutes: overallEta.estimatedMinMinutes,
          maxMinutes: overallEta.estimatedMaxMinutes,
          confidence: overallEta.confidence,
        },
        serviceWaitCounts,
      },
    })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      // Rate limiting IS the punishment — a 429 must NOT also feed the
      // abuse blocker (10 failures/5min → 30-min IP lockout), otherwise a
      // single burst locks a legitimate user out of every public route.
      // Genuine business 4xxs (400/404) below still record failures.
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as any)
    }
    const message = error instanceof Error ? error.message : 'Internal server error'
    return c.json({ success: false, error: message }, 500)
  }
})

// GET /queue/track — Customer queue tracking (authenticated)
// When a customer loads their queue tracking page, this endpoint:
// 1. Returns the customer's position and ETA for a specific reservation
// 2. Cancels any pending carrier (SMS/WhatsApp) alerts since they're actively viewing the app
app.get('/track', async (c) => {
  try {
    const user = await requireAuth(c)
    const userId = user.id

    const reservationId = c.req.query('reservationId')
    if (!reservationId) {
      return c.json({ success: false, error: 'reservationId is required' }, 400)
    }

    // Look up the reservation
    const reservation = await db.reservation.findUnique({
      where: { id: reservationId },
      include: {
        agency: {
          select: { id: true, name: true, nameFr: true, nameAr: true, averageServiceTime: true, isQueueOpen: true },
        },
        service: { select: { id: true, name: true, nameFr: true, nameAr: true, prefix: true } },
      },
    })

    if (!reservation) {
      return c.json({ success: false, error: 'Reservation not found' }, 404)
    }

    // Verify the reservation belongs to the authenticated user
    if (reservation.userId !== userId) {
      return c.json({ success: false, error: 'Not authorized to view this reservation' }, 403)
    }

    // Cancel any pending carrier alerts since the customer is actively tracking
    await cancelPendingCustomerAlerts(userId, reservationId)

    // Calculate queue position
    const agencyId = reservation.agencyId
    const queueSettings = await db.queueSettings.findFirst({ where: { agencyId }, orderBy: { updatedAt: 'desc' } })
    const isPaused = queueSettings?.isPaused || false

    // Get active counters for the agency
    // Phantom Counter Protection: only count counters with recent activity (≤45 min)
    const fortyFiveMinsAgo = new Date(Date.now() - 45 * 60 * 1000)
    const allActiveCounters = await db.counter.findMany({
      where: {
        isActive: true,
        staffId: { not: null },
        branch: { agencyId, isActive: true },
        updatedAt: { gte: fortyFiveMinsAgo },
      },
      select: { id: true },
    })
    const totalActiveCounters = allActiveCounters.length

    // Count people ahead in the queue
    const waitingReservations = await db.reservation.findMany({
      where: { agencyId, serviceId: reservation.serviceId, status: 'WAITING' },
      orderBy: { queueNumber: 'asc' },
      // Task 24 RUNTIME FIX: createdAt → joinedAt (real field; see /status fix)
      select: { id: true, queueNumber: true, joinedAt: true, fixedTimeEnabled: true, preferredTime: true, reservedDate: true },
    })

    const activeWaiting = filterGhostTickets(waitingReservations)
    const immediateWaiting = filterImmediateServiceWindow(activeWaiting)
    const peopleAhead = immediateWaiting.filter(r => r.queueNumber < reservation.queueNumber).length

    // Calculate ETA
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
    const effective = getEffectiveServiceTime(recentCompleted, reservation.agency.averageServiceTime || 10)

    const eta = calculateETA({
      peopleAhead: reservation.status === 'CALLED' ? 0 : peopleAhead,
      avgServiceTimeMinutes: effective.avgMinutes,
      activeCounters: Math.max(1, totalActiveCounters),
      historicalVarianceFactor: effective.varianceFactor,
      isPaused,
      historicalSampleSize: effective.sampleSize,
    })

    // Currently serving number
    // Task 24: 'SERVED' is not a status in the enum — the real in-progress
    // status is 'SERVING'. The ghost 'SERVED' entry made this query return
    // only CALLED tickets (SERVING excluded from "now serving").
    const currentServing = await db.reservation.findFirst({
      where: { agencyId, status: { in: ['CALLED', 'SERVING'] }, calledAt: { not: null } },
      orderBy: { calledAt: 'desc' },
      select: { displayNumber: true },
    })

    return c.json({
      success: true,
      tracking: {
        reservationId: reservation.id,
        displayNumber: reservation.displayNumber,
        status: reservation.status,
        position: reservation.status === 'CALLED' ? 1 : peopleAhead + 1,
        peopleAhead: reservation.status === 'CALLED' ? 0 : peopleAhead,
        currentServingNumber: currentServing?.displayNumber || '0',
        estimatedWaitRange: {
          minMinutes: eta.estimatedMinMinutes,
          maxMinutes: eta.estimatedMaxMinutes,
          confidence: eta.confidence,
        },
        agency: reservation.agency,
        service: reservation.service,
        isPaused,
        joinedAt: reservation.joinedAt,
        calledAt: reservation.calledAt,
      },
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

export const queueRoutes = app
