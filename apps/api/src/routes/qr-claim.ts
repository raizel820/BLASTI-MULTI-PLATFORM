/**
 * Module 4: O2O QR Bridge — QR Claim API Routes
 *
 * POST /api/qr-claim/claim     — Claim a reservation by scanning QR code (kiosk/agency)
 * POST /api/qr-claim/generate  — Generate a QR token for a reservation (customer)
 * GET  /api/qr-claim/verify/:token — Verify a QR token without claiming (preview)
 */

import { Hono } from 'hono'
import { db } from '@blasti/db'
import { requireAuth, authErrorResponse } from '../lib/auth'
import { generateImportToken, verifyQRToken } from '../lib/qr-token-service'
import { emitQueueEvent, emitReservationEvent, emitKioskEvent } from '../lib/realtime-emit'
import { recordSyncChangeNow } from '../lib/sync-helpers'
import { enforceRateLimit, KIOSK_RATE_LIMIT, GENERAL_RATE_LIMIT, isRateLimitError, rateLimitErrorResponse, recordSuccessfulRequest, recordFailedRequest } from '../lib/rate-limit'
import { assertOperational, checkPlanBenefit, planLimitResponse, resolveAgencyPlan } from '../lib/plan-benefits'

const app = new Hono()

// POST /qr-claim/generate — Generate a QR token for a reservation
app.post('/generate', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, GENERAL_RATE_LIMIT)

    const user = await requireAuth(c)
    if (!user) return authErrorResponse(c, 'Authentication required')

    const body = await c.req.json()
    const { reservationId } = body as { reservationId?: string }

    if (!reservationId) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'reservationId is required' }, 400)
    }

    // Find the reservation and verify ownership
    const reservation = await db.reservation.findUnique({
      where: { id: reservationId },
      include: {
        agency: { select: { id: true, name: true, nameAr: true, nameFr: true } },
        service: { select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true } },
      },
    })

    if (!reservation) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Reservation not found' }, 404)
    }

    // Verify the authenticated user owns this reservation
    if (reservation.userId !== user.id) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'You do not own this reservation' }, 403)
    }

    // Only allow QR generation for eligible statuses
    const eligibleStatuses = ['WAITING', 'DEFERRED_OFFLINE']
    if (!eligibleStatuses.includes(reservation.status)) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({
        success: false,
        error: `Cannot generate QR for reservation with status: ${reservation.status}`,
      }, 400)
    }

    // Generate the import token
    const customerId = reservation.userId || reservation.walkInCustomerName || ''
    const token = generateImportToken(reservation.id, reservation.agencyId, customerId)

    // Save the token to the reservation
    await db.reservation.update({
      where: { id: reservationId },
      data: { importToken: token },
    })

    if (clientIp) recordSuccessfulRequest(clientIp)

    return c.json({
      success: true,
      token,
      reservation: {
        id: reservation.id,
        displayNumber: reservation.displayNumber,
        status: reservation.status,
        queueNumber: reservation.queueNumber,
        agency: reservation.agency,
        service: reservation.service,
        joinedAt: reservation.joinedAt,
      },
    })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      // Rate limiting IS the punishment — a 429 must NOT also feed the
      // abuse blocker (10 failures/5min → 30-min IP lockout), otherwise a
      // single burst locks a legitimate user out of every public route.
      // Genuine business 4xxs (400/404) below still record failures.
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as 429)
    }
    const message = error instanceof Error ? error.message : 'Internal server error'
    console.error('[QR-Generate Error]', message)
    return c.json({ success: false, error: message }, 500)
  }
})

