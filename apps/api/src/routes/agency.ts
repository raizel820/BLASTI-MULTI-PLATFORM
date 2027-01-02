import { Hono, type Context } from 'hono'
import { db } from '@blasti/db'
import { requireAuth, requireAgencyAccess, requireResourceOwnership, resolveUserAgencyId, authErrorResponse, verifyAgencyOwnership, requireAgencyAuthority, getAgencyAuthority, STAFF_PERMISSION_KEYS, AuthError, type StaffPermission, type SessionUser } from '../lib/auth'
// Task 5-a (0.6.120) — staff consent ledger (Law 18-07) + client IP capture.
import { recordUserConsents } from '../lib/legal-server'
import { recordServiceCompletion } from '../lib/duration-stats'
import { checkClosingTimeGate, evaluateAndUpdateClosingAutoStop } from '../lib/closing-time-gate'
import { pdpScrubTicketRows } from '../lib/pdp-mode'
import { getClientIp } from '../lib/rate-limit'
import { validateBody, createAnnouncementSchema, createBranchSchema, updateBranchSchema, createCounterSchema, updateCounterSchema, updateAgencyProfileSchema, updateAgencySettingsSchema, createServiceSchema, updateServiceSchema, updateStaffSchema, createStaffSchema, createReviewSchema, subscriptionPaySchema, subscriptionUnsubscribeSchema, updateWorkingHoursSchema, createHardwareOrderSchema, createEnterpriseRequestSchema } from '../lib/validations'
import { servicePolicyPriceViolation, getServicePolicyForCategory } from './admin-service-policies'
import { emitQueueEvent, emitNotificationEvent, emitKioskEvent, emitReservationEvent, emitAgencyEvent, emitStaffEvent, emitCounterEvent } from '../lib/realtime-emit'
// 0.6.126 — data-only FCM turn-call push (call-style lock-screen alert
// rendered by BlastiFirebaseMessagingService when the app is closed/locked).
import { sendTurnCallPush } from '../lib/notification-router'
// Task 2-a — shared waiting/callable criteria: the queue list, the stats count
// and call-next MUST evaluate the SAME predicate or the staff UI reports
// "customer waiting" while call-next reports "No customers waiting". These
// helpers wrap lib/queue-scheduler.ts shouldSkipForPreferredTime — the
// scheduler itself is no longer imported per-route.
import { partitionWaiting, pickNextCallable, scheduledReason, todayLocalDateString, WAITING_CRITERIA_SELECT } from '../lib/queue-waiting'
// Task 2-a — every queue mutation invalidates the public cache tags that
// expose reservation-derived numbers (/api/stats, /api/agencies waitingCount).
import { invalidateResponseCacheTag } from '../lib/response-cache'
import { checkRateLimit, RateLimitError, QUEUE_RATE_LIMIT } from '../lib/rate-limit'
import { getTodayStart, getTodayEnd } from '../lib/date-utils'
// 0.7.14 — trilingual notification copy builders (ar|fr|en pipe format).
import { reservationCancelledByAgencyCopy, reservationCompletedCopy, reservationNoShowCopy, queueStatusUpdatedCopy, reservationStatusRealtimeCopy } from '../lib/notification-copy'
import { SETTLED_TRANSACTION_STATUSES } from '../lib/enums'
import { computePeriodDiscount, computeUpgradeCredit } from '../lib/subscription-proration'
import { hashPassword } from '../lib/password'
import { calculateETA, getEffectiveServiceTime } from '../lib/eta-calculator'
import { z } from 'zod'
import QRCode from 'qrcode'
import { recordSyncChange, recordSyncChangeNow } from '../lib/sync-helpers'
import { appendTxEvent } from '../lib/tx-log'
// UNIFIED QUEUE — atomic next-ticket claiming (the ONE shared implementation
// for every call-next surface: DB-level mutual exclusion, staff+counter
// assignment in a single transaction, automatic concurrent-operation retry)
// and the shared transaction retry wrapper for status-update conflicts.
import { claimNextTicket } from '../lib/queue-claim'
import { withTxRetry } from '../lib/tx-retry'
// Task 4-a — authoritative queue mutations land in the unified queue event
// stream (appendQueueEvent never throws; additive logging only).
import { appendQueueEvent, readQueueEntries } from '../lib/queue-event-log'
// r21-7 — counter CONTROL engine: atomic claim / heartbeat / release /
// transfer + takeover-request lifecycle (lib encodes the state machine;
// these routes are its HTTP surface).
import {
  claimCounterControl,
  releaseCounterControl,
  counterControlHeartbeat,
  transferCounterControl,
  releaseAllUserControl,
  canBypassCounterApproval,
} from '../lib/counter-control'
import { normalizeRecordFileUrls } from '../lib/file-url'
import { enqueueUserNameTranslation, enqueueEntityNameTranslations } from '../lib/translation-agent'
// 0.6.54 — phone-uniqueness rules (user↔agency) + the phone-options picker.
import { assertAgencyPhoneUsable, assertUserPhoneNotAgencyConflicting, getAgencyPhoneOptions } from '../lib/phone-contacts'
// UID-0.6.14 — immutable per-user identifier ({TYPE}-{WILAYA}-{SEQ}).
import { assignUidToUser } from '../lib/uid-generator'
// Agencies Management — category/specialty validation + payload enrichment.
import { attachSpecialties, categorySlugError, getActiveSpecialtyMap, parseSpecialtyIds, serializeSpecialtyIds, specialtyIdsError } from '../lib/categories'
import { computeAnalyticsDashboard, DASHBOARD_PERIODS, round1, type DashboardPeriod } from '../lib/analytics-dashboard'
// 0.6.142 — subscription BENEFITS ENGINE: plan-limit + dormant gates (lib
// encodes the limits; these routes are its HTTP enforcement surface).
import { assertOperational, checkPlanBenefit, isSubscriptionOperational, planLimitResponse, requireQueueSubscription, resolveAgencyPlan, type AnalyticsLevel } from '../lib/plan-benefits'
// 0.6.164 — per-account-type verification matrix (staff phone requirement).
import { getVerificationMode } from '../lib/verification-service'
import {
  aggregateReservations,
  aggregateRatings,
  groupReservationStats,
  resolvePeriodFromQuery,
  resolvedWindowPayload,
  rateOf,
  hoursSpan,
} from '../lib/analytics-engine'
// Task 51 — Agency Location & Maps: location pair rule + timestamp stamping
import { buildAgencyLocationPatch } from '../lib/map-settings'

const app = new Hono()

// ─── Subscription expiry helper ──────────────────────────────────────────────
//
// Checks if an agency's subscription has expired and, if so, lazily flips the
// subscriptionStatus to 'EXPIRED' in the DB (so the rest of the app — agency
// dashboard, queue routes, kiosk — sees a consistent state without needing a
// cron job). Also returns human-friendly fields (daysRemaining, isExpiringSoon)
// that the subscription page renders directly.

async function checkSubscriptionExpiry(agencyId: string) {
  const agency = await db.agency.findUnique({
    where: { id: agencyId },
    select: {
      subscriptionStatus: true,
      subscriptionStartsAt: true,
      subscriptionExpiresAt: true,
      subscriptionTier: true,
      subscriptionPlanId: true,
    },
  })

  if (!agency) return null

  const now = new Date()
  const isExpired = agency.subscriptionExpiresAt
    ? agency.subscriptionExpiresAt < now
    : false

  // Auto-update status to EXPIRED if the expiry date has passed
  if (isExpired && agency.subscriptionStatus === 'ACTIVE') {
    await db.agency.update({
      where: { id: agencyId },
      data: { subscriptionStatus: 'EXPIRED' },
    })
    agency.subscriptionStatus = 'EXPIRED'
  }

  // Calculate days remaining (null = no expiry / ONE_TIME plan)
  let daysRemaining: number | null = null
  let isExpiringSoon = false
  if (agency.subscriptionExpiresAt) {
    const diffMs = agency.subscriptionExpiresAt.getTime() - now.getTime()
    daysRemaining = Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)))
    isExpiringSoon = daysRemaining <= 7 && daysRemaining > 0
  }

  return {
    status: agency.subscriptionStatus,
    isExpired,
    isExpiringSoon,
    daysRemaining,
    subscriptionStartsAt: agency.subscriptionStartsAt?.toISOString() ?? null,
    subscriptionExpiresAt: agency.subscriptionExpiresAt?.toISOString() ?? null,
    subscriptionTier: agency.subscriptionTier,
  }
}

// ─── Subscription gate helper ────────────────────────────────────────────────
//
// Single source of truth for "can this agency use paid/queue features?".
// Keyed on subscriptionStatus ONLY — never on plan/tier (a FREE plan with an
// ACTIVE status is fully functional). TRIAL counts as active, matching the
// /api/queue/* gates in queue.ts so both stacks behave identically.
// complete/no-show/cancel (PATCH /agency/queue/:id) stays intentionally
// UNGATED so in-flight customers can finish during expiry grace.
export function hasActiveSubscription(status: string | null | undefined): boolean {
  return status === 'ACTIVE' || status === 'TRIAL'
}

// ─── 0.6.142 — analytics tier gate (benefits engine) ─────────────────────────
// Maps the plan's analyticsLevel onto the endpoint tier (BASIC < ADVANCED <
// FULL; plan missing = fail-open, per the checkPlanLimit convention). Also
// runs the dormant gate — analytics are operational endpoints. Returns a
// ready-to-return 402 Response when denied, null when allowed.
async function analyticsGate(
  agencyId: string,
  required: AnalyticsLevel,
): Promise<Response | null> {
  const agencyRow = await db.agency.findUnique({
    where: { id: agencyId },
    select: { subscriptionStatus: true, subscriptionExpiresAt: true },
  })
  if (!agencyRow) return null // fail-open: agency vanished mid-request
  const op = assertOperational(agencyRow)
  if (!op.ok) return planLimitResponse(op)
  const gate = await checkPlanBenefit(agencyId, 'analytics', { required })
  return gate.ok ? null : planLimitResponse(gate)
}

// ─── Subscription plan limit helper (Task 35, extended in Task 37) ────────
//
// Enforces the per-plan resource limits (SubscriptionPlan.maxBranches /
// maxStaff / maxServices / maxActiveReservations). -1 means unlimited
// (PREMIUM). The plan is resolved from the agency's subscriptionPlanId; when
// missing it falls back to the built-in FREE plan row. If no plan row exists
// at all the check fails OPEN — a missing catalog must never block core
// business operations.
//
// Kinds:
//  - 'branches'       counts every branch row (a deactivated branch still
//                     occupies a slot)
//  - 'staff'          counts ACTIVE roster rows only (deactivated members
//                     free their seat)
//  - 'services'       counts ACTIVE services (DELETE /services soft-deletes
//                     by flipping isActive:false, so deleted services free
//                     their slot)
//  - 'reservations'   a CONFIG cap, not a count cap: nothing is counted.
//                     Pass the PROPOSED capacity as `proposed` — the check
//                     rejects values greater than plan.maxActiveReservations.
//                     Without `proposed` it always passes (the caller is only
//                     asking whether a cap exists).
async function checkPlanLimit(
  agencyId: string,
  kind: 'branches' | 'staff' | 'services' | 'reservations',
  proposed?: number,
): Promise<{ ok: true } | { ok: false; limit: number; current: number; message: string }> {
  const agency = await db.agency.findUnique({
    where: { id: agencyId },
    select: { subscriptionPlanId: true },
  })
  if (!agency) return { ok: true }

  let plan = agency.subscriptionPlanId
    ? await db.subscriptionPlan.findUnique({ where: { id: agency.subscriptionPlanId } })
    : null
  if (!plan) {
    plan = await db.subscriptionPlan.findFirst({ where: { name: 'FREE' } })
  }
  if (!plan) return { ok: true }

  const limit =
    kind === 'branches'
      ? plan.maxBranches
      : kind === 'staff'
        ? plan.maxStaff
        : kind === 'services'
          ? plan.maxServices
          : plan.maxActiveReservations
  if (limit === null || limit === undefined || limit === -1) return { ok: true }

  if (kind === 'reservations') {
    // Config cap: compare the proposed capacity against the plan limit —
    // no DB count involved.
    if (proposed !== undefined && proposed > limit) {
      return {
        ok: false,
        limit,
        current: proposed,
        message: `Your ${plan.displayName} plan allows up to ${limit} active reservations. Upgrade your subscription to raise the limit.`,
      }
    }
    return { ok: true }
  }

  const current =
    kind === 'branches'
      ? await db.branch.count({ where: { agencyId } })
      : kind === 'services'
        ? await db.service.count({ where: { agencyId, isActive: true } })
        : await db.agencyStaff.count({ where: { agencyId, isActive: true } })

  if (current >= limit) {
    const label =
      kind === 'branches' ? 'branches' : kind === 'services' ? 'services' : 'staff members'
    return {
      ok: false,
      limit,
      current,
      message: `Your ${plan.displayName} plan allows up to ${limit} ${label}. Upgrade your subscription to add more.`,
    }
  }
  return { ok: true }
}

// ─── Task 37-c: 2-tier staff authority helpers ────────────────────────────
//
// Authority model (user-facing):
//   OWNER       — bypasses everything (Agency.ownerId). SUPER_ADMIN likewise.
//   MANAGER     — owner-like, but the owner can LIMIT the manager's grants to:
//                 canCreateBranches / canDeleteBranches /
//                 canPurchaseSubscription / canManageSubscription (+ the
//                 pre-existing booleans like canManageProfile).
//   STAFF       — ALWAYS-SHARED authorities only: occupy a counter, manage the
//                 queue (canManageQueue, default true), see statistics
//                 (canViewAnalytics, default true).
// The STAFF MEMBER (never the owner) decides which counter to occupy —
// see the /counters/:counterId/occupy|release endpoints below.

/** Tier defaults written to the normalized boolean columns (+ legacy JSON). */
const STAFF_TIER_DEFAULTS: Record<'STAFF' | 'MANAGER', Record<StaffPermission, boolean>> = {
  STAFF: {
    canManageQueue: true,
    canViewAnalytics: true,
    canManageServices: false,
    canManageStaff: false,
    canManageBranches: false,
    canManageWorkingHours: false,
    canExportData: false,
    canManageProfile: false,
    canCreateBranches: false,
    canDeleteBranches: false,
    canPurchaseSubscription: false,
    canManageSubscription: false,
  },
  MANAGER: {
    canManageQueue: true,
    canViewAnalytics: true,
    canCreateBranches: true,
    canDeleteBranches: true,
    canPurchaseSubscription: true,
    canManageSubscription: true,
    canManageProfile: true,
    canManageServices: false,
    canManageStaff: false,
    canManageBranches: false,
    canManageWorkingHours: false,
    canExportData: false,
  },
}

/** OWNER-tier AgencyStaff rows get MANAGER defaults (real owners bypass via Agency.ownerId). */
function tierDefaultsForRole(role: string): Record<StaffPermission, boolean> {
  return role === 'STAFF' ? { ...STAFF_TIER_DEFAULTS.STAFF } : { ...STAFF_TIER_DEFAULTS.MANAGER }
}

/** Parse the legacy permissions JSON defensively (corrupt string → {}). */
function parseLegacyPermissions(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const parsed = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

/** Pick only known StaffPermission booleans out of an arbitrary object (ignore unknown keys). */
function pickKnownPermissions(input: unknown): Partial<Record<StaffPermission, boolean>> {
  const out: Partial<Record<StaffPermission, boolean>> = {}
  if (typeof input !== 'object' || input === null) return out
  for (const key of STAFF_PERMISSION_KEYS) {
    const value = (input as Record<string, unknown>)[key]
    if (typeof value === 'boolean') out[key] = value
  }
  return out
}

/**
 * Queue authority + counter-CONTROL gate (Task 37-c, r21-7 semantics,
 * r23 enforcement parity with the never-wired enforceCounterControlGate).
 *
 * r23 — THE COUNTER GATE IS NOW ENFORCED FOR EVERY AGENCY ACCOUNT, THE OWNER
 * INCLUDED (the historic `isOwner → ok` bypass let call-next/walk-ins run
 * with no claimed counter, which is exactly the "counter logic not applied"
 * report):
 *   - SUPER_ADMIN keeps the platform-operator bypass.
 *   - Staff need the ALWAYS-SHARED canManageQueue authority.
 *   - COUNTER_SETUP_REQUIRED   — the agency has no ACTIVE counter at all:
 *     create (and then claim) one before managing any queue.
 *   - COUNTER_CONTROL_REQUIRED — counters exist but the caller controls none
 *     (legacyError OCCUPY_COUNTER_FIRST kept for the pre-existing UI toasts).
 *   - counterId provided → that counter MUST be CONTROLLED by the caller.
 * On success the caller's controlled counter id rides back as
 * `controlledCounterId` so queue routes can bind the ticket to the caller's
 * desk when the request omitted one.
 */
export async function enforceQueueStaffAuthority(
  user: SessionUser,
  agencyId: string,
  counterId?: string | null,
): Promise<{ ok: true; controlledCounterId: string | null } | { ok: false; status: number; error: string; legacyError?: string }> {
  if (user.role === 'SUPER_ADMIN') return { ok: true, controlledCounterId: null }

  const authority = await getAgencyAuthority(user.id, agencyId)
  // The owner has no AgencyStaff row — they skip the staff-permission check
  // but NOT the counter-CONTROL checks below (r23).
  if (!authority.isOwner && (!authority.staffId || !authority.permissions.canManageQueue)) {
    return { ok: false, status: 403, error: 'PERMISSION_DENIED:canManageQueue' }
  }

  // r23 — setup gate: no ACTIVE counter configured anywhere in the agency →
  // there is nothing to claim and no desk to serve from.
  const activeCounters = await db.counter.count({
    where: { branch: { agencyId }, isActive: true },
  })
  if (activeCounters === 0) {
    return { ok: false, status: 403, error: 'COUNTER_SETUP_REQUIRED' }
  }

  // r21-7 — CONTROL (not raw occupation): the caller must CONTROL the exact
  // counter when one is passed, else CONTROL any active agency counter.
  if (counterId) {
    const counter = await db.counter.findFirst({
      where: { id: counterId, branch: { agencyId }, isActive: true, controlledByUserId: user.id },
      select: { id: true },
    })
    if (!counter) {
      return { ok: false, status: 403, error: 'COUNTER_CONTROL_REQUIRED', legacyError: 'OCCUPY_COUNTER_FIRST' }
    }
    return { ok: true, controlledCounterId: counter.id }
  }

  const controlled = await db.counter.findFirst({
    where: { controlledByUserId: user.id, branch: { agencyId }, isActive: true },
    select: { id: true },
  })
  if (!controlled) {
    return { ok: false, status: 403, error: 'COUNTER_CONTROL_REQUIRED', legacyError: 'OCCUPY_COUNTER_FIRST' }
  }
  return { ok: true, controlledCounterId: controlled.id }
}

/** Standard 403 body for the queue gate — carries the legacy alias when present. */
export function queueGateErrorBody(gate: { error: string; legacyError?: string }): Record<string, unknown> {
  return {
    success: false,
    error: gate.error,
    ...(gate.legacyError ? { legacyError: gate.legacyError } : {}),
  }
}

// ─── Phase 2c: Cross-tenant agencyId ownership verification ─────────────────
//
// Prevents a staff member of Agency A from accessing/modifying Agency B's data
// by sending a different agencyId in the request body/params.
//
// While `requireAgencyAccess` already performs a DB-level ownership check via
// `verifyAgencyOwnership`, this helper provides an explicit, clearly documented
// second layer of defense-in-depth. It is called in every agency route that
// accepts an agencyId from the request.
//
async function ensureAgencyIdOwnership(
  c: import('hono').Context,
  requestedAgencyId: string,
): Promise<void> {
  const user = await requireAuth(c)
  // SUPER_ADMIN may access any agency — no ownership restriction
  if (user.role === 'SUPER_ADMIN') return
  // Customers should never reach agency routes (requireAgencyAccess blocks them)
  if (user.role === 'CUSTOMER') return
  // DB-level ownership check: verifies the user actually belongs to this agency
  const ownership = await verifyAgencyOwnership(user.id, requestedAgencyId)
  if (!ownership) {
    console.warn(
      `[SECURITY] Cross-tenant attempt: user=${user.id} role=${user.role} ` +
      `tried to access agencyId=${requestedAgencyId}`,
    )
    throw new AuthError('You do not have access to this agency', 403)
  }
}

// ─── agency/activity ──────────────────────────────────────────────────────────

app.get('/activity', async (c) => {
  try {
    let agencyId = c.req.query('agencyId')

    // Fall back to session user's agencyId if not provided
    if (!agencyId) {
      const user = await requireAuth(c)
      agencyId = await resolveUserAgencyId(user)
      if (!agencyId) {
        return c.json({ success: false, error: 'agencyId is required' }, 400)
      }
    } else {
      // Phase 2c: Explicit ownership check when agencyId comes from the request
      await ensureAgencyIdOwnership(c, agencyId)
    }

    await requireAgencyAccess(c, agencyId)

    // Fetch recent reservations with user info, limited to last 10
    const reservations = await db.reservation.findMany({
      where: { agencyId },
      include: {
        user: {
          select: { id: true, fullName: true, username: true },
        },
        service: {
          select: { name: true, nameAr: true, nameFr: true },
        },
      },
      orderBy: { joinedAt: 'desc' },
      take: 10,
    })

    // Transform into activity events
    const events = reservations.map((r) => {
      let eventType: string
      let eventKey: string

      switch (r.status) {
        case 'WAITING':
          eventType = 'joined'
          eventKey = 'customerJoinedQueue'
          break
        case 'CALLED':
          eventType = 'called'
          eventKey = 'customerWasCalled'
          break
        case 'COMPLETED':
          eventType = 'completed'
          eventKey = 'customerCompletedService'
          break
        case 'CANCELLED':
          eventType = 'cancelled'
          eventKey = 'customerCancelledRes'
          break
        case 'NO_SHOW':
          eventType = 'cancelled'
          eventKey = 'customerCancelledRes'
          break
        default:
          eventType = 'joined'
          eventKey = 'customerJoinedQueue'
      }

      return {
        id: r.id,
        eventType,
        eventKey,
        customerName: r.user?.fullName || r.user?.username || 'Unknown',
        queueNumber: r.displayNumber || r.queueNumber,
        timestamp: r.joinedAt,
        serviceName: r.service?.name,
      }
    })

    // 0.7.00 PDP — booking/ticket cards show the TICKET NUMBER only (no
    // customer names/phones anywhere in agency surfaces while the mode is on).
    return c.json({ success: true, events: await pdpScrubTicketRows(events) })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/analytics ─────────────────────────────────────────────────────────

app.get('/analytics', async (c) => {
  try {
    let agencyId = c.req.query('agencyId')
    // Fall back to session user's agencyId if not provided
    if (!agencyId) {
      const user = await requireAuth(c)
      agencyId = await resolveUserAgencyId(user)
      if (!agencyId) {
        return c.json({ error: 'agencyId required' }, 400)
      }
    } else {
      // Phase 2c: Explicit ownership check when agencyId comes from the request
      await ensureAgencyIdOwnership(c, agencyId)
    }

    await requireAgencyAccess(c, agencyId)

    // 0.6.142 benefits engine — per-service wait/rating stats are BASIC.
    const analyticsTierGate = await analyticsGate(agencyId, 'BASIC')
    if (analyticsTierGate) return analyticsTierGate

    const agency = await db.agency.findUnique({ where: { id: agencyId } })
    if (!agency) {
      return c.json({ error: 'Agency not found' }, 404)
    }

    // Last 7 days range
    const now = new Date()
    const sevenDaysAgo = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000)

    // Get completed reservations from last 7 days with calledAt
    const completedReservations = await db.reservation.findMany({
      where: {
        agencyId,
        status: 'COMPLETED',
        calledAt: { not: null },
        completedAt: { gte: sevenDaysAgo, lte: now },
      },
      include: {
        service: {
          select: { id: true, name: true, nameAr: true, nameFr: true },
        },
      },
    })

    // Group by serviceId
    const serviceMap = new Map<string, {
      serviceId: string
      serviceName: string
      serviceNameAr?: string
      serviceNameFr?: string
      totalWaitMs: number
      totalServed: number
      totalRating: number
      ratedCount: number
    }>()

    for (const r of completedReservations) {
      const existing = serviceMap.get(r.serviceId)
      const waitMs = r.calledAt ? r.completedAt!.getTime() - r.joinedAt.getTime() : 0
      const rating = r.rating ?? 0

      if (existing) {
        existing.totalWaitMs += waitMs
        existing.totalServed += 1
        if (rating > 0) {
          existing.totalRating += rating
          existing.ratedCount += 1
        }
      } else {
        serviceMap.set(r.serviceId, {
          serviceId: r.serviceId,
          serviceName: r.service.name,
          serviceNameAr: r.service.nameAr ?? undefined,
          serviceNameFr: r.service.nameFr ?? undefined,
          totalWaitMs: waitMs,
          totalServed: 1,
          totalRating: rating > 0 ? rating : 0,
          ratedCount: rating > 0 ? 1 : 0,
        })
      }
    }

    const services = Array.from(serviceMap.values()).map((s) => ({
      serviceId: s.serviceId,
      serviceName: s.serviceName,
      serviceNameAr: s.serviceNameAr,
      serviceNameFr: s.serviceNameFr,
      avgWaitTime: s.totalServed > 0 ? Math.round(s.totalWaitMs / s.totalServed / 60000) : 0, // in minutes
      totalServed: s.totalServed,
      avgRating: s.ratedCount > 0 ? Math.round((s.totalRating / s.ratedCount) * 10) / 10 : 0,
    }))

    // Sort by total served descending
    services.sort((a, b) => b.totalServed - a.totalServed)

    return c.json({ services })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/announcements ─────────────────────────────────────────────────────

// GET: List active announcements for an agency
app.get('/announcements', async (c) => {
  try {
    const agencyId = c.req.query('agencyId')

    if (!agencyId) {
      return c.json({ error: 'Agency ID required' }, 400)
    }

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    await requireAgencyAccess(c, agencyId)

    const announcements = await db.announcement.findMany({
      where: {
        agencyId,
        isActive: true,
        OR: [
          { expiresAt: null },
          { expiresAt: { gt: new Date() } },
        ],
      },
      orderBy: { createdAt: 'desc' },
      take: 10,
    })

    return c.json({ announcements })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST: Create a new announcement
app.post('/announcements', async (c) => {
  try {
    const body = await c.req.json()
    const validation = validateBody(createAnnouncementSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId, message, type, expiresAt } = validation.data

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    await requireAgencyAccess(c, agencyId)

    const announcement = await db.announcement.create({
      data: {
        agencyId,
        message,
        type: type || 'INFO',
        expiresAt: expiresAt ? new Date(expiresAt) : null,
      },
    })

    // Task 44: explicit SyncChange capture — see POST /branches note.
    try {
      await recordSyncChangeNow({ agencyId, model: 'Announcement', recordId: announcement.id, operation: 'create' })
    } catch { /* capture must never fail the business write */ }

    return c.json({ success: true, announcement })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// DELETE: Delete an announcement
app.delete('/announcements', async (c) => {
  try {
    const id = c.req.query('id')

    if (!id) {
      return c.json({ error: 'Announcement ID required' }, 400)
    }

    // Verify the announcement belongs to the user's agency
    const announcement = await db.announcement.findUnique({ where: { id } })
    if (!announcement) {
      return c.json({ error: 'Announcement not found' }, 404)
    }

    await requireAgencyAccess(c, announcement.agencyId)

    await db.announcement.delete({
      where: { id },
    })

    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/branches ──────────────────────────────────────────────────────────

// GET /agency/branches?agencyId=xxx
app.get('/branches', async (c) => {
  try {
    const agencyId = c.req.query('agencyId')
    if (!agencyId) {
      return c.json({ success: false, error: 'agencyId is required' }, 400)
    }

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    await requireAgencyAccess(c, agencyId)

    const branches = await db.branch.findMany({
      where: { agencyId },
      include: {
        _count: { select: { counters: true, staff: true } },
      },
      orderBy: [{ isMain: 'desc' }, { name: 'asc' }],
    })

    return c.json({ success: true, branches })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /agency/counters?agencyId= — agency-wide counter list.
// The desktop's startup diagnostics/initial import probes this endpoint;
// previously only the per-branch variant (/branches/:id/counters) existed
// and the desktop received HTTP 404 during validation.
app.get('/counters', async (c) => {
  try {
    const agencyId = c.req.query('agencyId')
    if (!agencyId) {
      return c.json({ success: false, error: 'agencyId is required' }, 400)
    }

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    await requireAgencyAccess(c, agencyId)

    const counters = await db.counter.findMany({
      where: { branch: { agencyId } },
      include: {
        staff: { include: { user: { select: { fullName: true, username: true } } } },
        currentReservation: { select: { id: true, displayNumber: true, status: true } },
        // 0.6.105 — branch object rides along so the owner/staff device-manager
        // "Paired PC devices" section can group counters per branch in ONE call.
        branch: { select: { id: true, name: true, nameAr: true, nameFr: true } },
        // r21-7 — the counter's assigned (specialty) services + CONTROL state
        // (controlledByUserId/controlHeartbeatAt ride along as scalar columns).
        counterServices: {
          select: { serviceId: true, service: { select: { id: true, name: true, nameAr: true, nameFr: true } } },
        },
      },
      orderBy: { number: 'asc' },
    })

    // r21-7 — resolve the controller display names (the control columns are
    // plain strings, no FK relation to join in Prisma).
    const controllerIds = [...new Set(counters.map((c) => c.controlledByUserId).filter((v): v is string => !!v))]
    const controllerUsers = controllerIds.length > 0
      ? await db.user.findMany({ where: { id: { in: controllerIds } }, select: { id: true, fullName: true, username: true } })
      : []
    const controllerNames = new Map(controllerUsers.map((u) => [u.id, u.fullName || u.username || null]))

    const enrichedCounters = counters.map((c) => ({
      ...c,
      controlledByName: c.controlledByUserId
        ? controllerNames.get(c.controlledByUserId) ?? null
        : null,
    }))

    return c.json({ success: true, counters: enrichedCounters })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /agency/branches
app.post('/branches', async (c) => {
  try {
    const body = await c.req.json()
    const agencyId = body.agencyId as string | undefined
    if (!agencyId) {
      return c.json({ success: false, error: 'agencyId is required' }, 400)
    }

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    await requireAgencyAccess(c, agencyId)

    // Task 37-c: 2-tier authority — a manager/staff member may create a branch
    // ONLY when the owner granted canCreateBranches (owner/SUPER_ADMIN pass).
    await requireAgencyAuthority(c, agencyId, 'canCreateBranches')

    // Task 31 bug 5 + 0.6.164 — branch creation is a QUEUE feature, gated by
    // the plan-driven subscription gate (ACTIVE/TRIAL — or a plan whose
    // dormantOperations flag is ON, which is how a never-paid FREE agency
    // gets to use its maxBranches=1 benefit). The plan's maxBranches limit
    // below stays the real ceiling.
    const branchGate = await requireQueueSubscription(agencyId)
    if (!branchGate.ok) {
      return c.json(
        { success: false, error: branchGate.message, code: branchGate.code },
        branchGate.status as any
      )
    }

    // Task 35: enforce the subscription plan's branch limit (maxBranches,
    // -1 = unlimited) on top of the status gate above.
    const branchLimit = await checkPlanLimit(agencyId, 'branches')
    if (!branchLimit.ok) {
      return c.json(
        {
          success: false,
          error: branchLimit.message,
          code: 'PLAN_LIMIT_REACHED',
          limit: branchLimit.limit,
          current: branchLimit.current,
        },
        403
      )
    }

    const { data, error } = validateBody(createBranchSchema, body)
    if (error) {
      return c.json({ success: false, error: error.error, details: error.details }, 400)
    }

    // Task 83 — a branch MUST carry its location at creation (lat/lng pair
    // already type-checked by the schema; both fields are required numbers
    // there, so their presence here is guaranteed — this guard is for the
    // range/pair semantics the schema cannot express across two fields).
    if (
      typeof data.latitude !== 'number' || typeof data.longitude !== 'number' ||
      Number.isNaN(data.latitude) || Number.isNaN(data.longitude)
    ) {
      return c.json({ success: false, error: 'Branch location (latitude & longitude) is required — pin it on the map' }, 400)
    }

    // Task 83 — sub-code generation: agency "ABC" → main branch "ABC-M1",
    // ordinary branches "ABC-B1", "ABC-B2", … Globally unique column; the
    // agency customCode is itself globally unique so collisions can only
    // come from a suffix race — probed with the same loop pattern the
    // agency-code derivation uses.
    const parentAgency = await db.agency.findUnique({
      where: { id: agencyId },
      select: { customCode: true },
    })
    if (!parentAgency) {
      return c.json({ success: false, error: 'Agency not found' }, 404)
    }
    const baseSubCode = data.isMain
      ? `${parentAgency.customCode}-M1`
      : `${parentAgency.customCode}-B`
    let subCode: string = data.isMain ? baseSubCode : `${baseSubCode}1`
    if (!data.isMain) {
      for (let attempt = 2; attempt <= 60; attempt++) {
        const taken = await db.branch.findUnique({ where: { subCode }, select: { id: true } })
        if (!taken) break
        subCode = `${baseSubCode}${attempt}`
      }
    } else {
      // Defensive: two agencies cannot collide (customCode is unique), but a
      // re-run/replay of the same create could — suffix instead of failing.
      for (let attempt = 2; attempt <= 60; attempt++) {
        const taken = await db.branch.findUnique({ where: { subCode }, select: { id: true } })
        if (!taken) break
        subCode = `${parentAgency.customCode}-M${attempt}`
      }
    }

    // If this branch is set as main, unset other main branches
    if (data.isMain) {
      await db.branch.updateMany({
        where: { agencyId, isMain: true },
        data: { isMain: false },
      })
    }

    const branch = await db.branch.create({
      data: {
        name: data.name,
        nameAr: data.nameAr || null,
        nameFr: data.nameFr || null,
        specialName: data.specialName?.trim() || null,
        subCode,
        address: data.address || null,
        phone: data.phone || null,
        isMain: data.isMain,
        latitude: data.latitude,
        longitude: data.longitude,
        city: data.city?.trim() || null,
        wilaya: data.wilaya?.trim() || null,
        postalCode: data.postalCode?.trim() || null,
        locationVerified: data.locationVerified || 'UNVERIFIED',
        locationSource: data.locationSource || null,
        locationUpdatedAt: new Date(),
        agencyId,
      },
    })

    // Task 44: EXPLICIT SyncChange capture. The auto-tracking extension also
    // covers this write, but the desktop pull feed is blind to branch creates
    // whenever the running cloud build predates the extension (the exact
    // "webapp shows branches, desktop never will" incident). Recording here
    // makes the feed independent of the extension's presence/version.
    try {
      await recordSyncChangeNow({ agencyId, model: 'Branch', recordId: branch.id, operation: 'create' })
    } catch { /* capture must never fail the business write */ }

    // 0.7.00 (audit A9) — translation coverage for branch names typed in one
    // language (dictionary-first; agent batches the misses). Never blocks.
    void enqueueEntityNameTranslations({
      refType: 'branch',
      refId: branch.id,
      name: branch.name,
      nameAr: branch.nameAr,
      nameFr: branch.nameFr,
      contentLanguage: (data as { contentLanguage?: string }).contentLanguage,
    })

    // Emit realtime event (fire-and-forget)
    emitAgencyEvent('agency:updated', agencyId, {
      action: 'branch-created',
      branchId: branch.id,
    })

    return c.json({ success: true, branch }, 201)
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/branches/:id ──────────────────────────────────────────────────────

// GET /agency/branches/:id
app.get('/branches/:id', async (c) => {
  try {
    const id = c.req.param('id')
    const branch = await db.branch.findUnique({
      where: { id },
      include: {
        counters: {
          include: {
            staff: { include: { user: { select: { fullName: true, username: true } } } },
            currentReservation: { select: { id: true, displayNumber: true, status: true } },
          },
          orderBy: { number: 'asc' },
        },
        _count: { select: { staff: true } },
      },
    })

    if (!branch) {
      return c.json({ success: false, error: 'Branch not found' }, 404)
    }

    await requireAgencyAccess(c, branch.agencyId)

    return c.json({ success: true, branch })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// PATCH/PUT /agency/branches/:id — shared handler. Task 37-c: edit requires
// canCreateBranches OR canDeleteBranches (both must hold for non-owners, per
// contract). PUT registered alongside PATCH so legacy desktop outbox replays
// that log PUT never 404 on the cloud.
async function handleBranchUpdate(c: Context) {
  try {
    const id = c.req.param('id')
    const branch = await db.branch.findUnique({ where: { id } })
    if (!branch) {
      return c.json({ success: false, error: 'Branch not found' }, 404)
    }

    await requireAgencyAccess(c, branch.agencyId)

    // Task 37-c: 2-tier authority — branch editing is owner territory unless
    // the staff member holds BOTH manager-tier branch grants.
    await requireAgencyAuthority(c, branch.agencyId, ['canCreateBranches', 'canDeleteBranches'])

    const body = await c.req.json()
    const { data, error } = validateBody(updateBranchSchema, body)
    if (error) {
      return c.json({ success: false, error: error.error, details: error.details }, 400)
    }

    // Task 83 — location pair rule on update: lat/lng arrive together or
    // both null (explicit clear). A one-sided update is a client bug → 400.
    const latProvided = data.latitude !== undefined
    const lngProvided = data.longitude !== undefined
    if (latProvided !== lngProvided) {
      return c.json({
        success: false,
        error: 'latitude and longitude must be provided together (or both null to clear the location)',
      }, 400)
    }

    // If this branch is set as main, unset other main branches
    if (data.isMain) {
      await db.branch.updateMany({
        where: { agencyId: branch.agencyId, isMain: true },
        data: { isMain: false },
      })
    }

    // Task 83 — any location change stamps locationUpdatedAt.
    const branchUpdateData: Record<string, unknown> = { ...data }
    if (latProvided) {
      branchUpdateData.locationUpdatedAt = new Date()
    }

    const updated = await db.branch.update({
      where: { id },
      data: branchUpdateData,
    })

    // Task 44: explicit SyncChange capture (see POST /branches note).
    try {
      await recordSyncChangeNow({ agencyId: branch.agencyId, model: 'Branch', recordId: updated.id, operation: 'update' })
    } catch { /* capture must never fail the business write */ }

    // 0.7.00 (audit A9) — rename re-enters the translation coverage so an
    // edited base name refreshes its missing Ar/Fr columns.
    if (typeof data.name === 'string' && data.name && data.name !== branch.name) {
      void enqueueEntityNameTranslations({
        refType: 'branch',
        refId: updated.id,
        name: updated.name,
        nameAr: updated.nameAr,
        nameFr: updated.nameFr,
        contentLanguage: (data as { contentLanguage?: string }).contentLanguage,
      })
    }

    // Emit realtime event (fire-and-forget)
    emitAgencyEvent('agency:updated', branch.agencyId, {
      action: 'branch-updated',
      branchId: id,
    })

    return c.json({ success: true, branch: updated })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
}

app.patch('/branches/:id', handleBranchUpdate)
app.put('/branches/:id', handleBranchUpdate)

// DELETE /agency/branches/:id (soft delete)
app.delete('/branches/:id', async (c) => {
  try {
    const id = c.req.param('id')
    const branch = await db.branch.findUnique({ where: { id } })
    if (!branch) {
      return c.json({ success: false, error: 'Branch not found' }, 404)
    }

    await requireAgencyAccess(c, branch.agencyId)

    // Task 37-c: 2-tier authority — only the owner (or a manager explicitly
    // granted canDeleteBranches) may delete a branch.
    await requireAgencyAuthority(c, branch.agencyId, 'canDeleteBranches')

    const updated = await db.branch.update({
      where: { id },
      data: { isActive: false },
    })

    // Task 44: explicit SyncChange capture (soft delete → 'update' — the row
    // remains and the desktop applies isActive:false the same way).
    try {
      await recordSyncChangeNow({ agencyId: branch.agencyId, model: 'Branch', recordId: id, operation: 'update' })
    } catch { /* capture must never fail the business write */ }

    // Emit realtime event (fire-and-forget)
    emitAgencyEvent('agency:updated', branch.agencyId, {
      action: 'branch-deleted',
      branchId: id,
    })

    return c.json({ success: true, branch: updated })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/branches/:id/counters ─────────────────────────────────────────────

// GET /agency/branches/:id/counters
app.get('/branches/:id/counters', async (c) => {
  try {
    const branchId = c.req.param('id')
    const branch = await db.branch.findUnique({ where: { id: branchId } })
    if (!branch) {
      return c.json({ success: false, error: 'Branch not found' }, 404)
    }

    await requireAgencyAccess(c, branch.agencyId)

    const counters = await db.counter.findMany({
      where: { branchId },
      include: {
        staff: { include: { user: { select: { fullName: true, username: true } } } },
        currentReservation: { select: { id: true, displayNumber: true, status: true } },
        // P2-10 — service binding for the management UI.
        counterServices: { include: { service: { select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true } } } },
      },
      orderBy: { number: 'asc' },
    })

    return c.json({ success: true, counters })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /agency/branches/:id/counters
app.post('/branches/:id/counters', async (c) => {
  try {
    const branchId = c.req.param('id')
    const branch = await db.branch.findUnique({ where: { id: branchId } })
    if (!branch) {
      return c.json({ success: false, error: 'Branch not found' }, 404)
    }

    const crudUser = await requireAgencyAccess(c, branch.agencyId)

    // Task 37-c: counter CRUD is an owner/manager domain — gated to
    // canManageBranches (owner/SUPER_ADMIN pass).
    await requireAgencyAuthority(c, branch.agencyId, 'canManageBranches')

    // 0.6.142 benefits engine — plan cap on ACTIVE counters per branch.
    const counterBenefit = await checkPlanBenefit(branch.agencyId, 'countersPerBranch', { branchId })
    if (!counterBenefit.ok) {
      return planLimitResponse(counterBenefit)
    }

    const body = await c.req.json()
    const { data, error } = validateBody(createCounterSchema, body)
    if (error) {
      return c.json({ success: false, error: error.error, details: error.details }, 400)
    }

    // 0.6.142 benefits engine — binding services at counter-create time also
    // consumes active-queue slots on this branch (same cap as PATCH binding).
    if (data.serviceIds && data.serviceIds.length > 0) {
      const queueBenefit = await checkPlanBenefit(branch.agencyId, 'activeQueuesPerBranch', {
        branchId,
        proposedServiceIds: data.serviceIds,
      })
      if (!queueBenefit.ok) {
        return planLimitResponse(queueBenefit)
      }
    }

    // Check if counter number already exists in this branch
    const existing = await db.counter.findFirst({
      where: { branchId, number: data.number },
    })
    if (existing) {
      return c.json(
        { success: false, error: 'Counter number already exists in this branch' },
        409
      )
    }

    // P2-10 — validate the service binding BEFORE writing: every id must be a
    // service of THIS agency (same rule as PATCH).
    if (data.serviceIds && data.serviceIds.length > 0) {
      const found = await db.service.findMany({
        where: { id: { in: data.serviceIds }, agencyId: branch.agencyId },
        select: { id: true },
      })
      if (found.length !== new Set(data.serviceIds).size) {
        return c.json({ success: false, error: 'One or more services do not belong to this agency' }, 400)
      }
    }

    const counter = await db.counter.create({
      data: {
        number: data.number,
        name: data.name,
        nameAr: data.nameAr || null,
        nameFr: data.nameFr || null,
        branchId,
        // P2-10 — optional service binding, created in ONE tx with the counter.
        ...(data.serviceIds && data.serviceIds.length > 0
          ? {
              counterServices: {
                create: data.serviceIds.map((serviceId) => ({ serviceId })),
              },
            }
          : {}),
      },
      include: {
        counterServices: { include: { service: { select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true } } } },
      },
    })

    // 0.7.00 (audit A9) — translation coverage for counter names typed in one
    // language. Never blocks the create.
    void enqueueEntityNameTranslations({
      refType: 'counter',
      refId: counter.id,
      name: counter.name,
      nameAr: counter.nameAr,
      nameFr: counter.nameFr,
      contentLanguage: (body as { contentLanguage?: string }).contentLanguage,
    })

    // r21-7 — service-level EXCLUSIVITY: a service assigned to a counter can
    // NOT be served by other counters. Last-writer wins (no 409): strip every
    // OTHER counter's binding for the same services.
    if (data.serviceIds && data.serviceIds.length > 0) {
      await db.counterService.deleteMany({
        where: { serviceId: { in: [...new Set(data.serviceIds)] }, counterId: { not: counter.id } },
      })
    }

    // Task 44: explicit SyncChange capture (see POST /branches note).
    try {
      await recordSyncChangeNow({ agencyId: branch.agencyId, model: 'Counter', recordId: counter.id, operation: 'create' })
    } catch { /* capture must never fail the business write */ }

    // Emit realtime event (fire-and-forget)
    emitAgencyEvent('agency:updated', branch.agencyId, {
      action: 'counter-created',
      counterId: counter.id,
      branchId,
    })

    // Task 4-a — counter CRUD → queue event stream.
    appendQueueEvent({
      event: 'counter_created',
      message: `Counter ${counter.name} (#${counter.number}) created`,
      level: 'info',
      identity: { uid: crudUser.id, userId: crudUser.id, username: crudUser.username, role: crudUser.role, agencyId: crudUser.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId: branch.agencyId,
      branchId,
      counterId: counter.id,
      counterName: counter.name,
    })

    return c.json({ success: true, counter }, 201)
  } catch (error) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'counter_created',
        message: `Counter create failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /branches/:id/counters' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/branches/:id/counters/:counterId ──────────────────────────────────

// PATCH /agency/branches/:id/counters/:counterId
app.patch('/branches/:id/counters/:counterId', async (c) => {
  try {
    const branchId = c.req.param('id')
    const counterId = c.req.param('counterId')
    const counter = await db.counter.findUnique({ where: { id: counterId }, include: { branch: true } })
    if (!counter || counter.branchId !== branchId) {
      return c.json({ success: false, error: 'Counter not found' }, 404)
    }

    const crudUser = await requireAgencyAccess(c, counter.branch.agencyId)

    // Task 37-c: counter CRUD is gated to canManageBranches (owner/SUPER_ADMIN pass).
    await requireAgencyAuthority(c, counter.branch.agencyId, 'canManageBranches')

    const body = await c.req.json()
    const { data, error } = validateBody(updateCounterSchema, body)
    if (error) {
      return c.json({ success: false, error: error.error, details: error.details }, 400)
    }

    // 0.6.142 benefits engine — a binding rewrite consumes active-queue slots
    // on the counter's branch; check BEFORE the tx rewrites CounterService.
    if (data.serviceIds !== undefined && data.serviceIds !== null && data.serviceIds.length > 0) {
      const queueBenefit = await checkPlanBenefit(counter.branch.agencyId, 'activeQueuesPerBranch', {
        branchId: counter.branchId,
        proposedServiceIds: data.serviceIds,
        replaceCounterId: counterId,
      })
      if (!queueBenefit.ok) {
        return planLimitResponse(queueBenefit)
      }
    }

    // If staffId is provided, verify the staff belongs to the same agency
    if (data.staffId) {
      const staff = await db.agencyStaff.findUnique({ where: { id: data.staffId } })
      if (!staff || staff.agencyId !== counter.branch.agencyId) {
        return c.json(
          { success: false, error: 'Staff member not found in this agency' },
          400
        )
      }
    }

    // P2-10 — validate the service binding BEFORE writing: every id must be a
    // service of THIS agency (a binding to a foreign service would silently
    // narrow call-next to a set that can never match this agency's tickets).
    if (data.serviceIds !== undefined && data.serviceIds !== null && data.serviceIds.length > 0) {
      const found = await db.service.findMany({
        where: { id: { in: data.serviceIds }, agencyId: counter.branch.agencyId },
        select: { id: true },
      })
      if (found.length !== new Set(data.serviceIds).size) {
        return c.json({ success: false, error: 'One or more services do not belong to this agency' }, 400)
      }
    }

    const updated = await db.$transaction(async (tx) => {
      const row = await tx.counter.update({
        where: { id: counterId },
        data: {
          ...(data.name !== undefined && { name: data.name }),
          ...(data.nameAr !== undefined && { nameAr: data.nameAr || null }),
          ...(data.nameFr !== undefined && { nameFr: data.nameFr || null }),
          ...(data.isActive !== undefined && { isActive: data.isActive }),
          ...(data.staffId !== undefined && { staffId: data.staffId }),
        },
      })
      // P2-10 — binding rewrite: replace-all semantics (delete + recreate) is
      // idempotent and avoids diffing; a counter binds at most 50 services.
      if (data.serviceIds !== undefined) {
        await tx.counterService.deleteMany({ where: { counterId } })
        if (data.serviceIds && data.serviceIds.length > 0) {
          const uniqueServiceIds = [...new Set(data.serviceIds)]
          // r21-7 — service-level EXCLUSIVITY (last-writer wins, no 409):
          // strip every OTHER counter's binding for these services FIRST, then
          // write ours — "a service assigned to a counter cannot be served by
          // other counters".
          await tx.counterService.deleteMany({
            where: { serviceId: { in: uniqueServiceIds }, counterId: { not: counterId } },
          })
          await tx.counterService.createMany({
            data: uniqueServiceIds.map((serviceId) => ({ counterId, serviceId })),
          })
        }
      }
      return row
    })

    // Task 44: explicit SyncChange capture (see POST /branches note).
    try {
      await recordSyncChangeNow({ agencyId: counter.branch.agencyId, model: 'Counter', recordId: counterId, operation: 'update' })
    } catch { /* capture must never fail the business write */ }

    // 0.7.00 (audit A9) — rename re-enters the translation coverage.
    if (typeof data.name === 'string' && data.name && data.name !== counter.name) {
      void enqueueEntityNameTranslations({
        refType: 'counter',
        refId: updated.id,
        name: updated.name,
        nameAr: updated.nameAr,
        nameFr: updated.nameFr,
        contentLanguage: (body as { contentLanguage?: string }).contentLanguage,
      })
    }

    // Emit realtime event (fire-and-forget)
    emitAgencyEvent('agency:updated', counter.branch.agencyId, {
      action: 'counter-updated',
      counterId,
      branchId,
    })

    // Task 4-a — counter CRUD → queue event stream.
    appendQueueEvent({
      event: 'counter_updated',
      message: `Counter ${updated.name || counter.name} updated`,
      level: 'info',
      identity: { uid: crudUser.id, userId: crudUser.id, username: crudUser.username, role: crudUser.role, agencyId: crudUser.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId: counter.branch.agencyId,
      branchId,
      counterId,
      counterName: updated.name || counter.name,
    })

    return c.json({
      success: true,
      // P2-10 — return the counter WITH its fresh binding so the UI does not
      // need a refetch after every save.
      counter: data.serviceIds !== undefined
        ? await db.counter.findUnique({
            where: { id: counterId },
            include: { counterServices: { include: { service: { select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true } } } } },
          })
        : updated,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'counter_updated',
        message: `Counter update failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'PATCH /branches/:id/counters/:counterId' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// DELETE /agency/branches/:id/counters/:counterId (soft delete)
app.delete('/branches/:id/counters/:counterId', async (c) => {
  try {
    const branchId = c.req.param('id')
    const counterId = c.req.param('counterId')
    const counter = await db.counter.findUnique({ where: { id: counterId }, include: { branch: true } })
    if (!counter || counter.branchId !== branchId) {
      return c.json({ success: false, error: 'Counter not found' }, 404)
    }

    const crudUser = await requireAgencyAccess(c, counter.branch.agencyId)

    // Task 37-c: counter CRUD is gated to canManageBranches (owner/SUPER_ADMIN pass).
    await requireAgencyAuthority(c, counter.branch.agencyId, 'canManageBranches')

    const updated = await db.counter.update({
      where: { id: counterId },
      data: { isActive: false },
    })

    // Task 44: explicit SyncChange capture (soft delete → 'update').
    try {
      await recordSyncChangeNow({ agencyId: counter.branch.agencyId, model: 'Counter', recordId: counterId, operation: 'update' })
    } catch { /* capture must never fail the business write */ }

    // Emit realtime event (fire-and-forget)
    emitAgencyEvent('agency:updated', counter.branch.agencyId, {
      action: 'counter-deleted',
      counterId,
      branchId,
    })

    // Task 4-a — counter CRUD → queue event stream (soft delete).
    appendQueueEvent({
      event: 'counter_deleted',
      message: `Counter ${counter.name} deactivated`,
      level: 'info',
      identity: { uid: crudUser.id, userId: crudUser.id, username: crudUser.username, role: crudUser.role, agencyId: crudUser.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId: counter.branch.agencyId,
      branchId,
      counterId,
      counterName: counter.name,
    })

    return c.json({ success: true, counter: updated })
  } catch (error) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'counter_deleted',
        message: `Counter delete failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'DELETE /branches/:id/counters/:counterId' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── r21-7: counter CONTROL (claim / heartbeat / release / takeover) ──────────
//
// Exactly ONE agency account controls a counter at a time. The control state
// lives on the Counter row itself (controlledByUserId / controlledByStaffId /
// controlClaimedAt / controlHeartbeatAt) with staffId/occupiedAt kept as
// BACK-COMPAT MIRRORS (claim stamps both, release clears both).
//
//   POST /api/agency/counters/:counterId/claim            ← CANONICAL claim
//   POST /api/agency/counters/:counterId/occupy           ← legacy alias (same handler)
//   POST /api/agency/counters/:counterId/heartbeat
//   POST /api/agency/counters/:counterId/release          ← merged legacy release
//   POST /api/agency/counters/release-mine                ← logout/pagehide keepalive
//   POST /api/agency/counters/:counterId/request-control  ← takeover request (60s window)
//   POST /api/agency/counters/requests/:requestId/approve
//   POST /api/agency/counters/requests/:requestId/reject
//   POST /api/agency/counters/:counterId/assign           ← owner force-grant
//   POST /api/agency/branches/:id/counters/:counterId/{claim,occupy,heartbeat,release} ← nested aliases
//
// Responses (claim):
//   200 { success:true, claimed:true, refreshed?, counter, controlledBy }
//   403 { success:false, error:'COUNTER_CONTROL_LOST'|'NOT_CONTROLLER'|'PERMISSION_DENIED:…' }
//   404 { success:false, error:'Counter not found' }
//   409 { success:false, error:'COUNTER_CONTROLLED', controlledBy:{userId,name} }

/// Takeover request window — the holder has 60s to respond before the sweeper
/// auto-approves (transfers control) when the requester is still a member.
const CONTROL_REQUEST_WINDOW_MS = 60_000

/** Actor summary for counter:* event payloads. */
async function counterActorSummary(userId: string, fallbackName?: string | null): Promise<{ userId: string; name: string | null }> {
  if (fallbackName) return { userId, name: fallbackName }
  const user = await db.user.findUnique({ where: { id: userId }, select: { fullName: true, username: true } })
  return { userId, name: user?.fullName || user?.username || null }
}

interface ControlCounterResolved {
  id: string
  name: string
  number: number
  branchId: string
  agencyId: string
}

async function resolveCounterForControl(c: Context): Promise<
  { ok: false; status: number; body: Record<string, unknown> } | { ok: true; counter: ControlCounterResolved }
> {
  const counterId = c.req.param('counterId')
  const counter = await db.counter.findUnique({
    where: { id: counterId },
    include: { branch: { select: { id: true, name: true, agencyId: true } } },
  })
  if (!counter) {
    return { ok: false, status: 404, body: { success: false, error: 'Counter not found' } }
  }
  // Cross-tenant guard: the counter's agency (via branch) must be the caller's.
  await ensureAgencyIdOwnership(c, counter.branch.agencyId)
  await requireAgencyAccess(c, counter.branch.agencyId)
  return {
    ok: true,
    counter: {
      id: counter.id,
      name: counter.name,
      number: counter.number,
      branchId: counter.branchId,
      agencyId: counter.branch.agencyId,
    },
  }
}

/** The caller must be an ACTIVE member: agency owner, active staff, or SUPER_ADMIN. */
async function requireCounterControlMember(user: { id: string; role: string }, agencyId: string): Promise<
  { ok: true; staffId: string | null } | { ok: false; body: Record<string, unknown> }
> {
  const authority = await getAgencyAuthority(user.id, agencyId)
  if (user.role !== 'SUPER_ADMIN' && !authority.isOwner && !authority.staffId) {
    return { ok: false, body: { success: false, error: 'PERMISSION_DENIED:canManageQueue' } }
  }
  return { ok: true, staffId: authority.staffId }
}

async function handleCounterClaim(c: Context) {
  try {
    const resolved = await resolveCounterForControl(c)
    if (!resolved.ok) {
      return c.json(resolved.body, resolved.status as any)
    }
    const counter = resolved.counter
    const agencyId = counter.agencyId
    const user = await requireAuth(c)
    const member = await requireCounterControlMember(user, agencyId)
    if (!member.ok) {
      return c.json(member.body, 403)
    }

    // 0.6.142 benefits engine — counter CONTROL is operational: a dormant
    // agency cannot acquire a desk. (Release/heartbeat stay ungated so
    // in-flight work can wind down during the expiry grace.) 0.6.164 —
    // except when the plan's dormantOperations flag is ON: resolving the
    // catalog row lets a never-paid FREE agency claim its
    // maxCountersPerBranch desk and actually serve the tickets it issues.
    const claimAgencyRow = await db.agency.findUnique({
      where: { id: agencyId },
      select: { subscriptionStatus: true, subscriptionExpiresAt: true },
    })
    const claimPlanRes = await resolveAgencyPlan(agencyId)
    const claimOp = assertOperational(claimAgencyRow, claimPlanRes?.plan ?? null)
    if (!claimOp.ok) {
      return planLimitResponse(claimOp)
    }

    const result = await claimCounterControl({
      counterId: counter.id,
      agencyId,
      userId: user.id,
      staffId: member.staffId,
    })

    if (result.ok) {
      const actor = await counterActorSummary(user.id, user.fullName || user.username)
      emitCounterEvent('counter:claimed', agencyId, {
        agencyId,
        counterId: counter.id,
        counterName: counter.name,
        counterNumber: counter.number,
        actor,
        refreshed: result.refreshed,
      })
      // Legacy envelope — the old dashboard UI listens for this action.
      emitAgencyEvent('agency:updated', agencyId, {
        action: 'counter-occupied',
        counterId: counter.id,
        staffId: member.staffId,
        branchId: counter.branchId,
      })
      // Task 4-a — counter control acquisition → queue event stream.
      appendQueueEvent({
        event: 'counter_claimed',
        message: `Counter ${counter.name} claimed by ${user.username}`,
        level: 'info',
        identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
        origin: 'server',
        platform: 'server',
        agencyId,
        branchId: counter.branchId,
        counterId: counter.id,
        counterName: counter.name,
        data: result.refreshed ? { refreshed: true } : undefined,
      })
      return c.json({
        success: true,
        claimed: true,
        refreshed: result.refreshed,
        counter: result.counter,
        controlledBy: { userId: user.id, name: actor.name },
      })
    }

    if (result.status === 409) {
      // Owner / branch MANAGER / SUPER_ADMIN bypass: FORCE-claim via transfer.
      const bypass = await canBypassCounterApproval(user, agencyId, counter.branchId)
      if (bypass) {
        const transferred = await transferCounterControl({
          counterId: counter.id,
          agencyId,
          toUserId: user.id,
          toStaffId: member.staffId,
          actorUserId: user.id,
        })
        if (transferred.ok) {
          const actor = await counterActorSummary(user.id, user.fullName || user.username)
          // 0.6.77 — tell the DISPLACED holder IMMEDIATELY. Without this the
          // previous holder only learned of the takeover via its next
          // heartbeat (≤60s later) — the delayed "ghost claim dialog"
          // report. The console matches by counterId and demotes to the
          // loss banner.
          emitCounterEvent('counter:lost', agencyId, {
            agencyId,
            counterId: counter.id,
            counterName: counter.name,
            counterNumber: counter.number,
            reason: 'FORCED_TRANSFER',
            previousController: result.controlledBy ?? null,
          })
          emitCounterEvent('counter:claimed', agencyId, {
            agencyId,
            counterId: counter.id,
            counterName: counter.name,
            counterNumber: counter.number,
            actor,
            forced: true,
          })
          emitAgencyEvent('agency:updated', agencyId, {
            action: 'counter-occupied',
            counterId: counter.id,
            staffId: member.staffId,
            branchId: counter.branchId,
          })
          // Task 4-a — force takeover (bypass approval) → queue event stream.
          appendQueueEvent({
            event: 'counter_claimed',
            message: `Counter ${counter.name} force-claimed by ${user.username}`,
            level: 'warn',
            identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
            origin: 'server',
            platform: 'server',
            agencyId,
            branchId: counter.branchId,
            counterId: counter.id,
            counterName: counter.name,
            data: { forced: true },
          })
          return c.json({
            success: true,
            claimed: true,
            forced: true,
            counter: transferred.counter,
            controlledBy: { userId: user.id, name: actor.name },
          })
        }
      }
      return c.json(
        { success: false, error: result.error, controlledBy: result.controlledBy ?? null },
        result.status as any,
      )
    }

    return c.json({ success: false, error: result.error }, result.status as any)
  } catch (error) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'counter_claimed',
        message: `Counter claim failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /counters/:counterId/claim' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
}

async function handleCounterHeartbeat(c: Context) {
  try {
    const resolved = await resolveCounterForControl(c)
    if (!resolved.ok) {
      return c.json(resolved.body, resolved.status as any)
    }
    const counter = resolved.counter
    const user = await requireAuth(c)
    const result = await counterControlHeartbeat({ counterId: counter.id, agencyId: counter.agencyId, userId: user.id })
    if (!result.ok) {
      // Task 4-a — heartbeat SUCCESS is never logged (far too chatty); only
      // the lock-loss outcome is: the holder's control was stolen or force-
      // transferred and its next keepalive failed.
      if (result.error === 'COUNTER_CONTROL_LOST') {
        appendQueueEvent({
          event: 'counter_released',
          message: `Counter ${counter.name} control lost via heartbeat failure`,
          level: 'warn',
          identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
          origin: 'server',
          platform: 'server',
          agencyId: counter.agencyId,
          branchId: counter.branchId,
          counterId: counter.id,
          counterName: counter.name,
          data: { reason: 'heartbeat_lost' },
        })
      }
      return c.json({ success: false, error: result.error }, result.status as any)
    }
    return c.json({ success: true, ok: true, counterId: counter.id })
  } catch (error) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'counter_released',
        message: `Counter heartbeat failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /counters/:counterId/heartbeat' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
}

async function handleCounterRelease(c: Context) {
  try {
    const resolved = await resolveCounterForControl(c)
    if (!resolved.ok) {
      return c.json(resolved.body, resolved.status as any)
    }
    const counter = resolved.counter
    const agencyId = counter.agencyId
    const user = await requireAuth(c)
    const authority = await getAgencyAuthority(user.id, agencyId)
    // Owner / SUPER_ADMIN can release ANY counter; staff only their own control.
    const force = user.role === 'SUPER_ADMIN' || authority.isOwner
    const result = await releaseCounterControl({ counterId: counter.id, agencyId, userId: user.id, force })

    if (!result.ok) {
      // Legacy mirror fallback: a counter still held under the OLD occupation
      // model (staffId set, no control columns) is releasable by its holder.
      let legacyOk = false
      if (!force && result.error === 'NOT_COUNTER_CONTROLLER') {
        const row = await db.counter.findUnique({
          where: { id: counter.id },
          select: { staffId: true, controlledByUserId: true },
        })
        legacyOk = !!row && !row.controlledByUserId && row.staffId === authority.staffId && !!authority.staffId
      }
      if (!legacyOk) {
        return c.json(
          { success: false, error: result.error === 'NOT_COUNTER_CONTROLLER' ? 'NOT_COUNTER_OCCUPIER' : result.error },
          result.status as any,
        )
      }
      await db.counter.update({ where: { id: counter.id }, data: { staffId: null, occupiedAt: null } })
    }

    const actor = await counterActorSummary(user.id, user.fullName || user.username)
    emitCounterEvent('counter:released', agencyId, {
      agencyId,
      counterId: counter.id,
      counterName: counter.name,
      counterNumber: counter.number,
      actor,
    })
    // Legacy envelope — the old dashboard UI listens for this action.
    emitAgencyEvent('agency:updated', agencyId, {
      action: 'counter-released',
      counterId: counter.id,
      branchId: counter.branchId,
    })

    // Task 4-a — counter control release → queue event stream.
    appendQueueEvent({
      event: 'counter_released',
      message: `Counter ${counter.name} released by ${user.username}`,
      level: 'info',
      identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId,
      branchId: counter.branchId,
      counterId: counter.id,
      counterName: counter.name,
    })

    const updated = await db.counter.findUnique({
      where: { id: counter.id },
      include: { branch: { select: { id: true, name: true } } },
    })
    return c.json({ success: true, counter: updated })
  } catch (error) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'counter_released',
        message: `Counter release failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /counters/:counterId/release' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
}

// POST /agency/counters/release-mine — release EVERY counter controlled by the
// caller. Auth: any agency member (requireAuth) — this is the logout /
// pagehide keepalive fired by apps/web/src/lib/counter-release.ts, so it must
// not demand CSRF-style extras. Customers/no-agency users simply hold nothing.
app.post('/counters/release-mine', async (c) => {
  try {
    const user = await requireAuth(c)
    const released = await releaseAllUserControl(user.id)
    const actor = await counterActorSummary(user.id, user.fullName || user.username)
    for (const counter of released) {
      emitCounterEvent('counter:released', counter.agencyId, {
        agencyId: counter.agencyId,
        counterId: counter.counterId,
        counterName: counter.counterName,
        counterNumber: counter.counterNumber,
        actor,
      })
      // Legacy envelope.
      emitAgencyEvent('agency:updated', counter.agencyId, {
        action: 'counter-released',
        counterId: counter.counterId,
      })
      // Task 4-a — per-counter release line (logout releases only the caller's
      // held counters — a handful at most).
      appendQueueEvent({
        event: 'counter_released',
        message: `Counter ${counter.counterName} released (logout/session end)`,
        level: 'info',
        identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
        origin: 'server',
        platform: 'server',
        agencyId: counter.agencyId,
        counterId: counter.counterId,
        counterName: counter.counterName,
      })
    }
    return c.json({ success: true, released: released.length })
  } catch (error) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'counter_released',
        message: `Counter release-mine failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /counters/release-mine' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /agency/counters/:counterId/request-control — takeover request.
// Free counter → claim directly (claimed:true). Held counter → create a
// CounterControlRequest with a 60s expiresAt (the sweeper auto-approves /
// transfers when the holder does not respond in time).
app.post('/counters/:counterId/request-control', async (c) => {
  try {
    const resolved = await resolveCounterForControl(c)
    if (!resolved.ok) {
      return c.json(resolved.body, resolved.status as any)
    }
    const counter = resolved.counter
    const agencyId = counter.agencyId
    const user = await requireAuth(c)
    const member = await requireCounterControlMember(user, agencyId)
    if (!member.ok) {
      return c.json(member.body, 403)
    }

    // 0.6.142 benefits engine — this route DIRECT-claims free counters, so it
    // needs the same dormant gate as /counters/:counterId/claim. 0.6.164 —
    // plan-aware: dormantOperations plans keep the workflow available.
    const requestControlAgencyRow = await db.agency.findUnique({
      where: { id: agencyId },
      select: { subscriptionStatus: true, subscriptionExpiresAt: true },
    })
    const requestControlPlanRes = await resolveAgencyPlan(agencyId)
    const requestControlOp = assertOperational(requestControlAgencyRow, requestControlPlanRes?.plan ?? null)
    if (!requestControlOp.ok) {
      return planLimitResponse(requestControlOp)
    }

    let message: string | null = null
    try {
      const body = await c.req.json()
      if (body && typeof body.message === 'string') message = body.message.slice(0, 300)
    } catch { /* optional body */ }

    // Free (or stale) → claim directly instead of creating a request.
    const claim = await claimCounterControl({
      counterId: counter.id,
      agencyId,
      userId: user.id,
      staffId: member.staffId,
    })
    if (claim.ok) {
      const actor = await counterActorSummary(user.id, user.fullName || user.username)
      emitCounterEvent('counter:claimed', agencyId, {
        agencyId,
        counterId: counter.id,
        counterName: counter.name,
        counterNumber: counter.number,
        actor,
      })
      emitAgencyEvent('agency:updated', agencyId, {
        action: 'counter-occupied',
        counterId: counter.id,
        staffId: member.staffId,
        branchId: counter.branchId,
      })
      // Task 4-a — a FREE counter claimed through the request-control route.
      appendQueueEvent({
        event: 'counter_claimed',
        message: `Counter ${counter.name} claimed via control request (was free)`,
        level: 'info',
        identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
        origin: 'server',
        platform: 'server',
        agencyId,
        branchId: counter.branchId,
        counterId: counter.id,
        counterName: counter.name,
      })
      return c.json({ success: true, claimed: true, counter: claim.counter })
    }

    if (claim.status === 409) {
      // Idempotency: one live PENDING request per (counter, requester).
      const existing = await db.counterControlRequest.findFirst({
        where: { counterId: counter.id, fromUserId: user.id, status: 'PENDING' },
        orderBy: { requestedAt: 'desc' },
      })
      if (existing && existing.expiresAt > new Date()) {
        return c.json({
          success: true,
          claimed: false,
          requestId: existing.id,
          expiresAt: existing.expiresAt.toISOString(),
        })
      }
      const expiresAt = new Date(Date.now() + CONTROL_REQUEST_WINDOW_MS)
      const request = await db.counterControlRequest.create({
        data: {
          counterId: counter.id,
          agencyId,
          fromUserId: user.id,
          fromStaffId: member.staffId,
          expiresAt,
        },
      })
      const actor = await counterActorSummary(user.id, user.fullName || user.username)
      emitCounterEvent('counter:request-created', agencyId, {
        agencyId,
        requestId: request.id,
        counterId: counter.id,
        counterName: counter.name,
        counterNumber: counter.number,
        message,
        actor,
        holder: claim.controlledBy ?? null,
      })
      // Task 4-a — takeover request filed → queue event stream.
      appendQueueEvent({
        event: 'counter_control_requested',
        message: `Control of Counter ${counter.name} requested by ${user.username}`,
        level: 'info',
        identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
        origin: 'server',
        platform: 'server',
        agencyId,
        branchId: counter.branchId,
        counterId: counter.id,
        counterName: counter.name,
        data: { requestId: request.id },
      })
      return c.json({
        success: true,
        claimed: false,
        requestId: request.id,
        expiresAt: expiresAt.toISOString(),
      })
    }

    return c.json({ success: false, error: claim.error }, claim.status as any)
  } catch (error) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'counter_control_requested',
        message: `Counter control request failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /counters/:counterId/request-control' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /agency/counters/requests/:requestId/approve|reject — the current
// controller (or an owner/MANAGER/SUPER_ADMIN bypass) resolves a takeover
// request. Approve transfers control to the requester; reject closes it.
async function handleCounterRequestResolve(c: Context, approve: boolean) {
  try {
    const requestId = c.req.param('requestId')
    const request = await db.counterControlRequest.findUnique({
      where: { id: requestId },
      include: { counter: { select: { id: true, name: true, number: true, branchId: true } } },
    })
    if (!request) {
      return c.json({ success: false, error: 'Request not found' }, 404)
    }
    await ensureAgencyIdOwnership(c, request.agencyId)
    await requireAgencyAccess(c, request.agencyId)
    const user = await requireAuth(c)

    if (request.status !== 'PENDING') {
      return c.json({ success: false, error: 'REQUEST_ALREADY_RESOLVED', status: request.status }, 409)
    }

    // Authorizer: the CURRENT controller of the counter, or a bypass holder.
    const counterRow = await db.counter.findUnique({
      where: { id: request.counterId },
      select: { controlledByUserId: true },
    })
    const isController = !!counterRow && counterRow.controlledByUserId === user.id
    const bypass = await canBypassCounterApproval(user, request.agencyId, request.counter.branchId)
    if (!isController && !bypass) {
      return c.json({ success: false, error: 'NOT_COUNTER_CONTROLLER' }, 403)
    }

    if (approve) {
      const transferred = await transferCounterControl({
        counterId: request.counterId,
        agencyId: request.agencyId,
        toUserId: request.fromUserId,
        toStaffId: request.fromStaffId,
        actorUserId: user.id,
        expectFromUserId: isController ? user.id : null,
      })
      if (!transferred.ok) {
        return c.json({ success: false, error: transferred.error }, transferred.status as any)
      }
      await db.counterControlRequest.update({
        where: { id: request.id },
        data: { status: 'APPROVED', resolvedByUserId: user.id, resolvedAt: new Date() },
      })
      const actor = await counterActorSummary(user.id, user.fullName || user.username)
      emitCounterEvent('counter:request-approved', request.agencyId, {
        agencyId: request.agencyId,
        requestId: request.id,
        counterId: request.counter.id,
        counterName: request.counter.name,
        counterNumber: request.counter.number,
        actor,
        requester: { userId: request.fromUserId },
      })
      // Task 4-a — takeover approved (control transferred) → queue event stream.
      appendQueueEvent({
        event: 'counter_control_approved',
        message: `Control of Counter ${request.counter.name} approved — transferred to requester`,
        level: 'info',
        identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
        origin: 'server',
        platform: 'server',
        agencyId: request.agencyId,
        branchId: request.counter.branchId,
        counterId: request.counter.id,
        counterName: request.counter.name,
        data: { requestId: request.id, requesterUserId: request.fromUserId },
      })
      return c.json({ success: true, status: 'APPROVED', counter: transferred.counter })
    }

    const rejected = await db.counterControlRequest.updateMany({
      where: { id: request.id, status: 'PENDING' },
      data: { status: 'REJECTED', resolvedByUserId: user.id, resolvedAt: new Date() },
    })
    if (rejected.count === 0) {
      return c.json({ success: false, error: 'REQUEST_ALREADY_RESOLVED' }, 409)
    }
    const actor = await counterActorSummary(user.id, user.fullName || user.username)
    emitCounterEvent('counter:request-rejected', request.agencyId, {
      agencyId: request.agencyId,
      requestId: request.id,
      counterId: request.counter.id,
      counterName: request.counter.name,
      counterNumber: request.counter.number,
      actor,
      requester: { userId: request.fromUserId },
    })
    // Task 4-a — takeover rejected → queue event stream.
    appendQueueEvent({
      event: 'counter_control_rejected',
      message: `Control request for Counter ${request.counter.name} rejected by ${user.username}`,
      level: 'info',
      identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId: request.agencyId,
      branchId: request.counter.branchId,
      counterId: request.counter.id,
      counterName: request.counter.name,
      data: { requestId: request.id, requesterUserId: request.fromUserId },
    })
    return c.json({ success: true, status: 'REJECTED' })
  } catch (error) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'counter_control_rejected',
        message: `Counter control request resolve failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /counters/requests/:requestId/approve|reject' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
}
app.post('/counters/requests/:requestId/approve', async (c) => handleCounterRequestResolve(c, true))
app.post('/counters/requests/:requestId/reject', async (c) => handleCounterRequestResolve(c, false))

// POST /agency/counters/:counterId/assign — OWNER/SUPER_ADMIN ONLY: force-grant
// control of the counter to another member's staff identity.
app.post('/counters/:counterId/assign', async (c) => {
  try {
    const resolved = await resolveCounterForControl(c)
    if (!resolved.ok) {
      return c.json(resolved.body, resolved.status as any)
    }
    const counter = resolved.counter
    const agencyId = counter.agencyId
    const user = await requireAuth(c)

    const agency = await db.agency.findUnique({ where: { id: agencyId }, select: { ownerId: true } })
    const isOwner = user.role === 'SUPER_ADMIN' || agency?.ownerId === user.id
    if (!isOwner) {
      return c.json({ success: false, error: 'PERMISSION_DENIED:ownerOnly' }, 403)
    }

    const body = await c.req.json().catch(() => ({}))
    const targetUserId = typeof body?.userId === 'string' ? body.userId : null
    if (!targetUserId) {
      return c.json({ success: false, error: 'userId is required' }, 400)
    }

    // The target must be an active member of THIS agency (staff row or owner).
    const targetStaff = await db.agencyStaff.findFirst({
      where: { userId: targetUserId, agencyId, isActive: true },
      select: { id: true },
    })
    const targetIsOwner = agency?.ownerId === targetUserId
    if (!targetStaff && !targetIsOwner) {
      return c.json({ success: false, error: 'User is not an active member of this agency' }, 400)
    }

    const transferred = await transferCounterControl({
      counterId: counter.id,
      agencyId,
      toUserId: targetUserId,
      toStaffId: targetStaff?.id ?? null,
      actorUserId: user.id,
    })
    if (!transferred.ok) {
      return c.json({ success: false, error: transferred.error }, transferred.status as any)
    }

    const actor = await counterActorSummary(user.id, user.fullName || user.username)
    emitCounterEvent('counter:claimed', agencyId, {
      agencyId,
      counterId: counter.id,
      counterName: counter.name,
      counterNumber: counter.number,
      actor,
      assigned: true,
      assignedTo: { userId: targetUserId },
    })
    emitAgencyEvent('agency:updated', agencyId, {
      action: 'counter-occupied',
      counterId: counter.id,
      branchId: counter.branchId,
    })
    // Task 4-a — owner force-assign → queue event stream.
    appendQueueEvent({
      event: 'counter_assigned',
      message: `Counter ${counter.name} assigned by ${user.username}`,
      level: 'info',
      identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId,
      branchId: counter.branchId,
      counterId: counter.id,
      counterName: counter.name,
      data: { assignedToUserId: targetUserId },
    })
    return c.json({ success: true, claimed: true, assigned: true, counter: transferred.counter })
  } catch (error) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'counter_assigned',
        message: `Counter assign failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /counters/:counterId/assign' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// CANONICAL paths (claim is the canonical control acquisition; /occupy stays
// as a thin legacy alias so existing clients keep working).
app.post('/counters/:counterId/claim', handleCounterClaim)
app.post('/counters/:counterId/occupy', handleCounterClaim)
app.post('/counters/:counterId/heartbeat', handleCounterHeartbeat)
app.post('/counters/:counterId/release', handleCounterRelease)

// Nested aliases (branch-scoped style used elsewhere in this router). The
// branchId param is validated against the counter's actual branch → 404 on
// mismatch, mirroring the sibling counter PATCH/DELETE routes.
async function nestedCounterAlias(c: Context, handler: (ctx: Context) => Promise<any>): Promise<any> {
  const branchId = c.req.param('id')
  const counter = await db.counter.findUnique({ where: { id: c.req.param('counterId') }, select: { branchId: true } })
  if (!counter || counter.branchId !== branchId) {
    return c.json({ success: false, error: 'Counter not found' }, 404)
  }
  return handler(c)
}
app.post('/branches/:id/counters/:counterId/claim', async (c) => nestedCounterAlias(c, handleCounterClaim))
app.post('/branches/:id/counters/:counterId/occupy', async (c) => nestedCounterAlias(c, handleCounterClaim))
app.post('/branches/:id/counters/:counterId/heartbeat', async (c) => nestedCounterAlias(c, handleCounterHeartbeat))
app.post('/branches/:id/counters/:counterId/release', async (c) => nestedCounterAlias(c, handleCounterRelease))

// ─── agency/daily-chart ───────────────────────────────────────────────────────

app.get('/daily-chart', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) {
      return c.json({ success: true, data: [] })
    }

    // 0.6.142 benefits engine — today's hourly chart is BASIC.
    const dailyChartGate = await analyticsGate(agencyId, 'BASIC')
    if (dailyChartGate) return dailyChartGate

    // Get today's start
    const today = new Date()
    today.setHours(0, 0, 0, 0)

    // Get all reservations for today for this agency
    const reservations = await db.reservation.findMany({
      where: {
        agencyId,
        joinedAt: { gte: today },
      },
      select: {
        joinedAt: true,
        status: true,
      },
    })

    // Group by hour
    const hourlyData: { hour: number; count: number; completed: number }[] = []

    for (let h = 7; h <= 22; h++) {
      const hourReservations = reservations.filter((r) => {
        const hour = new Date(r.joinedAt).getHours()
        return hour === h
      })
      const completed = hourReservations.filter(
        (r) => r.status === 'COMPLETED'
      ).length

      hourlyData.push({
        hour: h,
        count: hourReservations.length,
        completed,
      })
    }

    return c.json({ success: true, data: hourlyData })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/export-csv ────────────────────────────────────────────────────────

app.get('/export-csv', async (c) => {
  try {
    const agencyId = c.req.query('agencyId')

    if (!agencyId) {
      return c.json({ error: 'Agency ID required' }, 400)
    }

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    await requireAgencyAccess(c, agencyId)

    // 0.6.142 benefits engine — data export is an ADVANCED report.
    const exportGate = await analyticsGate(agencyId, 'ADVANCED')
    if (exportGate) return exportGate

    const reservations = await db.reservation.findMany({
      where: { agencyId },
      include: {
        user: { select: { username: true, fullName: true, phoneNumber: true } },
        service: { select: { name: true } },
      },
      orderBy: { joinedAt: 'desc' },
      take: 1000,
    })

    if (reservations.length === 0) {
      return c.json({ error: 'No reservations found' }, 404)
    }

    const header = [
      'Queue Number',
      'Display Number',
      'Status',
      'User',
      'Phone',
      'Service',
      'Estimated Wait (min)',
      'Joined At',
      'Reserved Date',
      'Rating',
    ]

    const rows = reservations.map((r) => [
      String(r.queueNumber),
      r.displayNumber || '',
      r.status,
      r.user?.fullName || r.user?.username || 'Unknown',
      r.user?.phoneNumber || '',
      r.service?.name || 'Unknown',
      String(r.estimatedWait || 0),
      new Date(r.joinedAt).toLocaleString(),
      r.reservedDate || '',
      String(r.rating || ''),
    ])

    const csvContent = [
      header.join(','),
      ...rows.map((row) =>
        row.map((cell) => `"${String(cell).replace(/"/g, '""')}"`).join(',')
      ),
    ].join('\n')

    return c.body(csvContent, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': `attachment; filename="blasti-reservations-${new Date().toISOString().split('T')[0]}.csv"`,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/no-show-analytics ─────────────────────────────────────────────────

/**
 * GET /agency/no-show-analytics?agencyId=XXX&period=30
 * Returns no-show statistics and trends for the agency
 * Query params: agencyId (required), period (optional, default 30 days)
 */
app.get('/no-show-analytics', async (c) => {
  try {
    const agencyId = c.req.query('agencyId')
    if (!agencyId) {
      return c.json({ error: 'agencyId required' }, 400)
    }

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    await requireAgencyAccess(c, agencyId)

    // 0.6.142 benefits engine — no-show reports are a FULL-tier report.
    const noShowGate = await analyticsGate(agencyId, 'FULL')
    if (noShowGate) return noShowGate

    const periodDays = parseInt(c.req.query('period') || '30', 10)
    const periodAgo = new Date()
    periodAgo.setDate(periodAgo.getDate() - periodDays)

    const [totalReservations, noShows, cancelled] = await Promise.all([
      db.reservation.count({
        where: { agencyId, joinedAt: { gte: periodAgo } },
      }),
      db.reservation.count({
        where: { agencyId, status: 'NO_SHOW', joinedAt: { gte: periodAgo } },
      }),
      db.reservation.count({
        where: { agencyId, status: 'CANCELLED', joinedAt: { gte: periodAgo } },
      }),
    ])

    const noShowRate = totalReservations > 0 ? Math.round((noShows / totalReservations) * 100) : 0
    const cancelRate = totalReservations > 0 ? Math.round((cancelled / totalReservations) * 100) : 0

    const dailyStats = await db.$queryRaw<Array<{ date: string; total: number; noShows: number }>>`
      SELECT 
        DATE("joinedAt")::text as "date",
        CAST(COUNT(*) AS INTEGER) as "total",
        CAST(SUM(CASE WHEN "status" = 'NO_SHOW' THEN 1 ELSE 0 END) AS INTEGER) as "noShows"
      FROM "Reservation"
      WHERE "agencyId" = ${agencyId}
        AND "joinedAt" >= ${periodAgo}
      GROUP BY DATE("joinedAt")
      ORDER BY "date" ASC
    `

    const serviceStats = await db.$queryRaw<
      Array<{ serviceId: string; serviceName: string; total: number; noShows: number }>
    >`
      SELECT 
        r."serviceId" as "serviceId",
        s."name" as "serviceName",
        CAST(COUNT(*) AS INTEGER) as "total",
        CAST(SUM(CASE WHEN r."status" = 'NO_SHOW' THEN 1 ELSE 0 END) AS INTEGER) as "noShows"
      FROM "Reservation" r
      JOIN "Service" s ON r."serviceId" = s."id"
      WHERE r."agencyId" = ${agencyId}
        AND r."joinedAt" >= ${periodAgo}
      GROUP BY r."serviceId", s."name"
      ORDER BY "noShows" DESC
      LIMIT 10
    `

    const hourlyStats = await db.$queryRaw<Array<{ hour: number; total: number; noShows: number }>>`
      SELECT 
        CAST(EXTRACT(HOUR FROM "joinedAt") AS INTEGER) as "hour",
        CAST(COUNT(*) AS INTEGER) as "total",
        CAST(SUM(CASE WHEN "status" = 'NO_SHOW' THEN 1 ELSE 0 END) AS INTEGER) as "noShows"
      FROM "Reservation"
      WHERE "agencyId" = ${agencyId}
        AND "joinedAt" >= ${periodAgo}
      GROUP BY 1
      ORDER BY "hour" ASC
    `

    const reclaimedNoShows = await db.reservation.count({
      where: {
        agencyId,
        status: 'NO_SHOW',
        skippedForNoShow: true,
        reclaimRequestedAt: { not: null },
        joinedAt: { gte: periodAgo },
      },
    })

    return c.json({
      success: true,
      analytics: {
        summary: {
          totalReservations,
          noShows,
          cancelled,
          noShowRate,
          cancelRate,
          reclaimedNoShows,
          reclaimRate: noShows > 0 ? Math.round((reclaimedNoShows / noShows) * 100) : 0,
        },
        dailyTrend: dailyStats.map((d) => ({
          date: d.date,
          total: Number(d.total),
          noShows: Number(d.noShows),
          rate: Number(d.total) > 0 ? Math.round((Number(d.noShows) / Number(d.total)) * 100) : 0,
        })),
        byService: serviceStats.map((s) => ({
          serviceId: s.serviceId,
          serviceName: s.serviceName,
          total: Number(s.total),
          noShows: Number(s.noShows),
          rate: Number(s.total) > 0 ? Math.round((Number(s.noShows) / Number(s.total)) * 100) : 0,
        })),
        byHour: hourlyStats.map((h) => ({
          hour: Number(h.hour),
          total: Number(h.total),
          noShows: Number(h.noShows),
          rate: Number(h.total) > 0 ? Math.round((Number(h.noShows) / Number(h.total)) * 100) : 0,
        })),
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/peak-hours ────────────────────────────────────────────────────────

/**
 * GET /agency/peak-hours?agencyId=XXX
 * Returns peak-hour analysis and demand patterns for the agency
 */
app.get('/peak-hours', async (c) => {
  try {
    const agencyId = c.req.query('agencyId')
    if (!agencyId) {
      return c.json({ error: 'agencyId required' }, 400)
    }

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    await requireAgencyAccess(c, agencyId)

    // 0.6.142 benefits engine — demand-pattern trends are BASIC.
    const peakHoursGate = await analyticsGate(agencyId, 'BASIC')
    if (peakHoursGate) return peakHoursGate

    const thirtyDaysAgo = new Date()
    thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30)

    // Hourly demand distribution
    const hourlyDemand = await db.$queryRaw<Array<{ hour: number; count: number; avgWait: number }>>`
      SELECT 
        CAST(EXTRACT(HOUR FROM "joinedAt") AS INTEGER) as "hour",
        CAST(COUNT(*) AS INTEGER) as "count",
        COALESCE(AVG("estimatedWait"), 0)::float8 as "avgWait"
      FROM "Reservation"
      WHERE "agencyId" = ${agencyId}
        AND "joinedAt" >= ${thirtyDaysAgo}
      GROUP BY 1
      ORDER BY "hour" ASC
    `

    // Day of week demand
    const weekdayDemand = await db.$queryRaw<Array<{ weekday: number; count: number; avgWait: number }>>`
      SELECT 
        CAST(EXTRACT(DOW FROM "joinedAt") AS INTEGER) as "weekday",
        CAST(COUNT(*) AS INTEGER) as "count",
        COALESCE(AVG("estimatedWait"), 0)::float8 as "avgWait"
      FROM "Reservation"
      WHERE "agencyId" = ${agencyId}
        AND "joinedAt" >= ${thirtyDaysAgo}
      GROUP BY 1
      ORDER BY "weekday" ASC
    `

    // Peak hours by service
    const servicePeakHours = await db.$queryRaw<
      Array<{ serviceId: string; serviceName: string; peakHour: number; count: number }>
    >`
      SELECT 
        r."serviceId" as "serviceId",
        s."name" as "serviceName",
        CAST(EXTRACT(HOUR FROM r."joinedAt") AS INTEGER) as "peakHour",
        CAST(COUNT(*) AS INTEGER) as "count"
      FROM "Reservation" r
      JOIN "Service" s ON r."serviceId" = s."id"
      WHERE r."agencyId" = ${agencyId}
        AND r."joinedAt" >= ${thirtyDaysAgo}
      GROUP BY r."serviceId", s."name", 3
      ORDER BY r."serviceId", "count" DESC
    `

    // Find top 3 peak hours
    const peakHours = hourlyDemand
      .map((h) => ({ hour: Number(h.hour), count: Number(h.count), avgWait: Number(h.avgWait) }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 3)

    // Busiest weekday
    const busiestDay =
      weekdayDemand.length > 0
        ? weekdayDemand
            .map((d) => ({
              weekday: Number(d.weekday),
              count: Number(d.count),
              avgWait: Number(d.avgWait),
            }))
            .sort((a, b) => b.count - a.count)[0]
        : null

    // Daily average wait time trend (past 30 days)
    const dailyWaitTrend = await db.$queryRaw<Array<{ date: string; avgWait: number; count: number }>>`
      SELECT 
        DATE("joinedAt")::text as "date",
        COALESCE(AVG("estimatedWait"), 0)::float8 as "avgWait",
        CAST(COUNT(*) AS INTEGER) as "count"
      FROM "Reservation"
      WHERE "agencyId" = ${agencyId}
        AND "joinedAt" >= ${thirtyDaysAgo}
      GROUP BY DATE("joinedAt")
      ORDER BY "date" ASC
    `

    const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

    return c.json({
      success: true,
      analytics: {
        peakHours,
        busiestDay: busiestDay
          ? { ...busiestDay, name: weekdayNames[busiestDay.weekday] }
          : null,
        hourlyDemand: hourlyDemand.map((h) => ({
          hour: Number(h.hour),
          count: Number(h.count),
          avgWait: Math.round(Number(h.avgWait)),
        })),
        weekdayDemand: weekdayDemand.map((d) => ({
          weekday: Number(d.weekday),
          name: weekdayNames[Number(d.weekday)],
          count: Number(d.count),
          avgWait: Math.round(Number(d.avgWait)),
        })),
        servicePeakHours: servicePeakHours.map((s) => ({
          serviceId: s.serviceId,
          serviceName: s.serviceName,
          peakHour: Number(s.peakHour),
          count: Number(s.count),
        })),
        dailyWaitTrend: dailyWaitTrend.map((d) => ({
          date: d.date,
          avgWait: Math.round(Number(d.avgWait)),
          count: Number(d.count),
        })),
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/analytics/dashboard (Task 42-b) ──────────────────────────────────
//
// GET /api/agency/analytics/dashboard?period=7d|30d|90d|12m
//
// Consolidated dashboard analytics for the caller's agency (owner AND staff —
// same resolution as /history). ALL bucketing/math is UTC. The desktop local
// API (Task 42-c) implements the IDENTICAL response shape — change both or
// neither. Semantics:
//   - end = now; 7d/30d/90d → start = end − N×24h; 12m → 00:00 UTC of the
//     month 11 months before the current month (12 calendar months incl. current)
//   - previous period = [start − length, start)
//   - every count is keyed on joinedAt falling in the range (current status)
//   - avgWaitMinutes   = mean(calledAt − joinedAt)     over rows that have calledAt
//   - avgServiceMinutes = mean(completedAt − calledAt) over rows that have both
//   - walkIn = isWalkIn true; online = !isWalkIn AND userId != null (same
//     convention as GET /agency/stats)
//   - uniqueCustomers = distinct non-null userId (walk-ins carry no account)
//   - rates are 0–100 with one decimal (0 when total = 0); durations/ratings
//     one decimal or null when there is no data
//   - deltas vs previous period: count/duration metrics are percent change
//     (null when previous is 0/none); noShowRate is a percentage-point delta
//   - timeseries buckets: calendar days (UTC) from start to end for 7d/30d/90d,
//     calendar months for 12m — every bucket present, zero-filled
// Implementation: ONE findMany for the current range + one for the previous
// range, aggregated in JS; Service/Branch/Counter names via lookup maps.
// Task 3: helpers + computation extracted to lib/analytics-dashboard.ts
// (shared with GET /api/admin/analytics/*); GLOBAL mode = agencyId null.

// Short-lived bounded in-memory cache for /analytics/dashboard (30s TTL) to
// shield the 2 GB National Node from repeated dashboard refreshes under peak load.
const ANALYTICS_DASHBOARD_CACHE = new Map<string, { data: unknown; expiresAt: number }>()
const ANALYTICS_DASHBOARD_TTL_MS = 30_000
const ANALYTICS_DASHBOARD_MAX_ENTRIES = 200

function invalidateAgencyAnalyticsCache(agencyId: string) {
  const prefix = `${agencyId}:`
  for (const key of ANALYTICS_DASHBOARD_CACHE.keys()) {
    if (key.startsWith(prefix)) ANALYTICS_DASHBOARD_CACHE.delete(key)
  }
}

app.get('/analytics/dashboard', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = await resolveUserAgencyId(user)
    if (!agencyId) {
      return c.json({ error: 'No agency associated with this account' }, 403)
    }

    const rawPeriod = c.req.query('period') || '30d'
    const period: DashboardPeriod = (DASHBOARD_PERIODS as readonly string[]).includes(rawPeriod)
      ? (rawPeriod as DashboardPeriod)
      : '30d'

    // 0.6.142 benefits engine — the KPI dashboard is BASIC-tier analytics.
    const dashboardGate = await analyticsGate(agencyId, 'BASIC')
    if (dashboardGate) return dashboardGate

    const cacheKey = `${agencyId}:${period}`
    const cached = ANALYTICS_DASHBOARD_CACHE.get(cacheKey)
    if (cached && cached.expiresAt > Date.now()) {
      return c.json({ success: true, data: cached.data })
    }

    const data = await computeAnalyticsDashboard({ agencyId, period })
    if (ANALYTICS_DASHBOARD_CACHE.size >= ANALYTICS_DASHBOARD_MAX_ENTRIES) {
      const oldestKey = ANALYTICS_DASHBOARD_CACHE.keys().next().value
      if (oldestKey) ANALYTICS_DASHBOARD_CACHE.delete(oldestKey)
    }
    ANALYTICS_DASHBOARD_CACHE.set(cacheKey, { data, expiresAt: Date.now() + ANALYTICS_DASHBOARD_TTL_MS })
    return c.json({ success: true, data })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Task 54-a — AGENCY OWNER analytics sections (doc-2 spec §15-28) ─────────
//
// One endpoint per owner sidebar section (§16). ALL of them:
//   - resolve the caller's agency FIRST (ownership/staff row via the same
//     resolver as /analytics/dashboard) and scope EVERY query by agencyId
//     BEFORE aggregation (spec §4 data-scope rule + §50 multi-tenancy) —
//     an owner can never widen the window by changing parameters (§49),
//   - SUPER_ADMIN may pass ?agencyId= to inspect a specific agency (the same
//     bypass requireAgencyAccess grants elsewhere); owners/staff CANNOT —
//     a provided agencyId that is not theirs → 403,
//   - accept the full §3.1 period set through the shared resolver and return
//     `resolved: { period, granularity, from, to, previousFrom, previousTo }`,
//   - zero-safe: an empty agency returns zeroed counters, never errors.

/** Common scope resolution for the owner sections. */
async function resolveOwnerAnalyticsScope(c: Context): Promise<{ ok: true; agencyId: string; user: SessionUser } | { ok: false; status: number; message: string }> {
  const agencyIdParam = c.req.query('agencyId')
  const user = await requireAuth(c)

  if (agencyIdParam) {
    // Explicit agencyId → same ownership gate as /profile (owner, staff of
    // that agency, or SUPER_ADMIN).
    const ownership = await verifyAgencyOwnership(user.id, agencyIdParam)
    const isAdmin = user.role === 'SUPER_ADMIN'
    if (!isAdmin && !ownership) {
      return { ok: false, status: 403, message: 'You do not have access to this agency' }
    }
    const exists = await db.agency.findFirst({ where: { id: agencyIdParam }, select: { id: true } })
    if (!exists) return { ok: false, status: 404, message: 'Agency not found' }
    return { ok: true, agencyId: agencyIdParam, user }
  }

  const agencyId = await resolveUserAgencyId(user)
  if (!agencyId) {
    return { ok: false, status: 403, message: 'No agency associated with this account' }
  }
  return { ok: true, agencyId, user }
}

/**
 * §37 RESTRICTED ANALYTICS: financial + working-hours sections are owner/level
 * management data — an AGENCY_STAFF caller gets 403 even though they belong to
 * the agency (server-side enforcement; hiding the nav item is NOT sufficient).
 */
async function resolveOwnerOnlyScope(c: Context): Promise<{ ok: true; agencyId: string; user: SessionUser } | { ok: false; status: number; message: string }> {
  const scope = await resolveOwnerAnalyticsScope(c)
  if (!scope.ok) return scope
  if (scope.user.role === 'SUPER_ADMIN') return scope
  const ownership = await verifyAgencyOwnership(scope.user.id, scope.agencyId)
  if (ownership?.isOwner) return scope
  return { ok: false, status: 403, message: 'FORBIDDEN' }
}

/** Owner-side reservation rows: agency-scoped + optional §3.2 org filters. */
async function fetchOwnerReservationRows(c: Context, agencyId: string, rangeStart: Date, rangeEnd: Date) {
  const where: Record<string, unknown> = { agencyId, joinedAt: { gte: rangeStart, lte: rangeEnd } }
  const serviceId = c.req.query('serviceId')
  if (serviceId) where.serviceId = serviceId
  const counterId = c.req.query('counterId')
  if (counterId) where.counterId = counterId
  const branchId = c.req.query('branchId')
  const staffId = c.req.query('staffId')
  if (branchId || staffId) {
    const counterFilter: Record<string, unknown> = {}
    if (branchId) counterFilter.branchId = branchId
    if (staffId) counterFilter.staffId = staffId
    where.counter = counterFilter
  }
  const status = c.req.query('status')
  if (status) where.status = status
  const channel = c.req.query('channel')
  if (channel === 'walkIn') where.isWalkIn = true
  if (channel === 'online') where.isWalkIn = false

  return db.reservation.findMany({
    where,
    select: {
      status: true,
      joinedAt: true,
      calledAt: true,
      completedAt: true,
      cancelledAt: true,
      rating: true,
      isWalkIn: true,
      userId: true,
      serviceId: true,
      counterId: true,
      agencyId: true,
    },
  })
}

// GET /agency/analytics/overview — §17 Owner Overview.
app.get('/analytics/overview', async (c) => {
  try {
    const scope = await resolveOwnerAnalyticsScope(c)
    if (!scope.ok) return c.json({ success: false, error: scope.message }, scope.status as any)
    const agencyId = scope.agencyId
    // 0.6.142 benefits engine — §16 overview is BASIC-tier analytics.
    const overviewGate = await analyticsGate(agencyId, 'BASIC')
    if (overviewGate) return overviewGate
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)

    const algiersNow = new Date(Date.now() + 60 * 60 * 1000)
    const todayStart = new Date(Date.UTC(algiersNow.getUTCFullYear(), algiersNow.getUTCMonth(), algiersNow.getUTCDate()) - 60 * 60 * 1000)

    const [rows, agency, branchRows, staffRows, deviceRows, countersTotal] = await Promise.all([
      fetchOwnerReservationRows(c, agencyId, pq.range.start, pq.range.end),
      db.agency.findUnique({ where: { id: agencyId }, select: { id: true, name: true, category: true, isQueueOpen: true, workingHoursStart: true, workingHoursEnd: true } }),
      db.branch.findMany({ where: { agencyId }, select: { id: true, name: true, isActive: true } }),
      db.agencyStaff.findMany({ where: { agencyId, isActive: true }, select: { id: true } }),
      db.agencyDevice.findMany({ where: { agencyId }, select: { id: true, status: true, lastHeartbeatAt: true } }),
      db.counter.count({ where: { branch: { agencyId } } }),
    ])

    const agg = aggregateReservations(rows, pq.range)
    const servedToday = rows.filter((r) => r.status === 'COMPLETED' && r.completedAt !== null && r.completedAt >= todayStart).length
    const onlineDevices = deviceRows.filter((d) => d.status === 'ONLINE' || (d.lastHeartbeatAt !== null && d.lastHeartbeatAt >= new Date(Date.now() - 15 * 60 * 1000))).length
    const ratings = aggregateRatings(rows)

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        agency: agency ? { id: agency.id, name: agency.name, category: agency.category, isQueueOpen: agency.isQueueOpen } : null,
        kpis: agg.kpis,
        statusDistribution: agg.statusDistribution,
        ratings: { average: ratings.average, count: ratings.count, distribution: ratings.distribution },
        resources: {
          branchesTotal: branchRows.length,
          branchesActive: branchRows.filter((b) => b.isActive).length,
          staffActive: staffRows.length,
          countersTotal,
          devicesTotal: deviceRows.length,
          devicesOnline: onlineDevices,
        },
        today: { servedToday },
        timeseries: agg.timeseries,
        peak: agg.peak,
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /agency/analytics/reservations — §18 Owner Reservation Analytics.
app.get('/analytics/reservations', async (c) => {
  try {
    const scope = await resolveOwnerAnalyticsScope(c)
    if (!scope.ok) return c.json({ success: false, error: scope.message }, scope.status as any)
    const agencyId = scope.agencyId
    // 0.6.142 benefits engine — §17 reservation trends are BASIC-tier.
    const reservationsGate = await analyticsGate(agencyId, 'BASIC')
    if (reservationsGate) return reservationsGate
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)

    const [rows, counterRows, serviceRows, branchRows] = await Promise.all([
      fetchOwnerReservationRows(c, agencyId, pq.range.start, pq.range.end),
      db.counter.findMany({ where: { branch: { agencyId } }, select: { id: true, name: true, branchId: true, branch: { select: { name: true } } } }),
      db.service.findMany({ where: { agencyId }, select: { id: true, name: true } }),
      db.branch.findMany({ where: { agencyId }, select: { id: true, name: true } }),
    ])

    const agg = aggregateReservations(rows, pq.range)
    const counterInfo = new Map(counterRows.map((ct) => [ct.id, ct]))
    const branchName = new Map(branchRows.map((b) => [b.id, b.name]))
    const serviceName = new Map(serviceRows.map((s) => [s.id, s.name]))

    const byService = groupReservationStats(rows, (r) => r.serviceId)
      .map((s) => ({ serviceId: s.key, name: serviceName.get(s.key) ?? 'Unknown', ...s }))
      .sort((a, b) => b.count - a.count)
    const byBranch = groupReservationStats(rows, (r) => (r.counterId ? counterInfo.get(r.counterId)?.branchId ?? null : null))
      .map((s) => ({ branchId: s.key, name: branchName.get(s.key) ?? 'Unknown branch', ...s }))
      .sort((a, b) => b.count - a.count)
    const byCounter = groupReservationStats(rows, (r) => r.counterId)
      .map((s) => {
        const info = counterInfo.get(s.key)
        return { counterId: s.key, name: info?.name ?? 'Unknown counter', branchName: info ? branchName.get(info.branchId) ?? '—' : '—', ...s }
      })
      .sort((a, b) => b.count - a.count)
      .slice(0, 12)

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        kpis: agg.kpis,
        statusDistribution: agg.statusDistribution,
        channel: {
          onlineCount: agg.kpis.onlineCount,
          walkInCount: agg.kpis.walkInCount,
          total: agg.kpis.total,
          onlineRate: agg.kpis.onlineRate,
          walkInRate: agg.kpis.walkInRate,
          daily: agg.timeseries.map((t) => ({ bucket: t.bucket, online: t.online, walkIn: t.walkIn })),
        },
        timeseries: agg.timeseries,
        hourlyTraffic: agg.hourlyTraffic,
        weekdayTraffic: agg.weekdayTraffic,
        peak: agg.peak,
        byService,
        byBranch,
        byCounter,
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /agency/analytics/queue — §19 Owner Queue Analytics.
app.get('/analytics/queue', async (c) => {
  try {
    const scope = await resolveOwnerAnalyticsScope(c)
    if (!scope.ok) return c.json({ success: false, error: scope.message }, scope.status as any)
    const agencyId = scope.agencyId
    // 0.6.142 benefits engine — §18 queue-flow trends are BASIC-tier.
    const queueGate = await analyticsGate(agencyId, 'BASIC')
    if (queueGate) return queueGate
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)

    const [rows, agency, queueSettings, waitingRows, counterRows] = await Promise.all([
      fetchOwnerReservationRows(c, agencyId, pq.range.start, pq.range.end),
      db.agency.findUnique({ where: { id: agencyId }, select: { isQueueOpen: true } }),
      db.queueSettings.findFirst({ where: { agencyId }, select: { isPaused: true, pausedAt: true, openedAt: true } }),
      db.reservation.findMany({ where: { agencyId, status: { in: ['WAITING', 'CALLED', 'SERVING'] } }, select: { id: true, displayNumber: true, status: true, joinedAt: true, calledAt: true }, orderBy: { joinedAt: 'asc' } }),
      db.counter.findMany({ where: { branch: { agencyId } }, select: { id: true, name: true, isActive: true } }),
    ])

    const agg = aggregateReservations(rows, pq.range)
    const now = new Date()
    const liveCounts = { WAITING: 0, CALLED: 0, SERVING: 0 }
    let currentWaitSumMs = 0
    for (const r of waitingRows) {
      if (r.status in liveCounts) liveCounts[r.status as keyof typeof liveCounts]++
      if (r.status === 'WAITING') currentWaitSumMs += now.getTime() - r.joinedAt.getTime()
    }
    const nextTicket = waitingRows.find((r) => r.status === 'WAITING') ?? null
    const avgCurrentWaitMinutes = liveCounts.WAITING > 0 ? round1(currentWaitSumMs / liveCounts.WAITING / 60000) : null

    const counterStats = groupReservationStats(rows, (r) => r.counterId)
      .map((s) => {
        const info = counterRows.find((ct) => ct.id === s.key)
        return {
          counterId: s.key,
          name: info?.name ?? 'Unknown counter',
          isActive: info?.isActive ?? false,
          served: s.completed,
          utilizationPct: rateOf(s.completed, agg.kpis.total),
          avgServiceMinutes: s.avgServiceMinutes,
        }
      })
      .sort((a, b) => b.served - a.served)

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        queueStatus: {
          isQueueOpen: agency?.isQueueOpen ?? false,
          isPaused: queueSettings?.isPaused ?? false,
          pausedAt: queueSettings?.pausedAt?.toISOString() ?? null,
          openedAt: queueSettings?.openedAt?.toISOString() ?? null,
        },
        live: {
          currentlyWaiting: liveCounts.WAITING,
          currentlyCalled: liveCounts.CALLED,
          currentlyServing: liveCounts.SERVING,
          queueLength: liveCounts.WAITING,
          nextTicket: nextTicket ? { id: nextTicket.id, displayNumber: nextTicket.displayNumber, joinedAt: nextTicket.joinedAt.toISOString() } : null,
          avgCurrentWaitMinutes,
        },
        period: {
          avgWaitingTimeMinutes: agg.kpis.avgWaitMinutes,
          medianWaitingTimeMinutes: agg.kpis.medianWaitMinutes,
          maxWaitingTimeMinutes: agg.kpis.maxWaitMinutes,
          avgServiceDurationMinutes: agg.kpis.avgServiceMinutes,
          callsPerHour: round1(rows.filter((r) => r.calledAt).length / hoursSpan(pq.range.start, pq.range.end)),
          customersServedPerHour: round1(agg.kpis.completed / hoursSpan(pq.range.start, pq.range.end)),
          noShowRate: agg.kpis.noShowRate,
          abandonmentRate: agg.kpis.noShowRate,
          queueSizeByHour: agg.hourlyTraffic,
          counterUtilization: counterStats,
        },
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /agency/analytics/branches — §20 Owner Branch Analytics (own agency only).
app.get('/analytics/branches', async (c) => {
  try {
    const scope = await resolveOwnerAnalyticsScope(c)
    if (!scope.ok) return c.json({ success: false, error: scope.message }, scope.status as any)
    const agencyId = scope.agencyId
    // 0.6.142 benefits engine — per-branch breakdown is ADVANCED analytics.
    const branchesGate = await analyticsGate(agencyId, 'ADVANCED')
    if (branchesGate) return branchesGate
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)

    const [rows, branchRows, counterRows, deviceRows, staffRows] = await Promise.all([
      fetchOwnerReservationRows(c, agencyId, pq.range.start, pq.range.end),
      db.branch.findMany({ where: { agencyId }, select: { id: true, name: true, nameAr: true, nameFr: true, isActive: true, isMain: true, createdAt: true } }),
      db.counter.findMany({ where: { branch: { agencyId } }, select: { id: true, branchId: true, isActive: true, staffId: true } }),
      db.agencyDevice.findMany({ where: { agencyId }, select: { id: true, branchId: true, status: true, lastHeartbeatAt: true } }),
      db.agencyStaff.findMany({ where: { agencyId, isActive: true }, select: { id: true, branchId: true } }),
    ])

    const agg = aggregateReservations(rows, pq.range)
    const counterBranch = new Map(counterRows.map((ct) => [ct.id, ct.branchId]))
    const branchStats = groupReservationStats(rows, (r) => (r.counterId ? counterBranch.get(r.counterId) ?? null : null))
    const statsByBranch = new Map(branchStats.map((s) => [s.key, s]))

    const branches = branchRows.map((b) => {
      const s = statsByBranch.get(b.id)
      const branchCounters = counterRows.filter((ct) => ct.branchId === b.id)
      const branchStaff = staffRows.filter((st) => st.branchId === b.id)
      const branchDevices = deviceRows.filter((d) => d.branchId === b.id)
      return {
        branchId: b.id,
        name: b.name,
        nameAr: b.nameAr,
        nameFr: b.nameFr,
        isActive: b.isActive,
        isMain: b.isMain,
        countersTotal: branchCounters.length,
        countersActive: branchCounters.filter((ct) => ct.isActive).length,
        staffActive: branchStaff.length,
        devicesTotal: branchDevices.length,
        devicesOnline: branchDevices.filter((d) => d.status === 'ONLINE' || (d.lastHeartbeatAt !== null && d.lastHeartbeatAt >= new Date(Date.now() - 15 * 60 * 1000))).length,
        reservations: s?.count ?? 0,
        customersServed: s?.completed ?? 0,
        completed: s?.completed ?? 0,
        cancelled: s?.cancelled ?? 0,
        noShow: s?.noShow ?? 0,
        completionRate: s?.completionRate ?? 0,
        avgWaitMinutes: s?.avgWaitMinutes ?? null,
        avgServiceMinutes: s?.avgServiceMinutes ?? null,
      }
    }).sort((a, b) => b.reservations - a.reservations || a.name.localeCompare(b.name))

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        totals: { branches: branchRows.length, reservationsInPeriod: agg.kpis.total },
        branches,
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /agency/analytics/staff — §21 Owner Staff Analytics (own agency only).
// Staff attribution uses the ONLY historical link the data model offers:
// Reservation.counterId → Counter.staffId ("occupied by" at serve time).
app.get('/analytics/staff', async (c) => {
  try {
    const scope = await resolveOwnerAnalyticsScope(c)
    if (!scope.ok) return c.json({ success: false, error: scope.message }, scope.status as any)
    const agencyId = scope.agencyId
    // 0.6.142 benefits engine — employee analytics are ADVANCED-tier.
    const staffGate = await analyticsGate(agencyId, 'ADVANCED')
    if (staffGate) return staffGate
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)

    const [rows, staffRows, counterRows] = await Promise.all([
      fetchOwnerReservationRows(c, agencyId, pq.range.start, pq.range.end),
      db.agencyStaff.findMany({
        where: { agencyId },
        select: { id: true, role: true, isActive: true, joinedAt: true, branchId: true, user: { select: { id: true, fullName: true } } },
      }),
      db.counter.findMany({ where: { branch: { agencyId } }, select: { id: true, name: true, branchId: true, staffId: true } }),
    ])

    const counterToStaff = new Map(counterRows.map((ct) => [ct.id, ct.staffId]))
    const stats = groupReservationStats(rows, (r) => (r.counterId ? counterToStaff.get(r.counterId) ?? null : null))
    const statsByStaff = new Map(stats.map((s) => [s.key, s]))

    const staff = staffRows.map((st) => {
      const s = statsByStaff.get(st.id)
      const staffCounters = counterRows.filter((ct) => ct.staffId === st.id)
      return {
        staffId: st.id,
        userId: st.user.id,
        name: st.user.fullName,
        role: st.role,
        isActive: st.isActive,
        branchId: st.branchId,
        countersAssigned: staffCounters.length,
        reservationsHandled: s?.count ?? 0,
        completed: s?.completed ?? 0,
        cancelled: s?.cancelled ?? 0,
        noShow: s?.noShow ?? 0,
        completionRate: s?.completionRate ?? 0,
        avgServiceMinutes: s?.avgServiceMinutes ?? null,
        avgWaitMinutes: s?.avgWaitMinutes ?? null,
      }
    }).sort((a, b) => b.reservationsHandled - a.reservationsHandled || a.name.localeCompare(b.name))

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        totals: { staff: staffRows.length, active: staffRows.filter((s) => s.isActive).length },
        staff,
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /agency/analytics/customers — §22 Owner Customer Analytics.
// Scope: ONLY customers who interacted with THIS agency (§22 forbids using
// analytics to discover unrelated customers). Rows carry id + name only.
app.get('/analytics/customers', async (c) => {
  try {
    const scope = await resolveOwnerAnalyticsScope(c)
    if (!scope.ok) return c.json({ success: false, error: scope.message }, scope.status as any)
    const agencyId = scope.agencyId
    // 0.6.142 benefits engine — customer analytics are ADVANCED-tier.
    const customersGate = await analyticsGate(agencyId, 'ADVANCED')
    if (customersGate) return customersGate
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range

    const [rows, firstEverRows, topRows, serviceRows] = await Promise.all([
      fetchOwnerReservationRows(c, agencyId, start, end),
      db.reservation.groupBy({ by: ['userId'], where: { agencyId, userId: { not: null } }, _min: { joinedAt: true } }),
      db.reservation.groupBy({ by: ['userId'], where: { agencyId, joinedAt: { gte: start, lte: end }, userId: { not: null } }, _count: { id: true }, orderBy: { _count: { id: 'desc' } }, take: 10 }),
      db.service.findMany({ where: { agencyId }, select: { id: true, name: true } }),
    ])
    // Second round-trip (needs topRows first) — ONE extra query, still no N+1.
    const topUsers = topRows.length
      ? await db.user.findMany({ where: { id: { in: topRows.map((t) => t.userId as string) } }, select: { id: true, fullName: true } })
      : []

    const onlineRows = rows.filter((r) => r.userId)
    const uniqueCustomers = new Set(onlineRows.map((r) => r.userId as string)).size
    // New = first-ever reservation at this agency falls inside the window.
    const newCustomers = firstEverRows.filter((f) => {
      const min = f._min.joinedAt
      return min !== null && min >= start && min <= end
    }).length
    const repeatVisits = onlineRows.length - uniqueCustomers
    const cancelled = aggCancelled(rows)
    const noShow = aggNoShow(rows)

    const serviceName = new Map(serviceRows.map((s) => [s.id, s.name]))
    const byService = groupReservationStats(rows, (r) => r.serviceId)
      .map((s) => ({ serviceId: s.key, name: serviceName.get(s.key) ?? 'Unknown', count: s.count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8)

    const nameMap = new Map(topUsers.map((u) => [u.id, u.fullName]))
    const reservationsPerCustomer = uniqueCustomers > 0 ? round1(onlineRows.length / uniqueCustomers) : 0

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        totals: {
          uniqueCustomers,
          newCustomers,
          returningCustomers: firstEverRows.filter((f) => {
            const min = f._min.joinedAt
            return min !== null && min < start
          }).length,
          repeatVisits,
          reservationsPerCustomer,
          cancellationRate: rateOf(cancelled, rows.length),
          noShowRate: rateOf(noShow, rows.length),
        },
        mostRequestedServices: byService,
        topCustomers: topRows.map((t) => ({ userId: t.userId, name: nameMap.get(t.userId as string) ?? 'Unknown', reservations: t._count.id })),
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

function aggCancelled(rows: Array<{ status: string }>): number {
  return rows.filter((r) => r.status === 'CANCELLED').length
}
function aggNoShow(rows: Array<{ status: string }>): number {
  return rows.filter((r) => r.status === 'NO_SHOW').length
}

// GET /agency/analytics/satisfaction — §23 Owner Customer Satisfaction (Review).
app.get('/analytics/satisfaction', async (c) => {
  try {
    const scope = await resolveOwnerAnalyticsScope(c)
    if (!scope.ok) return c.json({ success: false, error: scope.message }, scope.status as any)
    const agencyId = scope.agencyId
    // 0.6.142 benefits engine — satisfaction analytics are ADVANCED-tier.
    const satisfactionGate = await analyticsGate(agencyId, 'ADVANCED')
    if (satisfactionGate) return satisfactionGate
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range

    const [reviews, counterRows, branchRows, serviceRows] = await Promise.all([
      db.review.findMany({
        where: { agencyId, createdAt: { gte: start, lte: end } },
        select: { rating: true, replyText: true, createdAt: true, reservation: { select: { serviceId: true, counterId: true } } },
        orderBy: { createdAt: 'desc' },
      }),
      db.counter.findMany({ where: { branch: { agencyId } }, select: { id: true, branchId: true } }),
      db.branch.findMany({ where: { agencyId }, select: { id: true, name: true } }),
      db.service.findMany({ where: { agencyId }, select: { id: true, name: true } }),
    ])

    const agg = aggregateRatings(reviews)

    const counterBranch = new Map(counterRows.map((ct) => [ct.id, ct.branchId]))
    const branchName = new Map(branchRows.map((b) => [b.id, b.name]))
    const serviceName = new Map(serviceRows.map((s) => [s.id, s.name]))

    const ratingTrends = new Map<string, { sum: number; count: number }>()
    for (const r of reviews) {
      if (r.rating < 1 || r.rating > 5) continue
      const key = `${r.createdAt.getUTCFullYear()}-${String(r.createdAt.getUTCMonth() + 1).padStart(2, '0')}`
      const t = ratingTrends.get(key) ?? { sum: 0, count: 0 }
      t.sum += r.rating
      t.count++
      ratingTrends.set(key, t)
    }

    const byService = new Map<string, { count: number; sum: number }>()
    const byBranch = new Map<string, { count: number; sum: number }>()
    for (const r of reviews) {
      if (r.rating >= 1 && r.rating <= 5) {
        const serviceId = r.reservation?.serviceId
        if (serviceId) {
          const s = byService.get(serviceId) ?? { count: 0, sum: 0 }
          s.count++
          s.sum += r.rating
          byService.set(serviceId, s)
        }
        const branchId = r.reservation?.counterId ? counterBranch.get(r.reservation.counterId) : undefined
        if (branchId) {
          const b = byBranch.get(branchId) ?? { count: 0, sum: 0 }
          b.count++
          b.sum += r.rating
          byBranch.set(branchId, b)
        }
      }
    }

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        summary: {
          average: agg.average,
          count: agg.count,
          distribution: agg.distribution,
          responseRate: agg.responseRate,
          responded: agg.withResponse,
        },
        byService: Array.from(byService.entries()).map(([serviceId, s]) => ({ serviceId, name: serviceName.get(serviceId) ?? 'Unknown', count: s.count, avgRating: round1(s.sum / s.count) })).sort((a, b) => b.count - a.count),
        byBranch: Array.from(byBranch.entries()).map(([branchId, s]) => ({ branchId, name: branchName.get(branchId) ?? 'Unknown branch', count: s.count, avgRating: round1(s.sum / s.count) })).sort((a, b) => b.count - a.count),
        ratingTrend: Array.from(ratingTrends.entries()).sort(([a], [b]) => a.localeCompare(b)).map(([bucket, t]) => ({ bucket, avgRating: round1(t.sum / t.count), count: t.count })),
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /agency/analytics/working-hours — §24 Owner Working Hours (agency-level
// operational report; NOT available to Agency Staff per §37).
app.get('/analytics/working-hours', async (c) => {
  try {
    const scope = await resolveOwnerOnlyScope(c)
    if (!scope.ok) return c.json({ success: false, error: scope.message }, scope.status as any)
    const agencyId = scope.agencyId
    // 0.6.142 benefits engine — §20 working-hours is a FULL-tier report.
    const workingHoursGate = await analyticsGate(agencyId, 'FULL')
    if (workingHoursGate) return workingHoursGate
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)

    const rows = await fetchOwnerReservationRows(c, agencyId, pq.range.start, pq.range.end)
    const agg = aggregateReservations(rows, pq.range)
    const agency = await db.agency.findUnique({ where: { id: agencyId }, select: { workingHoursStart: true, workingHoursEnd: true, workingDays: true } })

    // Served-by-hour uses completedAt (when the work actually happened).
    const servedByHourCounts = new Array<number>(24).fill(0)
    const waitByHour: Array<{ sum: number; count: number }> = Array.from({ length: 24 }, () => ({ sum: 0, count: 0 }))
    for (const r of rows) {
      if (r.completedAt) servedByHourCounts[r.completedAt.getUTCHours()]++
      if (r.calledAt) {
        const h = r.joinedAt.getUTCHours()
        waitByHour[h].sum += r.calledAt.getTime() - r.joinedAt.getTime()
        waitByHour[h].count++
      }
    }

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        operatingHours: {
          start: agency?.workingHoursStart ?? null,
          end: agency?.workingHoursEnd ?? null,
          workingDays: agency?.workingDays ?? null,
        },
        reservationsByHour: agg.hourlyTraffic,
        servedByHour: servedByHourCounts.map((count, hour) => ({ hour, count })),
        avgWaitByHour: waitByHour.map((w, hour) => ({ hour, avgWaitMinutes: w.count > 0 ? round1(w.sum / w.count / 60000) : null })),
        weekdayTraffic: agg.weekdayTraffic,
        peak: agg.peak,
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /agency/analytics/payments — §26 Owner Payments (OWN agency only; §15
// forbids cross-agency financial visibility, §37 forbids staff financial
// analytics entirely).
app.get('/analytics/payments', async (c) => {
  try {
    const scope = await resolveOwnerOnlyScope(c)
    if (!scope.ok) return c.json({ success: false, error: scope.message }, scope.status as any)
    const agencyId = scope.agencyId
    // 0.6.142 benefits engine — §21 financial reports are FULL-tier.
    const paymentsGate = await analyticsGate(agencyId, 'FULL')
    if (paymentsGate) return paymentsGate
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range

    const [rows, agency] = await Promise.all([
      db.transaction.findMany({
        where: { agencyId, createdAt: { gte: start, lte: end } },
        select: { amount: true, amountPaid: true, priceSnapshot: true, currencySnapshot: true, status: true, paymentMethod: true, createdAt: true },
      }),
      db.agency.findUnique({ where: { id: agencyId }, select: { subscriptionTier: true, subscriptionStatus: true, subscriptionPlanId: true, subscriptionExpiresAt: true, subscriptionStartsAt: true } }),
    ])

    const paidOf = (r: { amount: number; amountPaid: number | null; priceSnapshot: number | null }) => r.amountPaid ?? r.priceSnapshot ?? r.amount
    const byStatus: Record<string, { count: number; value: number }> = {}
    const byMethod: Record<string, number> = {}
    const bucketValues = new Map<string, number>()
    for (const key of pq.range.bucketKeys) bucketValues.set(key, 0)
    let totalPaid = 0
    let currency: string | null = null

    for (const r of rows) {
      const value = paidOf(r)
      if (!currency && r.currencySnapshot) currency = r.currencySnapshot
      const s = (byStatus[r.status] ??= { count: 0, value: 0 })
      s.count++
      byMethod[r.paymentMethod] = (byMethod[r.paymentMethod] ?? 0) + 1
      // Revenue counts BOTH settled statuses: manual approvals write APPROVED,
      // Chargily settlement writes COMPLETED (same rule as the admin analytics).
      if ((SETTLED_TRANSACTION_STATUSES as readonly string[]).includes(r.status)) {
        s.value += value
        totalPaid += value
        const bucketKey = pq.range.granularity === 'monthly'
          ? `${r.createdAt.getUTCFullYear()}-${String(r.createdAt.getUTCMonth() + 1).padStart(2, '0')}`
          : `${r.createdAt.getUTCFullYear()}-${String(r.createdAt.getUTCMonth() + 1).padStart(2, '0')}-${String(r.createdAt.getUTCDate()).padStart(2, '0')}`
        if (bucketValues.has(bucketKey)) bucketValues.set(bucketKey, (bucketValues.get(bucketKey) ?? 0) + value)
      }
    }

    const plan = agency?.subscriptionPlanId
      ? await db.subscriptionPlan.findUnique({ where: { id: agency.subscriptionPlanId }, select: { name: true, displayName: true, price: true, billingCycle: true } })
      : null

    // ── Billing analyzer upgrade: invoice KPIs for this agency (documents
    // issued for its settled subscription payments, QR-verified count).
    const [invoiceRows, invoiceVerifyCount] = await Promise.all([
      db.invoice.findMany({
        where: { agencyId, issuedAt: { gte: start, lte: end } },
        select: { amount: true, currency: true, status: true, sourceType: true, verificationCount: true },
      }),
      db.invoiceVerification.count({
        where: { verifiedAt: { gte: start, lte: end }, invoice: { agencyId } },
      }),
    ])
    const invoicedAmount = invoiceRows
      .filter((i) => i.status === 'ISSUED')
      .reduce((sum, i) => sum + i.amount, 0)

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        subscription: agency
          ? {
              tier: agency.subscriptionTier,
              status: agency.subscriptionStatus,
              startsAt: agency.subscriptionStartsAt?.toISOString() ?? null,
              expiresAt: agency.subscriptionExpiresAt?.toISOString() ?? null,
              plan,
            }
          : null,
        totals: {
          transactionsInPeriod: rows.length,
          paid: SETTLED_TRANSACTION_STATUSES.reduce((n, s) => n + (byStatus[s]?.count ?? 0), 0),
          pending: byStatus.PENDING?.count ?? 0,
          rejected: byStatus.REJECTED?.count ?? 0,
          totalPaid,
          currency: currency ?? 'DZD',
        },
        byStatus,
        byPaymentMethod: byMethod,
        paymentTimeseries: Array.from(bucketValues.entries()).map(([bucket, value]) => ({ bucket, value })),
        // Billing manager / invoice KPIs (new canonical document source)
        billing: {
          invoicesIssued: invoiceRows.length,
          invoicedAmount,
          currency: invoiceRows[0]?.currency ?? currency ?? 'DZD',
          cancelledInvoices: invoiceRows.filter((i) => i.status === 'CANCELLED').length,
          qrVerifications: invoiceVerifyCount,
        },
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /agency/analytics/devices — §27 Owner Hardware & Devices (own agency).
app.get('/analytics/devices', async (c) => {
  try {
    const scope = await resolveOwnerAnalyticsScope(c)
    if (!scope.ok) return c.json({ success: false, error: scope.message }, scope.status as any)
    const agencyId = scope.agencyId
    // 0.6.142 benefits engine — device/fleet analytics are ADVANCED-tier.
    const devicesGate = await analyticsGate(agencyId, 'ADVANCED')
    if (devicesGate) return devicesGate
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range

    const [deviceRows, hardwareOrders] = await Promise.all([
      db.agencyDevice.findMany({ where: { agencyId }, select: { id: true, name: true, type: true, status: true, connectionType: true, branchId: true, lastHeartbeatAt: true, totalUptimeSec: true, offlineCapable: true, updatedAt: true } }),
      db.hardwareOrder.findMany({ where: { agencyId, createdAt: { gte: start, lte: end } }, select: { id: true, status: true } }),
    ])

    const byStatus: Record<string, number> = {}
    const byType: Record<string, number> = {}
    const byConnection: Record<string, number> = {}
    let totalUptimeSec = 0
    const heartbeatCutoff = new Date(Date.now() - 15 * 60 * 1000)
    let online = 0
    let offline = 0
    for (const d of deviceRows) {
      byStatus[d.status] = (byStatus[d.status] ?? 0) + 1
      byType[d.type] = (byType[d.type] ?? 0) + 1
      byConnection[d.connectionType] = (byConnection[d.connectionType] ?? 0) + 1
      totalUptimeSec += d.totalUptimeSec
      if (d.status === 'ONLINE' || (d.lastHeartbeatAt !== null && d.lastHeartbeatAt >= heartbeatCutoff)) online++
      else offline++
    }

    const hardwareByStatus: Record<string, number> = {}
    for (const o of hardwareOrders) hardwareByStatus[o.status] = (hardwareByStatus[o.status] ?? 0) + 1

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        totals: { devices: deviceRows.length, online, offline, totalUptimeSec },
        byStatus,
        byType,
        byConnection,
        devices: deviceRows.map((d) => ({
          id: d.id,
          name: d.name,
          type: d.type,
          status: d.status,
          branchId: d.branchId,
          lastHeartbeatAt: d.lastHeartbeatAt?.toISOString() ?? null,
          offlineCapable: d.offlineCapable,
        })),
        hardwareOrdersInPeriod: { count: hardwareOrders.length, byStatus: hardwareByStatus },
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/profile ───────────────────────────────────────────────────────────

app.get('/profile', async (c) => {
  try {
    const agencyIdParam = c.req.query('agencyId')

    let agencyId: string | null
    if (agencyIdParam) {
      // Phase 2c: Explicit ownership check when agencyId comes from the request
      await ensureAgencyIdOwnership(c, agencyIdParam)
      await requireAgencyAccess(c, agencyIdParam)
      agencyId = agencyIdParam
    } else {
      const user = await requireAuth(c)
      agencyId = user.agencyId || await resolveUserAgencyId(user)
    }

    if (!agencyId) {
      return c.json({ error: 'No agency found' }, 404)
    }

    const agency = await db.agency.findUnique({
      where: { id: agencyId },
      include: { queueSettings: { take: 1 } },
    })

    if (!agency) {
      return c.json({ error: 'No agency found' }, 404)
    }

    return c.json({
      id: agency.id,
      name: agency.name,
      nameAr: agency.nameAr,
      nameFr: agency.nameFr,
      address: agency.address,
      category: agency.category,
      phone: agency.phone,
      email: agency.email,
      code: agency.customCode,
      logoUrl: agency.logoUrl,
      coverUrl: agency.coverUrl,
      workingHoursStart: agency.workingHoursStart,
      workingHoursEnd: agency.workingHoursEnd,
      workingDays: agency.workingDays,
      // Task 51 — canonical location fields (spec §2). locationUpdatedAt is
      // server-managed freshness metadata; null = "not set yet".
      latitude: agency.latitude,
      longitude: agency.longitude,
      postalCode: agency.postalCode,
      locationVerified: agency.locationVerified,
      locationSource: agency.locationSource,
      locationUpdatedAt: agency.locationUpdatedAt,
      // Task 37: the profile page must show the REAL queue state instead of a
      // hardcoded "Queue Active" badge. isQueueOpen lives on the Agency row;
      // queuePaused mirrors QueueSettings.isPaused (the include above already
      // fetches the singleton row) so the UI can render a distinct "Paused"
      // badge. Additive keys — older desktop builds ignore them safely.
      isQueueOpen: agency.isQueueOpen,
      queuePaused: agency.queueSettings[0]?.isPaused ?? false,
      // Capacity under the same convention as GET /settings: maxReservations
      // (primary) + maxQueueSize (legacy alias).
      maxReservations: agency.maxActiveReservations,
      maxQueueSize: agency.maxActiveReservations,
      // Agencies Management — specialties the agency serves (ids + resolved
      // localized names) so the profile editor can spread-save them back.
      ...await (async () => {
        const map = await getActiveSpecialtyMap()
        const enriched = attachSpecialties(agency, map)
        return { specialtyIds: enriched.specialtyIds, specialties: enriched.specialties }
      })(),
      // ── Billing / legal identity (authenticated profile only — NEVER
      // returned by public agency endpoints; shown on invoices) ──
      legalNif: agency.legalNif,
      legalNis: agency.legalNis,
      legalRib: agency.legalRib,
      legalRc: agency.legalRc,
      legalServicePhone: agency.legalServicePhone,
      legalName: agency.legalName,
      legalAddress: agency.legalAddress,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// Round 15 — shared handler for PATCH and PUT /profile. PUT matters because
// the desktop outbox logs agency-profile mutations as PUT /api/agency/profile
// and replays them verbatim to the cloud; without a PUT route every replay 404'd.
async function handleAgencyProfileUpdate(c: Context) {
  try {
    const body = await c.req.json()
    const validation = validateBody(updateAgencyProfileSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId: agencyIdParam } = body
    const validatedData = validation.data

    let agencyId: string | null
    if (agencyIdParam) {
      // Phase 2c: Explicit ownership check when agencyId comes from the request
      await ensureAgencyIdOwnership(c, agencyIdParam)
      await requireAgencyAccess(c, agencyIdParam)
      agencyId = agencyIdParam
    } else {
      const user = await requireAuth(c)
      agencyId = user.agencyId || await resolveUserAgencyId(user)
    }

    if (!agencyId) {
      return c.json({ error: 'No agency found' }, 404)
    }

    // Task 37-c: profile edits are owner territory unless the staff member was
    // granted canManageProfile (owner/SUPER_ADMIN pass; GETs stay open).
    await requireAgencyAuthority(c, agencyId, 'canManageProfile')

    const targetAgency = await db.agency.findUnique({ where: { id: agencyId } })
    if (!targetAgency) return c.json({ error: 'No agency found' }, 404)

    // 0.6.54 — agency phone rule: the number must be DEDICATED (held by no
    // user outside this agency's own owner/staff circle) or one of the
    // owner's/staff's own numbers (surfaced by GET /agency/phone-options).
    if ((validatedData as { phone?: string | null }).phone !== undefined) {
      const phoneRule = await assertAgencyPhoneUsable(targetAgency.id, (validatedData as { phone?: string | null }).phone)
      if (!phoneRule.ok) {
        return c.json({
          success: false,
          error: 'This phone number is used by another account — use a dedicated number or pick one of the owner/staff numbers',
        }, 409)
      }
    }

    // Agencies Management — category must exist + be active in the dictionary.
    if ((validatedData as { category?: string }).category !== undefined) {
      const categoryError = await categorySlugError((validatedData as { category: string }).category)
      if (categoryError) {
        return c.json({ success: false, error: categoryError }, 400)
      }
    }

    // Agencies Management — validate specialty ids against the EFFECTIVE
    // category (the new one when the request changes it, else the stored one).
    const effectiveCategoryForSpecs = (validatedData as { category?: string }).category ?? targetAgency.category
    let specialtyIdsJson: string | undefined
    if (('specialtyIds' in (validatedData as Record<string, unknown>))) {
      const rawIds = (validatedData as { specialtyIds?: string[] | null }).specialtyIds
      const ids = Array.isArray(rawIds) ? rawIds : []
      const cat = await db.agencyCategory.findFirst({
        where: { OR: [{ slug: effectiveCategoryForSpecs }, { name: effectiveCategoryForSpecs }] },
        select: { id: true },
      })
      if (ids.length && !cat) {
        return c.json({ success: false, error: 'INVALID_CATEGORY' }, 400)
      }
      const specError = cat ? await specialtyIdsError(cat.id, ids) : (ids.length ? 'INVALID_CATEGORY' : null)
      if (specError) {
        return c.json({ success: false, error: specError }, 400)
      }
      specialtyIdsJson = serializeSpecialtyIds(ids)
    }

    // Task 2-c — normalize on write: logo/cover (and any other URL-shaped
    // field) are stored as the canonical RELATIVE /api/upload/file/... path
    // (desktop-local absolute URLs and request-origin absolute URLs are
    // stripped to their path). Legacy outbox replays land here as PUT
    // /profile (see app.put below) — both entry points share this handler.
    const normalizedData = normalizeRecordFileUrls(validatedData as Record<string, unknown>) as typeof validatedData

    // Task 42: the three schedule columns are NOT NULL with DB defaults — a
    // null from a "spread the GET response back" client must be DROPPED here
    // (keep the stored value), never written. Nullable columns legitimately
    // write null ("clear this field").
    if ((normalizedData as Record<string, unknown>).workingHoursStart === null) delete (normalizedData as Record<string, unknown>).workingHoursStart
    if ((normalizedData as Record<string, unknown>).workingHoursEnd === null) delete (normalizedData as Record<string, unknown>).workingHoursEnd
    if ((normalizedData as Record<string, unknown>).workingDays === null) delete (normalizedData as Record<string, unknown>).workingDays

    // Task 5 — Algeria address selectors: wilaya (two-digit code) + city
    // (commune Latin name). The UI always sends them as a coherent PAIR.
    // Null-tolerant: null means "not set yet" → keep the stored value
    // (matches the schedule-fields contract above). A lone null is dropped
    // so a half-set location can never land on the row.
    const locationData = normalizedData as Record<string, unknown>
    if (locationData.wilaya === null || locationData.city === null) {
      delete locationData.wilaya
      delete locationData.city
    }

    // Task 51 — Agency Location & Maps: canonical location fields (lat/lng
    // PAIR rule + locationUpdatedAt=now stamping live in the helper; range
    // checks already ran in updateAgencyProfileSchema).
    const locationPatch = buildAgencyLocationPatch(locationData)
    if (locationPatch.error) {
      return c.json({ success: false, error: locationPatch.error }, 400)
    }

    await db.agency.update({
      where: { id: targetAgency.id },
      data: {
        ...(normalizedData.name !== undefined && { name: normalizedData.name }),
        ...(normalizedData.nameAr !== undefined && { nameAr: normalizedData.nameAr }),
        ...(normalizedData.nameFr !== undefined && { nameFr: normalizedData.nameFr }),
        ...(normalizedData.description !== undefined && { description: normalizedData.description }),
        ...(normalizedData.descriptionAr !== undefined && { descriptionAr: normalizedData.descriptionAr }),
        ...(normalizedData.descriptionFr !== undefined && { descriptionFr: normalizedData.descriptionFr }),
        ...(normalizedData.address !== undefined && { address: normalizedData.address }),
        ...(normalizedData.phone !== undefined && { phone: normalizedData.phone }),
        ...(normalizedData.category !== undefined && { category: normalizedData.category }),
        ...(specialtyIdsJson !== undefined && { specialtyIds: specialtyIdsJson }),
        ...(normalizedData.website !== undefined && { website: normalizedData.website }),
        // Round 15 — files + schedule fields (schema extended this round).
        ...(('logoUrl' in normalizedData) && { logoUrl: (normalizedData as Record<string, unknown>).logoUrl as string | undefined }),
        ...(('coverUrl' in normalizedData) && { coverUrl: (normalizedData as Record<string, unknown>).coverUrl as string | undefined }),
        ...(('workingHoursStart' in normalizedData) && { workingHoursStart: (normalizedData as Record<string, unknown>).workingHoursStart as string | undefined }),
        ...(('workingHoursEnd' in normalizedData) && { workingHoursEnd: (normalizedData as Record<string, unknown>).workingHoursEnd as string | undefined }),
        ...(('workingDays' in normalizedData) && { workingDays: (normalizedData as Record<string, unknown>).workingDays as string | undefined }),
        // Task 5 — Algeria address (wilaya two-digit code + commune Latin name)
        ...(('wilaya' in normalizedData) && { wilaya: (normalizedData as Record<string, unknown>).wilaya as string | undefined }),
        ...(('city' in normalizedData) && { city: (normalizedData as Record<string, unknown>).city as string | undefined }),
        // Task 51 — canonical location (lat/lng pair + stamp + metadata)
        ...locationPatch.data,
        // ── Billing / legal identity (NOT public — invoices only) ──
        ...(('legalNif' in normalizedData) && { legalNif: (normalizedData as Record<string, unknown>).legalNif as string | null | undefined }),
        ...(('legalNis' in normalizedData) && { legalNis: (normalizedData as Record<string, unknown>).legalNis as string | null | undefined }),
        ...(('legalRib' in normalizedData) && { legalRib: (normalizedData as Record<string, unknown>).legalRib as string | null | undefined }),
        ...(('legalRc' in normalizedData) && { legalRc: (normalizedData as Record<string, unknown>).legalRc as string | null | undefined }),
        ...(('legalServicePhone' in normalizedData) && { legalServicePhone: (normalizedData as Record<string, unknown>).legalServicePhone as string | null | undefined }),
        ...(('legalName' in normalizedData) && { legalName: (normalizedData as Record<string, unknown>).legalName as string | null | undefined }),
        ...(('legalAddress' in normalizedData) && { legalAddress: (normalizedData as Record<string, unknown>).legalAddress as string | null | undefined }),
      },
    })

    // Task 44: explicit SyncChange capture — profile edits must reach the
    // desktop feed (see POST /branches note).
    try {
      await recordSyncChangeNow({ agencyId: targetAgency.id, model: 'Agency', recordId: targetAgency.id, operation: 'update' })
    } catch { /* capture must never fail the business write */ }

    // Emit realtime event (fire-and-forget)
    emitAgencyEvent('agency:updated', targetAgency.id, {
      action: 'profile-updated',
    })

    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
}

app.patch('/profile', handleAgencyProfileUpdate)
app.put('/profile', handleAgencyProfileUpdate)

// ─── 0.6.54 — phone options for the agency-phone picker ──────────────────────
// The agency phone must be a DEDICATED number or one of these numbers; the
// profile editor renders them as one-tap chips under the phone field.
app.get('/phone-options', async (c) => {
  try {
    const user = await requireAuth(c)
    let agencyId: string | null = user.agencyId || null
    if (!agencyId) agencyId = await resolveUserAgencyId(user)

    // SUPER_ADMIN may inspect any agency via ?agencyId= (owner/staff are
    // pinned to their own agency through the session).
    const requestedId = c.req.query('agencyId')
    if (requestedId) {
      if (user.role !== 'SUPER_ADMIN') {
        await ensureAgencyIdOwnership(c, requestedId)
        await requireAgencyAccess(c, requestedId)
      }
      agencyId = requestedId
    }
    if (!agencyId) return c.json({ success: false, error: 'No agency found' }, 404)

    const options = await getAgencyPhoneOptions(agencyId)
    return c.json({ success: true, ...options })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/qr-code ───────────────────────────────────────────────────────────

app.get('/qr-code', async (c) => {
  try {
    // Require authentication to generate QR code
    await requireAuth(c)

    const code = c.req.query('code')

    if (!code) {
      return c.json(
        { success: false, error: 'code query param is required' },
        400
      )
    }

    // Task 83 — optional per-branch QR: ?code=<agencyCode>&branchId=<id>
    // encodes the branch deep link (?branch=<subCode>) so every branch has
    // its own scannable code. Ownership is enforced: the branch must belong
    // to the agency whose code is being encoded.
    let qrData: string
    const branchId = c.req.query('branchId')
    if (branchId) {
      const branch = await db.branch.findUnique({
        where: { id: branchId },
        select: { subCode: true, agency: { select: { customCode: true } } },
      })
      if (!branch || !branch.subCode || branch.agency.customCode !== code) {
        return c.json(
          { success: false, error: 'Branch not found for this agency code' },
          404
        )
      }
      const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://blastidz.online'
      qrData = `${baseUrl}/?branch=${branch.subCode}`
    } else {
      // Encode as a URL so phone scanners can open it as a clickable link
      const baseUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://blastidz.online'
      qrData = `${baseUrl}/?code=${code}`
    }

    const svgString = await QRCode.toString(qrData, {
      type: 'svg',
      width: 256,
      margin: 2,
      color: {
        dark: '#047857',
        light: '#ffffff',
      },
      errorCorrectionLevel: 'M',
    })

    return c.body(svgString, 200, {
      'Content-Type': 'image/svg+xml',
      'Cache-Control': 'public, max-age=3600',
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/queue ─────────────────────────────────────────────────────────────

app.get('/queue', async (c) => {
  try {
    const agencyId = c.req.query('agencyId')
    const statusParam = c.req.query('status') || 'WAITING,CALLED'
    // 0.6.127 perf/hardening — the client-supplied status list used to go
    // straight into the WHERE clause: `status=COMPLETED` would load the
    // agency's ENTIRE ticket history over and over (this endpoint is polled
    // every 10s AND on every realtime event). Whitelist the live statuses;
    // history surfaces use the dedicated completed/history endpoints.
    const ALLOWED_QUEUE_STATUSES = ['WAITING', 'CALLED', 'SERVING'] as const
    const requested = statusParam.split(',').map(s => s.trim().toUpperCase()).filter(Boolean)
    const statuses = requested.filter(s => (ALLOWED_QUEUE_STATUSES as readonly string[]).includes(s))
    const effectiveStatuses = statuses.length > 0 ? statuses : ['WAITING', 'CALLED']

    if (!agencyId) {
      return c.json({ error: 'agencyId required' }, 400)
    }

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    await requireAgencyAccess(c, agencyId)

    const reservations = await db.reservation.findMany({
      where: {
        agencyId,
        status: { in: effectiveStatuses },
      },
      // 0.6.127 — hard cap: the live board never legitimately shows 500
      // concurrent tickets; unbounded findMany let a pathological queue
      // (or a status=COMPLETED probe) drag the whole table every poll.
      take: 500,
      include: {
        user: { select: { id: true, fullName: true, username: true, phoneNumber: true, avatarUrl: true } },
        service: { select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true, priority: true } },
      },
      // P2-10 — MUST match the call-next ordering in lib/queue-claim.ts
      // (priority DESC, queueNumber ASC) so nextCallableId agrees with what
      // call-next actually claims.
      orderBy: [
        { service: { priority: 'desc' } },
        { queueNumber: 'asc' },
      ],
    })

    // Task 2-a — one shared partition for the whole response: which WAITING
    // tickets are callable NOW vs scheduled for a later date/time. The list
    // still shows BOTH (they are real bookings), but each entry now carries
    // callableNow so staff surfaces can stop counting scheduled tickets as
    // "waiting now" — the exact divergence that produced the VPS phantom.
    const waitingReservations = reservations.filter(r => r.status === 'WAITING')
    // 0.6.127 perf — position lookup via Map (the old waitingReservations.
    // indexOf(res) was O(n²) on every poll of the busiest endpoint).
    const waitingPositionById = new Map(waitingReservations.map((r, i) => [r.id, i + 1]))
    const { callable: callableWaiting, scheduled: scheduledWaiting } = partitionWaiting(waitingReservations)
    const callableById = new Set(callableWaiting.map(r => r.id))
    const entries = reservations.map((res) => ({
      id: res.id,
      queueNumber: res.displayNumber,
      customerName: res.isWalkIn ? (res.walkInCustomerName || 'Walk-in') : (res.user?.fullName || res.user?.username || 'Unknown'),
      customerPhone: res.user?.phoneNumber || null,
      customerAvatar: res.user?.avatarUrl || null,
      serviceName: res.service.name,
      serviceNameAr: res.service.nameAr,
      serviceNameFr: res.service.nameFr,
      joinedAt: res.joinedAt.toISOString(),
      status: res.status,
      position: res.status === 'WAITING' ? (waitingPositionById.get(res.id) ?? 0) : 0,
      isWalkIn: res.isWalkIn,
      walkInCustomerName: res.walkInCustomerName,
      importToken: res.isWalkIn ? (res.importToken || null) : null,
      preferredTime: res.preferredTime,
      fixedTimeEnabled: res.fixedTimeEnabled,
      postponeCount: res.postponeCount,
      // Task 2-a — NEW field (backward compatible): true ⇔ call-next would
      // take this ticket right now. Scheduled tickets (future reservedDate or
      // future fixed preferredTime) report callableNow:false + why.
      callableNow: res.status === 'WAITING' ? callableById.has(res.id) : undefined,
      scheduledReason: res.status === 'WAITING' && !callableById.has(res.id)
        ? scheduledReason(res)
        : undefined,
    }))

    // 0.7.00 PDP — live board rows carry NO customer identity while the
    // mode is active (server-side strip — never a UI-only hide).
    return c.json({
      entries: await pdpScrubTicketRows(entries),
      // Task 2-a — staff-facing counts derived from the SAME criteria as
      // call-next, with CANONICAL names (see lib/queue-waiting.ts contract):
      //   waitingCount   — all WAITING tickets in the queue (callable + scheduled)
      //   callableCount  — call-next would take these RIGHT NOW
      //   scheduledCount — WAITING but booked for a later date/time
      // The list still shows scheduled entries (they are real bookings) and
      // each entry carries callableNow/scheduledReason so any surface can
      // stop counting them as "waiting now" — the exact VPS phantom class.
      waitingCount: callableWaiting.length + scheduledWaiting.length,
      callableCount: callableWaiting.length,
      scheduledCount: scheduledWaiting.length,
      calledCount: reservations.filter(r => r.status === 'CALLED').length,
      nextCallableId: pickNextCallable(waitingReservations)?.id ?? null,
      today: todayLocalDateString(),
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/queue/call-next (MUST be before /agency/queue/:id) ────────────────

app.post('/queue/call-next', async (c) => {
  try {
    const { agencyId, serviceId, counterId } = await c.req.json()

    if (!agencyId) {
      return c.json({ error: 'agencyId required' }, 400)
    }

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    const user = await requireAgencyAccess(c, agencyId)

    // Rate limit by user ID
    checkRateLimit(user.id, QUEUE_RATE_LIMIT)

    // Task 37-c + r21-7 + r23: staff queue authority + counter CONTROL —
    // enforced for EVERY account, the OWNER included (only SUPER_ADMIN keeps
    // the platform bypass). COUNTER_SETUP_REQUIRED when the agency has no
    // active counter; COUNTER_CONTROL_REQUIRED (legacy alias
    // OCCUPY_COUNTER_FIRST) when the caller controls none / not the one passed.
    const queueGate = await enforceQueueStaffAuthority(user, agencyId, counterId)
    if (!queueGate.ok) {
      return c.json(queueGateErrorBody(queueGate), queueGate.status as any)
    }
    // r23 — when the request omitted the counter, the ticket binds to the
    // caller's CONTROLLED counter (the gate just verified it) so the customer
    // always gets a "go to counter #" pointer.
    const effectiveCounterId = counterId || queueGate.controlledCounterId || null

    // 0.8.10 — run independent pre-checks in parallel (cuts 4 sequential DB hops to 1)
    const [agencyCheck, callNextGate, queueSettings, targetCounter] = await Promise.all([
      db.agency.findUnique({ where: { id: agencyId } }),
      // 0.6.164 — plan-driven gate: ACTIVE subscription, or a plan whose
      // dormantOperations flag is ON (a never-paid FREE agency can call next
      // within its ticket/counter benefits). Replaces the old hasActiveSubscription
      // 403 + strict assertOperational 402 pair.
      requireQueueSubscription(agencyId),
      db.queueSettings.findFirst({ where: { agencyId } }),
      effectiveCounterId
        ? db.counter.findFirst({
            where: {
              id: effectiveCounterId,
              branch: { agencyId },
              isActive: true,
            },
            select: { id: true, currentReservationId: true },
          })
        : Promise.resolve(null),
    ])

    if (!agencyCheck) {
      return c.json({ error: 'Agency not found' }, 404)
    }
    if (!callNextGate.ok) {
      return c.json(
        { error: callNextGate.message, code: callNextGate.code },
        callNextGate.status as any
      )
    }
    if (queueSettings?.isPaused) {
      return c.json({ error: 'Queue is paused' }, 400)
    }
    if (effectiveCounterId && !targetCounter) {
      return c.json({ error: 'Counter not found or inactive' }, 404)
    }

    // ── UNIFIED QUEUE (atomic claim) ──
    // One shared, DB-level-atomic implementation for ALL staff workstations:
    // optimistic-concurrency claim (updateMany WHERE status='WAITING' — two
    // desks can never call the same ticket; the loser claims the NEXT
    // candidate), the staff+counter+queueSettings assignment committed in the
    // SAME transaction, automatic concurrent-operation retries (withTxRetry),
    // and retransmission protection via the X-Idempotency-Key header (the
    // global idempotencyGuard). Task 2-a counts still travel on every
    // "nothing to call" response.
    const claim = await claimNextTicket({
      agencyId,
      counterId: effectiveCounterId,
      serviceId: serviceId ?? null,
      actorUserId: user.id,
      // Task 4-a — identity rides into the shared claim lib so the ONE
      // ticket_claimed event (emitted there) carries the acting staff.
      identity: { uid: user.id, userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId },
    })

    const nextReservation = claim.ok ? (claim.reservation as any) : null
    const autoCompleted = claim.ok ? claim.autoCompleted : []
    const queueWaitingCount = claim.counts.waitingCount
    const queueCallableCount = claim.counts.callableCount
    const queueScheduledCount = claim.counts.scheduledCount

    // Automatic-conflict-retry contract: when EVERY callable candidate was
    // taken by concurrent desks mid-transaction, surface a retryable 409 —
    // the retry re-evaluates the whole queue and claims the next ticket.
    if (!claim.ok && claim.kind === 'CONFLICT') {
      return c.json({
        success: false,
        error: 'Concurrent call detected. Please try again.',
        shouldRetry: true,
        waitingCount: queueWaitingCount,
        callableCount: queueCallableCount,
        scheduledCount: queueScheduledCount,
      }, 409)
    }

    // 0.7.11 — س1-09 (audit): the pause gate is enforced INSIDE the claim
    // transaction; a pause committed between this route's pre-check and the
    // claim now fails the claim instead of calling one ticket through.
    if (!claim.ok && claim.kind === 'QUEUE_PAUSED') {
      return c.json({
        success: false,
        error: 'Queue is paused',
        waitingCount: queueWaitingCount,
        callableCount: queueCallableCount,
        scheduledCount: queueScheduledCount,
      }, 400)
    }

    // Task 2-a — this call changed reservation-state-derived numbers exposed
    // by the CACHED public GETs (/api/stats tag 'stats', /api/agencies tag
    // 'agencies' waitingCount). Invalidate them eagerly — a cached waiting
    // count served after a call is exactly the class of staleness that
    // brought down the VPS phantom report. No-op when nothing is cached.
    invalidateResponseCacheTag('stats', 'agencies')

    if (!nextReservation) {
      // Task 2-a — truthful "nothing to call" responses. The old blanket
      // 'No customers waiting' was WRONG whenever scheduled tickets existed:
      // staff saw them as waiting (list/stats) and call-next refused them.
      if (queueWaitingCount > 0) {
        return c.json({
          success: false,
          error: `${queueScheduledCount} customer(s) waiting but none callable yet — ticket(s) are booked for a later time or date`,
          errorKey: 'ONLY_SCHEDULED_WAITING',
          // Task 2-a — CANONICAL count names, identical meaning to the list
          // (lib/queue-waiting.ts contract): waitingCount = all WAITING,
          // callableCount = callable now (0 here), scheduledCount = booked later.
          waitingCount: queueWaitingCount,
          callableCount: queueCallableCount,
          scheduledCount: queueScheduledCount,
        }, 404)
      }
      return c.json({ error: 'No customers waiting' }, 404)
    }

    // Emit auto-completed events for previous serving customer
    for (const completed of autoCompleted) {
      emitQueueEvent('queue:completed', agencyId, {
        reservationId: completed.id,
        displayNumber: completed.displayNumber,
        autoCompleted: true,
      })
    }

    // Emit realtime events (non-blocking — fire and forget). r21-7 — the
    // payload carries the counter identity so customer surfaces can say
    // "go to counter X" (اذهب إلى الشباك).
    const claimCounter = (nextReservation as any).counter || null
    const counterPayload = claimCounter
      ? {
          id: claimCounter.id,
          name: claimCounter.name,
          number: claimCounter.number,
          nameAr: claimCounter.nameAr ?? null,
          nameFr: claimCounter.nameFr ?? null,
        }
      : null
    emitQueueEvent('queue:called', agencyId, {
      reservationId: nextReservation.id,
      displayNumber: nextReservation.displayNumber,
      agencyName: agencyCheck.name,
      // Task 24: userId inside data so the customer's full-screen turn alert fires
      userId: nextReservation.userId || null,
      customerName: (nextReservation as any).walkInCustomerName || (nextReservation as any).user?.fullName || '',
      isWalkIn: !!(nextReservation as any).isWalkIn,
      serviceId: nextReservation.serviceId,
      counterId: claimCounter?.id ?? null,
      counterName: claimCounter?.name ?? null,
      counter: counterPayload,
    })
    if (nextReservation.userId) {
      // 0.6.126 — payload parity with the legacy route: agencyName rides on
      // the event so the in-app call layout always shows WHERE the customer
      // is called (previously only ticket + counter made it through here).
      emitNotificationEvent('notification:your-turn', nextReservation.userId, {
        ticketNumber: nextReservation.displayNumber,
        agencyId,
        userId: nextReservation.userId,
        reservationId: nextReservation.id,
        agencyName: agencyCheck.name,
        serviceName: (nextReservation as any).service?.name || null,
        counterId: claimCounter?.id ?? null,
        counterName: claimCounter?.name ?? null,
        counter: counterPayload,
      })

      // ── Lock-screen call delivery when the app is CLOSED/backgrounded ──
      // 0.6.126 audit fix: the CANONICAL calling route (every web dashboard
      // uses it) previously emitted socket events only — with the app dead
      // the customer got NO notification at all. Data-only FCM →
      // BlastiFirebaseMessagingService renders the call-style alert
      // (full-screen intent over the keyguard + repeating alarm + Stop).
      try {
        // 0.8.10 — reuse user.{fcmToken,language} already loaded by claimNextTicket
        const callRecipient = (nextReservation as any).user as { fcmToken?: string | null; language?: string | null } | null
        if (callRecipient?.fcmToken) {
          void sendTurnCallPush(callRecipient.fcmToken, {
            userId: nextReservation.userId,
            reservationId: nextReservation.id,
            agencyId,
            ticketNumber: nextReservation.displayNumber,
            agencyName: agencyCheck.name,
            agencyNameAr: (agencyCheck as any).nameAr ?? null,
            agencyNameFr: (agencyCheck as any).nameFr ?? null,
            counterName: claimCounter?.name ?? null,
            language: callRecipient.language ?? undefined,
          }).catch(() => { /* push is best-effort — the in-app alert already fired */ })
        }
      } catch (pushErr) {
        console.warn('[agency/queue/call-next] turn-call push failed:', pushErr instanceof Error ? pushErr.message : pushErr)
      }
    }
    emitKioskEvent(agencyId, {
      nowServing: nextReservation.displayNumber,
      action: 'called',
    })

    return c.json({
      success: true,
      autoCompleted: autoCompleted.length > 0 ? autoCompleted.map(c => ({ id: c.id, displayNumber: c.displayNumber })) : undefined,
      reservation: {
        id: nextReservation.id,
        displayNumber: nextReservation.displayNumber,
        customerName: (nextReservation as any).walkInCustomerName || (nextReservation as any).user?.fullName || '',
        isWalkIn: !!(nextReservation as any).isWalkIn,
        // UNIFIED QUEUE: full mirror fields so desktop workstations can apply
        // the authoritative result to their local mirror without a re-fetch.
        queueNumber: nextReservation.queueNumber,
        calledAt: nextReservation.calledAt,
        counterId: nextReservation.counterId || null,
        serviceId: nextReservation.serviceId,
        userId: nextReservation.userId || null,
        status: 'CALLED',
      },
    })
  } catch (error: unknown) {
    if (error instanceof RateLimitError) {
      return c.json(
        { success: false, error: error.message, retryAfter: error.retryAfter },
        429
      )
    }
    const err = authErrorResponse(error)
    // Task 4-a — unexpected failures (DB errors, 5xx) land in the queue event
    // stream; rate limits / auth / validation rejections are not logged.
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'claim_failed',
        message: `Agency call-next failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /queue/call-next' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/queue/toggle-pause (MUST be before /agency/queue/:id) ─────────────

app.post('/queue/toggle-pause', async (c) => {
  try {
    const body = await c.req.json()
    const agencyIdSchema = z.object({
      agencyId: z.string().min(1, 'Agency ID is required'),
    })
    const validation = validateBody(agencyIdSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId } = validation.data

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    const pauseCaller = await requireAgencyAccess(c, agencyId)

    // Task 37-c + r21-7: pause/resume is queue management — staff need
    // canManageQueue AND a CONTROLLED counter (owner/SUPER_ADMIN pass).
    const pauseGate = await enforceQueueStaffAuthority(pauseCaller, agencyId)
    if (!pauseGate.ok) {
      return c.json(queueGateErrorBody(pauseGate), pauseGate.status as any)
    }

    // Check agency has an active subscription
    const agencyCheck = await db.agency.findUnique({ where: { id: agencyId } })
    if (!agencyCheck) {
      return c.json({ error: 'Agency not found' }, 404)
    }
    // 0.6.164 — plan-driven gate (see the call-next site): pause/resume is
    // part of the queue workflow a dormantOperations plan keeps available.
    const pauseSubGate = await requireQueueSubscription(agencyId)
    if (!pauseSubGate.ok) {
      return c.json(
        { error: pauseSubGate.message, code: pauseSubGate.code },
        pauseSubGate.status as any
      )
    }

    const queueSettings = await db.queueSettings.findFirst({ where: { agencyId } })
    if (!queueSettings) {
      return c.json({ error: 'Queue settings not found' }, 404)
    }

    const newPausedState = !queueSettings.isPaused

    await db.queueSettings.update({
      where: { id: queueSettings.id },
      data: {
        isPaused: newPausedState,
        pausedAt: newPausedState ? new Date() : null,
        updatedAt: new Date(),
      },
    })

    // Task 44: explicit SyncChange capture — pause state must reach the
    // desktop feed (see POST /branches note).
    try {
      await recordSyncChangeNow({ agencyId, model: 'QueueSettings', recordId: queueSettings.id, operation: 'update' })
    } catch { /* capture must never fail the business write */ }

    void db.auditLog.create({
      data: {
        action: newPausedState ? 'QUEUE_PAUSE' : 'QUEUE_RESUME',
        entityType: 'AGENCY',
        entityId: agencyId,
        details: JSON.stringify({ paused: newPausedState }),
      },
    }).catch(() => {})

    // Emit realtime events (non-blocking — fire and forget)
    emitQueueEvent(newPausedState ? 'queue:paused' : 'queue:resumed', agencyId, {
      isPaused: newPausedState,
    })
    emitKioskEvent(agencyId, {
      isPaused: newPausedState,
      action: newPausedState ? 'paused' : 'resumed',
    })

    // Task 4-a — queue-engine state change → queue event stream (event
    // dispatched on the RESULTING state).
    appendQueueEvent({
      event: newPausedState ? 'queue_paused' : 'queue_resumed',
      message: `Queue ${newPausedState ? 'paused' : 'resumed'} by ${pauseCaller.username}`,
      level: 'info',
      identity: { uid: pauseCaller.id, userId: pauseCaller.id, username: pauseCaller.username, role: pauseCaller.role, agencyId: pauseCaller.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId,
    })

    return c.json({ success: true, isPaused: newPausedState })
  } catch (error) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'queue_paused',
        message: `Queue toggle-pause failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /queue/toggle-pause' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/queue/walk-in (MUST be before /agency/queue/:id) ──────────────────

app.post('/queue/walk-in', async (c) => {
  try {
    const body = await c.req.json()
    const walkInSchema = z.object({
      agencyId: z.string().min(1, 'Agency ID is required'),
      serviceId: z.string().optional(),
      customerName: z.string().min(1, 'Customer name is required').max(100),
      // 0.6.149 — manual walk-ins may book a CUSTOM reservation slot instead of
      // joining the live queue: reservedDate (YYYY-MM-DD, agency-local Algiers
      // calendar) + preferredTime (HH:MM 24h). Both optional — absent means the
      // historic "ticket now" behavior. The ticket is created WAITING either
      // way; the existing callable machinery (queue-waiting.scheduledReason →
      // FUTURE_DATE / FIXED_TIME_LATER) keeps it non-callable until the slot
      // arrives, so call-next never picks it early. Self-healing: no sweeper.
      reservedDate: z.string()
        .regex(/^\d{4}-\d{2}-\d{2}$/, 'reservedDate must be YYYY-MM-DD')
        .optional(),
      preferredTime: z.string()
        .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'preferredTime must be HH:MM (24h)')
        .optional(),
    })
    const validation = validateBody(walkInSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId, serviceId, customerName, reservedDate, preferredTime } = validation.data

    // 0.6.149 — custom slot sanity: the date must not be in the past (today is
    // fine — it becomes a fixed-time ticket when a time is given). Time alone
    // on today's queue is also fine; a past time today is simply callable
    // immediately (shouldSkipForPreferredTime returns false after the slot).
    if (reservedDate) {
      const today = todayLocalDateString()
      if (reservedDate < today) {
        return c.json({ success: false, error: 'Walk-in reservation date cannot be in the past' }, 400)
      }
    }

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    const walkInCaller = await requireAgencyAccess(c, agencyId)

    // Task 37-c + r21-7: walk-in creation is queue management — staff need
    // canManageQueue AND a CONTROLLED counter (owner/SUPER_ADMIN pass).
    const walkInGate = await enforceQueueStaffAuthority(walkInCaller, agencyId)
    if (!walkInGate.ok) {
      return c.json(queueGateErrorBody(walkInGate), walkInGate.status as any)
    }

    // Check agency exists and queue is open
    const agency = await db.agency.findUnique({
      where: { id: agencyId },
      include: { queueSettings: { take: 1, orderBy: { updatedAt: 'desc' } } },
    })

    if (!agency) {
      return c.json({ success: false, error: 'Agency not found' }, 404)
    }

    // 0.6.142 benefits engine — dormant gate (402) + walk-in ticket benefits.
    // 0.6.163 — FREE-TIER TICKETING ALLOWANCE: the raw hasActiveSubscription
    // 403 (Task 31 bug 5) that used to sit here made ticket issuance
    // impossible for a never-paid FREE agency. Walk-in issuance is a
    // TICKET-CREATION path, so the dormant gate now runs WITH the resolved
    // plan row: FREE-tier agencies are admitted (the walkInReservation +
    // monthlyTickets checks below still cap them), paid tiers keep the
    // strict dormant 402. call-next / counter control keep their raw 403 —
    // those are live-queue OPERATIONS, disabled on FREE until paid.
    const walkInPlanRes = await resolveAgencyPlan(agencyId)
    const walkInOp = assertOperational(agency, walkInPlanRes?.plan ?? null)
    if (!walkInOp.ok) {
      return planLimitResponse(walkInOp)
    }
    const walkInAllowed = await checkPlanBenefit(agencyId, 'walkInReservation')
    if (!walkInAllowed.ok) {
      return planLimitResponse(walkInAllowed)
    }
    // Whole-agency monthly ticket cap (TTL-cached in the engine lib).
    const ticketsAllowed = await checkPlanBenefit(agencyId, 'monthlyTickets')
    if (!ticketsAllowed.ok) {
      return planLimitResponse(ticketsAllowed)
    }

    if (!agency.isQueueOpen) {
      return c.json({ success: false, error: 'Queue is currently closed' }, 400)
    }

    if (agency.queueSettings.length > 0 && agency.queueSettings[0].isPaused) {
      return c.json({ success: false, error: 'Queue is currently paused' }, 400)
    }

    // Resolve service
    let resolvedServiceId = serviceId
    if (!resolvedServiceId) {
      const firstService = await db.service.findFirst({
        where: { agencyId, isActive: true },
        orderBy: { createdAt: 'asc' },
      })
      if (firstService) {
        resolvedServiceId = firstService.id
      } else {
        const defaultService = await db.service.create({
          data: { agencyId, name: 'General', nameAr: 'عام', nameFr: 'Général', prefix: 'A' },
        })
        resolvedServiceId = defaultService.id
      }
    }

    const service = await db.service.findUnique({ where: { id: resolvedServiceId } })
    if (!service || !service.isActive) {
      return c.json({ success: false, error: 'Service not found or inactive' }, 404)
    }

    // Check capacity
    const activeCount = await db.reservation.count({
      where: { agencyId, status: { in: ['WAITING', 'CALLED'] } },
    })

    if (activeCount >= agency.maxActiveReservations) {
      return c.json({ success: false, error: 'Queue is full' }, 400)
    }

    // ── Unified ETA: use the same advanced engine as the mobile app ──
    const waitingCount = await db.reservation.count({
      where: { agencyId, status: 'WAITING' },
    })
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
    const effective = getEffectiveServiceTime(recentCompleted, agency.averageServiceTime)
    // P2-10 — owner-set per-service duration overrides the 7-day history.
    if (service.durationMinutes != null && service.durationMinutes > 0) {
      effective.avgMinutes = service.durationMinutes
    }
    const fortyFiveMinsAgo = new Date(Date.now() - 45 * 60 * 1000)
    const activeCounters = await db.counter.count({
      where: {
        isActive: true,
        staffId: { not: null },
        branch: { agencyId, isActive: true },
        updatedAt: { gte: fortyFiveMinsAgo },
      },
    })
    const isPausedWalkIn = agency.queueSettings.length > 0 ? agency.queueSettings[0].isPaused : false
    const eta = calculateETA({
      peopleAhead: waitingCount,
      avgServiceTimeMinutes: effective.avgMinutes,
      activeCounters: activeCounters || 1,
      historicalVarianceFactor: effective.varianceFactor,
      isPaused: isPausedWalkIn,
      historicalSampleSize: effective.sampleSize,
    })
    const estimatedWait = eta.estimatedMaxMinutes

    // Create walk-in reservation atomically
    const reservation = await db.$transaction(async (tx) => {
      // Re-check capacity
      const cnt = await tx.reservation.count({
        where: { agencyId, status: { in: ['WAITING', 'CALLED'] } },
      })
      if (cnt >= agency.maxActiveReservations) throw new Error('FULL')

      const walkInDateKey = reservedDate || todayLocalDateString()
      const lastReservation = await tx.reservation.findFirst({
        where: { serviceId: resolvedServiceId, reservedDate: walkInDateKey },
        orderBy: { queueNumber: 'desc' },
      })
      const nextNumber = (lastReservation?.queueNumber || 0) + 1
      const displayNumber = `${service.prefix}-${String(nextNumber).padStart(3, '0')}`

      const res = await tx.reservation.create({
        data: {
          agencyId,
          serviceId: resolvedServiceId,
          queueNumber: nextNumber,
          displayNumber,
          status: 'WAITING',
          estimatedWait,
          isWalkIn: true,
          walkInCustomerName: customerName.trim(),
          userId: null,
          // 0.6.149 — custom slot support: reservedDate defaults to today (the
          // historic behavior); a preferredTime rides the existing
          // fixed-time machinery (fixedTimeEnabled=true so the callable
          // criteria honor it; FUTURE_DATE/FIXED_TIME_LATER keep it
          // non-callable until the slot arrives).
          reservedDate: reservedDate || todayLocalDateString(),
          preferredTime: preferredTime || null,
          fixedTimeEnabled: !!preferredTime,
        },
        include: {
          agency: { select: { id: true, name: true, nameFr: true, nameAr: true } },
          service: { select: { id: true, name: true, nameFr: true, nameAr: true, prefix: true } },
        },
      })
      // Spec Part O: tx op invisible to the auto-tracking extension.
      await recordSyncChange({ tx, agencyId, model: 'Reservation', recordId: res.id, operation: 'create' })

      // Update queue settings
      if (agency.queueSettings.length > 0) {
        await tx.queueSettings.update({
          where: { id: agency.queueSettings[0].id },
          data: { lastIssuedNumber: nextNumber },
        })
        await recordSyncChange({ tx, agencyId, model: 'QueueSettings', recordId: agency.queueSettings[0].id, operation: 'update' })
      }

      // Create audit log
      await tx.auditLog.create({
        data: {
          action: 'WALK_IN_ADDED',
          entityType: 'RESERVATION',
          entityId: res.id,
          details: JSON.stringify({
            agencyId,
            serviceId: resolvedServiceId,
            displayNumber,
            customerName: customerName.trim(),
            estimatedWait,
            // 0.6.149 — audit the custom slot when one was set.
            ...(reservedDate ? { reservedDate } : {}),
            ...(preferredTime ? { preferredTime } : {}),
          }),
        },
      })

      return res
    })

    // Generate import token OUTSIDE the transaction (inline to avoid dynamic import issues)
    let importToken = ''
    try {
      const crypto = require('crypto')
      const QR_SECRET = process.env.NEXTAUTH_SECRET || 'blast1-qr-dev-key'
      const exp = Math.floor(Date.now() / 1000) + (30 * 60)
      const payload = JSON.stringify({ reservationId: reservation.id, agencyId, customerId: customerName.trim(), exp })
      const sig = crypto.createHmac('sha256', QR_SECRET).update(payload).digest('hex')
      importToken = Buffer.from(payload).toString('base64url') + '.' + sig
      await db.reservation.update({ where: { id: reservation.id }, data: { importToken } })
    } catch (tokenErr) { console.warn('[Walk-in] Failed to generate import token:', tokenErr) }

    // Emit realtime events (non-blocking — fire and forget)
    emitQueueEvent('queue:walk-in', agencyId, {
      reservationId: reservation.id,
      displayNumber: reservation.displayNumber,
      customerName: customerName.trim(),
      serviceId: resolvedServiceId,
      estimatedWait,
    })
    emitReservationEvent('reservation:created', agencyId, undefined, {
      reservationId: reservation.id,
      displayNumber: reservation.displayNumber,
      isWalkIn: true,
      customerName: customerName.trim(),
      serviceId: resolvedServiceId,
    })
    emitKioskEvent(agencyId, {
      action: 'walk-in',
      displayNumber: reservation.displayNumber,
    })

    // Task 2-a — walk-in creation changes the reservation-derived counts.
    invalidateResponseCacheTag('stats', 'agencies')

    // Task 4-a — walk-in creation → queue event stream.
    appendQueueEvent({
      event: 'ticket_created_walkin',
      message: `Walk-in created: ${reservation.displayNumber} for ${service.name}`,
      level: 'info',
      identity: { uid: walkInCaller.id, userId: walkInCaller.id, username: walkInCaller.username, role: walkInCaller.role, agencyId: walkInCaller.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId,
      serviceId: resolvedServiceId,
      serviceName: service.name,
      ticketId: reservation.id,
      ticketNumber: reservation.displayNumber,
      source: 'walkin',
      status: 'WAITING',
      data: estimatedWait != null ? { estimatedWait } : undefined,
    })

    return c.json({ success: true, reservation: { ...reservation, importToken }, importToken }, 201)
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'ticket_created_walkin',
        message: `Walk-in creation failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /queue/walk-in' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/queue/walk-in-token (Generate import token for walk-in) ────────────
app.post('/queue/walk-in-token', async (c) => {
  try {
    const body = await c.req.json()
    const schema = z.object({
      reservationId: z.string().min(1, 'Reservation ID is required'),
    })
    const validation = validateBody(schema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error }, 400)
    }

    const { reservationId } = validation.data
    const user = await requireAuth(c)
    if (!user) return authErrorResponse(c, 'Authentication required')

    const reservation = await db.reservation.findUnique({
      where: { id: reservationId },
      include: { agency: { select: { id: true } } },
    })

    if (!reservation) {
      return c.json({ success: false, error: 'Reservation not found' }, 404)
    }

    // Must be a walk-in reservation
    if (!reservation.isWalkIn) {
      return c.json({ success: false, error: 'This endpoint is only for walk-in reservations' }, 400)
    }

    // Agency ownership check
    await ensureAgencyIdOwnership(c, reservation.agencyId)
    const tokenCaller = await requireAgencyAccess(c, reservation.agencyId)

    // Task 37-c + r21-7: issuing a walk-in import token is queue management —
    // staff need canManageQueue AND a CONTROLLED counter (owner/SUPER_ADMIN pass).
    const tokenGate = await enforceQueueStaffAuthority(tokenCaller, reservation.agencyId)
    if (!tokenGate.ok) {
      return c.json(queueGateErrorBody(tokenGate), tokenGate.status as any)
    }

    // Generate import token (customerId = walk-in name for identification)
    const crypto = require('crypto')
    const QR_SECRET = process.env.NEXTAUTH_SECRET || 'blast1-qr-dev-key'
    const exp2 = Math.floor(Date.now() / 1000) + (30 * 60)
    const payload2 = JSON.stringify({ reservationId: reservation.id, agencyId: reservation.agencyId, customerId: reservation.walkInCustomerName || '', exp: exp2 })
    const sig2 = crypto.createHmac('sha256', QR_SECRET).update(payload2).digest('hex')
    const token = Buffer.from(payload2).toString('base64url') + '.' + sig2

    // Save token to reservation
    await db.reservation.update({
      where: { id: reservationId },
      data: { importToken: token },
    })

    // Task 4-a — QR import-token issuance for a walk-in → queue event stream
    // (the token import path support needs to trace).
    appendQueueEvent({
      event: 'ticket_created_walkin',
      message: `Walk-in import token issued for ${reservation.displayNumber} (QR claim path)`,
      level: 'info',
      identity: { uid: tokenCaller.id, userId: tokenCaller.id, username: tokenCaller.username, role: tokenCaller.role, agencyId: tokenCaller.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId: reservation.agencyId,
      serviceId: reservation.serviceId,
      ticketId: reservation.id,
      ticketNumber: reservation.displayNumber,
      source: 'walkin',
      status: reservation.status,
      data: { tokenIssued: true },
    })

    return c.json({ success: true, token })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'ticket_created_walkin',
        message: `Walk-in token issuance failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'POST /queue/walk-in-token' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/queue/:id ─────────────────────────────────────────────────────────

app.patch('/queue/:id', async (c) => {
  try {
    const id = c.req.param('id')
    const body = await c.req.json()
    // UNIFIED QUEUE: serve/recall accepted so desktop workstations can route
    // their FULL status-update surface through the central API when online.
    const queueActionSchema = z.object({
      action: z.enum(['complete', 'no_show', 'cancel', 'serve', 'recall', 'postpone']),
    })
    const validation = validateBody(queueActionSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { action } = validation.data

    const reservation = await db.reservation.findUnique({
      where: { id },
      select: {
        id: true,
        agencyId: true,
        status: true,
        displayNumber: true,
        userId: true,
        counterId: true,
        serviceId: true,
        // Task 4-a — serviceMs on complete needs the call timestamp.
        calledAt: true,
        agency: { select: { id: true, name: true, nameFr: true, nameAr: true } },
      },
    })
    if (!reservation) {
      return c.json({ error: 'Reservation not found' }, 404)
    }

    // Verify the authenticated user has access to this reservation's agency
    const queueActionCaller = await requireAgencyAccess(c, reservation.agencyId)

    // Task 37-c + r21-7: complete/no-show/cancel is queue management — staff
    // need canManageQueue AND a CONTROLLED counter (owner/SUPER_ADMIN pass).
    // NOTE: this stays intentionally UNGATED by subscription status so
    // in-flight customers can finish during an expiry grace period (unchanged
    // policy).
    const queueActionGate = await enforceQueueStaffAuthority(queueActionCaller, reservation.agencyId)
    if (!queueActionGate.ok) {
      return c.json(queueGateErrorBody(queueActionGate), queueActionGate.status as any)
    }

    // ── UNIFIED QUEUE (atomic status update) ──
    // The state flip, the counter unlink, the customer notification and the
    // audit row commit in ONE transaction guarded by an OCC conditional
    // update (WHERE status equals the status read inside the tx), so a
    // concurrent call-next / auto-skip can no longer interleave and lose a
    // transition. Write conflicts auto-retry (withTxRetry); a genuine
    // concurrent-state change surfaces as a retryable 409.
    const statusMap: Record<string, string> = {
      complete: 'COMPLETED',
      no_show: 'NO_SHOW',
      cancel: 'CANCELLED',
      serve: 'SERVING',
      recall: 'CALLED',
      postpone: 'WAITING',
    }

    const status = statusMap[action]
    const updateData: Record<string, unknown> = {
      status,
      completedAt: action === 'complete' ? new Date() : undefined,
      cancelledAt: action === 'cancel' ? new Date() : undefined,
      // Parity with the desktop route + stats expectations: NO_SHOW rows carry
      // skippedAt (stats count NO_SHOW by skippedAt); recall re-announces, so
      // calledAt moves to the new announcement time; postpone returns the
      // ticket to WAITING and releases its counter assignment.
      skippedAt: action === 'no_show' ? new Date() : undefined,
      calledAt: action === 'recall' ? new Date() : action === 'postpone' ? null : undefined,
      ...(action === 'postpone' ? { counterId: null, postponeCount: { increment: 1 } } : {}),
    }

    const actionOutcome = await withTxRetry(async (tx) => {
      const current = await tx.reservation.findUnique({
        where: { id },
        select: { id: true, status: true, counterId: true },
      })
      if (!current) return { kind: 'NOT_FOUND' as const }

      // OCC: flip ONLY if the status is unchanged since the validated read.
      const occ = await tx.reservation.updateMany({
        where: { id, status: current.status },
        data: updateData,
      })
      if (occ.count === 0) return { kind: 'CONFLICT' as const }

      // Task 44: explicit SyncChange capture — queue actions performed from
      // the desktop's own UI still flow through this CLOUD route on replay,
      // and webapp/kiosk actions must reach every other device. Captured
      // INSIDE the transaction (Spec Part O).
      await recordSyncChange({ tx, agencyId: reservation.agencyId, model: 'Reservation', recordId: id, operation: 'update' })

      // Clear the counter's currentReservationId on terminal/release actions
      // (complete/no_show/cancel/postpone — serve/recall keep the ticket at the desk).
      const effectiveCounterId = current.counterId || reservation.counterId || null
      if (effectiveCounterId && ['complete', 'no_show', 'cancel', 'postpone'].includes(action)) {
        invalidateAgencyAnalyticsCache(reservation.agencyId)
        await tx.counter.updateMany({
          where: { currentReservationId: id },
          data: { currentReservationId: null },
        })
        await recordSyncChange({ tx, agencyId: reservation.agencyId, model: 'Counter', recordId: effectiveCounterId, operation: 'update' })
      }

      // Create notification (only for registered users)
      if (reservation.userId) {
        const agencyName = reservation.agency?.name || 'the agency'
        const number = reservation.displayNumber

        // 0.7.14 — trilingual copy (ar|fr|en) via the shared builders.
        const statusCopy =
          action === 'cancel'
            ? { type: 'CANCELLED', ...reservationCancelledByAgencyCopy(number, agencyName) }
            : action === 'complete'
            ? { type: 'COMPLETED', ...reservationCompletedCopy(number, agencyName) }
            : action === 'no_show'
            ? { type: 'NO_SHOW', ...reservationNoShowCopy(number, agencyName) }
            : { type: 'STATUS_UPDATED', ...queueStatusUpdatedCopy(number, agencyName) }

        const notif = await tx.notification.create({
          data: {
            userId: reservation.userId,
            type: statusCopy.type,
            title: statusCopy.title,
            message: statusCopy.message,
          },
        })
        await recordSyncChange({ tx, agencyId: reservation.agencyId, model: 'Notification', recordId: notif.id, operation: 'create' })
      }

      // Create audit log
      await tx.auditLog.create({
        data: {
          userId: reservation.userId ?? undefined,
          action: `QUEUE_${action.toUpperCase()}`,
          entityType: 'RESERVATION',
          entityId: id,
          details: JSON.stringify({ displayNumber: reservation.displayNumber, status }),
        },
      })

      return { kind: 'OK' as const, completedAt: action === 'complete' ? (updateData.completedAt as Date) : null }
    })

    if (actionOutcome.kind === 'NOT_FOUND') {
      return c.json({ error: 'Reservation not found' }, 404)
    }
    if (actionOutcome.kind === 'CONFLICT') {
      // Task 4-a — a raced status flip (retryable) is a logged failure outcome:
      // the desk saw success-worthy intent but the row changed underneath it.
      appendQueueEvent({
        event: 'ticket_status_changed',
        message: `Ticket ${reservation.displayNumber} ${action} raced a concurrent update — caller must retry`,
        level: 'warn',
        identity: { uid: queueActionCaller.id, userId: queueActionCaller.id, username: queueActionCaller.username, role: queueActionCaller.role, agencyId: queueActionCaller.agencyId },
        origin: 'server',
        platform: 'server',
        agencyId: reservation.agencyId,
        serviceId: reservation.serviceId,
        counterId: reservation.counterId,
        ticketId: id,
        ticketNumber: reservation.displayNumber,
        data: { action, route: 'PATCH /queue/:id' },
      })
      return c.json({
        success: false,
        error: 'Ticket state changed concurrently — please retry',
        shouldRetry: true,
      }, 409)
    }

    // Task 2-a — complete/no-show/cancel all change the reservation-derived
    // counts exposed by the cached public GETs.
    invalidateResponseCacheTag('stats', 'agencies')

    // ETA Engine v2.0 §2 — 0.7.00 RESTORE: feed the cloud duration learner on
    // the explicit desk "complete" action. Fire-and-forget: never blocks or
    // fails the queue write.
    if (action === 'complete' && actionOutcome.kind === 'OK' && reservation.serviceId && reservation.calledAt) {
      const durationMinutes = ((actionOutcome.completedAt ?? new Date()).getTime() - new Date(reservation.calledAt).getTime()) / 60000
      if (durationMinutes > 0) {
        void (async () => {
          try {
            const [svc, agRow] = await Promise.all([
              db.service.findUnique({ where: { id: reservation.serviceId! }, select: { durationMinutes: true } }),
              db.agency.findUnique({ where: { id: reservation.agencyId }, select: { averageServiceTime: true } }),
            ])
            await recordServiceCompletion({
              agencyId: reservation.agencyId,
              serviceId: reservation.serviceId!,
              // 0.8.10 fix: pass actual acting staffId & agency businessDefault
              staffId: user?.id || null,
              businessDefaultMinutes: svc?.durationMinutes ?? agRow?.averageServiceTime ?? 10,
              durationMinutes,
              completedAt: actionOutcome.completedAt ?? new Date(),
            })
            void evaluateAndUpdateClosingAutoStop(reservation.agencyId).catch(() => {})
          } catch (statsError) {
            console.warn('[ETA-STATS] explicit-complete feed failed:', statsError instanceof Error ? statsError.message : statsError)
          }
        })()
      }
    }

    // Emit realtime events (non-blocking — fire and forget). UNIFIED QUEUE:
    // every status change reaches every staff workstation in realtime —
    // recall RE-ANNOUNCES (queue:called → kiosks + dashboards refresh).
    const eventType = action === 'complete' ? 'queue:completed'
      : action === 'no_show' ? 'queue:no-show'
      : action === 'cancel' ? 'queue:cancelled'
      : action === 'recall' ? 'queue:called'
      : 'queue:updated'

    emitQueueEvent(eventType, reservation.agencyId, {
      reservationId: id,
      displayNumber: reservation.displayNumber,
      action,
      status,
    })
    if (reservation.userId) {
      const agencyName = reservation.agency?.name || 'the agency'
      // 0.7.14 — trilingual realtime payload (ar|fr|en).
      emitNotificationEvent('notification:new', reservation.userId, {
        type: eventType,
        ticketNumber: reservation.displayNumber,
        message: reservationStatusRealtimeCopy(action, reservation.displayNumber, agencyName),
      })
    }
    emitKioskEvent(reservation.agencyId, {
      action,
      displayNumber: reservation.displayNumber,
    })

    // Task 4-a — dispatched status mutation → queue event stream. Canonical
    // slugs per action; recall uses ticket_recalled, serve falls back to the
    // generic ticket_status_changed with the action in data.
    const actionEvent = action === 'complete' ? 'ticket_completed'
      : action === 'no_show' ? 'ticket_no_show'
      : action === 'cancel' ? 'ticket_cancelled'
      : action === 'recall' ? 'ticket_recalled'
      : 'ticket_status_changed'
    const actionVerb = action === 'complete' ? 'completed'
      : action === 'no_show' ? 'marked no-show'
      : action === 'cancel' ? 'cancelled'
      : action === 'recall' ? 'recalled'
      : `status → ${status}`
    appendQueueEvent({
      event: actionEvent,
      message: `Ticket ${reservation.displayNumber} ${actionVerb} by ${queueActionCaller.username}`,
      level: 'info',
      identity: { uid: queueActionCaller.id, userId: queueActionCaller.id, username: queueActionCaller.username, role: queueActionCaller.role, agencyId: queueActionCaller.agencyId },
      origin: 'server',
      platform: 'server',
      agencyId: reservation.agencyId,
      serviceId: reservation.serviceId,
      counterId: reservation.counterId,
      ticketId: id,
      ticketNumber: reservation.displayNumber,
      status,
      // Service duration for completes: calledAt → now (may be absent on
      // WAITING tickets that were completed directly).
      serviceMs: action === 'complete' && reservation.calledAt
        ? Date.now() - new Date(reservation.calledAt).getTime()
        : undefined,
      data: actionEvent === 'ticket_status_changed' ? { action } : undefined,
    })

    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    if (err.status >= 500) {
      appendQueueEvent({
        event: 'ticket_status_changed',
        message: `Queue action failed: ${error instanceof Error ? error.message : 'unexpected error'}`,
        level: 'error',
        origin: 'server',
        platform: 'server',
        data: { route: 'PATCH /queue/:id' },
      })
    }
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/reviews ───────────────────────────────────────────────────────────

// GET: List reviews for an agency
app.get('/reviews', async (c) => {
  try {
    const agencyId = c.req.query('agencyId')
    const page = parseInt(c.req.query('page') || '1', 10)
    const limit = parseInt(c.req.query('limit') || '10', 10)

    if (!agencyId) {
      return c.json({ error: 'agencyId is required' }, 400)
    }

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    await requireAgencyAccess(c, agencyId)

    const skip = (page - 1) * limit

    const [reviews, totalReviews] = await Promise.all([
      db.review.findMany({
        where: { agencyId },
        orderBy: { createdAt: 'desc' },
        skip,
        take: limit,
        include: {
          user: {
            select: {
              id: true,
              fullName: true,
              avatarUrl: true,
            },
          },
        },
      }),
      db.review.count({ where: { agencyId } }),
    ])

    // Calculate average rating
    const ratingAggregation = await db.review.aggregate({
      where: { agencyId },
      _avg: { rating: true },
      _count: { rating: true },
    })

    // Get rating distribution
    const ratingDistribution: Record<number, number> = { 1: 0, 2: 0, 3: 0, 4: 0, 5: 0 }
    const allRatings = await db.review.findMany({
      where: { agencyId },
      select: { rating: true },
    })
    for (const r of allRatings) {
      if (r.rating >= 1 && r.rating <= 5) {
        ratingDistribution[r.rating]++
      }
    }

    const avgRating = ratingAggregation._avg.rating
      ? Math.round(ratingAggregation._avg.rating * 10) / 10
      : 0

    return c.json({
      reviews: reviews.map((r) => ({
        id: r.id,
        rating: r.rating,
        comment: r.comment,
        replyText: r.replyText,
        repliedAt: r.repliedAt,
        createdAt: r.createdAt,
        user: {
          id: r.user.id,
          fullName: r.user.fullName,
          avatarUrl: r.user.avatarUrl,
        },
      })),
      avgRating,
      totalReviews,
      ratingDistribution,
      hasMore: skip + limit < totalReviews,
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST: Create or update a review
app.post('/reviews', async (c) => {
  try {
    const body = await c.req.json()
    const createAgencyReviewSchema = createReviewSchema.extend({
      agencyId: z.string().min(1, 'Agency ID is required'),
    })
    const validation = validateBody(createAgencyReviewSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId, rating, comment } = validation.data

    // Derive userId from session, never trust client-provided userId
    const user = await requireAuth(c)
    const userId = user.id

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    // Verify agency access for this review
    await requireAgencyAccess(c, agencyId)

    // Check if user already reviewed this agency (Task 83: the compound
    // unique is now [userId, agencyId, branchId] — this legacy flow writes
    // the AGENCY-WIDE review, i.e. branchId = null; findFirst because
    // Prisma findUnique cannot filter a null component of a compound key).
    const existing = await db.review.findFirst({
      where: { userId, agencyId, branchId: null },
    })

    let review
    if (existing) {
      // Update existing review
      review = await db.review.update({
        where: { id: existing.id },
        data: {
          rating,
          comment: comment || null,
        },
        include: {
          user: {
            select: { id: true, fullName: true, avatarUrl: true },
          },
        },
      })
    } else {
      // Create new review
      review = await db.review.create({
        data: {
          userId,
          agencyId,
          rating,
          comment: comment || null,
        },
        include: {
          user: {
            select: { id: true, fullName: true, avatarUrl: true },
          },
        },
      })
    }

    return c.json({
      review: {
        id: review.id,
        rating: review.rating,
        comment: review.comment,
        createdAt: review.createdAt,
        user: {
          id: review.user.id,
          fullName: review.user.fullName,
          avatarUrl: review.user.avatarUrl,
        },
      },
      updated: !!existing,
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// DELETE: Delete a review
app.delete('/reviews', async (c) => {
  try {
    const body = await c.req.json()
    const { reviewId } = body

    if (!reviewId) {
      return c.json({ error: 'reviewId is required' }, 400)
    }

    const review = await db.review.findUnique({ where: { id: reviewId } })
    if (!review) {
      return c.json({ error: 'Review not found' }, 404)
    }

    // Use session-derived user to verify ownership instead of trusting client userId
    await requireResourceOwnership(c, review.userId)

    await db.review.delete({ where: { id: reviewId } })

    return c.json({ success: true })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/services ──────────────────────────────────────────────────────────

// GET /services/policy — Task C: the effective service policy for the
// caller's agency type (drives the "price required" UI in agency-settings).
// NOTE: declared BEFORE /services/:id so Hono never treats 'policy' as an id.
app.get('/services/policy', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) {
      return c.json({ success: true, policy: null })
    }
    const agencyRow = await db.agency.findUnique({ where: { id: agencyId }, select: { category: true } })
    const policy = await getServicePolicyForCategory(agencyRow?.category)
    return c.json({
      success: true,
      policy: policy
        ? { agencyCategory: policy.agencyCategory, servicePriceMode: policy.servicePriceMode, enforce: policy.enforce }
        : null,
    })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as any)
  }
})

app.get('/services', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) {
      return c.json({ services: [] })
    }

    const services = await db.service.findMany({
      where: { agencyId, isActive: true },
      orderBy: { createdAt: 'asc' },
    })

    return c.json({ services })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

app.post('/services', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) {
      return c.json({ error: 'No active agency found' }, 404)
    }

    // Task 37-c: service writes need canManageServices for non-owners (GET
    // stays open — the queue UI needs to read services).
    await requireAgencyAuthority(c, agencyId, 'canManageServices')

    // Task 37: enforce the subscription plan's service limit (maxServices,
    // -1 = unlimited) — same 403 shape as the branch/staff gates.
    const serviceLimit = await checkPlanLimit(agencyId, 'services')
    if (!serviceLimit.ok) {
      return c.json(
        {
          success: false,
          error: serviceLimit.message,
          code: 'PLAN_LIMIT_REACHED',
          limit: serviceLimit.limit,
          current: serviceLimit.current,
        },
        403
      )
    }

    const body = await c.req.json()
    const validation = validateBody(createServiceSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { name, nameAr, nameFr, description, isActive, price, durationMinutes, priority } = validation.data
    const { prefix } = body

    if (!prefix) {
      return c.json({ error: 'Prefix required' }, 400)
    }

    // Task C — Services Management: admin policy per agency type can make the
    // service price MANDATORY (only when enforce is on).
    const agencyRow = await db.agency.findUnique({ where: { id: agencyId }, select: { category: true } })
    const priceViolation = await servicePolicyPriceViolation(agencyRow?.category, price)
    if (priceViolation) {
      return c.json(
        {
          success: false,
          error: priceViolation,
          message: 'Service price is mandatory for this agency type',
        },
        400,
      )
    }

    const service = await db.service.create({
      data: {
        agencyId,
        name,
        nameAr: nameAr || null,
        nameFr: nameFr || null,
        prefix: prefix.toUpperCase(),
        description: description || null,
        price: price ?? null,
        // P2-10 — owner-set duration + queue priority.
        durationMinutes: durationMinutes ?? null,
        priority: priority ?? 0,
        isActive: isActive ?? true,
      },
    })

    // Task 44: explicit SyncChange capture — see POST /branches note.
    try {
      await recordSyncChangeNow({ agencyId, model: 'Service', recordId: service.id, operation: 'create' })
    } catch { /* capture must never fail the business write */ }

    // Emit realtime events (fire-and-forget)
    emitQueueEvent('queue:settings-updated', agencyId, {
      action: 'service-created',
      serviceId: service.id,
      serviceName: name,
    })
    emitAgencyEvent('agency:updated', agencyId, {
      action: 'service-created',
      serviceId: service.id,
    })

    // 0.7.00 (audit A8) — translation coverage for services created AFTER
    // agency setup (the creation-time path covered inline services only).
    void enqueueEntityNameTranslations({
      refType: 'service',
      refId: service.id,
      name: service.name,
      nameAr: service.nameAr,
      nameFr: service.nameFr,
      contentLanguage: (body as { contentLanguage?: string }).contentLanguage,
    })

    return c.json({ service, success: true })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/services/:id ──────────────────────────────────────────────────────

app.patch('/services/:id', async (c) => {
  try {
    const id = c.req.param('id')
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) {
      return c.json({ error: 'No agency found' }, 403)
    }

    // Verify the service belongs to the user's agency
    const existingService = await db.service.findUnique({ where: { id } })
    if (!existingService || existingService.agencyId !== agencyId) {
      return c.json({ error: 'Service not found or access denied' }, 404)
    }

    // Task 37-c: service writes need canManageServices for non-owners.
    await requireAgencyAuthority(c, agencyId, 'canManageServices')

    const body = await c.req.json()
    const validation = validateBody(updateServiceSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    // 0.6.142 benefits engine — service ACTIVATION (inactive → active)
    // consumes an active-queue slot on every branch where the service is
    // bound to ACTIVE counters (same per-branch cap as the binding rewrite).
    if (validation.data.isActive === true && !existingService.isActive) {
      const boundRows = await db.counterService.findMany({
        where: { serviceId: id, counter: { isActive: true } },
        select: { counter: { select: { branchId: true } } },
      })
      const activationBranchIds = [...new Set(boundRows.map((row) => row.counter.branchId))]
      for (const branchId of activationBranchIds) {
        const queueBenefit = await checkPlanBenefit(agencyId, 'activeQueuesPerBranch', {
          branchId,
          proposedServiceIds: [id],
        })
        if (!queueBenefit.ok) {
          return planLimitResponse(queueBenefit)
        }
      }
    }

    const { name, nameAr, nameFr, description, isActive, price, durationMinutes, priority } = validation.data
    const { prefix } = body

    // Task C — Services Management: reject stripping the price when the
    // agency-type policy marks it MANDATORY + enforce.
    if (price !== undefined) {
      const agencyRow = await db.agency.findUnique({ where: { id: agencyId }, select: { category: true } })
      const priceViolation = await servicePolicyPriceViolation(agencyRow?.category, price)
      if (priceViolation) {
        return c.json(
          { success: false, error: priceViolation, message: 'Service price is mandatory for this agency type' },
          400,
        )
      }
    }

    const service = await db.service.update({
      where: { id },
      data: {
        ...(name && { name }),
        ...(nameAr !== undefined && { nameAr }),
        ...(nameFr !== undefined && { nameFr }),
        ...(description !== undefined && { description }),
        ...(isActive !== undefined && { isActive }),
        ...(price !== undefined && { price: price ?? null }),
        // P2-10 — owner-set duration + queue priority.
        ...(durationMinutes !== undefined && { durationMinutes: durationMinutes ?? null }),
        ...(priority !== undefined && { priority }),
        ...(prefix && { prefix: prefix.toUpperCase() }),
      },
    })

    // Task 44: explicit SyncChange capture — see POST /branches note.
    try {
      await recordSyncChangeNow({ agencyId, model: 'Service', recordId: id, operation: 'update' })
    } catch { /* capture must never fail the business write */ }

    // 0.7.00 (audit A8) — rename re-enters the translation coverage.
    if (name && name !== existingService.name) {
      void enqueueEntityNameTranslations({
        refType: 'service',
        refId: service.id,
        name: service.name,
        nameAr: service.nameAr,
        nameFr: service.nameFr,
        contentLanguage: (body as { contentLanguage?: string }).contentLanguage,
      })
    }

    // Emit realtime events (fire-and-forget)
    emitQueueEvent('queue:settings-updated', agencyId, {
      action: 'service-updated',
      serviceId: id,
    })
    emitAgencyEvent('agency:updated', agencyId, {
      action: 'service-updated',
      serviceId: id,
    })

    return c.json({ service, success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

app.delete('/services/:id', async (c) => {
  try {
    const id = c.req.param('id')
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) {
      return c.json({ error: 'No agency found' }, 403)
    }

    // Verify the service belongs to the user's agency
    const existingService = await db.service.findUnique({ where: { id } })
    if (!existingService || existingService.agencyId !== agencyId) {
      return c.json({ error: 'Service not found or access denied' }, 404)
    }

    // Task 37-c: service writes need canManageServices for non-owners.
    await requireAgencyAuthority(c, agencyId, 'canManageServices')

    const deletedService = await db.service.update({
      where: { id },
      data: { isActive: false },
    })

    // Task 44: explicit SyncChange capture (soft delete → 'update').
    try {
      await recordSyncChangeNow({ agencyId, model: 'Service', recordId: id, operation: 'update' })
    } catch { /* capture must never fail the business write */ }

    // Emit realtime events (fire-and-forget)
    emitQueueEvent('queue:settings-updated', agencyId, {
      action: 'service-deleted',
      serviceId: id,
    })
    emitAgencyEvent('agency:updated', agencyId, {
      action: 'service-deleted',
      serviceId: id,
    })

    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/settings ──────────────────────────────────────────────────────────

app.get('/settings', async (c) => {
  try {
    const agencyIdParam = c.req.query('agencyId')

    let agencyId: string | null
    if (agencyIdParam) {
      // Phase 2c: Explicit ownership check when agencyId comes from the request
      await ensureAgencyIdOwnership(c, agencyIdParam)
      await requireAgencyAccess(c, agencyIdParam)
      agencyId = agencyIdParam
    } else {
      const user = await requireAuth(c)
      agencyId = user.agencyId || await resolveUserAgencyId(user)
    }

    let agency
    if (agencyId) {
      agency = await db.agency.findUnique({
        where: { id: agencyId },
        include: {
          services: {
            where: { isActive: true },
            select: { id: true, name: true, nameAr: true, nameFr: true, prefix: true },
          },
          queueSettings: true,
        },
      })
    } else {
      return c.json({
        avgServiceTime: 10,
        maxReservations: 50,
        maxQueueSize: 50,
        isQueueOpen: true,
        services: [],
        workingHoursStart: '08:00',
        workingHoursEnd: '17:00',
      })
    }

    if (!agency) {
      return c.json({
        avgServiceTime: 10,
        maxReservations: 50,
        maxQueueSize: 50,
        isQueueOpen: true,
        services: [],
        workingHoursStart: '08:00',
        workingHoursEnd: '17:00',
      })
    }

    return c.json({
      avgServiceTime: agency.averageServiceTime,
      maxReservations: agency.maxActiveReservations,
      // Task 37: legacy alias so older clients reading maxQueueSize keep
      // working — maxReservations stays the primary key (the UI contract).
      maxQueueSize: agency.maxActiveReservations,
      isQueueOpen: agency.isQueueOpen,
      services: agency.services,
      workingHoursStart: agency.workingHoursStart,
      workingHoursEnd: agency.workingHoursEnd,
      autoPauseWhenFull: agency.autoPauseWhenFull ?? false,
      autoStopBeforeClosing: agency.autoStopBeforeClosing ?? false,
      closingGraceMinutes: agency.closingGraceMinutes ?? 20,
      autoStoppedForClosing: agency.queueSettings?.autoStoppedForClosing ?? false,
      autoStopProjectedEndMin: agency.queueSettings?.autoStopProjectedEndMin ?? null,
      autoStopCutoffMin: agency.queueSettings?.autoStopCutoffMin ?? null,
      kioskModeEnabled: agency.kioskModeEnabled ?? false,
      sponsorSms: agency.sponsorSms ?? false,
      smsBalance: agency.smsBalance ?? 0,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

app.patch('/settings', async (c) => {
  try {
    const body = await c.req.json()
    const validation = validateBody(updateAgencySettingsSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId: agencyIdParam } = body
    const {
      isQueueOpen,
      workingHoursStart,
      workingHoursEnd,
      autoPauseWhenFull,
      autoStopBeforeClosing,
      closingGraceMinutes,
      kioskModeEnabled,
      sponsorSms,
    } = validation.data
    // P0-1: smsBalance is intentionally ignored here — the wallet is ledger-managed
    // Task 37: the UI PATCHes the full settings object whose capacity key is
    // `maxReservations` (the key GET /settings returns). The zod schema used
    // to strip it, silently dropping every capacity edit. Accept BOTH keys —
    // maxReservations (PRIMARY) and maxQueueSize (legacy alias for old
    // clients) — with maxReservations winning when both are present: GET
    // returns both keys, so a full-object PATCH echoes back a STALE
    // maxQueueSize alongside the fresh maxReservations and the alias must
    // never override the primary value.
    const maxQueueSize = validation.data.maxReservations ?? validation.data.maxQueueSize
    const { avgServiceTime } = validation.data

    let agencyId: string | null
    if (agencyIdParam) {
      // Phase 2c: Explicit ownership check when agencyId comes from the request
      await ensureAgencyIdOwnership(c, agencyIdParam)
      await requireAgencyAccess(c, agencyIdParam)
      agencyId = agencyIdParam
    } else {
      const user = await requireAuth(c)
      agencyId = user.agencyId || await resolveUserAgencyId(user)
    }

    if (!agencyId) {
      return c.json({ error: 'No agency found' }, 404)
    }

    // Task 37-c: settings edits are owner territory unless the staff member
    // was granted canManageProfile (owner/SUPER_ADMIN pass; GET stays open).
    await requireAgencyAuthority(c, agencyId, 'canManageProfile')

    const targetAgency = await db.agency.findUnique({ where: { id: agencyId } })
    if (!targetAgency) {
      return c.json({ error: 'No agency found' }, 404)
    }

    // Task 37: plan limit on queue capacity (SubscriptionPlan.maxActiveReservations,
    // -1 = unlimited). Only gates CAPACITY CHANGES — an unchanged value rides
    // along on every full-settings save (even one that is over the cap after a
    // plan downgrade) without blocking unrelated toggles from saving.
    if (maxQueueSize !== undefined && maxQueueSize !== targetAgency.maxActiveReservations) {
      const capacityLimit = await checkPlanLimit(agencyId, 'reservations', maxQueueSize)
      if (!capacityLimit.ok) {
        return c.json(
          {
            success: false,
            error: capacityLimit.message,
            code: 'PLAN_LIMIT_REACHED',
            limit: capacityLimit.limit,
            current: capacityLimit.current,
          },
          403
        )
      }
    }

    await db.agency.update({
      where: { id: targetAgency.id },
      data: {
        ...(avgServiceTime !== undefined && { averageServiceTime: avgServiceTime }),
        ...(maxQueueSize !== undefined && { maxActiveReservations: maxQueueSize }),
        ...(isQueueOpen !== undefined && { isQueueOpen }),
        ...(workingHoursStart !== undefined && { workingHoursStart }),
        ...(workingHoursEnd !== undefined && { workingHoursEnd }),
        ...(autoPauseWhenFull !== undefined && { autoPauseWhenFull }),
        ...(autoStopBeforeClosing !== undefined && { autoStopBeforeClosing }),
        ...(closingGraceMinutes !== undefined && { closingGraceMinutes }),
        ...(kioskModeEnabled !== undefined && { kioskModeEnabled }),
        ...(sponsorSms !== undefined && { sponsorSms }),
      },
    })

    // Re-evaluate closing-time auto-stop immediately after hours/grace changes
    void evaluateAndUpdateClosingAutoStop(targetAgency.id).catch(() => {})

    // Task 44: explicit SyncChange capture — settings edits must reach the
    // desktop feed (see POST /branches note).
    try {
      await recordSyncChangeNow({ agencyId: targetAgency.id, model: 'Agency', recordId: targetAgency.id, operation: 'update' })
    } catch { /* capture must never fail the business write */ }

    // Emit realtime event (fire-and-forget)
    emitAgencyEvent('agency:updated', targetAgency.id, {
      action: 'settings-updated',
      isQueueOpen,
      autoPauseWhenFull,
      kioskModeEnabled,
    })

    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/staff ─────────────────────────────────────────────────────────────

// GET - List staff members for an agency
app.get('/staff', async (c) => {
  try {
    const agencyId = c.req.query('agencyId')
    if (!agencyId) {
      return c.json({ error: 'agencyId required' }, 400)
    }

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    await requireAgencyAccess(c, agencyId)

    const staff = await db.agencyStaff.findMany({
      where: { agencyId },
      include: {
        user: {
          // UID-0.6.14 — the immutable account identifier rides along.
          // 0.6.98 — fullNameAr/Fr ride along so the UI localizes names.
          select: { id: true, username: true, fullName: true, fullNameAr: true, fullNameFr: true, role: true, isActive: true, uid: true },
        },
      },
      orderBy: { joinedAt: 'desc' },
    })

    // Parse permissions JSON for each staff member. The spread already carries
    // the Task 37-c normalized boolean columns (canCreateBranches,
    // canDeleteBranches, canPurchaseSubscription, canManageSubscription, …)
    // alongside the parsed legacy `permissions` object for backward compat.
    const staffWithPermissions = staff.map((s) => ({
      ...s,
      permissions: parseLegacyPermissions(s.permissions),
    }))

    return c.json({ staff: staffWithPermissions })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST - Add a staff member to an agency
app.post('/staff', async (c) => {
  try {
    const { agencyId, username } = await c.req.json()
    if (!agencyId || !username) {
      return c.json({ error: 'agencyId and username required' }, 400)
    }

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    const caller = await requireAgencyAccess(c, agencyId)

    // Task 37-c: staff management is OWNER (or SUPER_ADMIN) only — staff can
    // no longer link/unlink staff rows.
    if (caller.role !== 'SUPER_ADMIN') {
      const callerOwnership = await verifyAgencyOwnership(caller.id, agencyId)
      if (!callerOwnership?.isOwner) {
        return c.json({ success: false, error: 'PERMISSION_DENIED:canManageStaff' }, 403)
      }
    }

    // Find user by username
    const user = await db.user.findUnique({
      where: { username: username.trim() },
    })

    if (!user) {
      return c.json({ error: 'User not found' }, 404)
    }

    // Check if user is already a staff member
    const existing = await db.agencyStaff.findUnique({
      where: {
        userId_agencyId: {
          userId: user.id,
          agencyId,
        },
      },
    })

    if (existing) {
      return c.json({ error: 'Staff already exists in this agency' }, 409)
    }

    // Create staff link
    const staff = await db.agencyStaff.create({
      data: {
        userId: user.id,
        agencyId,
        role: user.role === 'AGENCY_OWNER' ? 'OWNER' : 'STAFF',
      },
      include: {
        user: {
          select: { id: true, username: true, fullName: true, role: true },
        },
      },
    })

    // 0.6.98 — translation agent: cover the linked user's display name too.
    void enqueueUserNameTranslation(
      { id: user.id, fullName: user.fullName, fullNameAr: user.fullNameAr, fullNameFr: user.fullNameFr },
      `owner:${caller.id}`,
    )

    // Task 44: explicit SyncChange capture — see POST /branches note.
    try {
      await recordSyncChangeNow({ agencyId, model: 'AgencyStaff', recordId: staff.id, operation: 'create' })
    } catch { /* capture must never fail the business write */ }

    // Emit realtime event (fire-and-forget)
    emitStaffEvent('staff:updated', agencyId, {
      action: 'staff-added',
      staffId: staff.id,
      userId: user.id,
      username: user.username,
    })

    return c.json({ staff }, 201)
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// DELETE - Remove a staff member from an agency
app.delete('/staff', async (c) => {
  try {
    const staffId = c.req.query('staffId')
    const agencyId = c.req.query('agencyId')

    if (!staffId || !agencyId) {
      return c.json({ error: 'staffId and agencyId required' }, 400)
    }

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    const deleteCaller = await requireAgencyAccess(c, agencyId)

    // Task 37-c: staff management is OWNER (or SUPER_ADMIN) only.
    if (deleteCaller.role !== 'SUPER_ADMIN') {
      const callerOwnership = await verifyAgencyOwnership(deleteCaller.id, agencyId)
      if (!callerOwnership?.isOwner) {
        return c.json({ success: false, error: 'PERMISSION_DENIED:canManageStaff' }, 403)
      }
    }

    // Verify it's not an owner
    const staffMember = await db.agencyStaff.findUnique({
      where: { id: staffId },
    })

    if (!staffMember) {
      return c.json({ error: 'Staff member not found' }, 404)
    }

    // Verify the staff member belongs to the specified agency
    if (staffMember.agencyId !== agencyId) {
      return c.json({ error: 'Staff member does not belong to this agency' }, 403)
    }

    if (staffMember.role === 'OWNER') {
      return c.json({ error: 'Cannot remove agency owner' }, 403)
    }

    await db.agencyStaff.delete({
      where: { id: staffId },
    })

    // Task 44: explicit SyncChange capture (hard delete → tombstone feeds a
    // 'delete' change the desktop applies as a local delete).
    try {
      await recordSyncChangeNow({ agencyId, model: 'AgencyStaff', recordId: staffId, operation: 'delete' })
    } catch { /* capture must never fail the business write */ }

    // Emit realtime event (fire-and-forget)
    emitStaffEvent('staff:updated', agencyId, {
      action: 'staff-removed',
      staffId,
      userId: staffMember.userId,
    })

    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/staff/create (MUST be before /agency/staff/:id) ───────────────────

app.post('/staff/create', async (c) => {
  try {
    const body = await c.req.json()
    const createStaffBodySchema = createStaffSchema.extend({
      agencyId: z.string().min(1, 'Agency ID is required'),
      // Task 37-c fix: NO .default('STAFF') here anymore — the old default made
      // an explicit `staffRole` always win as 'STAFF' and shadow the `role`
      // field the UI actually sends (a `role: 'MANAGER'` request silently
      // created a plain STAFF). Resolution below: staffRole ?? role ?? STAFF.
      staffRole: z.enum(['STAFF', 'MANAGER', 'AGENCY_STAFF', 'AGENCY_OWNER']).optional(),
      // Task 37-c: optional manager-authority grants at creation time — the
      // owner picks them in the create dialog; unknown keys are ignored and
      // the values overlay the tier defaults.
      permissions: z.record(z.string(), z.boolean()).optional(),
    })
    const validation = validateBody(createStaffBodySchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId, username, fullName, password, phoneNumber, branchId } = validation.data
    // Task 37-c: accept BOTH keys — `staffRole` (legacy callers) and `role`
    // (what the UI sends; createStaffSchema defaults it to 'STAFF'). Explicit
    // staffRole wins when both are present.
    const staffRole = validation.data.staffRole ?? validation.data.role ?? 'STAFF'

    // Phase 2c: Verify the requesting user actually belongs to the target agency.
    // Prevents cross-tenant exploit where a staff member from Agency A could
    // create staff in Agency B by supplying a different agencyId in the body.
    // Task 37-c: staff management is OWNER (or SUPER_ADMIN) only — staff can
    // no longer create staff.
    const user = await requireAuth(c)
    const ownership = await verifyAgencyOwnership(user.id, agencyId)
    if (!ownership || (!ownership.isOwner && user.role !== 'SUPER_ADMIN')) {
      return c.json({ success: false, error: 'PERMISSION_DENIED:canManageStaff' }, 403)
    }

    await requireAgencyAccess(c, agencyId)

    // Map AGENCY_STAFF -> AGENCY_STAFF user role, AGENCY_OWNER -> AGENCY_OWNER user role
    const userRole = staffRole === 'AGENCY_OWNER' ? 'AGENCY_OWNER' : 'AGENCY_STAFF'
    // Map to AgencyStaff role
    const agencyStaffRole = staffRole === 'AGENCY_OWNER' ? 'OWNER' : staffRole === 'MANAGER' ? 'MANAGER' : 'STAFF'

    // Verify agency exists
    const agency = await db.agency.findUnique({
      where: { id: agencyId },
    })

    if (!agency) {
      return c.json({ error: 'Agency not found' }, 404)
    }

    // Task 35: enforce the subscription plan's staff limit (maxStaff,
    // -1 = unlimited).
    const staffLimit = await checkPlanLimit(agencyId, 'staff')
    if (!staffLimit.ok) {
      return c.json(
        {
          success: false,
          error: staffLimit.message,
          code: 'PLAN_LIMIT_REACHED',
          limit: staffLimit.limit,
          current: staffLimit.current,
        },
        403
      )
    }

    // 0.6.164 — per-account-type verification matrix: when the AGENCY_STAFF
    // verification mode mandates a phone (phone|both), owner-created staff
    // accounts MUST carry a phone number — the login gate re-issues OTPs for
    // it and the staff confirms on first login (/verify with the
    // verificationToken the login returns). Email-mandating modes impose
    // nothing here: staff accounts have no email field at creation, and the
    // gate only mandates contacts the account actually holds.
    const staffVerificationMode = await getVerificationMode('AGENCY_STAFF')
    if (
      (staffVerificationMode === 'phone' || staffVerificationMode === 'both') &&
      !phoneNumber
    ) {
      return c.json({
        success: false,
        error: 'Platform settings require a verified phone number for staff accounts — add a phone number to create this staff member.',
        code: 'STAFF_PHONE_REQUIRED',
      }, 400)
    }

    // Task 31 bug 8: a staff member must be associated with a branch of the
    // SAME agency. branchId is optional at the schema level (legacy clients),
    // but when provided it must resolve to a branch owned by this agency.
    if (branchId) {
      const branch = await db.branch.findFirst({
        where: { id: branchId, agencyId },
        select: { id: true },
      })
      if (!branch) {
        return c.json({ success: false, error: 'Branch not found for this agency' }, 400)
      }
    }

    // Check username uniqueness
    const existingUser = await db.user.findUnique({
      where: { username: username.trim() },
    })

    if (existingUser) {
      return c.json({ error: 'This username is already taken' }, 409)
    }

    // 0.6.54 — staff phone: free among user accounts, and may match an
    // agency phone ONLY for an agency this user is about to be staff of
    // (THIS one — hence its custom code in the allow-list).
    if (phoneNumber) {
      const phoneHolder = await db.user.findFirst({
        where: { phoneNumber },
        select: { id: true },
      })
      if (phoneHolder) {
        return c.json({ success: false, error: 'This phone number is already used by another account' }, 409)
      }
      const staffPhoneRule = await assertUserPhoneNotAgencyConflicting(null, phoneNumber, {
        allowOwnerOfAgencyCodes: [agency.customCode],
      })
      if (!staffPhoneRule.ok) {
        return c.json({ success: false, error: 'This phone number is already used by an agency account' }, 409)
      }
    }

    // Hash the password
    const passwordHash = await hashPassword(password)

    // Create User with appropriate role
    const newUser = await db.user.create({
      data: {
        username: username.trim(),
        fullName: fullName.trim(),
        passwordHash,
        phoneNumber,
        role: userRole,
        language: 'ar',
        isActive: true,
      },
    })

    // Task 5-a (0.6.120) — record the staff member's consent rows for the
    // exact document versions shown in the create dialog (best-effort,
    // never blocks the creation).
    recordUserConsents(newUser.id, userRole, {
      context: 'staff_create',
      requestIp: getClientIp(c),
      userAgent: c.req.header('user-agent'),
    })

    // 0.6.98 — translation agent: transliterate the staff member's display
    // name into the other app languages (customer-visible in queue views).
    // Fire-and-forget — must never block or fail the creation.
    void enqueueUserNameTranslation(
      { id: newUser.id, fullName: newUser.fullName },
      `owner:${user.id}`,
    )

    // UID-0.6.14 — immutable UID assigned ONCE at creation; staff accounts
    // inherit the agency's wilaya as the fallback segment when the staff
    // member has no personal wilaya on file.
    await assignUidToUser(newUser.id, agency.wilaya)

    // Create AgencyStaff link. Task 37-c: write the 2-tier DEFAULTS to the
    // normalized boolean columns AND the legacy JSON string (kept in sync):
    //   STAFF   → canManageQueue + canViewAnalytics true, everything else false.
    //   MANAGER → + canCreateBranches / canDeleteBranches /
    //             canPurchaseSubscription / canManageSubscription /
    //             canManageProfile true (canManageStaff, canManageServices,
    //             canManageBranches, canManageWorkingHours, canExportData false).
    const tierDefaults = tierDefaultsForRole(agencyStaffRole)
    // Task 37-c: overlay explicitly-granted authorities (manager create dialog)
    // onto the tier defaults — both the normalized columns and the legacy JSON.
    const effectivePermissions: Record<string, boolean> = { ...tierDefaults }
    if (validation.data.permissions) {
      for (const key of STAFF_PERMISSION_KEYS) {
        const value = (validation.data.permissions as Record<string, unknown>)[key]
        if (typeof value === 'boolean') effectivePermissions[key] = value
      }
    }
    const staffLink = await db.agencyStaff.create({
      data: {
        userId: newUser.id,
        agencyId,
        role: agencyStaffRole,
        // Task 31 bug 8: persist the branch association (null when the caller
        // is a legacy client that did not send one).
        branchId: branchId ?? null,
        ...effectivePermissions,
        permissions: JSON.stringify(effectivePermissions),
      },
      include: {
        user: {
          // 0.6.98 — localized display names ride along.
          select: { id: true, username: true, fullName: true, fullNameAr: true, fullNameFr: true, role: true, isActive: true, uid: true },
        },
      },
    })

    // Task 44: explicit SyncChange capture — the staff User row AND the link
    // both reach the desktop feed (see POST /branches note).
    try {
      await recordSyncChangeNow({ agencyId, model: 'User', recordId: newUser.id, operation: 'create' })
      await recordSyncChangeNow({ agencyId, model: 'AgencyStaff', recordId: staffLink.id, operation: 'create' })
    } catch { /* capture must never fail the business write */ }

    // Return the created staff with initial password so owner can share it
    // Emit realtime event (fire-and-forget)
    emitStaffEvent('staff:updated', agencyId, {
      action: 'staff-created',
      staffId: staffLink.id,
      userId: newUser.id,
      username: newUser.username,
    })

    return c.json({
      staff: staffLink,
      initialPassword: password,
    }, 201)
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/staff/:id ─────────────────────────────────────────────────────────

// PATCH - Update a staff member (fullName, isActive, role)
app.patch('/staff/:id', async (c) => {
  try {
    const id = c.req.param('id')
    const user = await requireAuth(c)

    const body = await c.req.json()

    // Permissions schema for fine-grained staff access control. Task 37-c:
    // extended with the four manager-tier grants so the owner can tune them.
    const staffPermissionsSchema = z.object({
      canManageQueue: z.boolean().optional(),
      canManageServices: z.boolean().optional(),
      canManageStaff: z.boolean().optional(),
      canViewAnalytics: z.boolean().optional(),
      canManageBranches: z.boolean().optional(),
      canManageWorkingHours: z.boolean().optional(),
      canExportData: z.boolean().optional(),
      canManageProfile: z.boolean().optional(),
      canCreateBranches: z.boolean().optional(),
      canDeleteBranches: z.boolean().optional(),
      canPurchaseSubscription: z.boolean().optional(),
      canManageSubscription: z.boolean().optional(),
    })

    const patchStaffSchema = updateStaffSchema.extend({
      permissions: staffPermissionsSchema.optional(),
    })

    const validation = validateBody(patchStaffSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { fullName, role, isActive, permissions, branchId } = validation.data

    // Find the staff member
    const staffMember = await db.agencyStaff.findUnique({
      where: { id },
      include: {
        user: {
          select: { id: true, username: true, fullName: true, role: true, isActive: true },
        },
      },
    })

    if (!staffMember) {
      return c.json({ error: 'Staff member not found' }, 404)
    }

    // The staff row's own agencyId is authoritative (SUPER_ADMIN has no
    // session agencyId but must still be able to manage any roster).
    const agencyId = staffMember.agencyId

    // Task 37-c: staff management is OWNER (or SUPER_ADMIN) only — staff can
    // no longer edit other staff members.
    if (user.role !== 'SUPER_ADMIN') {
      const callerOwnership = await verifyAgencyOwnership(user.id, agencyId)
      if (!callerOwnership?.isOwner) {
        return c.json({ success: false, error: 'PERMISSION_DENIED:canManageStaff' }, 403)
      }
    }

    // Cannot modify the owner (OWNER-row protection kept)
    if (staffMember.role === 'OWNER') {
      return c.json({ error: 'Cannot modify agency owner' }, 403)
    }

    // Update user fullName if provided
    if (fullName !== undefined && fullName.trim()) {
      await db.user.update({
        where: { id: staffMember.userId },
        data: { fullName: fullName.trim() },
      })
    }

    // Update staff role if provided. Task 37-c: switching between STAFF and
    // MANAGER RE-APPLIES the tier defaults to the boolean columns + legacy JSON
    // (any explicitly submitted permissions are layered on top below).
    const validRole = role !== undefined && ['STAFF', 'MANAGER'].includes(role) ? role : null
    const roleChanged = validRole !== null && validRole !== staffMember.role
    if (validRole !== null) {
      await db.agencyStaff.update({
        where: { id },
        data: roleChanged
          ? {
              role: validRole,
              ...tierDefaultsForRole(validRole),
              permissions: JSON.stringify(tierDefaultsForRole(validRole)),
            }
          : { role: validRole },
      })
    }

    // Task 31 bug 8: branch (re)assignment — a string must resolve to a branch
    // of the same agency; explicit null clears the association; undefined
    // leaves it untouched.
    if (branchId !== undefined) {
      if (branchId !== null) {
        const branch = await db.branch.findFirst({
          where: { id: branchId, agencyId },
          select: { id: true },
        })
        if (!branch) {
          return c.json({ success: false, error: 'Branch not found for this agency' }, 400)
        }
      }
      await db.agencyStaff.update({
        where: { id },
        data: { branchId },
      })
    }

    // Update user isActive if provided
    if (isActive !== undefined) {
      await db.user.update({
        where: { id: staffMember.userId },
        data: { isActive },
      })
      // Also update the AgencyStaff isActive
      await db.agencyStaff.update({
        where: { id },
        data: { isActive },
      })
    }

    // Update permissions if provided. Task 37-c DUAL-WRITE: only known
    // permission keys (unknown ones are ignored) are written to BOTH the
    // legacy JSON string AND the normalized boolean columns so the two stores
    // can never drift. Base = tier defaults when the role just changed,
    // otherwise the existing legacy JSON.
    if (permissions !== undefined) {
      const submitted = pickKnownPermissions(permissions)
      const base = roleChanged
        ? tierDefaultsForRole(validRole as 'STAFF' | 'MANAGER')
        : parseLegacyPermissions(staffMember.permissions)
      const mergedPerms = { ...base, ...submitted }
      await db.agencyStaff.update({
        where: { id },
        data: {
          permissions: JSON.stringify(mergedPerms),
          ...submitted,
        },
      })
    }

    // Fetch updated staff member
    const updated = await db.agencyStaff.findUnique({
      where: { id },
      include: {
        user: {
          select: { id: true, username: true, fullName: true, role: true, isActive: true },
        },
      },
    })

    // Task 44: explicit SyncChange capture — covers the AgencyStaff row AND
    // the linked User (fullName/isActive may have changed too).
    try {
      await recordSyncChangeNow({ agencyId, model: 'AgencyStaff', recordId: id, operation: 'update' })
      if (updated?.userId) {
        await recordSyncChangeNow({ agencyId, model: 'User', recordId: updated.userId, operation: 'update' })
      }
    } catch { /* capture must never fail the business write */ }

    // Emit realtime event (fire-and-forget)
    emitStaffEvent('staff:updated', agencyId, {
      action: 'staff-updated',
      staffId: id,
      fullName,
      role,
      isActive,
      branchId: branchId ?? undefined,
    })

    return c.json({ staff: updated, success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// DELETE - Remove/deactivate a staff member
app.delete('/staff/:id', async (c) => {
  try {
    const id = c.req.param('id')
    const user = await requireAuth(c)

    // Find the staff member
    const staffMember = await db.agencyStaff.findUnique({
      where: { id },
    })

    if (!staffMember) {
      return c.json({ error: 'Staff member not found' }, 404)
    }

    // The staff row's own agencyId is authoritative (SUPER_ADMIN has no
    // session agencyId but must still be able to manage any roster).
    const agencyId = staffMember.agencyId

    // Task 37-c: staff management is OWNER (or SUPER_ADMIN) only.
    if (user.role !== 'SUPER_ADMIN') {
      const callerOwnership = await verifyAgencyOwnership(user.id, agencyId)
      if (!callerOwnership?.isOwner) {
        return c.json({ success: false, error: 'PERMISSION_DENIED:canManageStaff' }, 403)
      }
    }

    // Cannot remove the owner
    if (staffMember.role === 'OWNER') {
      return c.json({ error: 'Cannot remove agency owner' }, 403)
    }

    // Delete the staff link
    await db.agencyStaff.delete({
      where: { id },
    })

    // Deactivate the user account if they are AGENCY_STAFF
    const staffUser = await db.user.findUnique({
      where: { id: staffMember.userId },
    })

    if (staffUser && staffUser.role === 'AGENCY_STAFF') {
      // Check if this user has any other staff links
      const otherLinks = await db.agencyStaff.count({
        where: {
          userId: staffUser.id,
          id: { not: id },
        },
      })

      if (otherLinks === 0) {
        // No other agencies, deactivate the user
        await db.user.update({
          where: { id: staffUser.id },
          data: { isActive: false },
        })
        try {
          await recordSyncChangeNow({ agencyId, model: 'User', recordId: staffUser.id, operation: 'update' })
        } catch { /* capture must never fail the business write */ }
      }
    }

    // Task 44: explicit SyncChange capture (hard delete of the staff link).
    try {
      await recordSyncChangeNow({ agencyId, model: 'AgencyStaff', recordId: id, operation: 'delete' })
    } catch { /* capture must never fail the business write */ }

    // Emit realtime event (fire-and-forget)
    emitStaffEvent('staff:updated', agencyId, {
      action: 'staff-removed',
      staffId: id,
      userId: staffMember.userId,
    })

    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/stats ─────────────────────────────────────────────────────────────

app.get('/stats', async (c) => {
  try {
    const agencyId = c.req.query('agencyId')
    if (!agencyId) {
      return c.json({ error: 'agencyId required' }, 400)
    }

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    await requireAgencyAccess(c, agencyId)

    const agency = await db.agency.findUnique({ where: { id: agencyId } })
    if (!agency) {
      return c.json({ error: 'Agency not found' }, 404)
    }

    // 0.6.165 — PLAN-DRIVEN QUEUE GATE for the dashboards. The frontend lock
    // must follow the CURRENT catalog row, not just subscriptionStatus: a
    // plan with dormantOperations=true keeps the queue usable for a dormant
    // (never-paid / INACTIVE) agency within its benefit limits, and the admin
    // can flip the flag or any limit in the plans editor — the next stats
    // poll re-locks / re-unlocks the UI (no app update, no restart).
    const planGate = await (async () => {
      try {
        const resolved = await resolveAgencyPlan(agencyId)
        return {
          planName: resolved?.plan?.name ?? null,
          dormantOperations: resolved?.plan?.dormantOperations === true,
        }
      } catch {
        // Fail-open to status-only gating on any catalog read failure.
        return { planName: null, dormantOperations: false }
      }
    })()

    const todayStart = getTodayStart()
    const todayEnd = getTodayEnd()

    const [
      todayReservations,
      waitingRows,
      calledCount,
      servedToday,
      noShowCount,
      cancelledCount,
      queueSettings,
      ratingAgg,
      totalAllTime,
      completedAllTime,
      noShowAllTime,
      walkInCount,
      onlineReservationCount,
      activeCounters,
    ] = await Promise.all([
      db.reservation.count({
        where: { agencyId, joinedAt: { gte: todayStart, lte: todayEnd } },
      }),
      // Task 2-a — currentlyWaiting now uses the SAME callable criteria as
      // call-next (lib/queue-waiting.ts): WAITING rows are partitioned here so
      // future-dated / future-fixed-time tickets stop counting as "waiting
      // now" while call-next refuses them. CALLED rows (at a desk) stay in
      // the number, matching the previous in-house semantics.
      db.reservation.findMany({
        where: { agencyId, status: 'WAITING' },
        select: WAITING_CRITERIA_SELECT,
      }),
      db.reservation.count({
        where: { agencyId, status: 'CALLED' },
      }),
      db.reservation.count({
        where: { agencyId, status: { in: ['COMPLETED'] }, completedAt: { gte: todayStart, lte: todayEnd } },
      }),
      db.reservation.count({
        where: { agencyId, status: { in: ['NO_SHOW'] }, cancelledAt: { gte: todayStart, lte: todayEnd } },
      }),
      db.reservation.count({
        where: { agencyId, status: { in: ['CANCELLED'] }, cancelledAt: { gte: todayStart, lte: todayEnd } },
      }),
      db.queueSettings.findFirst({ where: { agencyId } }),
      db.reservation.aggregate({
        where: { agencyId, rating: { not: null } },
        _avg: { rating: true },
        _count: { rating: true },
      }),
      // all-time totals
      db.reservation.count({ where: { agencyId } }),
      db.reservation.count({ where: { agencyId, status: 'COMPLETED' } }),
      db.reservation.count({ where: { agencyId, status: 'NO_SHOW' } }),
      // walk-in count for today
      db.reservation.count({
        where: { agencyId, isWalkIn: true, joinedAt: { gte: todayStart, lte: todayEnd } },
      }),
      // online reservation count for today (non-walk-in with userId)
      db.reservation.count({
        where: { agencyId, isWalkIn: false, userId: { not: null }, joinedAt: { gte: todayStart, lte: todayEnd } },
      }),
      // active counters (with staff assigned OR leased by an active operator/owner)
      db.counter.count({
        where: {
          isActive: true,
          OR: [
            { staffId: { not: null } },
            { controlledByUserId: { not: null } },
          ],
          branch: { agencyId, isActive: true },
        },
      }),
    ])

    // Calculate peak hour today
    const todayReservationsList = await db.reservation.findMany({
      where: { agencyId, joinedAt: { gte: todayStart, lte: todayEnd } },
      select: { joinedAt: true },
    })

    let peakHour = '—'
    if (todayReservationsList.length > 0) {
      const hourCounts: Record<number, number> = {}
      todayReservationsList.forEach((r) => {
        const h = r.joinedAt.getHours()
        hourCounts[h] = (hourCounts[h] || 0) + 1
      })
      let maxCount = 0
      let peakH = 0
      for (const [hour, count] of Object.entries(hourCounts)) {
        if (count > maxCount) {
          maxCount = count
          peakH = parseInt(hour)
        }
      }
      peakHour = `${String(peakH).padStart(2, '0')}:00`
    }

    const currentQueueNumber = queueSettings
      ? `${queueSettings.currentServingNumber}`
      : '—'

    // Performance metrics
    const avgRating = ratingAgg._avg.rating ? Math.round(ratingAgg._avg.rating * 10) / 10 : 0
    const totalRatings = ratingAgg._count.rating
    const completionRate = totalAllTime > 0 ? Math.round((completedAllTime / totalAllTime) * 100) : 0
    const noShowRate = totalAllTime > 0 ? Math.round((noShowAllTime / totalAllTime) * 100) : 0

    // Hourly wait time data (today)
    const todayCompleted = await db.reservation.findMany({
      where: { agencyId, status: 'COMPLETED', completedAt: { gte: todayStart, lte: todayEnd } },
      select: { joinedAt: true, completedAt: true, calledAt: true },
    })
    const hourlyWaitTime: number[] = new Array(24).fill(0)
    const hourlyCount: number[] = new Array(24).fill(0)
    todayCompleted.forEach((r) => {
      if (r.calledAt && r.completedAt) {
        const waitMinutes = Math.round((r.completedAt.getTime() - r.joinedAt.getTime()) / 60000)
        const h = r.joinedAt.getHours()
        hourlyWaitTime[h] += waitMinutes
        hourlyCount[h]++
      }
    })
    const avgHourlyWait = hourlyWaitTime.map((total, i) => hourlyCount[i] > 0 ? Math.round(total / hourlyCount[i]) : 0)

    // Rating distribution
    // 0.6.127 perf — one indexed GROUP BY instead of loading EVERY rated
    // reservation ever (the old findMany grew with the agency's full history
    // and ran on every stats poll; stats is polled ~10s by every dashboard).
    const ratingGroups = await db.reservation.groupBy({
      by: ['rating'],
      where: { agencyId, rating: { not: null } },
      _count: { _all: true },
    })
    const ratingDist = [0, 0, 0, 0, 0] // 1-5 stars
    for (const g of ratingGroups) {
      if (g.rating && g.rating >= 1 && g.rating <= 5) ratingDist[g.rating - 1] += g._count._all
    }

    // Calculate ETA range for overall queue
    const isPaused = queueSettings?.isPaused || false
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000)
    const recentCompletedForEta = await db.reservation.findMany({
      where: {
        agencyId,
        status: 'COMPLETED',
        calledAt: { not: null },
        completedAt: { gte: sevenDaysAgo },
      },
      select: { calledAt: true, completedAt: true, joinedAt: true },
      take: 200,
    })
    const effectiveService = getEffectiveServiceTime(recentCompletedForEta, agency.averageServiceTime)
    // Task 2-a — shared partition of the WAITING rows (lib/queue-waiting.ts):
    // callable = could be called this instant; scheduled = booked for a later
    // date/time. currentlyWaiting keeps its in-house meaning (callable + at a
    // desk) but EXCLUDES scheduled tickets — the count the dashboard shows can
    // no longer disagree with what call-next is able to serve.
    const { callable: callableWaitingRows, scheduled: scheduledWaitingRows } = partitionWaiting(waitingRows)
    const waitingCount = callableWaitingRows.length + calledCount
    const overallEta = calculateETA({
      peopleAhead: callableWaitingRows.length, // ETA counts only callable tickets
      avgServiceTimeMinutes: effectiveService.avgMinutes,
      activeCounters: Math.max(1, activeCounters),
      historicalVarianceFactor: effectiveService.varianceFactor,
      isPaused,
      historicalSampleSize: effectiveService.sampleSize,
    })

    return c.json({
      todayReservations,
      currentlyWaiting: waitingCount,
      // Task 2-a — breakdown so staff UIs can show the truth:
      //   callableWaitingCount — call-next would take these right now
      //   calledCount          — already at a desk (CALLED)
      //   scheduledCount       — WAITING but booked for a later time/date
      callableWaitingCount: callableWaitingRows.length,
      calledCount,
      scheduledCount: scheduledWaitingRows.length,
      servedToday,
      noShowCount,
      cancelledCount,
      avgWaitTime: agency.averageServiceTime,
      currentQueueNumber,
      isPaused,
      peakHour,
      // Performance metrics
      avgRating,
      totalRatings,
      completionRate,
      noShowRate,
      // Chart data
      hourlyWaitTime: avgHourlyWait,
      ratingDistribution: ratingDist,
      // Subscription info
      subscriptionStatus: agency.subscriptionStatus,
      // 0.6.165 — plan-driven queue gate fields (see planGate above):
      //   queueAccessible = ACTIVE/TRIAL status OR the CURRENT plan allows
      //   dormant operations. The dashboards bind their queue lock to THIS
      //   instead of the raw status so FREE-tier agencies can work.
      currentPlanName: planGate.planName,
      dormantOperations: planGate.dormantOperations,
      queueAccessible: isSubscriptionOperational(agency) || planGate.dormantOperations,
      // Enhanced metrics
      estimatedWaitRange: {
        minMinutes: overallEta.estimatedMinMinutes,
        maxMinutes: overallEta.estimatedMaxMinutes,
        confidence: overallEta.confidence,
      },
      activeCounters,
      walkInCount,
      onlineReservationCount,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/entitlement (0.6.166 — SIGNED OFFLINE ENTITLEMENT) ─────────────
// The desktop fetches this after every successful sync and stores it as
// entitlement.json (verified with its embedded public key BEFORE write). The
// local-api offline gate prefers this signed snapshot over the local DB rows,
// so editing the SQLite file no longer unlocks paid limits while offline.

app.get('/entitlement', async (c) => {
  try {
    const caller = await requireAuth(c)
    const agencyIdParam = c.req.query('agencyId')
    let agencyId: string | null
    if (agencyIdParam) {
      await ensureAgencyIdOwnership(c, agencyIdParam)
      await requireAgencyAccess(c, agencyIdParam)
      agencyId = agencyIdParam
    } else {
      agencyId = caller.agencyId || (await resolveUserAgencyId(caller))
    }
    if (!agencyId) {
      return c.json({ success: false, error: 'No agency associated with this account' }, 403)
    }

    const { signEntitlementForAgency } = await import('../lib/entitlements')
    const entitlement = await signEntitlementForAgency(agencyId)
    if (!entitlement) {
      return c.json({ success: false, error: 'Agency not found' }, 404)
    }
    return c.json({ success: true, entitlement })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/history ────────────────────────────────────────────────────────
// Paginated reservation history for the agency dashboard.
// Supports search by customer name / queue number, status filter, service filter,
// and date-range filtering.

app.get('/history', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || (await resolveUserAgencyId(user))
    if (!agencyId) {
      return c.json({ error: 'No agency associated with this account' }, 403)
    }

    // Parse & clamp query params
    const rawPage = parseInt(c.req.query('page') || '1', 10)
    const rawLimit = parseInt(c.req.query('limit') || '20', 10)
    const page = Math.max(1, isNaN(rawPage) ? 1 : rawPage)
    const limit = Math.min(100, Math.max(1, isNaN(rawLimit) ? 20 : rawLimit))
    const search = c.req.query('search')?.trim() || ''
    const status = c.req.query('status') || ''
    const serviceId = c.req.query('serviceId') || ''
    const dateFrom = c.req.query('dateFrom') || ''
    const dateTo = c.req.query('dateTo') || ''

    // Build where clause
    const where: any = { agencyId }

    // Status filter
    if (status) {
      where.status = status
    }

    // Service filter
    if (serviceId) {
      where.serviceId = serviceId
    }

    // Date range filters
    if (dateFrom) {
      where.joinedAt = { ...(where.joinedAt || {}), gte: new Date(dateFrom) }
    }
    if (dateTo) {
      where.joinedAt = { ...(where.joinedAt || {}), lte: new Date(dateTo) }
    }

    // Search by customer name or queue number
    if (search) {
      where.OR = [
        { displayNumber: { contains: search } },
        { walkInCustomerName: { contains: search } },
        { user: { fullName: { contains: search } } },
      ]
    }

    // Count total matching records (for pagination)
    const total = await db.reservation.count({ where })

    // Fetch paginated results with relations
    const reservations = await db.reservation.findMany({
      where,
      include: {
        service: { select: { id: true, name: true, nameAr: true, nameFr: true } },
        counter: { select: { id: true, name: true } },
        user: { select: { id: true, fullName: true, phoneNumber: true } },
      },
      orderBy: { joinedAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    })

    // Map results with computed duration fields
    const mapped = reservations.map((r) => ({
      id: r.id,
      queueNumber: String(r.queueNumber),
      displayNumber: r.displayNumber,
      status: r.status,
      customerName: r.isWalkIn ? r.walkInCustomerName : r.user?.fullName || null,
      customerPhone: r.isWalkIn ? null : r.user?.phoneNumber || null,
      isWalkIn: r.isWalkIn,
      walkInCustomerName: r.walkInCustomerName,
      serviceId: r.serviceId,
      serviceName: r.service.name,
      serviceNameAr: r.service.nameAr,
      serviceNameFr: r.service.nameFr,
      joinedAt: r.joinedAt.toISOString(),
      calledAt: r.calledAt?.toISOString() ?? null,
      completedAt: r.completedAt?.toISOString() ?? null,
      cancelledAt: r.cancelledAt?.toISOString() ?? null,
      estimatedWait: r.estimatedWait,
      serviceDuration: r.completedAt && r.calledAt
        ? Math.round((r.completedAt.getTime() - r.calledAt.getTime()) / 60000)
        : null,
      waitDuration: r.calledAt && r.joinedAt
        ? Math.round((r.calledAt.getTime() - r.joinedAt.getTime()) / 60000)
        : null,
      rating: r.rating,
      counterId: r.counterId,
      counterName: r.counter?.name ?? null,
    }))

    return c.json({
      // 0.7.00 PDP — history rows carry NO customer identity while the mode
      // is active (ticket number only — server-side strip).
      reservations: await pdpScrubTicketRows(mapped),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit),
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/history/:id ─────────────────────────────────────────────────────
// Single reservation detail for the agency dashboard.

app.get('/history/:id', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || (await resolveUserAgencyId(user))
    if (!agencyId) {
      return c.json({ error: 'No agency associated with this account' }, 403)
    }

    const id = c.req.param('id')

    const r = await db.reservation.findFirst({
      where: { id, agencyId },
      include: {
        service: { select: { id: true, name: true, nameAr: true, nameFr: true } },
        counter: { select: { id: true, name: true } },
        user: { select: { id: true, fullName: true, phoneNumber: true } },
      },
    })

    if (!r) {
      return c.json({ error: 'Reservation not found' }, 404)
    }

    // 0.7.00 PDP — the single-ticket detail is scrubbed the same way
    // (ticket number only while the mode is active).
    const [ticketDetail] = await pdpScrubTicketRows([{
      id: r.id,
      queueNumber: String(r.queueNumber),
      displayNumber: r.displayNumber,
      status: r.status,
      customerName: r.isWalkIn ? r.walkInCustomerName : r.user?.fullName || null,
      customerPhone: r.isWalkIn ? null : r.user?.phoneNumber || null,
      isWalkIn: r.isWalkIn,
      walkInCustomerName: r.walkInCustomerName,
      serviceId: r.serviceId,
      serviceName: r.service.name,
      serviceNameAr: r.service.nameAr,
      serviceNameFr: r.service.nameFr,
      joinedAt: r.joinedAt.toISOString(),
      calledAt: r.calledAt?.toISOString() ?? null,
      completedAt: r.completedAt?.toISOString() ?? null,
      cancelledAt: r.cancelledAt?.toISOString() ?? null,
      estimatedWait: r.estimatedWait,
      serviceDuration: r.completedAt && r.calledAt
        ? Math.round((r.completedAt.getTime() - r.calledAt.getTime()) / 60000)
        : null,
      waitDuration: r.calledAt && r.joinedAt
        ? Math.round((r.calledAt.getTime() - r.joinedAt.getTime()) / 60000)
        : null,
      rating: r.rating,
      counterId: r.counterId,
      counterName: r.counter?.name ?? null,
    }])
    return c.json(ticketDetail)
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/subscription-plans (public listing — requireAuth only) ───────────
//
// Any logged-in user (agency owner, staff, or even a customer browsing) can
// fetch the list of active SubscriptionPlan records. This decouples the agency
// subscription page from the admin-gated `/api/admin/subscription-plans` route
// and lets the page render dynamic plans managed by the admin.
//
// Returns active plans with their `features` (PlanFeature records), ordered by
// `sortOrder` ascending — matching the order the admin configured.

app.get('/subscription-plans', async (c) => {
  try {
    // Any authenticated user may list available plans — no agency access needed
    const user = await requireAuth(c)
    const agencyId = user.agencyId || (await resolveUserAgencyId(user))

    // Exclude enterprise custom plans unless they belong to the requesting
    // agency. Public catalog only shows non-enterprise plans.
    const plans = await db.subscriptionPlan.findMany({
      where: {
        isActive: true,
        OR: [
          { isEnterprise: false },
          ...(agencyId ? [{ isEnterprise: true, ownerAgencyId: agencyId }] : []),
        ],
      },
      include: { features: true },
      orderBy: { sortOrder: 'asc' },
    })

    return c.json({ plans })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/subscription ──────────────────────────────────────────────────────

app.get('/subscription', async (c) => {
  try {
    const agencyIdParam = c.req.query('agencyId')

    const subCaller = await requireAuth(c)
    let agencyId: string | null
    if (agencyIdParam) {
      // Phase 2c: Explicit ownership check when agencyId comes from the request
      await ensureAgencyIdOwnership(c, agencyIdParam)
      await requireAgencyAccess(c, agencyIdParam)
      agencyId = agencyIdParam
    } else {
      agencyId = subCaller.agencyId || await resolveUserAgencyId(subCaller)
    }

    // Task 37-c: subscription visibility — the OWNER, a staff member holding
    // canPurchaseSubscription OR canManageSubscription, or SUPER_ADMIN.
    // Everyone else gets 403 PERMISSION_DENIED (the UI hides the section).
    if (agencyId && subCaller.role !== 'SUPER_ADMIN') {
      const subAuthority = await getAgencyAuthority(subCaller.id, agencyId)
      if (
        !subAuthority.isOwner &&
        !subAuthority.permissions.canPurchaseSubscription &&
        !subAuthority.permissions.canManageSubscription
      ) {
        return c.json({ success: false, error: 'PERMISSION_DENIED:canPurchaseSubscription' }, 403)
      }
    }

    // Always include the catalog of active plans so the agency page can render
    // dynamic plan cards in the same response as the current subscription.
    // Enterprise custom plans are excluded from the public catalog — they only
    // appear for the specific agency they were built for (ownerAgencyId match).
    const effectiveAgencyId = agencyIdParam || agencyId || undefined
    const availablePlans = await db.subscriptionPlan.findMany({
      where: {
        isActive: true,
        OR: [
          { isEnterprise: false },
          ...(effectiveAgencyId ? [{ isEnterprise: true, ownerAgencyId: effectiveAgencyId }] : []),
        ],
      },
      include: { features: true },
      orderBy: { sortOrder: 'asc' },
    })

    if (!agencyId) {
      return c.json({
        // Task 32 (bug A): the built-in default tier is FREE, not BASIC.
        currentPlan: 'FREE',
        status: 'INACTIVE',
        subscriptionStartsAt: null,
        subscriptionExpiresAt: null,
        daysRemaining: null,
        isExpired: false,
        isExpiringSoon: false,
        availablePlans,
        recentTransactions: [],
      })
    }

    const agency = await db.agency.findUnique({ where: { id: agencyId } })
    if (!agency) {
      return c.json({
        currentPlan: 'FREE',
        status: 'INACTIVE',
        subscriptionStartsAt: null,
        subscriptionExpiresAt: null,
        daysRemaining: null,
        isExpired: false,
        isExpiringSoon: false,
        availablePlans,
        recentTransactions: [],
      })
    }

    // Lazily flip subscriptionStatus → EXPIRED when the expiry date has passed
    // and surface the daysRemaining / isExpiringSoon flags for the UI banners.
    const expiry = await checkSubscriptionExpiry(agencyId)

    // Task 32 (bug A): one-time self-heal for agencies created before the
    // FREE default — a never-paid agency (no transactions, no linked plan,
    // INACTIVE) that still carries the legacy "BASIC" default tier is
    // corrected to FREE so Basic stops posing as the built-in free tier.
    let currentTier = agency.subscriptionTier
    if (currentTier === 'BASIC' && agency.subscriptionStatus === 'INACTIVE' && !agency.subscriptionPlanId) {
      const paidTransactions = await db.transaction.count({ where: { agencyId: agency.id } })
      if (paidTransactions === 0) {
        await db.agency.update({ where: { id: agency.id }, data: { subscriptionTier: 'FREE' } })
        currentTier = 'FREE'
      }
    }

    const transactions = await db.transaction.findMany({
      where: { agencyId: agency.id },
      orderBy: { createdAt: 'desc' },
      take: 10,
    })

    return c.json({
      currentPlan: currentTier,
      // 0.6.163 — RESOLVED PLAN BENEFITS for frontend gating: the agency's
      // effective SubscriptionPlan row (linked plan → FREE catalog fallback →
      // null fail-open). The UI uses this to disable paid-only surfaces
      // (kiosks, analytics, poster image uploads…) for the FREE tier BEFORE
      // hitting a 402 — the plan contract is "FREE = monthly-capped tickets,
      // every other function disabled until a paid plan". 0.6.164 — the row
      // also carries dormantOperations, so the UI knows the allowance state.
      benefits: await (async () => {
        try {
          const resolvedBenefits = await resolveAgencyPlan(agency.id)
          return resolvedBenefits?.plan ?? null
        } catch {
          return null
        }
      })(),
      // 0.6.164 — live usage counters so the UI can render "X / cap" meters
      // from the CURRENT catalog (adapts when the admin re-dials limits).
      usage: await (async () => {
        try {
          const monthStart = new Date()
          monthStart.setUTCDate(1)
          monthStart.setUTCHours(0, 0, 0, 0)
          const monthEnd = new Date(monthStart)
          monthEnd.setUTCMonth(monthEnd.getUTCMonth() + 1)
          const monthlyTicketsUsed = await db.reservation.count({
            where: { agencyId: agency.id, joinedAt: { gte: monthStart, lt: monthEnd } },
          })
          return { monthlyTicketsUsed, monthStart: monthStart.toISOString(), monthEnd: monthEnd.toISOString() }
        } catch {
          return null
        }
      })(),
      // Use the (possibly updated) status from the expiry check so the client
      // sees EXPIRED immediately after the date passes — without a refetch.
      status: expiry?.status ?? agency.subscriptionStatus,
      subscriptionStartsAt: expiry?.subscriptionStartsAt ?? null,
      subscriptionExpiresAt: expiry?.subscriptionExpiresAt ?? null,
      daysRemaining: expiry?.daysRemaining ?? null,
      isExpired: expiry?.isExpired ?? false,
      isExpiringSoon: expiry?.isExpiringSoon ?? false,
      availablePlans,
      recentTransactions: transactions.map(tx => ({
        id: tx.id,
        amount: tx.amount,
        // Surface the snapshot fields so the page can show what was actually
        // paid / which plan name was selected at transaction time, even if the
        // admin later renames or reprices the plan.
        amountPaid: tx.amountPaid,
        planName: tx.planName,
        plan: tx.plan,
        method: tx.paymentMethod,
        status: tx.status,
        rejectionReason: tx.rejectionReason,
        reviewedAt: tx.reviewedAt?.toISOString() ?? null,
        createdAt: tx.createdAt.toISOString(),
      })),
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/subscription/pay ──────────────────────────────────────────────────

app.post('/subscription/pay', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) {
      return c.json({ error: 'No agency found' }, 404)
    }

    // Task 37-c: paying for a subscription (making a purchase) requires the
    // canPurchaseSubscription grant for non-owners. Desktop pay proxy
    // passthrough contract unchanged.
    await requireAgencyAuthority(c, agencyId, 'canPurchaseSubscription')

    const formData = await c.req.formData()
    const plan = formData.get('plan') as string
    const method = formData.get('method') as string
    const receiptUrl = formData.get('receiptUrl') as string | null
    // Optional billing period (1=monthly, 3=quarterly, 6=semi-annual,
    // 12=annual, 24=biennial). Falls back to 1 (no discount) when absent.
    const periodRaw = formData.get('period') as string | null
    const period = periodRaw ? Number(periodRaw) : 1

    // Validate with Zod
    const validation = validateBody(subscriptionPaySchema, { plan, method, receiptUrl, period: Number.isFinite(period) ? period : undefined })
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    // Task 32 (bug B) + Task 2-c: desktop submissions carry receipt URLs
    // pointing at the device-local API (http://127.0.0.1:3080/api/upload/file/...).
    // They are normalized on write to the canonical RELATIVE
    // /api/upload/file/... path (same suffix-preserving rule as the sync
    // intake) so admins can open the receipt from any device once the
    // desktop file-sync push lands the blob.
    const receiptUrlNormalized = normalizeRecordFileUrls(
      { receiptUrl: validation.data.receiptUrl },
    ).receiptUrl

    const agency = await db.agency.findUnique({ where: { id: agencyId } })
    if (!agency) return c.json({ error: 'No agency found' }, 404)

    // Phase 2: Look up the actual SubscriptionPlan record the user wants to
    // subscribe to. This replaces the old hardcoded
    // `amount = plan === 'PREMIUM' ? 3000 : 2000` with the real admin-managed
    // price. It also validates that the requested plan exists and is active.
    const planRecord = await db.subscriptionPlan.findFirst({
      where: { name: validation.data.plan, isActive: true },
    })
    if (!planRecord) {
      return c.json({ error: 'Invalid or inactive plan' }, 400)
    }

    // Enterprise plan ownership guard: a custom enterprise plan may only be
    // subscribed to by the agency it was created for. This prevents any other
    // agency from subscribing to a bespoke plan built for a different enterprise.
    if (planRecord.isEnterprise && planRecord.ownerAgencyId && planRecord.ownerAgencyId !== agencyId) {
      return c.json({ error: 'This enterprise plan is not available for your agency' }, 403)
    }

    // ─── Period discount ──────────────────────────────────────────────────
    // Map the chosen billing period (months) to the plan's discount field.
    // Defaults to period = 1 (monthly, no discount) when not provided.
    const effectivePeriod = validation.data.period ?? 1
    const discountPercent = computePeriodDiscount(planRecord, effectivePeriod)

    // Total amount for the full period: base price × period × (1 − discount%).
    // Rounded to the nearest DZD.
    const listTotal = Math.round(planRecord.price * effectivePeriod * (1 - discountPercent / 100))

    // ─── Upgrade / early-renewal credit (same proration as Chargily) ─────
    // The unused per-day value of the current ACTIVE window is deducted from
    // the transfer amount. No gateway minimum here — a fully-covered upgrade
    // becomes a 0 DZD receipt the admin simply approves.
    const creditInfo = await computeUpgradeCredit(agencyId)
    const creditApplied = Math.max(0, Math.min(creditInfo.remainingValue, listTotal))
    const amount = listTotal - creditApplied

    // Encode the period in the planName snapshot so the admin approval handler
    // can recover it later and set subscriptionExpiresAt = now + period months.
    // Format: "PREMIUM (3m)" for period > 1, otherwise just the plan name.
    const planNameSnapshot = effectivePeriod > 1
      ? `${validation.data.plan} (${effectivePeriod}m)`
      : validation.data.plan

    const transaction = await db.transaction.create({
      data: {
        agencyId: agency.id,
        amount,
        plan: validation.data.plan,
        paymentMethod: validation.data.method,
        receiptUrl: receiptUrlNormalized || null,
        status: 'PENDING',
        // Phase 1d snapshot fields — freeze the plan price/currency/name at
        // transaction time so future admin edits don't rewrite history.
        amountPaid: amount,
        planName: planNameSnapshot,
        priceSnapshot: planRecord.price,
        currencySnapshot: planRecord.currency,
      },
    })

    // Phase 2: Link the agency to the SubscriptionPlan record (in addition to
    // the legacy subscriptionTier/subscriptionStatus fields) and mark the
    // subscription as PENDING until an admin approves the receipt.
    await db.agency.update({
      where: { id: agency.id },
      data: {
        subscriptionStatus: 'PENDING',
        subscriptionTier: validation.data.plan,
        subscriptionPlanId: planRecord.id,
      },
    })

    // 0.6.81 — manual (receipt-upload) subscription request in the tx stream.
    appendTxEvent({
      stage: 'manual_submit',
      message: `Manual subscription request — ${amount} DA for plan ${validation.data.plan} (receipt under review)`,
      level: 'info',
      data: { plan: validation.data.plan, period, discountPercent, creditApplied, listTotal, chargeAmount: amount, receiptUploaded: !!receiptUrlNormalized, agencyName: agency.name },
      identity: { userId: user.id, username: user.username, role: user.role, agencyId: agency.id },
      ref: transaction.id,
      txType: 'subscription',
      status: 'PENDING',
      amount,
      method: validation.data.method,
    })

    return c.json({
      success: true,
      transaction,
      proration: {
        eligible: creditInfo.eligible,
        upgradeFrom: creditInfo.currentTier,
        daysRemaining: creditInfo.daysRemaining,
        paidAmount: creditInfo.paidAmount,
        listTotal,
        discountPercent,
        creditApplied,
        chargeAmount: amount,
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/subscription/unsubscribe ──────────────────────────────────────────

app.post('/subscription/unsubscribe', async (c) => {
  try {
    const body = await c.req.json()
    const validation = validateBody(subscriptionUnsubscribeSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId: agencyIdParam } = validation.data

    let agencyId: string | null
    let userId: string | null = null
    if (agencyIdParam) {
      // Phase 2c: Explicit ownership check when agencyId comes from the request
      await ensureAgencyIdOwnership(c, agencyIdParam)
      const authUser = await requireAgencyAccess(c, agencyIdParam)
      agencyId = agencyIdParam
      userId = authUser?.id ?? null
    } else {
      const user = await requireAuth(c)
      userId = user.id
      agencyId = user.agencyId || await resolveUserAgencyId(user)
    }

    if (!agencyId) {
      return c.json({ error: 'No agency found' }, 404)
    }

    // Task 37-c: subscription management (unsubscribe) requires the
    // canManageSubscription grant for non-owners.
    await requireAgencyAuthority(c, agencyId, 'canManageSubscription')

    const agency = await db.agency.findUnique({ where: { id: agencyId } })
    if (!agency) return c.json({ error: 'No agency found' }, 404)

    const previousTier = agency.subscriptionTier

    await db.agency.update({
      where: { id: agency.id },
      data: {
        subscriptionStatus: 'INACTIVE',
        // Task 32 (bug A): unsubscribing lands back on the FREE default tier,
        // not BASIC — Basic is a paid plan and was never the base tier.
        subscriptionTier: 'FREE',
      },
    })

    // Phase 5d: If this is a downgrade (not just unsubscribing from FREE), handle excess resources
    if (previousTier !== 'FREE') {
      const downgradeSummary = await handleDowngrade(agency.id, 'FREE')

      // Audit log for downgrade
      void db.auditLog.create({
        data: {
          userId,
          action: 'SUBSCRIPTION_DOWNGRADE',
          entityType: 'AGENCY',
          entityId: agency.id,
          details: JSON.stringify({
            from: previousTier,
            to: 'FREE',
            countersDeactivated: downgradeSummary.countersDeactivated,
            gracePeriodEndsAt: downgradeSummary.gracePeriodEndsAt?.toISOString(),
          }),
        },
      }).catch(() => {})
    }

    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/working-hours ─────────────────────────────────────────────────────

app.patch('/working-hours', async (c) => {
  try {
    const body = await c.req.json()
    const validation = validateBody(updateWorkingHoursSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId, workingHoursStart, workingHoursEnd, workingDays } = validation.data

    // Phase 2c: Explicit ownership check
    await ensureAgencyIdOwnership(c, agencyId)
    await requireAgencyAccess(c, agencyId)

    // Task 37-c: working-hours edits need canManageProfile for non-owners
    // (owner/SUPER_ADMIN pass).
    await requireAgencyAuthority(c, agencyId, 'canManageProfile')

    const agency = await db.agency.update({
      where: { id: agencyId },
      data: {
        ...(workingHoursStart !== undefined && { workingHoursStart }),
        ...(workingHoursEnd !== undefined && { workingHoursEnd }),
        ...(workingDays !== undefined && { workingDays }),
      },
      select: {
        id: true,
        workingHoursStart: true,
        workingHoursEnd: true,
        workingDays: true,
      },
    })

    // Emit realtime event (fire-and-forget)
    emitAgencyEvent('agency:updated', agencyId, {
      action: 'working-hours-updated',
      workingHoursStart,
      workingHoursEnd,
      workingDays,
    })

    return c.json(agency)
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Phase 5d: handleDowngrade ────────────────────────────────────────────────
//
// When an agency's subscription is downgraded (e.g. PREMIUM → BASIC), some
// features may exceed the new plan's limits. This function:
//   1. Looks up the target plan's limits (maxServices, maxStaff, etc.)
//   2. Marks excess counters as inactive (does NOT delete them)
//   3. Does NOT immediately revoke existing reservations — they complete naturally
//   4. Sets gracePeriodEndsAt on the agency so the downgrade takes full effect later
//
// Callers should pass the new plan name (e.g. 'BASIC') and the agency record.
// Returns a summary of actions taken for audit/logging purposes.

interface DowngradeSummary {
  countersDeactivated: number;
  gracePeriodEndsAt: Date | null;
}

export async function handleDowngrade(
  agencyId: string,
  newTier: string,
): Promise<DowngradeSummary> {
  // 1. Look up the target plan's limits
  const targetPlan = await db.subscriptionPlan.findFirst({
    where: { name: newTier, isActive: true },
  });

  // Default limits if no plan record exists
  const maxStaff = targetPlan?.maxStaff ?? 3;

  let countersDeactivated = 0;

  // 2. Check if active counters exceed the new plan's limit
  //    We look across all branches of this agency. Since SubscriptionPlan doesn't
  //    have an explicit maxCounters field, we use maxStaff as a proxy (one counter
  //    per staff member is a reasonable default). If a dedicated maxCounters is
  //    added to SubscriptionPlan in the future, swap this out.
  const maxCounters = (targetPlan as Record<string, unknown>)?.maxCountersPerBranch as number | undefined ?? maxStaff;

  // Count currently active counters for this agency
  const activeCounters = await db.counter.findMany({
    where: {
      branch: { agencyId },
      isActive: true,
    },
    orderBy: { createdAt: 'desc' }, // deactivate newest first, keep oldest
  });

  if (maxCounters >= 0 && activeCounters.length > maxCounters) {
    const excess = activeCounters.length - maxCounters;
    const countersToDeactivate = activeCounters.slice(0, excess); // newest first
    const idsToDeactivate = countersToDeactivate.map((c) => c.id);

    await db.counter.updateMany({
      where: { id: { in: idsToDeactivate } },
      data: { isActive: false },
    });

    countersDeactivated = idsToDeactivate.length;
  }

  // 3. Do NOT revoke existing reservations — they complete naturally.
  //    No action needed here; grace period communicates intent.

  // 4. Set gracePeriodEndsAt (7 days from now by default)
  const gracePeriodDays = 7;
  const gracePeriodEndsAt = new Date();
  gracePeriodEndsAt.setDate(gracePeriodEndsAt.getDate() + gracePeriodDays);

  await db.agency.update({
    where: { id: agencyId },
    data: { gracePeriodEndsAt },
  });

  return { countersDeactivated, gracePeriodEndsAt };
}

// ─── agency/hardware ────────────────────────────────────────────────────────
//
// Catalog endpoint for the agency-side hardware ordering UI. Returns the
// active products (admin can disable individual SKUs), commitment tiers
// (12/24/36/48/60 months with admin-set extra %), and the global hardware
// settings (the master on/off toggle + upfront discount %).
//
// If the admin has disabled hardware globally (`hardwareEnabled === false`),
// returns empty arrays + `{ hardwareEnabled: false }` so the UI can hide
// the entire ordering section.

app.get('/hardware', async (c) => {
  try {
    await requireAuth(c)

    const settings = await db.hardwareSettings.findUnique({
      where: { id: 'singleton' },
    })

    if (!settings || !settings.hardwareEnabled) {
      return c.json({
        products: [],
        commitmentTiers: [],
        settings: { hardwareEnabled: false },
      })
    }

    const [products, commitmentTiers] = await Promise.all([
      db.hardwareProduct.findMany({
        where: { isActive: true },
        orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }],
      }),
      db.hardwareCommitmentTier.findMany({
        where: { isActive: true },
        orderBy: { sortOrder: 'asc' },
      }),
    ])

    return c.json({ products, commitmentTiers, settings })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/hardware/orders ─────────────────────────────────────────────────

app.get('/hardware/orders', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) {
      return c.json({ orders: [] })
    }

    const orders = await db.hardwareOrder.findMany({
      where: { agencyId },
      include: {
        items: { include: { product: true } },
      },
      orderBy: { createdAt: 'desc' },
    })

    return c.json({ orders })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/hardware/orders (POST) ──────────────────────────────────────────
//
// Create a hardware order. Snapshots each product's current `basePrice` as
// the line-item `unitPrice` (so historical orders aren't affected by future
// admin price edits), then computes:
//   - totalBasePrice = Σ(unitPrice × quantity)
//   - If UPFRONT:  upfrontTotal = totalBasePrice × (1 - upfrontDiscount/100),
//                  monthlyExtra = 0
//   - If MONTHLY:  look up the commitment tier's `extraPercentage`, then
//                  monthlyExtra = round(totalBasePrice × (1 + extraPercentage/100) / commitmentMonths),
//                  upfrontTotal = 0

app.post('/hardware/orders', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) {
      return c.json({ success: false, error: 'No agency found for this user' }, 404)
    }

    const body = await c.req.json()
    const validation = validateBody(createHardwareOrderSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { items, paymentModel, commitmentMonths } = validation.data

    // 1. Make sure hardware is enabled globally
    const settings = await db.hardwareSettings.findUnique({ where: { id: 'singleton' } })
    if (!settings || !settings.hardwareEnabled) {
      return c.json({ success: false, error: 'Hardware ordering is currently disabled' }, 403)
    }

    // 2. Snapshot current product prices (only active products can be ordered)
    const productIds = items.map((i) => i.productId)
    const products = await db.hardwareProduct.findMany({
      where: { id: { in: productIds }, isActive: true },
    })

    const productMap = new Map(products.map((p) => [p.id, p]))
    for (const item of items) {
      if (!productMap.has(item.productId)) {
        return c.json({ success: false, error: `Product ${item.productId} is not available` }, 400)
      }
    }

    // 3. Compute totals
    const orderItems = items.map((i) => {
      const product = productMap.get(i.productId)!
      return {
        productId: i.productId,
        quantity: i.quantity,
        unitPrice: product.basePrice,
      }
    })

    const totalBasePrice = orderItems.reduce((sum, i) => sum + i.unitPrice * i.quantity, 0)

    let upfrontTotal = 0
    let monthlyExtra = 0
    let extraPercentage = 0
    let commitmentMonthsDb: number | null = null

    if (paymentModel === 'UPFRONT') {
      const discount = settings.upfrontDiscount || 0
      upfrontTotal = Math.round(totalBasePrice * (1 - discount / 100))
      monthlyExtra = 0
    } else {
      // MONTHLY — look up the commitment tier
      const tier = await db.hardwareCommitmentTier.findFirst({
        where: { months: commitmentMonths!, isActive: true },
      })
      if (!tier) {
        return c.json({ success: false, error: `Invalid commitment tier: ${commitmentMonths} months` }, 400)
      }
      extraPercentage = tier.extraPercentage
      commitmentMonthsDb = tier.months
      monthlyExtra = Math.round((totalBasePrice * (1 + extraPercentage / 100)) / tier.months)
      upfrontTotal = 0
    }

    // 4. Create the order + items in a single transaction
    const order = await db.$transaction(async (tx) => {
      const created = await tx.hardwareOrder.create({
        data: {
          agencyId,
          paymentModel,
          commitmentMonths: commitmentMonthsDb,
          totalBasePrice,
          extraPercentage,
          monthlyExtra,
          upfrontTotal,
          status: 'PENDING',
          items: {
            create: orderItems,
          },
        },
        include: {
          items: { include: { product: true } },
        },
      })

      await tx.auditLog.create({
        data: {
          userId: user.id,
          action: 'HARDWARE_ORDER_CREATE',
          entityType: 'HARDWARE_ORDER',
          entityId: created.id,
          details: JSON.stringify({
            agencyId,
            paymentModel,
            commitmentMonths: commitmentMonthsDb,
            totalBasePrice,
            upfrontTotal,
            monthlyExtra,
            itemCount: orderItems.length,
          }),
        },
      })

      return created
    })

    return c.json({ success: true, order })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/enterprise-request (POST) ───────────────────────────────────────
//
// Agency submits an enterprise contract request — admin reviews it and can
// create a custom SubscriptionPlan from the request via the
// /admin/enterprise-requests/:id/create-plan endpoint.

app.post('/enterprise-request', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) {
      return c.json({ success: false, error: 'No agency found for this user' }, 404)
    }

    const body = await c.req.json()
    const validation = validateBody(createEnterpriseRequestSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const {
      message,
      contactEmail,
      contactPhone,
      branchesNeeded,
      countersNeeded,
      hardwareNeeded,
      requestedFeatures,
    } = validation.data

    const agency = await db.agency.findUnique({
      where: { id: agencyId },
      select: { id: true, name: true },
    })
    if (!agency) {
      return c.json({ success: false, error: 'Agency not found' }, 404)
    }

    const request = await db.enterpriseContractRequest.create({
      data: {
        agencyId,
        agencyName: agency.name,
        contactEmail,
        contactPhone: contactPhone ?? null,
        message,
        requestedFeatures: JSON.stringify(requestedFeatures ?? []),
        branchesNeeded: branchesNeeded ?? 1,
        countersNeeded: countersNeeded ?? 1,
        hardwareNeeded: hardwareNeeded ?? true,
        status: 'PENDING',
      },
    })

    void db.auditLog.create({
      data: {
        userId: user.id,
        action: 'ENTERPRISE_REQUEST_CREATE',
        entityType: 'ENTERPRISE_REQUEST',
        entityId: request.id,
        details: JSON.stringify({
          agencyId,
          agencyName: agency.name,
          contactEmail,
          branchesNeeded: branchesNeeded ?? 1,
          countersNeeded: countersNeeded ?? 1,
          hardwareNeeded: hardwareNeeded ?? true,
        }),
      },
    }).catch(() => {})

    return c.json({ success: true, request })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/enterprise-request (GET) ────────────────────────────────────────

app.get('/enterprise-request', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) {
      return c.json({ requests: [] })
    }

    const requests = await db.enterpriseContractRequest.findMany({
      where: { agencyId },
      orderBy: { createdAt: 'desc' },
    })

    return c.json({ requests })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/subscription/cancel ─────────────────────────────────────────────
//
// Cancel the agency's paid subscription. 0.6.170 — the account AUTO-RETURNS
// to the FREE default plan (the user directive: cancellation must land the
// agency back on FREE, not on a plan-picker dead end):
//   · subscriptionTier/subscriptionPlanId → the catalog FREE row
//   · status → ACTIVE with no expiry (FREE never lapses; the plan's benefit
//     limits — 1 branch, 1 counter, 100 monthly tickets — stay the ceiling)
//   · excess resources beyond the FREE limits get the same handleDowngrade
//     cleanup as /subscription/unsubscribe (newest counters deactivated,
//     7-day grace window)
// Unlike /subscription/unsubscribe this endpoint is the UI cancel button's
// wire contract — response shape unchanged ({ success: true }).

app.post('/subscription/cancel', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) {
      return c.json({ success: false, error: 'No agency found for this user' }, 404)
    }

    // Task 37-c: subscription management (cancel) requires the
    // canManageSubscription grant for non-owners. Desktop cancel proxy
    // passthrough contract unchanged.
    await requireAgencyAuthority(c, agencyId, 'canManageSubscription')

    const agency = await db.agency.findUnique({
      where: { id: agencyId },
      select: { id: true, subscriptionTier: true, subscriptionStatus: true },
    })
    if (!agency) {
      return c.json({ success: false, error: 'Agency not found' }, 404)
    }

    // Resolve the catalog FREE row (best-effort — a broken catalog must not
    // fail the cancellation itself; the tier string is still set below).
    const freePlan = await db.subscriptionPlan.findFirst({
      where: { name: 'FREE', isActive: true },
      select: { id: true },
    })

    await db.agency.update({
      where: { id: agencyId },
      data: {
        // 0.6.170 — land back on the FREE default plan, ACTIVE with no
        // expiry: the free tier is permanently usable within its limits.
        subscriptionStatus: 'ACTIVE',
        subscriptionTier: 'FREE',
        subscriptionPlanId: freePlan?.id ?? null,
        subscriptionStartsAt: new Date(),
        subscriptionExpiresAt: null,
      },
    })

    // Same excess-resource cleanup as unsubscribe: when the previous tier was
    // a paid plan, deactivate counters beyond the FREE limits (newest first)
    // and open the 7-day grace window.
    if (agency.subscriptionTier !== 'FREE') {
      try {
        await handleDowngrade(agencyId, 'FREE')
      } catch (downgradeError) {
        // Cleanup must never fail the cancellation — the agency row above is
        // already on FREE and plan-limit checks guard every endpoint anyway.
        console.error('[agency] subscription/cancel: downgrade cleanup failed (cancel still succeeded):', downgradeError)
      }
    }

    // Audit logging is best-effort (Task 33-D): the agency row above is the
    // source of truth and the cancel already succeeded — an audit-write
    // failure (DB hiccup, etc.) must never bubble up as a 500 and make the
    // client think the cancellation failed.
    try {
      void db.auditLog.create({
        data: {
          userId: user.id,
          action: 'SUBSCRIPTION_CANCEL',
          entityType: 'AGENCY',
          entityId: agencyId,
          details: JSON.stringify({
            agencyId,
            previousTier: agency.subscriptionTier,
            previousStatus: agency.subscriptionStatus,
            landedOn: 'FREE',
          }),
        },
      }).catch(() => {})
    } catch (auditError) {
      console.error('[agency] subscription/cancel: audit log write failed (cancel still succeeded):', auditError)
    }

    // Idempotent by design: cancelling an already-FREE agency just rewrites
    // the same values and returns success. PENDING payment transactions are
    // intentionally left untouched (admins still review the last receipt).
    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/subscription/activate-free ──────────────────────────────────────
//
// 0.6.170 — ONE-CLICK FREE ACTIVATION. Selecting the FREE plan in the
// subscriptions UI must never route through a payment flow (the old wizard
// asked for a 0 DZD gateway checkout / receipt upload). This endpoint
// instantly activates the catalog FREE plan: status ACTIVE, no expiry, plan
// linked — the benefit limits (maxBranches, maxCountersPerBranch,
// monthlyTicketsCap…) are the only ceiling. Free = free.

app.post('/subscription/activate-free', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) {
      return c.json({ success: false, error: 'No agency found for this user' }, 404)
    }

    // Same authority contract as cancel/unsubscribe (canManageSubscription).
    await requireAgencyAuthority(c, agencyId, 'canManageSubscription')

    const agency = await db.agency.findUnique({
      where: { id: agencyId },
      select: { id: true, subscriptionTier: true, subscriptionStatus: true },
    })
    if (!agency) {
      return c.json({ success: false, error: 'Agency not found' }, 404)
    }

    const freePlan = await db.subscriptionPlan.findFirst({
      where: { name: 'FREE', isActive: true },
      select: { id: true, name: true, price: true },
    })
    if (!freePlan) {
      return c.json({ success: false, error: 'The free plan is not available right now' }, 503)
    }
    // Guard: this endpoint only ever activates a genuinely $0 plan — if an
    // admin repriced FREE, it is no longer "free" and must go through the
    // normal payment flows.
    if (freePlan.price !== 0) {
      return c.json({ success: false, error: 'The free plan is not free — use the payment flow' }, 409)
    }

    await db.agency.update({
      where: { id: agencyId },
      data: {
        subscriptionStatus: 'ACTIVE',
        subscriptionTier: 'FREE',
        subscriptionPlanId: freePlan.id,
        subscriptionStartsAt: new Date(),
        subscriptionExpiresAt: null,
      },
    })

    // Landing on FREE from a paid plan: same excess-resource cleanup as
    // cancel/unsubscribe (counters beyond the FREE limits deactivated, 7-day
    // grace window).
    if (agency.subscriptionTier !== 'FREE') {
      try {
        await handleDowngrade(agencyId, 'FREE')
      } catch (downgradeError) {
        console.error('[agency] subscription/activate-free: downgrade cleanup failed (activation still succeeded):', downgradeError)
      }
    }

    try {
      void db.auditLog.create({
        data: {
          userId: user.id,
          action: 'SUBSCRIPTION_ACTIVATE_FREE',
          entityType: 'AGENCY',
          entityId: agencyId,
          details: JSON.stringify({
            agencyId,
            previousTier: agency.subscriptionTier,
            previousStatus: agency.subscriptionStatus,
          }),
        },
      }).catch(() => {})
    } catch (auditError) {
      console.error('[agency] subscription/activate-free: audit log write failed (activation still succeeded):', auditError)
    }

    return c.json({ success: true, plan: 'FREE' })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// HARDWARE ORDERING ENDPOINTS
// ═══════════════════════════════════════════════════════════════════════════════

// GET /agency/hardware — list active products + tiers + settings
app.get('/hardware', async (c) => {
  try {
    const user = await requireAuth(c)
    const settings = await db.hardwareSettings.findUnique({ where: { id: 'singleton' } })
    if (!settings?.hardwareEnabled) {
      return c.json({ products: [], commitmentTiers: [], settings: { hardwareEnabled: false, upfrontDiscount: 0 } })
    }
    const [products, commitmentTiers] = await Promise.all([
      db.hardwareProduct.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } }),
      db.hardwareCommitmentTier.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } }),
    ])
    return c.json({ products, commitmentTiers, settings })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /agency/hardware/orders — list agency's hardware orders
app.get('/hardware/orders', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) return c.json({ orders: [] })
    const orders = await db.hardwareOrder.findMany({
      where: { agencyId },
      include: { items: { include: { product: true } } },
      orderBy: { createdAt: 'desc' },
    })
    return c.json({ orders })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /agency/hardware/orders — create a hardware order
app.post('/hardware/orders', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) return c.json({ error: 'No agency found' }, 404)

    const body = await c.req.json()
    const { items, paymentModel, commitmentMonths } = body

    if (!items || !Array.isArray(items) || items.length === 0) {
      return c.json({ error: 'At least one item is required' }, 400)
    }
    if (paymentModel !== 'UPFRONT' && paymentModel !== 'MONTHLY') {
      return c.json({ error: 'Invalid payment model' }, 400)
    }
    if (paymentModel === 'MONTHLY' && ![12, 24, 36, 48, 60].includes(commitmentMonths)) {
      return c.json({ error: 'Invalid commitment period' }, 400)
    }

    const settings = await db.hardwareSettings.findUnique({ where: { id: 'singleton' } })
    if (!settings?.hardwareEnabled) {
      return c.json({ error: 'Hardware ordering is currently disabled' }, 403)
    }

    // Look up products and calculate prices
    let totalBasePrice = 0
    const orderItems = []
    for (const item of items) {
      const product = await db.hardwareProduct.findUnique({ where: { id: item.productId } })
      if (!product || !product.isActive) {
        return c.json({ error: `Product not found or inactive: ${item.productId}` }, 400)
      }
      const qty = Math.max(1, parseInt(item.quantity, 10) || 1)
      totalBasePrice += product.basePrice * qty
      orderItems.push({ productId: product.id, quantity: qty, unitPrice: product.basePrice })
    }

    let upfrontTotal = 0
    let monthlyExtra = 0
    let extraPercentage = 0

    if (paymentModel === 'UPFRONT') {
      const discount = settings.upfrontDiscount || 0
      upfrontTotal = Math.round(totalBasePrice * (1 - discount / 100))
    } else {
      const tier = await db.hardwareCommitmentTier.findUnique({ where: { months: commitmentMonths } })
      if (!tier || !tier.isActive) {
        return c.json({ error: 'Invalid commitment tier' }, 400)
      }
      extraPercentage = tier.extraPercentage
      monthlyExtra = Math.round((totalBasePrice * (1 + extraPercentage / 100)) / commitmentMonths)
    }

    const order = await db.hardwareOrder.create({
      data: {
        agencyId,
        paymentModel,
        commitmentMonths: paymentModel === 'MONTHLY' ? commitmentMonths : null,
        totalBasePrice,
        extraPercentage,
        monthlyExtra,
        upfrontTotal,
        status: 'PENDING',
        items: { create: orderItems },
      },
      include: { items: { include: { product: true } } },
    })

    void db.auditLog.create({
      data: {
        userId: user.id,
        action: 'HARDWARE_ORDER_CREATE',
        entityType: 'HARDWARE_ORDER',
        entityId: order.id,
        details: JSON.stringify({ paymentModel, totalBasePrice, monthlyExtra, upfrontTotal }),
      },
    }).catch(() => {})

    return c.json({ success: true, order })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// ENTERPRISE CONTRACT REQUEST ENDPOINTS
// ═══════════════════════════════════════════════════════════════════════════════

// GET /agency/enterprise-request — agency views their requests
app.get('/enterprise-request', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) return c.json({ requests: [] })
    const requests = await db.enterpriseContractRequest.findMany({
      where: { agencyId },
      orderBy: { createdAt: 'desc' },
    })
    return c.json({ requests })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /agency/enterprise-request — agency creates a request
app.post('/enterprise-request', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) return c.json({ error: 'No agency found' }, 404)

    const agency = await db.agency.findUnique({ where: { id: agencyId }, select: { name: true } })
    if (!agency) return c.json({ error: 'Agency not found' }, 404)

    const body = await c.req.json()
    const { message, contactEmail, contactPhone, branchesNeeded, countersNeeded, hardwareNeeded, requestedFeatures } = body

    if (!message?.trim() || !contactEmail?.trim()) {
      return c.json({ error: 'Message and contact email are required' }, 400)
    }

    const request = await db.enterpriseContractRequest.create({
      data: {
        agencyId,
        agencyName: agency.name,
        contactEmail,
        contactPhone: contactPhone || null,
        message,
        requestedFeatures: JSON.stringify(requestedFeatures || []),
        branchesNeeded: branchesNeeded || 1,
        countersNeeded: countersNeeded || 1,
        hardwareNeeded: hardwareNeeded !== false,
        status: 'PENDING',
      },
    })

    void db.auditLog.create({
      data: {
        userId: user.id,
        action: 'ENTERPRISE_REQUEST_CREATE',
        entityType: 'ENTERPRISE_REQUEST',
        entityId: request.id,
        details: JSON.stringify({ agencyName: agency.name }),
      },
    }).catch(() => {})

    return c.json({ success: true, request })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// SUBSCRIPTION CANCEL ENDPOINT — REMOVED (Task 33-D)
// ═══════════════════════════════════════════════════════════════════════════════
// A second, legacy `app.post('/subscription/cancel', …)` used to live here. It
// was DEAD CODE: Hono matches routes in registration order, so the richer
// handler above (which snapshots the previous tier/status into the audit log)
// always won and this one never executed. Deleted to avoid drift between the
// two copies.

// ─── 0.6.105 — LIVE COUNTER-OPERATIONS LOG (AGENCY OWNER ONLY) ──────────────
// GET /agency/counter-log?agencyId=&branchId=&limit=
//
// The owner's "Branches & Counters → Live Log" tab. Reads the UNIFIED queue
// event stream (logs/_queue/<date>.ndjson — the same store the Logs Manager
// "Queue" tab reads) scoped to THIS agency (+ optional branch) and returns
// the newest counter-operation entries: counter claim/release/control
// request/approve/reject/assign/CRUD, claim contention, and the ticket-serving
// lifecycle those counters drove (claimed/recalled/completed/no-show/
// cancelled/postponed).
//
// ACCESS: deliberately STRICT — the agency OWNER (Agency.ownerId match) or a
// SUPER_ADMIN. Staff accounts get 403 (counter ops are management telemetry;
// staff already see their own counter state in the dashboards).
//
// Transport note: server-side events are written directly at every mutation
// point; desktop-LAN events arrive through the local /api/logs ingest →
// cloud forward, so this log stays complete across offline periods.
app.get('/counter-log', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = c.req.query('agencyId') || user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) {
      return c.json({ success: false, error: 'agencyId is required' }, 400)
    }
    if (user.role !== 'SUPER_ADMIN') {
      const owned = await db.agency.findFirst({ where: { id: agencyId, ownerId: user.id }, select: { id: true } })
      if (!owned) {
        return c.json({ success: false, error: 'FORBIDDEN_OWNER_ONLY' }, 403)
      }
    }
    const branchId = (c.req.query('branchId') || '').trim() || undefined
    const limit = Math.max(1, Math.min(Number(c.req.query('limit')) || 150, 500))
    const read = readQueueEntries({ agencyId, branchId, limit })
    return c.json({
      success: true,
      entries: read.entries,
      scanned: read.scanned,
      truncated: read.truncated,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── agency/my-authority (Task 37-c) ─────────────────────────────────────────
//
// Self-inspection endpoint for the 2-tier staff authority model. The UI calls
// this after login to decide which sections to render (staff tabs, branch
// buttons, subscription section, counter occupation prompts).
//
// Response: { success, isOwner, role, staffId, branchId, permissions } where
// role is 'OWNER' | 'MANAGER' | 'STAFF' | null, staffId is the caller's ACTIVE
// AgencyStaff row id (null for owners), branchId is the staff's assigned
// branch (0.6.105 — owners report null), and permissions is the FULL
// Record<StaffPermission, boolean> map. SUPER_ADMIN reports isOwner=true /
// role 'OWNER' / all permissions true. A caller with no agency reports the
// consistent all-empty shape (isOwner false, role null, all permissions false).

app.get('/my-authority', async (c) => {
  try {
    const user = await requireAuth(c)

    if (user.role === 'SUPER_ADMIN') {
      const allTrue = {} as Record<StaffPermission, boolean>
      for (const key of STAFF_PERMISSION_KEYS) allTrue[key] = true
      return c.json({ success: true, isOwner: true, role: 'OWNER', staffId: null, branchId: null, permissions: allTrue })
    }

    const agencyId = user.agencyId || await resolveUserAgencyId(user)
    if (!agencyId) {
      const allFalse = {} as Record<StaffPermission, boolean>
      for (const key of STAFF_PERMISSION_KEYS) allFalse[key] = false
      return c.json({ success: true, isOwner: false, role: null, staffId: null, branchId: null, permissions: allFalse })
    }

    const authority = await getAgencyAuthority(user.id, agencyId)
    return c.json({ success: true, ...authority })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

export const agencyRoutes = app