// POST /qr-claim/claim — Claim a reservation by scanning a QR code (kiosk/agency endpoint)
app.post('/claim', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, KIOSK_RATE_LIMIT)

    const body = await c.req.json()
    const { token, deviceId } = body as { token?: string; deviceId?: string }

    if (!token) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'token is required' }, 400)
    }

    if (!deviceId) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'deviceId is required' }, 400)
    }

    // Verify the QR token — 0.6.110 acceptance ladder (parity with the
    // import-walk-in route): strict HMAC+expiry verification FIRST, then an
    // exact STORED-token match so a QR pass generated earlier (or a printed
    // ticket scanned hours later) still claims. A regenerated token voids the
    // old QR because the stored importToken is replaced on regeneration.
    const payload = verifyQRToken(token)
    let reservation = payload
      ? await db.reservation.findUnique({
          where: { id: payload.reservationId },
          include: {
            agency: { select: { id: true, name: true, nameAr: true, nameFr: true, subscriptionStatus: true, subscriptionExpiresAt: true } },
            service: { select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true } },
            user: { select: { id: true, fullName: true } },
          },
        })
      : null
    if (!reservation) {
      reservation = await db.reservation.findFirst({
        where: { importToken: token },
        include: {
          agency: { select: { id: true, name: true, nameAr: true, nameFr: true, subscriptionStatus: true, subscriptionExpiresAt: true } },
          service: { select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true } },
          user: { select: { id: true, fullName: true } },
        },
      })
    }

    if (!reservation) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Reservation not found' }, 404)
    }

    // Verify the token matches the stored importToken (guards the ladder —
    // a claimed token MUST be the one currently stored on the reservation).
    if (reservation.importToken !== token) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Token does not match reservation' }, 400)
    }

    // Check if already claimed
    if (reservation.qrClaimedAt) {
      if (clientIp) recordSuccessfulRequest(clientIp)
      return c.json({
        success: false,
        error: 'already_claimed',
        message: 'This QR code has already been claimed',
        claimedAt: reservation.qrClaimedAt,
        claimedByDevice: reservation.qrClaimDeviceId,
      }, 409)
    }

    // Check status is eligible for claiming
    const claimableStatuses = ['WAITING', 'DEFERRED_OFFLINE']
    if (!claimableStatuses.includes(reservation.status)) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({
        success: false,
        error: `Reservation status '${reservation.status}' is not claimable`,
      }, 400)
    }

    // 0.6.142 benefits engine — the kiosk check-in runs on the agency's plan
    // (same dormant gate the queue routes got). The monthly-ticket cap only
    // applies to the claim that MATERIALIZES a not-yet-counted ticket:
    // DEFERRED_OFFLINE (created offline, enters the live count here). WAITING
    // tickets were already counted at join time (reservations.ts) — checking
    // them again would 402 a legit QR claim whenever the cap is hit later in
    // the same month. Plan-limit denials return the standard 402 envelope and
    // are NOT recorded as rate-limit failures (a dormant/limited agency must
    // never trip the abuse lockout by scanning its own valid QR passes).
    // 0.6.163 — FREE-TIER TICKETING ALLOWANCE: a never-paid FREE agency can
    // issue tickets, so its customers must also be able to CHECK IN the
    // tickets they hold — the dormant gate runs with the resolved plan row.
    // The materializing-cap check below (DEFERRED_OFFLINE) still applies.
    const claimPlanRes = await resolveAgencyPlan(reservation.agencyId)
    const claimOp = assertOperational(reservation.agency, claimPlanRes?.plan ?? null)
    if (!claimOp.ok) {
      return planLimitResponse(claimOp)
    }
    if (reservation.status === 'DEFERRED_OFFLINE') {
      const claimTickets = await checkPlanBenefit(reservation.agencyId, 'monthlyTickets')
      if (!claimTickets.ok) {
        return planLimitResponse(claimTickets)
      }
    }

    // Mark the reservation as claimed and checked-in.
    // Task 24: KEEP the status as-is (WAITING). The old code flipped it to
    // 'CONFIRMED' — a status that exists in NO enum and NO queue query — so a
    // customer scanning their QR pass at the kiosk VANISHED from the agency
    // queue AND from their own active-tickets list. Claiming = recording
    // qrClaimedAt/qdClaimDeviceId only; the ticket stays in line.
    const now = new Date()
    await db.reservation.update({
      where: { id: reservation.id },
      data: {
        qrClaimedAt: now,
        qrClaimDeviceId: deviceId,
      },
    })
    // Task 24: feed the change so DESKTOP agencies sync the claim state too
    try {
      await recordSyncChangeNow({ agencyId: reservation.agencyId, model: 'Reservation', recordId: reservation.id, operation: 'update' })
    } catch (syncErr) {
      console.warn('[QR-Claim] Failed to record sync change:', syncErr)
    }

    // Emit real-time events to agency room
    // 0.6.127 — fire-and-forget (parallel): three awaited loopback emits with
    // 3s timeouts each could block the claim response ~9s if the realtime
    // service stalls. The claim is already committed — deliver in background.
    void Promise.all([
      emitQueueEvent('queue:updated', reservation.agencyId, {
        action: 'qr_claimed',
        reservationId: reservation.id,
        ticketNumber: reservation.displayNumber,
        deviceId,
      }),
      emitReservationEvent('reservation:updated', reservation.agencyId, reservation.userId || undefined, {
        reservationId: reservation.id,
        status: reservation.status,
        qrClaimedAt: now.toISOString(),
      }),
      // Task 24: fixed arity — the old call passed ('kiosk:update', agencyId, data)
      // to emitKioskEvent(agencyId, data), landing the event in room 'kiosk:kiosk:update'
      emitKioskEvent(reservation.agencyId, {
        action: 'qr_claimed',
        reservationId: reservation.id,
        ticketNumber: reservation.displayNumber,
      }),
    ]).catch((emitErr) => {
      console.warn('[QR-Claim] Failed to emit realtime event:', emitErr)
    })

    if (clientIp) recordSuccessfulRequest(clientIp)

    return c.json({
      success: true,
      message: 'Reservation claimed successfully',
      reservation: {
        id: reservation.id,
        displayNumber: reservation.displayNumber,
        status: reservation.status,
        queueNumber: reservation.queueNumber,
        agency: reservation.agency,
        service: reservation.service,
        user: reservation.user,
        joinedAt: reservation.joinedAt,
        qrClaimedAt: now.toISOString(),
        qrClaimDeviceId: deviceId,
      },
    })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      // Rate limiting IS the punishment — a 429 must NOT also feed the
      // abuse blocker (10 failures/5min → 30-min IP lockout), otherwise a
      // single burst locks a legitimate user out of every public route.
      // Genuine business 4xxs (400/404) below still record failures.
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as 429)
    }
    const message = error instanceof Error ? error.message : 'Internal server error'
    console.error('[QR-Claim Error]', message)
    return c.json({ success: false, error: message }, 500)
  }
})

// GET /qr-claim/verify/:token — Verify a QR token without claiming (preview)
app.get('/verify/:token', async (c) => {
  let clientIp: string | undefined
  try {
    clientIp = enforceRateLimit(c, GENERAL_RATE_LIMIT)

    const token = c.req.param('token')
    if (!token) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Token is required' }, 400)
    }

    // Verify the QR token — 0.6.110 ladder (parity with /claim and
    // import-walk-in): strict HMAC first, then the exact stored-token match
    // so an older-but-current QR pass previews instead of "expired".
    const payload = verifyQRToken(token)
    let reservation = payload
      ? await db.reservation.findUnique({
          where: { id: payload.reservationId },
          include: {
            agency: { select: { id: true, name: true, nameAr: true, nameFr: true, category: true } },
            service: { select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true } },
            user: { select: { id: true, fullName: true } },
          },
        })
      : null
    if (!reservation) {
      reservation = await db.reservation.findFirst({
        where: { importToken: token },
        include: {
          agency: { select: { id: true, name: true, nameAr: true, nameFr: true, category: true } },
          service: { select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true } },
          user: { select: { id: true, fullName: true } },
        },
      })
    }

    if (!reservation) {
      if (clientIp) recordFailedRequest(clientIp)
      return c.json({ success: false, error: 'Reservation not found', valid: false }, 200)
    }

    if (clientIp) recordSuccessfulRequest(clientIp)

    return c.json({
      success: true,
      valid: true,
      alreadyClaimed: !!reservation.qrClaimedAt,
      preview: {
        id: reservation.id,
        displayNumber: reservation.displayNumber,
        status: reservation.status,
        queueNumber: reservation.queueNumber,
        agency: reservation.agency,
        service: reservation.service,
        customerName: reservation.user?.fullName || reservation.walkInCustomerName || null,
        joinedAt: reservation.joinedAt,
        claimedAt: reservation.qrClaimedAt,
      },
    })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      // Rate limiting IS the punishment — a 429 must NOT also feed the
      // abuse blocker (10 failures/5min → 30-min IP lockout), otherwise a
      // single burst locks a legitimate user out of every public route.
      // Genuine business 4xxs (400/404) below still record failures.
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as 429)
    }
    const message = error instanceof Error ? error.message : 'Internal server error'
    console.error('[QR-Verify Error]', message)
    return c.json({ success: false, error: message }, 500)
  }
})

export const qrClaimRoutes = app
