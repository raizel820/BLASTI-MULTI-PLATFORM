import { Hono } from 'hono'
import { db, dbRaw, Prisma } from '@blasti/db'
import { requireAuth, requireAdmin, authErrorResponse, invalidateAuthUserCache } from '../lib/auth'
import { validateBody, adminCreateAgencySchema, adminUserActionSchema, faqSchema, paymentSettingsSchema, createSubscriptionPlanSchema, updateSubscriptionPlanSchema, createHardwareProductSchema, updateHardwareProductSchema, updateHardwareSettingsSchema, updateHardwareCommitmentTierSchema, updateEnterpriseRequestStatusSchema, createEnterprisePlanFromRequestSchema, changeUsernameSchema, adminChangePasswordSchema } from '../lib/validations'
import { hashPassword, verifyPassword } from '../lib/password'
import { checkRateLimit, RateLimitError, ADMIN_ACCOUNT_CHANGE_RATE_LIMIT } from '../lib/rate-limit'
import { getTodayStart, getTodayEnd } from '../lib/date-utils'
import { computeAnalyticsDashboard, DASHBOARD_PERIODS, round1, type AnalyticsDashboardPayload, type DashboardPeriod } from '../lib/analytics-dashboard'
import {
  aggregateReservations,
  groupReservationStats,
  resolvePeriodFromQuery,
  resolvedWindowPayload,
  rateOf,
  hoursSpan,
} from '../lib/analytics-engine'
import { getMapsSettingsAdmin, validateMapsSettingsPayload, applyMapsSettingsWrites, validateGoogleMaps, validateOpenFreeMap, validateGeocoding, type MapsValidationResult } from '../lib/map-settings'
import { getSettingRaw } from '../lib/config-manager'
import { SETTLED_TRANSACTION_STATUSES } from '../lib/enums'
// Agencies Management — dictionary-backed category validation.
import { categorySlugError } from '../lib/categories'
// 0.6.164 — Fraud Guard: retired-code binding (create guard + delete tombstones).
import { isPublicCodeRetired, retireAgencyPublicCodes } from '../lib/fraud-guard'
// Server analyzer (VPS resource samples + engine/manager classification).
import { SERVER_COMPONENTS, getLinkMbpsCap } from '../lib/server-metrics'
// Online (Chargily) payment reconciliation — the admin transactions console can
// verify a gateway checkout against the LIVE Chargily API and settle it through
// the same idempotent fulfillment path used by the webhook + poll fallback.
import { getCheckoutStatus } from '../lib/chargily-service'
import { fulfillCheckoutPaid, fulfillCheckoutFailed, normalizeChargilyStatus, type FulfillmentCheckout } from '../lib/chargily-fulfill'
import {
  ensureInvoiceForTransaction,
  ensureInvoiceForHardwareOrder,
  createAdminSubscriptionInvoice,
  formatInvoiceNumber,
} from '../lib/billing-invoices'
import { appendTxEvent } from '../lib/tx-log'
// Task 2-a FIX 3 — the admin-dashboard SMS tab reads/writes /admin/sms-settings.
import { getSmsSettings, getSmsUsageStats, testSms, validateGatewayConnection } from '../lib/sms-service'
import { PROVIDER_REGISTRY } from '../lib/messaging/provider-registry'
import { z } from 'zod'
import { scryptSync } from 'crypto'
import path from 'path'
import fs from 'fs'
import os from 'os'
// Performance Round — eager invalidation of cached public GETs (FAQ list,
// payment settings) after admin mutations.
import { invalidateResponseCacheTag } from '../lib/response-cache'

const app = new Hono()

// ─── Admin account self-service (0.6.51 — SECURED) ─────────────────────────
// PATCH /admin/account/username + PATCH /admin/account/password — the admin
// can rotate their OWN login identity. Security posture (moved from the
// generic /user/* routes so the capability is admin-scoped):
//   • requireAdmin — SUPER_ADMIN sessions only, AND the admin-API platform
//     gate (an apk/exe client is rejected) is inherited for free.
//   • Dedicated strict rate limit (5 changes / 15 min / user) in its own
//     bucket — never shared with generic self-service endpoints.
//   • The CURRENT password must be re-proved on every change — a stolen
//     session token alone can neither rename the account nor rotate the
//     password.
//   • Every success writes an AuditLog row (username changes record
//     old→new; passwords NEVER appear in the audit trail).
//   • Stronger admin password policy: 8+ chars with letter + digit.

/** Best-effort client IP for the audit trail (same header the rate limiter trusts). */
function auditIp(c: { req: { header: (name: string) => string | undefined } }): string | undefined {
  return (c.req.header('x-forwarded-for') || '').split(',')[0].trim() || undefined
}

app.patch('/account/username', async (c) => {
  try {
    const admin = await requireAdmin(c)

    checkRateLimit(admin.id, ADMIN_ACCOUNT_CHANGE_RATE_LIMIT)

    const body = await c.req.json()
    const validation = validateBody(changeUsernameSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { currentPassword, newUsername } = validation.data
    const nextUsername = newUsername.trim()

    const dbAdmin = await db.user.findUnique({
      where: { id: admin.id },
      select: { id: true, username: true, passwordHash: true },
    })
    if (!dbAdmin) return c.json({ error: 'User not found' }, 404)

    const isCorrect = !!dbAdmin.passwordHash && (await verifyPassword(currentPassword, dbAdmin.passwordHash))
    if (!isCorrect) return c.json({ success: false, error: 'Current password is incorrect' }, 401)

    // No-op rename — succeed without touching the row.
    if (nextUsername === dbAdmin.username) {
      return c.json({ success: true, username: dbAdmin.username, unchanged: true })
    }

    const taken = await db.user.findFirst({
      where: { username: nextUsername, id: { not: admin.id } },
      select: { id: true },
    })
    if (taken) return c.json({ success: false, error: 'Username already taken' }, 409)

    // 0.6.54 — in-flight signups hold usernames too; the rename must not
    // collide with a pending registration that will consume the name soon.
    const pendingHolder = await db.pendingRegistration.findUnique({
      where: { username: nextUsername },
      select: { id: true },
    })
    if (pendingHolder) return c.json({ success: false, error: 'Username already taken' }, 409)

    await db.user.update({ where: { id: admin.id }, data: { username: nextUsername } })

    // Audit trail — old→new name recorded; audit failure never blocks the change.
    await db.auditLog
      .create({
        data: {
          userId: admin.id,
          action: 'ADMIN_USERNAME_CHANGED',
          entityType: 'USER',
          entityId: admin.id,
          details: JSON.stringify({ from: dbAdmin.username, to: nextUsername }),
          ipAddress: auditIp(c),
        },
      })
      .catch(() => {})

    return c.json({ success: true, username: nextUsername })
  } catch (error: unknown) {
    if (error instanceof RateLimitError) {
      return c.json({ success: false, error: error.message, retryAfter: error.retryAfter }, 429)
    }
    // Raced uniqueness (another account claimed the name between the
    // pre-check and the write) — surface as friendly 409, not a raw 500.
    if ((error as { code?: string })?.code === 'P2002') {
      return c.json({ success: false, error: 'Username already taken' }, 409)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

app.patch('/account/password', async (c) => {
  try {
    const admin = await requireAdmin(c)

    checkRateLimit(admin.id, ADMIN_ACCOUNT_CHANGE_RATE_LIMIT)

    const body = await c.req.json()
    const validation = validateBody(adminChangePasswordSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { currentPassword, newPassword } = validation.data

    const dbAdmin = await db.user.findUnique({
      where: { id: admin.id },
      select: { id: true, passwordHash: true },
    })
    if (!dbAdmin) return c.json({ error: 'User not found' }, 404)

    const isCorrect = !!dbAdmin.passwordHash && (await verifyPassword(currentPassword, dbAdmin.passwordHash))
    if (!isCorrect) return c.json({ success: false, error: 'Current password is incorrect' }, 401)

    const newHash = await hashPassword(newPassword)
    await db.user.update({ where: { id: admin.id }, data: { passwordHash: newHash } })

    // Audit trail — NEVER the password itself, not even a hash.
    await db.auditLog
      .create({
        data: {
          userId: admin.id,
          action: 'ADMIN_PASSWORD_CHANGED',
          entityType: 'USER',
          entityId: admin.id,
          details: JSON.stringify({ policy: 'admin-8-plus-letter-digit' }),
          ipAddress: auditIp(c),
        },
      })
      .catch(() => {})

    return c.json({ success: true })
  } catch (error: unknown) {
    if (error instanceof RateLimitError) {
      return c.json({ success: false, error: error.message, retryAfter: error.retryAfter }, 429)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Agencies ────────────────────────────────────────────────────────────────────

// POST /admin/agencies — Create a new agency
app.post('/agencies', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const body = await c.req.json()
    const validation = validateBody(adminCreateAgencySchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { name, nameAr, nameFr, description, address, phone, category, ownerId, customCode } = validation.data

    // Agencies Management — category must exist + be active in the dictionary.
    const categoryError = await categorySlugError(category)
    if (categoryError) {
      return c.json({ success: false, error: categoryError }, 400)
    }

    // SECURITY: ownerId must always be provided — derive from admin session if missing
    const resolvedOwnerId = ownerId || admin.id

    const finalAdminCode = customCode || `AG${Date.now().toString(36).toUpperCase()}`

    // 0.6.164 Fraud Guard — retired public codes can never be re-issued
    // (same binding contract as the self-service creation route).
    const retiredAdminCodeHit = await isPublicCodeRetired(finalAdminCode)
    if (retiredAdminCodeHit.retired) {
      return c.json({
        success: false,
        error: 'This agency code belonged to a previously deleted agency and is permanently retired.',
        code: 'AGENCY_CODE_RETIRED',
      }, 409)
    }

    // 0.6.164 — PARITY with the self-service route: admin-created agencies
    // also get the Task 83 auto-created MAIN branch ("<CODE>-M1", seeded
    // with the agency address) and a QueueSettings row. The admin console
    // twin used to skip both, leaving freshly created agencies without the
    // first branch — the exact "the first auto main branch is not created"
    // report.
    const agency = await db.agency.create({
      data: {
        name,
        nameAr: nameAr || name,
        nameFr: nameFr || name,
        description,
        address,
        phone,
        category,
        ownerId: resolvedOwnerId,
        customCode: finalAdminCode,
        queueSettings: {
          create: {},
        },
        branches: {
          create: {
            name,
            isMain: true,
            subCode: `${finalAdminCode}-M1`,
            ...(address ? { address } : {}),
            ...(phone ? { phone } : {}),
          },
        },
      },
      include: { branches: true },
    })

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'AGENCY_CREATE',
        entityType: 'AGENCY',
        entityId: agency.id,
        details: JSON.stringify({ agencyName: name, category }),
      },
    }).catch(() => {})

    return c.json({ success: true, agency }, 201)
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// GET /admin/agencies — List all agencies
app.get('/agencies', async (c) => {
  try {
    await requireAdmin(c)

    const limit = parseInt(c.req.query('limit') || '20', 10)
    const offset = parseInt(c.req.query('offset') || '0', 10)
    const status = c.req.query('status')

    const where: Record<string, unknown> = {}
    if (status) {
      where.subscriptionStatus = status
    }

    // Task 3: optional free-text search over name / customCode / city.
    // NOTE: Prisma `mode: 'insensitive'` is NOT supported on SQLite (it throws
    // at runtime — the /audit-logs search already breaks on this); SQLite's
    // `contains` maps to LIKE, which is case-insensitive for ASCII anyway.
    const search = c.req.query('search')
    if (search && search.trim()) {
      const q = search.trim()
      where.OR = [
        { name: { contains: q } },
        { customCode: { contains: q } },
        { city: { contains: q } },
      ]
    }

    const [agencies, total] = await Promise.all([
      db.agency.findMany({
        where,
        include: {
          owner: {
            select: {
              id: true,
              fullName: true,
              username: true,
              email: true,
              phoneNumber: true,
            },
          },
          _count: {
            select: {
              reservations: true,
              services: true,
              transactions: true,
            },
          },
          transactions: {
            where: { status: 'PENDING' },
            take: 1,
            orderBy: { createdAt: 'desc' },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      db.agency.count({ where }),
    ])

    const formattedAgencies = agencies.map((agency) => ({
      id: agency.id,
      name: agency.name,
      customCode: agency.customCode,
      category: agency.category,
      city: agency.city,
      phone: agency.phone,
      email: agency.email,
      logoUrl: agency.logoUrl,
      isActive: agency.isActive,
      isQueueOpen: agency.isQueueOpen,
      subscriptionTier: agency.subscriptionTier,
      subscriptionStatus: agency.subscriptionStatus,
      subscriptionStartsAt: agency.subscriptionStartsAt,
      subscriptionExpiresAt: agency.subscriptionExpiresAt,
      isSponsored: agency.isSponsored,
      createdAt: agency.createdAt,
      owner: agency.owner,
      reservationCount: agency._count.reservations,
      serviceCount: agency._count.services,
      transactionCount: agency._count.transactions,
      hasPendingTransaction: agency.transactions.length > 0,
      pendingTransaction: agency.transactions[0] || null,
    }))

    return c.json({
      success: true,
      agencies: formattedAgencies,
      total,
      limit,
      offset,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Agency by ID ───────────────────────────────────────────────────────────

// PATCH /admin/agencies/:id — Suspend, activate, or delete an agency
app.patch('/agencies/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const id = c.req.param('id')
    const body = await c.req.json()

    const agencyActionSchema = z.object({
      action: z.enum(['suspend', 'activate', 'delete']),
    })
    const validation = validateBody(agencyActionSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { action } = validation.data

    const agency = await db.agency.findUnique({ where: { id } })
    if (!agency) return c.json({ error: 'Agency not found' }, 404)

    if (action === 'suspend') {
      await db.agency.update({ where: { id }, data: { isActive: false } })
    } else if (action === 'activate') {
      await db.agency.update({ where: { id }, data: { isActive: true } })
    } else if (action === 'delete') {
      // Cascade delete all related records (complete cascade — includes
      // reviews, favorites, hardware orders, enterprise requests, devices,
      // branches which have required FKs with Restrict/default onDelete).
      // Uses dbRaw (base Prisma client) to bypass the ghost-delete extension
      // whose deleteMany hook crashes inside $transaction in Prisma 6.x.
      await dbRaw.$transaction(async (tx) => {
        await tx.review.deleteMany({ where: { agencyId: id } })
        await tx.favorite.deleteMany({ where: { agencyId: id } })
        await tx.hardwareOrderItem.deleteMany({ where: { order: { agencyId: id } } })
        await tx.hardwareOrder.deleteMany({ where: { agencyId: id } })
        await tx.enterpriseContractRequest.deleteMany({ where: { agencyId: id } })
        await tx.agencyDevice.deleteMany({ where: { agencyId: id } })
        await tx.agencyStaff.deleteMany({ where: { agencyId: id } })
        await tx.queueSettings.deleteMany({ where: { agencyId: id } })
        await tx.reservation.deleteMany({ where: { agencyId: id } })
        await tx.service.deleteMany({ where: { agencyId: id } })
        await tx.announcement.deleteMany({ where: { agencyId: id } })
        await tx.transaction.deleteMany({ where: { agencyId: id } })
        await tx.branch.deleteMany({ where: { agencyId: id } })
        await tx.agency.delete({ where: { id } })
      })
    } else {
      return c.json({ error: 'Invalid action. Use suspend, activate, or delete.' }, 400)
    }

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: `AGENCY_${action.toUpperCase()}`,
        entityType: 'AGENCY',
        entityId: id,
        details: JSON.stringify({ agencyName: agency.name, action }),
      },
    }).catch(() => {})

    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// DELETE /admin/agencies/:id — Delete an agency (cascade)
app.delete('/agencies/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const id = c.req.param('id')
    // 0.6.164 Fraud Guard — Fixed QR & Public Link Binding: capture the
    // agency's public codes BEFORE the cascade wipes them, then tombstone
    // them so they can never be re-issued to a successor account (printed
    // door-poster QR + saved booking links of the original account stay
    // bound to it — account switching cannot hijack the signage).
    const dyingAgency = await db.agency.findUnique({
      where: { id },
      select: { id: true, customCode: true, name: true, ownerId: true, branches: { select: { subCode: true } } },
    })
    // Cascade delete all related records (complete cascade)
    await dbRaw.$transaction(async (tx) => {
      await tx.review.deleteMany({ where: { agencyId: id } })
      await tx.favorite.deleteMany({ where: { agencyId: id } })
      await tx.hardwareOrderItem.deleteMany({ where: { order: { agencyId: id } } })
      await tx.hardwareOrder.deleteMany({ where: { agencyId: id } })
      await tx.enterpriseContractRequest.deleteMany({ where: { agencyId: id } })
      await tx.agencyDevice.deleteMany({ where: { agencyId: id } })
      await tx.agencyStaff.deleteMany({ where: { agencyId: id } })
      await tx.queueSettings.deleteMany({ where: { agencyId: id } })
      await tx.reservation.deleteMany({ where: { agencyId: id } })
      await tx.service.deleteMany({ where: { agencyId: id } })
      await tx.announcement.deleteMany({ where: { agencyId: id } })
      await tx.transaction.deleteMany({ where: { agencyId: id } })
      await tx.branch.deleteMany({ where: { agencyId: id } })
      await tx.agency.delete({ where: { id } })
    })

    if (dyingAgency) {
      await retireAgencyPublicCodes({
        id: dyingAgency.id,
        customCode: dyingAgency.customCode,
        name: dyingAgency.name,
        ownerId: dyingAgency.ownerId,
        branchCodes: dyingAgency.branches.map((b) => b.subCode),
      })
    }

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'AGENCY_DELETE',
        entityType: 'AGENCY',
        entityId: id,
        details: JSON.stringify({ action: 'delete' }),
      },
    }).catch(() => {})

    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// POST /admin/agencies/:id/extend-subscription — (0.6.142 rebuild) Extend an
// agency's subscription by MONTHS (1/3/6/12/24/36 — converted to days via the
// average month length 30.44) or by an explicit custom DAY count (legacy
// path, backward compatible). Body: { days?, months?, amount?, note? } where
// amount = DZD billed (0 = complimentary) and note = free text shown on the
// generated ADMIN_ADJUSTMENT invoice. Extends from the current expiry date
// when still in the future, otherwise starts the clock from now; status →
// ACTIVE. Logs the action to AuditLog.
app.post('/agencies/:id/extend-subscription', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const agencyId = c.req.param('id')
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>))

    const EXTEND_MONTHS = [1, 3, 6, 12, 24, 36]
    const rawMonths = body?.months !== undefined && body?.months !== null ? Number(body.months) : null
    const rawDays = body?.days !== undefined && body?.days !== null ? Number(body.days) : null
    const amount = Math.max(0, Math.round(Number(body?.amount ?? 0) || 0))
    const note = typeof body?.note === 'string' ? body.note.trim() : ''

    if (rawMonths !== null && !EXTEND_MONTHS.includes(rawMonths)) {
      return c.json({ error: 'months must be one of 1, 3, 6, 12, 24, 36' }, 400)
    }
    // months → days via the average Gregorian month length (365.25/12).
    const durationDays =
      rawMonths !== null
        ? Math.round(rawMonths * 30.44)
        : rawDays !== null && Number.isFinite(rawDays) && rawDays > 0
          ? Math.round(rawDays)
          : null
    if (durationDays === null || durationDays <= 0) {
      return c.json({ error: 'months (1/3/6/12/24/36) or a positive number of days is required' }, 400)
    }

    // FULL legal-identity select — createAdminSubscriptionInvoice snapshots
    // the recipient (same fields the settled-transaction invoice path loads).
    const agency = await db.agency.findUnique({
      where: { id: agencyId },
      select: {
        id: true, name: true, customCode: true, address: true, city: true,
        wilaya: true, phone: true, email: true, ownerId: true,
        subscriptionTier: true, subscriptionStatus: true,
        subscriptionStartsAt: true, subscriptionExpiresAt: true,
        legalNif: true, legalNis: true, legalRib: true, legalRc: true,
        legalServicePhone: true, legalName: true, legalAddress: true,
      },
    })
    if (!agency) return c.json({ error: 'Agency not found' }, 404)

    const now = new Date()
    const previousExpiry = agency.subscriptionExpiresAt
    // Extend from current expiry if still in the future, otherwise start fresh from now
    const baseDate = previousExpiry && previousExpiry > now ? previousExpiry : now

    const newExpiry = new Date(baseDate)
    newExpiry.setDate(newExpiry.getDate() + durationDays)

    await db.agency.update({
      where: { id: agencyId },
      data: {
        subscriptionStatus: 'ACTIVE',
        subscriptionExpiresAt: newExpiry,
        // Stamp the start date if there isn't one already (e.g. legacy agency
        // that was active before the expiry feature shipped)
        ...(agency.subscriptionStartsAt ? {} : { subscriptionStartsAt: now }),
      },
    })

    // ADMIN_ADJUSTMENT invoice — null when amount==0 && !note (complimentary
    // extension, still documented in the AuditLog). The extension itself is
    // already committed — a document failure must never roll it back.
    let invoice: { id: string; displayNumber: string } | null = null
    try {
      const created = await createAdminSubscriptionInvoice(agency, {
        action: 'EXTEND',
        amount,
        note,
        adminId: admin.id,
        adminName: admin.username,
        details: {
          ...(rawMonths !== null ? { months: rawMonths, days: durationDays } : { days: durationDays }),
          previousExpiry: previousExpiry?.toISOString() ?? null,
          newExpiry: newExpiry.toISOString(),
          plan: agency.subscriptionTier,
        },
      })
      if (created) {
        invoice = { id: created.id, displayNumber: formatInvoiceNumber(created.year, created.number) }
      }
    } catch (invoiceErr) {
      console.warn('[admin] extend-subscription: invoice creation failed (extension kept):', invoiceErr)
    }

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'SUBSCRIPTION_EXTEND',
        entityType: 'AGENCY',
        entityId: agencyId,
        details: JSON.stringify({
          ...(rawMonths !== null ? { months: rawMonths } : {}),
          days: durationDays,
          amount,
          note: note || null,
          previousExpiry: previousExpiry?.toISOString() ?? null,
          newExpiry: newExpiry.toISOString(),
        }),
      },
    }).catch(() => {})

    // Compute days remaining from now for convenience
    const daysRemaining = Math.max(
      0,
      Math.ceil((newExpiry.getTime() - now.getTime()) / (1000 * 60 * 60 * 24)),
    )

    return c.json({
      success: true,
      subscriptionExpiresAt: newExpiry.toISOString(),
      daysRemaining,
      invoice,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /admin/agencies/:id/change-subscription-plan — (0.6.142) switch the
// agency to another catalog plan. Body: { planId, months?, amount?, note? }.
// Direction (UPGRADE / DOWNGRADE / SAME) compares (sortOrder, then price)
// against the agency's CURRENT plan (subscriptionPlanId → tier-name
// fallback). New window starts NOW (stacked credits are handled by the
// payment-flow, not by an admin plan switch); expiry = now + months where
// months defaults from the target plan's billingCycle (MONTHLY → 1,
// YEARLY → 12, explicit months param wins) and ONE_TIME plans clear the
// expiry. Logs SUBSCRIPTION_PLAN_CHANGE to AuditLog and (optionally) issues
// an ADMIN_ADJUSTMENT invoice.
app.post('/agencies/:id/change-subscription-plan', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const agencyId = c.req.param('id')
    const body = await c.req.json().catch(() => ({} as Record<string, unknown>))

    const planId = typeof body?.planId === 'string' ? body.planId : ''
    const explicitMonths = body?.months !== undefined && body?.months !== null ? Number(body.months) : null
    const amount = Math.max(0, Math.round(Number(body?.amount ?? 0) || 0))
    const note = typeof body?.note === 'string' ? body.note.trim() : ''

    if (!planId) return c.json({ error: 'planId is required' }, 400)
    if (explicitMonths !== null && ![1, 3, 6, 12, 24, 36].includes(explicitMonths)) {
      return c.json({ error: 'months must be one of 1, 3, 6, 12, 24, 36' }, 400)
    }

    const targetPlan = await db.subscriptionPlan.findUnique({ where: { id: planId } })
    if (!targetPlan) return c.json({ error: 'Subscription plan not found' }, 404)
    if (!targetPlan.isActive) return c.json({ error: 'Subscription plan is inactive' }, 400)
    // Enterprise plans are owned by a single agency (ownerAgencyId) — the
    // same guard as the self-service checkout path.
    if (targetPlan.isEnterprise && targetPlan.ownerAgencyId && targetPlan.ownerAgencyId !== agencyId) {
      return c.json({ error: 'This enterprise plan is not available for this agency' }, 403)
    }

    const agency = await db.agency.findUnique({
      where: { id: agencyId },
      select: {
        id: true, name: true, customCode: true, address: true, city: true,
        wilaya: true, phone: true, email: true, ownerId: true,
        subscriptionTier: true, subscriptionPlanId: true,
        subscriptionStatus: true, subscriptionStartsAt: true,
        subscriptionExpiresAt: true,
        legalNif: true, legalNis: true, legalRib: true, legalRc: true,
        legalServicePhone: true, legalName: true, legalAddress: true,
      },
    })
    if (!agency) return c.json({ error: 'Agency not found' }, 404)

    // CURRENT plan — linked row first, tier-name fallback (legacy agencies
    // migrated before subscriptionPlanId existed).
    const currentPlan = agency.subscriptionPlanId
      ? await db.subscriptionPlan.findUnique({ where: { id: agency.subscriptionPlanId } })
      : null
    const currentResolved =
      currentPlan ??
      (agency.subscriptionTier
        ? await db.subscriptionPlan.findFirst({ where: { name: agency.subscriptionTier } })
        : null)

    // Direction: compare (sortOrder, then price). No resolvable baseline →
    // assigning any catalog plan to a plan-less agency is an UPGRADE.
    const direction: 'UPGRADE' | 'DOWNGRADE' | 'SAME' = (() => {
      if (!currentResolved) return 'UPGRADE'
      if (currentResolved.id === targetPlan.id) return 'SAME'
      if ((targetPlan.sortOrder ?? 0) !== (currentResolved.sortOrder ?? 0)) {
        return targetPlan.sortOrder > currentResolved.sortOrder ? 'UPGRADE' : 'DOWNGRADE'
      }
      if ((targetPlan.price ?? 0) !== (currentResolved.price ?? 0)) {
        return targetPlan.price > currentResolved.price ? 'UPGRADE' : 'DOWNGRADE'
      }
      return 'SAME'
    })()

    const months = explicitMonths ?? (targetPlan.billingCycle === 'YEARLY' ? 12 : 1)
    const now = new Date()
    // ONE_TIME purchases never expire; calendar months match the paid-flow
    // stacking in chargily-fulfill.computeSubscriptionExpiry.
    const newExpiry = (() => {
      if (targetPlan.billingCycle === 'ONE_TIME') return null
      const d = new Date(now)
      d.setMonth(d.getMonth() + months)
      return d
    })()

    await db.agency.update({
      where: { id: agencyId },
      data: {
        subscriptionPlanId: targetPlan.id,
        subscriptionTier: targetPlan.name,
        subscriptionStatus: 'ACTIVE',
        subscriptionStartsAt: now,
        subscriptionExpiresAt: newExpiry,
      },
    })

    let invoice: { id: string; displayNumber: string } | null = null
    try {
      const created = await createAdminSubscriptionInvoice(agency, {
        action: 'PLAN_CHANGE',
        amount,
        note,
        adminId: admin.id,
        adminName: admin.username,
        details: {
          direction,
          planFrom: currentResolved
            ? { name: currentResolved.name, displayName: currentResolved.displayName, price: currentResolved.price }
            : null,
          planTo: {
            name: targetPlan.name,
            displayName: targetPlan.displayName,
            price: targetPlan.price,
            billingCycle: targetPlan.billingCycle,
          },
          months,
        },
      })
      if (created) {
        invoice = { id: created.id, displayNumber: formatInvoiceNumber(created.year, created.number) }
      }
    } catch (invoiceErr) {
      console.warn('[admin] change-subscription-plan: invoice creation failed (switch kept):', invoiceErr)
    }

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'SUBSCRIPTION_PLAN_CHANGE',
        entityType: 'AGENCY',
        entityId: agencyId,
        details: JSON.stringify({
          direction,
          planFrom: currentResolved?.name ?? null,
          planTo: targetPlan.name,
          months,
          amount,
          note: note || null,
          newExpiry: newExpiry?.toISOString() ?? null,
        }),
      },
    }).catch(() => {})

    return c.json({
      success: true,
      direction,
      subscriptionExpiresAt: newExpiry ? newExpiry.toISOString() : null,
      invoice,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Analytics ───────────────────────────────────────────────────────────────

// GET /admin/analytics
app.get('/analytics', async (c) => {
  try {
    await requireAdmin(c)

    const now = new Date()
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000)

    // Total reservations (all-time)
    const totalReservations = await db.reservation.count()

    // Registrations trend: daily count for last 30 days
    const registrations = await db.user.findMany({
      where: { createdAt: { gte: thirtyDaysAgo } },
      select: { createdAt: true },
      orderBy: { createdAt: 'asc' },
    })

    const dailyRegistrations: Record<string, number> = {}
    for (let i = 29; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000)
      const key = d.toISOString().split('T')[0]
      dailyRegistrations[key] = 0
    }
    for (const r of registrations) {
      const key = r.createdAt.toISOString().split('T')[0]
      if (key in dailyRegistrations) {
        dailyRegistrations[key]++
      }
    }

    // Top performing agencies: most reservations in last 30 days
    const topAgencies = await db.reservation.groupBy({
      by: ['agencyId'],
      where: { joinedAt: { gte: thirtyDaysAgo } },
      _count: { id: true },
      orderBy: { _count: { id: 'desc' } },
      take: 5,
    })

    const agencyDetails = await Promise.all(
      topAgencies.map(async (a) => {
        const agency = await db.agency.findUnique({
          where: { id: a.agencyId },
          select: { id: true, name: true, nameAr: true, nameFr: true, category: true },
        })
        return {
          agencyId: a.agencyId,
          name: agency?.name || 'Unknown',
          nameAr: agency?.nameAr,
          nameFr: agency?.nameFr,
          category: agency?.category,
          reservationCount: a._count.id,
        }
      })
    )

    // Average wait times per agency
    const completedReservations = await db.reservation.findMany({
      where: {
        joinedAt: { gte: thirtyDaysAgo },
        calledAt: { not: null },
      },
      select: {
        agencyId: true,
        joinedAt: true,
        calledAt: true,
      },
    })

    const agencyWaitTimes: Record<string, number[]> = {}
    for (const r of completedReservations) {
      if (r.calledAt) {
        const waitMinutes = (r.calledAt.getTime() - r.joinedAt.getTime()) / (1000 * 60)
        if (!agencyWaitTimes[r.agencyId]) agencyWaitTimes[r.agencyId] = []
        agencyWaitTimes[r.agencyId].push(waitMinutes)
      }
    }

    const avgWaitPerAgency = await Promise.all(
      Object.entries(agencyWaitTimes).map(async ([agencyId, times]) => {
        const agency = await db.agency.findUnique({
          where: { id: agencyId },
          select: { name: true },
        })
        return {
          agencyId,
          name: agency?.name || 'Unknown',
          avgWaitTime: Math.round(times.reduce((a, b) => a + b, 0) / times.length),
        }
      })
    )

    // Busiest time slots (hour of day distribution)
    const reservationsWithHour = await db.reservation.findMany({
      where: { joinedAt: { gte: thirtyDaysAgo } },
      select: { joinedAt: true },
    })

    const hourlyDistribution: number[] = new Array(24).fill(0)
    for (const r of reservationsWithHour) {
      const hour = r.joinedAt.getHours()
      hourlyDistribution[hour]++
    }

    // Customer growth trend
    const customerGrowth = await db.user.findMany({
      where: {
        role: 'CUSTOMER',
        createdAt: { gte: thirtyDaysAgo },
      },
      select: { createdAt: true },
      orderBy: { createdAt: 'asc' },
    })

    const dailyCustomerGrowth: Record<string, number> = {}
    let cumulative = 0
    // Get total customers before 30 days ago for cumulative count
    const customersBefore = await db.user.count({
      where: {
        role: 'CUSTOMER',
        createdAt: { lt: thirtyDaysAgo },
      },
    })
    cumulative = customersBefore

    for (let i = 29; i >= 0; i--) {
      const d = new Date(now.getTime() - i * 24 * 60 * 60 * 1000)
      const key = d.toISOString().split('T')[0]
      const dayCount = customerGrowth.filter(
        (cu) => cu.createdAt.toISOString().split('T')[0] === key
      ).length
      cumulative += dayCount
      dailyCustomerGrowth[key] = cumulative
    }

    // Busiest day of week
    const dayOfWeekCounts = [0, 0, 0, 0, 0, 0, 0]
    const dayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']
    for (const r of reservationsWithHour) {
      dayOfWeekCounts[r.joinedAt.getDay()]++
    }
    const busiestDayIndex = dayOfWeekCounts.indexOf(Math.max(...dayOfWeekCounts))

    // Peak hour
    const peakHourIndex = hourlyDistribution.indexOf(Math.max(...hourlyDistribution))

    // Overall average wait time
    const allWaitTimes = Object.values(agencyWaitTimes).flat()
    const overallAvgWait = allWaitTimes.length > 0
      ? Math.round(allWaitTimes.reduce((a, b) => a + b, 0) / allWaitTimes.length)
      : 0

    return c.json({
      quickStats: {
        totalReservations,
        avgWaitTime: overallAvgWait,
        busiestDay: dayNames[busiestDayIndex],
        peakHour: `${peakHourIndex}:00`,
      },
      registrationsTrend: Object.entries(dailyRegistrations).map(([date, count]) => ({ date, count })),
      topAgencies: agencyDetails,
      avgWaitPerAgency,
      peakHours: hourlyDistribution.map((count, hour) => ({ hour, count })),
      customerGrowth: Object.entries(dailyCustomerGrowth).map(([date, total]) => ({ date, total })),
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Analytics dashboard (Task 3 — SUPER ADMIN) ──────────────────────────────
//
// GET /admin/analytics/dashboard?period=7d|30d|90d|12m&scope=global|average
//
// Runs the SAME shared engine as GET /api/agency/analytics/dashboard
// (lib/analytics-dashboard.ts) in GLOBAL mode (agencyId = null) — identical
// UTC bucketing and walkIn/online convention (walkIn = isWalkIn true; online =
// !isWalkIn AND userId != null).
//   - scope=global (default): platform-wide values as computed.
//   - scope=average: COUNT metrics divided by the number of ACTIVE agencies
//     (Agency.isActive), rounded to 1 decimal — rates/averages/deltas stay as
//     the global values. ratings counts are divided too (they are count
//     metrics; ratings.count mirrors kpis.ratingCount). topAgencies and the
//     platform block are ALWAYS raw global numbers. If there are 0 active
//     agencies the global values are returned unchanged (zero-division safety).
// The legacy GET /admin/analytics (thin stats, no envelope) is kept untouched
// above for backward compatibility.

/** Divide a count by d, rounded to 1 decimal (callers guarantee d > 0). */
function avgPerAgency(n: number, d: number): number {
  return round1(n / d)
}

/**
 * Task 54-a: extracted (unchanged) body of the legacy dashboard handler so the
 * new GET /analytics/overview section endpoint can serve the identical payload
 * (plus additive platform user counters) without duplicating the logic.
 */
async function buildSuperAdminDashboard(period: DashboardPeriod, scope: 'global' | 'average') {
  const base = await computeAnalyticsDashboard({ agencyId: null, period })
  const rangeStart = new Date(base.range.start)
  const rangeEnd = new Date(base.range.end)

  // ── Platform block (ALWAYS raw global numbers, never averaged) ──────────
  const [
    totalAgencies,
    activeAgencies,
    totalCustomers,
    newCustomersInPeriod,
    totalReservationsAllTime,
    allTimeWalkInCount,
    allTimeOnlineCount,
  ] = await Promise.all([
    db.agency.count(),
    db.agency.count({ where: { isActive: true } }),
    db.user.count({ where: { role: 'CUSTOMER' } }),
    db.user.count({ where: { role: 'CUSTOMER', createdAt: { gte: rangeStart, lte: rangeEnd } } }),
    db.reservation.count(),
    db.reservation.count({ where: { isWalkIn: true } }),
    db.reservation.count({ where: { isWalkIn: false, userId: { not: null } } }),
  ])

  const platform = {
    totalAgencies,
    activeAgencies,
    totalCustomers,
    newCustomersInPeriod,
    totalReservationsAllTime,
    onlineRateAllTime: totalReservationsAllTime > 0 ? round1((allTimeOnlineCount / totalReservationsAllTime) * 100) : 0,
    walkInRateAllTime: totalReservationsAllTime > 0 ? round1((allTimeWalkInCount / totalReservationsAllTime) * 100) : 0,
  }

  // ── Top agencies (raw global values — top 8 by reservations in period) ──
  const topRows = await db.reservation.findMany({
    where: { joinedAt: { gte: rangeStart, lte: rangeEnd } },
    select: {
      agencyId: true,
      status: true,
      isWalkIn: true,
      userId: true,
      joinedAt: true,
      calledAt: true,
      rating: true,
    },
  })

  interface TopAgencyAgg { total: number; completed: number; walkInCount: number; onlineCount: number; waitSumMs: number; waitCount: number; ratingSum: number; ratingCount: number }
  const topAggs = new Map<string, TopAgencyAgg>()
  for (const r of topRows) {
    const a = topAggs.get(r.agencyId) || { total: 0, completed: 0, walkInCount: 0, onlineCount: 0, waitSumMs: 0, waitCount: 0, ratingSum: 0, ratingCount: 0 }
    a.total++
    if (r.status === 'COMPLETED') a.completed++
    if (r.isWalkIn) a.walkInCount++
    else if (r.userId) a.onlineCount++
    if (r.calledAt) {
      a.waitSumMs += r.calledAt.getTime() - r.joinedAt.getTime()
      a.waitCount++
    }
    if (r.rating !== null && r.rating >= 1 && r.rating <= 5) {
      a.ratingSum += r.rating
      a.ratingCount++
    }
    topAggs.set(r.agencyId, a)
  }

  const topEntries = Array.from(topAggs.entries())
    .sort(([idA, a], [idB, b]) => b.total - a.total || idA.localeCompare(idB))
    .slice(0, 8)

  const topAgencyInfos = topEntries.length
    ? await db.agency.findMany({
        where: { id: { in: topEntries.map(([id]) => id) } },
        select: { id: true, name: true, customCode: true, category: true },
      })
    : []
  const topInfoMap = new Map(topAgencyInfos.map((a) => [a.id, a]))

  const topAgencies = topEntries.map(([agencyId, a]) => {
    const info = topInfoMap.get(agencyId)
    return {
      agencyId,
      name: info?.name ?? 'Unknown',
      customCode: info?.customCode ?? null,
      category: info?.category ?? null,
      total: a.total,
      completed: a.completed,
      completionRate: a.total > 0 ? round1((a.completed / a.total) * 100) : 0,
      onlineCount: a.onlineCount,
      walkInCount: a.walkInCount,
      onlineRate: a.total > 0 ? round1((a.onlineCount / a.total) * 100) : 0,
      walkInRate: a.total > 0 ? round1((a.walkInCount / a.total) * 100) : 0,
      avgWaitMinutes: a.waitCount > 0 ? round1(a.waitSumMs / a.waitCount / 60000) : null,
      avgRating: a.ratingCount > 0 ? round1(a.ratingSum / a.ratingCount) : null,
    }
  })

  // ── Assemble the response (average scope divides COUNT metrics only) ────
  let data: AnalyticsDashboardPayload & {
    scope: 'global' | 'average'
    topAgencies: typeof topAgencies
    platform: typeof platform
  }

  if (scope === 'average' && activeAgencies > 0) {
    const d = activeAgencies
    data = {
      ...base,
      scope,
      kpis: {
        ...base.kpis,
        total: avgPerAgency(base.kpis.total, d),
        completed: avgPerAgency(base.kpis.completed, d),
        cancelled: avgPerAgency(base.kpis.cancelled, d),
        noShow: avgPerAgency(base.kpis.noShow, d),
        walkInCount: avgPerAgency(base.kpis.walkInCount, d),
        onlineCount: avgPerAgency(base.kpis.onlineCount, d),
        ratingCount: avgPerAgency(base.kpis.ratingCount, d),
        uniqueCustomers: avgPerAgency(base.kpis.uniqueCustomers, d),
        // rates / averages / deltas stay as the global values
      },
      timeseries: base.timeseries.map((p) => ({
        ...p,
        total: avgPerAgency(p.total, d),
        completed: avgPerAgency(p.completed, d),
        cancelled: avgPerAgency(p.cancelled, d),
        noShow: avgPerAgency(p.noShow, d),
        walkIn: avgPerAgency(p.walkIn, d),
        online: avgPerAgency(p.online, d),
        // avgWaitMinutes (an average) stays global
      })),
      statusDistribution: base.statusDistribution.map((s) => ({ ...s, count: avgPerAgency(s.count, d) })),
      hourlyTraffic: base.hourlyTraffic.map((h) => ({ ...h, count: avgPerAgency(h.count, d) })),
      weekdayHourMatrix: base.weekdayHourMatrix.map((m) => ({ ...m, count: avgPerAgency(m.count, d) })),
      services: base.services.map((s) => ({
        ...s,
        count: avgPerAgency(s.count, d),
        completed: avgPerAgency(s.completed, d),
        cancelled: avgPerAgency(s.cancelled, d),
        noShow: avgPerAgency(s.noShow, d),
        // completionRate / avgWaitMinutes stay global
      })),
      ratings: {
        ...base.ratings,
        count: avgPerAgency(base.ratings.count, d),
        distribution: base.ratings.distribution.map((r) => ({ ...r, count: avgPerAgency(r.count, d) })),
        // average stays global
      },
      channel: {
        ...base.channel,
        onlineCount: avgPerAgency(base.channel.onlineCount, d),
        walkInCount: avgPerAgency(base.channel.walkInCount, d),
        total: avgPerAgency(base.channel.total, d),
        // onlineRate / walkInRate stay global
        daily: base.channel.daily.map((p) => ({
          date: p.date,
          online: avgPerAgency(p.online, d),
          walkIn: avgPerAgency(p.walkIn, d),
        })),
      },
      topAgencies,
      platform,
    }
  } else {
    // scope=global (default) — and scope=average with 0 active agencies
    // returns the global values unchanged.
    data = { ...base, scope, topAgencies, platform }
  }

  return data
}

app.get('/analytics/dashboard', async (c) => {
  try {
    await requireAdmin(c)

    const rawPeriod = c.req.query('period') || '30d'
    const period: DashboardPeriod = (DASHBOARD_PERIODS as readonly string[]).includes(rawPeriod)
      ? (rawPeriod as DashboardPeriod)
      : '30d'
    const scope = c.req.query('scope') === 'average' ? 'average' : 'global'

    const data = await buildSuperAdminDashboard(period, scope)
    return c.json({ success: true, data })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /admin/analytics/agency/:agencyId?period=7d|30d|90d|12m
//
// Full per-agency analytics payload (identical shared engine — branches and
// counters included) for ANY agency, plus an `agency` identity block.

app.get('/analytics/agency/:agencyId', async (c) => {
  try {
    await requireAdmin(c)

    const agencyId = c.req.param('agencyId')
    const agency = await db.agency.findUnique({
      where: { id: agencyId },
      select: {
        id: true,
        name: true,
        customCode: true,
        category: true,
        wilaya: true,
        city: true,
        isActive: true,
        subscriptionTier: true,
      },
    })
    if (!agency) {
      return c.json({ success: false, error: 'Agency not found' }, 404)
    }

    const rawPeriod = c.req.query('period') || '30d'
    const period: DashboardPeriod = (DASHBOARD_PERIODS as readonly string[]).includes(rawPeriod)
      ? (rawPeriod as DashboardPeriod)
      : '30d'

    const payload = await computeAnalyticsDashboard({ agencyId, period })

    return c.json({ success: true, data: { ...payload, agency } })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Task 54-a — SUPER ADMIN analytics sections (doc-2 spec §5-14) ───────────
//
// One endpoint per sidebar section (§5.1). ALL of them:
//   - are requireAdmin (SUPER_ADMIN only — §47 permission matrix, §55 the
//     backend must enforce authorization, hiding nav is NOT sufficient),
//   - accept `period` (§3.1) + `from`/`to` for custom via the ONE shared
//     resolver (resolvePeriodFromQuery → lib/analytics-dashboard.ts),
//   - answer { success: true, data: { ...section, resolved: { period,
//     granularity, from, to, previousFrom, previousTo } } } so the UI can
//     label the window it is looking at,
//   - aggregate ONLY over real models, zero-safe (empty data → zeroed
//     counters, never errors),
//   - round-trip their Prisma work in ONE Promise.all set (no N+1 loops).

/** Minimal reservation select shared by the row-aggregating sections. */
const SECTION_RESERVATION_SELECT = {
  status: true,
  joinedAt: true,
  calledAt: true,
  completedAt: true,
  cancelledAt: true,
  isWalkIn: true,
  userId: true,
  serviceId: true,
  counterId: true,
  agencyId: true,
} as const

/** Optional org filters (§3.2, super-admin = full chain). */
async function buildSectionReservationWhere(c: { req: { query: (k: string) => string | undefined } }): Promise<Record<string, unknown>> {
  const where: Record<string, unknown> = {}
  const agencyId = c.req.query('agencyId')
  const category = c.req.query('category')
  const wilaya = c.req.query('wilaya')
  if (category || wilaya) {
    const scoped = await db.agency.findMany({
      where: {
        ...(category ? { category } : {}),
        ...(wilaya ? { wilaya } : {}),
      },
      select: { id: true },
    })
    where.agencyId = { in: scoped.map((a) => a.id) }
    if (agencyId) where.agencyId = agencyId
  } else if (agencyId) {
    where.agencyId = agencyId
  }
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
  return where
}

/**
 * Bucket key for a timestamp at the range granularity — MUST stay identical to
 * buildBucketKeys() in lib/analytics-dashboard.ts (Task 2-a FIX 1): hourly →
 * 'YYYY-MM-DDTHH', monthly → 'YYYY-MM', else 'YYYY-MM-DD'. Shared by
 * timeseriesFromDates() and the /analytics/payments revenue loop so rows are
 * keyed the same way as pq.range.bucketKeys (previously the payments route
 * skipped the hourly branch → flat-zero trend for today/yesterday).
 */
function bucketKeyOf(d: Date, granularity: string): string {
  if (granularity === 'hourly') {
    return `${utcDateKeyOf(d)}T${String(d.getUTCHours()).padStart(2, '0')}`
  }
  if (granularity === 'monthly') {
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`
  }
  return utcDateKeyOf(d)
}

/** Zero-filled count timeseries from raw date rows at the range granularity. */
function timeseriesFromDates(dates: Date[], range: { bucketKeys: string[]; granularity: string }): Array<{ bucket: string; count: number }> {
  const counts = new Map<string, number>()
  for (const key of range.bucketKeys) counts.set(key, 0)
  for (const d of dates) {
    const key = bucketKeyOf(d, range.granularity)
    if (counts.has(key)) counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  return Array.from(counts.entries()).map(([bucket, count]) => ({ bucket, count }))
}

function utcDateKeyOf(d: Date): string {
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`
}

// GET /admin/analytics/overview — §6 Platform Overview.
// Same payload as the legacy /analytics/dashboard (shared builder) plus
// ADDITIVE platform user counters (totalUsers/newUsersInPeriod/byRoleCounts)
// — older consumers ignore unknown keys safely. Accepts the full §3.1 period
// set; legacy 4 periods map to the untouched dashboard engine, the rest run
// through the shared resolver for the `resolved` window block.
app.get('/analytics/overview', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)

    const legacy: DashboardPeriod = pq.period === '7d' || pq.period === '30d' || pq.period === '90d' || pq.period === '12m'
      ? pq.period
      : '30d'
    const scope = c.req.query('scope') === 'average' ? 'average' : 'global'
    const data = await buildSuperAdminDashboard(legacy, scope)

    // Additive platform user counters (§6: total/new users + role mix).
    const rangeStart = pq.range.start
    const rangeEnd = pq.range.end
    const [totalUsers, newUsersInPeriod, roleGroups] = await Promise.all([
      db.user.count(),
      db.user.count({ where: { createdAt: { gte: rangeStart, lte: rangeEnd } } }),
      db.user.groupBy({ by: ['role'], _count: { id: true } }),
    ])
    const byRoleCounts: Record<string, number> = {}
    for (const g of roleGroups) byRoleCounts[g.role] = g._count.id

    return c.json({
      success: true,
      data: {
        ...data,
        resolved: resolvedWindowPayload(pq.range),
        platform: {
          ...data.platform,
          totalUsers,
          newUsersInPeriod,
          byRoleCounts,
        },
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /admin/analytics/users — §11 User Analytics.
app.get('/analytics/users', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range
    const roleFilter = c.req.query('role')
    const validRoles = new Set(['CUSTOMER', 'AGENCY_OWNER', 'AGENCY_STAFF', 'SUPER_ADMIN'])
    const roleWhere = roleFilter && validRoles.has(roleFilter) ? { role: roleFilter as 'CUSTOMER' | 'AGENCY_OWNER' | 'AGENCY_STAFF' | 'SUPER_ADMIN' } : {}

    const now = new Date()
    const [totalUsers, activeUsers, suspendedUsers, verifiedUsers, newUsersInPeriod, byRole, newByRole, newRows, dau, wau, mau] = await Promise.all([
      db.user.count({ where: roleWhere }),
      db.user.count({ where: { ...roleWhere, isActive: true } }),
      db.user.count({ where: { ...roleWhere, isActive: false } }),
      db.user.count({ where: { ...roleWhere, OR: [{ emailVerified: true }, { phoneVerified: true }] } }),
      db.user.count({ where: { ...roleWhere, createdAt: { gte: start, lte: end } } }),
      db.user.groupBy({ by: ['role'], where: roleWhere, _count: { id: true } }),
      db.user.groupBy({ by: ['role'], where: { ...roleWhere, createdAt: { gte: start, lte: end } }, _count: { id: true } }),
      db.user.findMany({ where: { ...roleWhere, createdAt: { gte: start, lte: end } }, select: { createdAt: true } }),
      // Activity proxies (§11 DAU/WAU/MAU) = distinct users with ≥1 reservation
      // in the trailing 24h / 7d / 30d windows.
      db.reservation.findMany({ where: { joinedAt: { gte: new Date(now.getTime() - 24 * 3600e3) }, userId: { not: null } }, select: { userId: true }, distinct: ['userId'] }),
      db.reservation.findMany({ where: { joinedAt: { gte: new Date(now.getTime() - 7 * 24 * 3600e3) }, userId: { not: null } }, select: { userId: true }, distinct: ['userId'] }),
      db.reservation.findMany({ where: { joinedAt: { gte: new Date(now.getTime() - 30 * 24 * 3600e3) }, userId: { not: null } }, select: { userId: true }, distinct: ['userId'] }),
    ])

    const byRoleCounts: Record<string, number> = {}
    for (const g of byRole) byRoleCounts[g.role] = g._count.id
    const newByRoleCounts: Record<string, number> = {}
    for (const g of newByRole) newByRoleCounts[g.role] = g._count.id

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        ...(roleFilter ? { filters: { role: roleFilter } } : {}),
        totals: {
          totalUsers,
          activeUsers,
          suspendedUsers,
          verifiedUsers,
          unverifiedUsers: totalUsers - verifiedUsers,
          newUsersInPeriod,
        },
        byRole: byRoleCounts,
        newByRole: newByRoleCounts,
        activity: {
          dau: dau.length,
          wau: wau.length,
          mau: mau.length,
        },
        newUsersTimeseries: timeseriesFromDates(newRows.map((r) => r.createdAt), pq.range),
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /admin/analytics/agencies — Agencies section (§5.1).
app.get('/analytics/agencies', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range

    const [total, active, inactive, byCategory, byTier, byStatus, newInPeriod, newRows, totalBranches, totalServices, totalCounters] = await Promise.all([
      db.agency.count(),
      db.agency.count({ where: { isActive: true } }),
      db.agency.count({ where: { isActive: false } }),
      db.agency.groupBy({ by: ['category'], _count: { id: true } }),
      db.agency.groupBy({ by: ['subscriptionTier'], _count: { id: true } }),
      db.agency.groupBy({ by: ['subscriptionStatus'], _count: { id: true } }),
      db.agency.count({ where: { createdAt: { gte: start, lte: end } } }),
      db.agency.findMany({ where: { createdAt: { gte: start, lte: end } }, select: { createdAt: true } }),
      db.branch.count(),
      db.service.count(),
      db.counter.count(),
    ])

    const dist = (groups: Array<Record<string, unknown>>) => {
      const out: Record<string, number> = {}
      for (const g of groups as Array<{ [k: string]: string | number } & { _count: { id: number } }>) {
        const key = ('category' in g ? g.category : 'subscriptionTier' in g ? g.subscriptionTier : g.subscriptionStatus) as string
        out[key] = g._count.id
      }
      return out
    }

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        totals: { total, active, inactive, pendingApprovals: 0, newInPeriod },
        byCategory: dist(byCategory),
        bySubscriptionTier: dist(byTier),
        bySubscriptionStatus: dist(byStatus),
        newAgenciesTimeseries: timeseriesFromDates(newRows.map((r) => r.createdAt), pq.range),
        platform: { totalBranches, totalServices, totalCounters },
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /admin/analytics/categories — §7 Category Analytics (platform-wide,
// database-driven from AgencyCategory + the Agency.category strings).
app.get('/analytics/categories', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range

    const [categoryRows, agencyRows, reservationRows, branchRows, serviceRows, counterRows, staffRows] = await Promise.all([
      db.agencyCategory.findMany({ select: { name: true } }),
      db.agency.findMany({ select: { id: true, category: true, createdAt: true, isActive: true } }),
      db.reservation.findMany({ where: { joinedAt: { gte: start, lte: end } }, select: { agencyId: true, status: true, joinedAt: true, calledAt: true } }),
      db.branch.findMany({ select: { id: true, agencyId: true } }),
      db.service.findMany({ select: { id: true, agencyId: true } }),
      db.counter.findMany({ select: { id: true, branchId: true } }),
      db.agencyStaff.findMany({ select: { id: true, agencyId: true, isActive: true } }),
    ])

    const categoryByAgency = new Map(agencyRows.map((a) => [a.id, a.category]))
    const knownCategories = new Set(categoryRows.map((c) => c.name))
    for (const a of agencyRows) knownCategories.add(a.category)

    interface CategoryAgg {
      agencies: number
      activeAgencies: number
      newAgencies: number
      branches: number
      services: number
      counters: number
      staff: number
      activeStaff: number
      reservations: number
      completed: number
      cancelled: number
      noShow: number
      waitMs: number
      waitCount: number
    }
    const aggs = new Map<string, CategoryAgg>()
    const ensure = (cat: string): CategoryAgg => {
      let a = aggs.get(cat)
      if (!a) {
        a = { agencies: 0, activeAgencies: 0, newAgencies: 0, branches: 0, services: 0, counters: 0, staff: 0, activeStaff: 0, reservations: 0, completed: 0, cancelled: 0, noShow: 0, waitMs: 0, waitCount: 0 }
        aggs.set(cat, a)
      }
      return a
    }
    for (const cat of knownCategories) ensure(cat)

    for (const a of agencyRows) {
      const agg = ensure(a.category)
      agg.agencies++
      if (a.isActive) agg.activeAgencies++
      if (a.createdAt >= start && a.createdAt <= end) agg.newAgencies++
    }
    const branchAgency = new Map(branchRows.map((b) => [b.id, b.agencyId]))
    for (const b of branchRows) {
      const cat = categoryByAgency.get(b.agencyId)
      if (cat) ensure(cat).branches++
    }
    for (const s of serviceRows) {
      const cat = categoryByAgency.get(s.agencyId)
      if (cat) ensure(cat).services++
    }
    for (const ct of counterRows) {
      const agencyId = branchAgency.get(ct.branchId)
      const cat = agencyId ? categoryByAgency.get(agencyId) : undefined
      if (cat) ensure(cat).counters++
    }
    for (const st of staffRows) {
      const cat = categoryByAgency.get(st.agencyId)
      if (cat) {
        ensure(cat).staff++
        if (st.isActive) ensure(cat).activeStaff++
      }
    }
    for (const r of reservationRows) {
      const cat = categoryByAgency.get(r.agencyId)
      if (!cat) continue
      const agg = ensure(cat)
      agg.reservations++
      if (r.status === 'COMPLETED') agg.completed++
      if (r.status === 'CANCELLED') agg.cancelled++
      if (r.status === 'NO_SHOW') agg.noShow++
      if (r.calledAt) {
        agg.waitMs += r.calledAt.getTime() - r.joinedAt.getTime()
        agg.waitCount++
      }
    }

    const categories = Array.from(aggs.entries())
      .map(([category, a]) => ({
        category,
        agencies: a.agencies,
        activeAgencies: a.activeAgencies,
        newAgencies: a.newAgencies,
        branches: a.branches,
        services: a.services,
        counters: a.counters,
        staff: a.staff,
        activeStaff: a.activeStaff,
        reservations: a.reservations,
        completed: a.completed,
        cancelled: a.cancelled,
        noShow: a.noShow,
        completionRate: rateOf(a.completed, a.reservations),
        cancellationRate: rateOf(a.cancelled, a.reservations),
        noShowRate: rateOf(a.noShow, a.reservations),
        avgWaitMinutes: a.waitCount > 0 ? round1(a.waitMs / a.waitCount / 60000) : null,
      }))
      .sort((x, y) => y.reservations - x.reservations || x.category.localeCompare(y.category))

    return c.json({ success: true, data: { resolved: resolvedWindowPayload(pq.range), categories } })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /admin/analytics/reservations — §8 Reservation Analytics.
app.get('/analytics/reservations', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)

    const scopeWhere = await buildSectionReservationWhere(c)
    const [rows, counterRows, serviceRows, agencyRows, branchRows] = await Promise.all([
      db.reservation.findMany({
        where: { ...scopeWhere, joinedAt: { gte: pq.range.start, lte: pq.range.end } },
        select: SECTION_RESERVATION_SELECT,
      }),
      db.counter.findMany({ select: { id: true, branchId: true, branch: { select: { name: true } } } }),
      db.service.findMany({ select: { id: true, name: true } }),
      db.agency.findMany({ select: { id: true, name: true, customCode: true, category: true } }),
      db.branch.findMany({ select: { id: true, name: true } }),
    ])

    const agg = aggregateReservations(rows, pq.range)

    const counterToBranch = new Map(counterRows.map((ct) => [ct.id, { branchId: ct.branchId, branchName: ct.branch.name }]))
    const branchName = new Map(branchRows.map((b) => [b.id, b.name]))
    const serviceName = new Map(serviceRows.map((s) => [s.id, s.name]))
    const agencyName = new Map(agencyRows.map((a) => [a.id, a]))

    const branchStats = groupReservationStats(rows, (r) => {
      const info = r.counterId ? counterToBranch.get(r.counterId) : undefined
      return info ? info.branchId : null
    })
      .map((s) => ({ branchId: s.key, name: branchName.get(s.key) ?? 'Unknown branch', ...s }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10)

    const serviceStats = groupReservationStats(rows, (r) => r.serviceId)
      .map((s) => ({ serviceId: s.key, name: serviceName.get(s.key) ?? 'Unknown service', ...s }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10)

    const agencyStats = groupReservationStats(rows, (r) => r.agencyId)
      .map((s) => {
        const info = agencyName.get(s.key)
        return { agencyId: s.key, name: info?.name ?? 'Unknown', customCode: info?.customCode ?? null, category: info?.category ?? null, ...s }
      })
      .sort((a, b) => b.count - a.count)
      .slice(0, 10)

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
        topBranches: branchStats,
        topServices: serviceStats,
        topAgencies: agencyStats,
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /admin/analytics/queues — §9 Queue Analytics (platform).
app.get('/analytics/queues', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range
    const now = new Date()
    const todayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 0, 0, 0, 0))

    const [openAgencies, pausedAgencies, rows, servedToday, liveStatus] = await Promise.all([
      db.agency.count({ where: { isQueueOpen: true } }),
      db.queueSettings.findMany({ where: { isPaused: true }, select: { agencyId: true } }),
      db.reservation.findMany({ where: { joinedAt: { gte: start, lte: end } }, select: { status: true, joinedAt: true, calledAt: true, completedAt: true } }),
      db.reservation.count({ where: { status: 'COMPLETED', completedAt: { gte: todayStart, lte: now } } }),
      db.reservation.groupBy({ by: ['status'], where: { status: { in: ['WAITING', 'CALLED', 'SERVING'] } }, _count: { id: true } }),
    ])

    const agg = aggregateReservations(rows.map((r) => ({ ...r, isWalkIn: false, cancelledAt: null })), pq.range)
    const liveCounts: Record<string, number> = { WAITING: 0, CALLED: 0, SERVING: 0 }
    for (const g of liveStatus) liveCounts[g.status] = g._count.id

    const callsInPeriod = rows.filter((r) => r.calledAt !== null).length
    const servedInPeriod = agg.kpis.completed

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        live: {
          agenciesWithOpenQueue: openAgencies,
          agenciesPaused: new Set(pausedAgencies.map((q) => q.agencyId)).size,
          currentlyWaiting: liveCounts.WAITING,
          currentlyCalled: liveCounts.CALLED,
          currentlyServing: liveCounts.SERVING,
        },
        today: {
          ticketsServedToday: servedToday,
        },
        period: {
          ticketsInPeriod: agg.kpis.total,
          ticketsServedInPeriod: servedInPeriod,
          callsInPeriod,
          avgWaitingTimeMinutes: agg.kpis.avgWaitMinutes,
          medianWaitingTimeMinutes: agg.kpis.medianWaitMinutes,
          avgServiceDurationMinutes: agg.kpis.avgServiceMinutes,
          callsPerHour: round1(callsInPeriod / hoursSpan(start, end)),
          customersServedPerHour: round1(servedInPeriod / hoursSpan(start, end)),
          noShowRate: agg.kpis.noShowRate,
          abandonmentRate: agg.kpis.noShowRate, // no separate abandonment event exists — same signal (§9)
          hourlyCalls: agg.hourlyTraffic,
        },
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /admin/analytics/services — §10 Service Analytics.
app.get('/analytics/services', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)

    const [rows, serviceRows, totalServices, activeServices, totalAgencies] = await Promise.all([
      db.reservation.findMany({ where: { joinedAt: { gte: pq.range.start, lte: pq.range.end } }, select: { serviceId: true, status: true, joinedAt: true, calledAt: true, completedAt: true, cancelledAt: true, isWalkIn: true, userId: true } }),
      db.service.findMany({ select: { id: true, name: true, agencyId: true, isActive: true } }),
      db.service.count(),
      db.service.count({ where: { isActive: true } }),
      db.agency.count(),
    ])

    const stats = groupReservationStats(rows, (r) => r.serviceId)
      .map((s) => {
        const svc = serviceRows.find((x) => x.id === s.key)
        return { serviceId: s.key, name: svc?.name ?? 'Unknown service', agencyId: svc?.agencyId ?? null, ...s }
      })
      .sort((a, b) => b.count - a.count || a.serviceId.localeCompare(b.serviceId))

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        totals: {
          totalServices,
          activeServices,
          servicesPerAgencyAvg: totalAgencies > 0 ? round1(totalServices / totalAgencies) : 0,
        },
        topServices: stats.slice(0, 15),
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /admin/analytics/customers — §22-scope Customers section (platform view).
// Privacy: top customers return id + display name ONLY (§49 export security).
app.get('/analytics/customers', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range

    const [totalCustomers, newCustomersInPeriod, activeRows, onlineRows, topRows] = await Promise.all([
      db.user.count({ where: { role: 'CUSTOMER' } }),
      db.user.count({ where: { role: 'CUSTOMER', createdAt: { gte: start, lte: end } } }),
      db.reservation.findMany({ where: { joinedAt: { gte: start, lte: end }, userId: { not: null } }, select: { userId: true }, distinct: ['userId'] }),
      db.reservation.count({ where: { joinedAt: { gte: start, lte: end }, isWalkIn: false, userId: { not: null } } }),
      db.reservation.groupBy({ by: ['userId'], where: { joinedAt: { gte: start, lte: end }, userId: { not: null } }, _count: { id: true }, orderBy: { _count: { id: 'desc' } }, take: 10 }),
    ])
    // Second round-trip (needs topRows first) — ONE extra query, still no N+1.
    const topUsers = topRows.length
      ? await db.user.findMany({ where: { id: { in: topRows.map((t) => t.userId as string) } }, select: { id: true, fullName: true } })
      : []

    const nameMap = new Map(topUsers.map((u) => [u.id, u.fullName]))
    const totalOnlineReservations = onlineRows
    const reservationsPerCustomer = activeRows.length > 0 ? round1(totalOnlineReservations / activeRows.length) : 0

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        totals: {
          totalCustomers,
          newCustomersInPeriod,
          customersWithReservationInPeriod: activeRows.length,
          reservationsPerCustomer,
        },
        topCustomers: topRows.map((t) => ({ userId: t.userId, name: nameMap.get(t.userId as string) ?? 'Unknown', reservations: t._count.id })),
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /admin/analytics/subscriptions — §12 Subscription Analytics.
app.get('/analytics/subscriptions', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range
    const now = new Date()
    const in30Days = new Date(now.getTime() + 30 * 24 * 3600e3)

    const [byTier, byStatus, agenciesWithoutPlan, activeSubscriptions, newInPeriod, expiringSoon, plansCatalog] = await Promise.all([
      db.agency.groupBy({ by: ['subscriptionTier'], _count: { id: true } }),
      db.agency.groupBy({ by: ['subscriptionStatus'], _count: { id: true } }),
      // Task 2-a: keep the original "no plan entity assigned" semantics.
      db.agency.count({ where: { subscriptionPlanId: null } }),
      db.agency.count({ where: { subscriptionStatus: 'ACTIVE' } }),
      db.agency.count({ where: { subscriptionStartsAt: { gte: start, lte: end } } }),
      db.agency.count({ where: { subscriptionExpiresAt: { gte: now, lte: in30Days } } }),
      db.subscriptionPlan.findMany({ where: { isActive: true }, select: { id: true, name: true, displayName: true, price: true, billingCycle: true } }),
    ])

    // Task 2-a: planDistribution now derives from the SAME agency.subscriptionTier
    // field as byTier (they previously read two different fields —
    // subscriptionPlanId join vs subscriptionTier — and could disagree, e.g.
    // transaction approval sets subscriptionTier without refreshing
    // subscriptionPlanId). Catalog info is attached by matching plan.name to
    // the tier string; `planName` is added for the section-types.ts frontend
    // contract (additive — `name` kept for older consumers).
    const planDistribution = [...byTier]
      .sort((a, b) => b._count.id - a._count.id)
      .map((g) => {
        const tier = g.subscriptionTier
        const plan = plansCatalog.find((p) => p.name === tier)
        return {
          planId: plan?.id ?? null,
          planName: plan?.name ?? tier,
          name: plan?.name ?? tier,
          displayName: plan?.displayName ?? null,
          price: plan?.price ?? null,
          billingCycle: plan?.billingCycle ?? null,
          agencies: g._count.id,
        }
      })

    const tierDist: Record<string, number> = {}
    for (const g of byTier) tierDist[g.subscriptionTier] = g._count.id
    const statusDist: Record<string, number> = {}
    for (const g of byStatus) statusDist[g.subscriptionStatus] = g._count.id

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        totals: {
          activeSubscriptions,
          newSubscriptionsInPeriod: newInPeriod,
          expiringWithin30Days: expiringSoon,
          agenciesWithoutPlan: agenciesWithoutPlan,
          plansInCatalog: plansCatalog.length,
        },
        planDistribution,
        byTier: tierDist,
        byStatus: statusDist,
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /admin/analytics/payments — §13 Payment & Revenue Analytics (Transaction).
app.get('/analytics/payments', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range

    const rows = await db.transaction.findMany({
      where: { createdAt: { gte: start, lte: end } },
      select: { amount: true, amountPaid: true, priceSnapshot: true, currencySnapshot: true, status: true, paymentMethod: true, paymentProvider: true, createdAt: true },
    })

    // ── ALL-transactions revenue mandate (field report: revenue analytics
    // showed subscription payments only) — SMS pack purchases are REAL
    // revenue and must ride the same KPIs, method breakdown and trend
    // buckets. SmsPurchase settles at APPROVED (no COMPLETED status).
    const smsRows = await db.smsPurchase.findMany({
      where: { createdAt: { gte: start, lte: end } },
      select: { price: true, quantity: true, status: true, paymentMethod: true, paymentProvider: true, createdAt: true },
    })

    const paidOf = (r: { amount: number; amountPaid: number | null; priceSnapshot: number | null }) => r.amountPaid ?? r.priceSnapshot ?? r.amount
    const byStatus: Record<string, { count: number; value: number }> = {}
    const byMethod: Record<string, { count: number; value: number }> = {}
    const bucketValues = new Map<string, number>()
    for (const key of pq.range.bucketKeys) bucketValues.set(key, 0)
    let totalRevenue = 0
    let currency: string | null = null

    // Unified iteration shape — subscription rows + SMS purchase rows feed
    // the exact same accumulators.
    type RevRow = { value: number; status: string; method: string; currency?: string | null; createdAt: Date }
    const unified: RevRow[] = [
      ...rows.map((r) => ({
        value: paidOf(r),
        status: r.status,
        method: r.paymentMethod,
        currency: r.currencySnapshot,
        createdAt: r.createdAt,
      })),
      ...smsRows.map((r) => ({
        value: r.price,
        status: r.status,
        method: r.paymentMethod ?? r.paymentProvider,
        createdAt: r.createdAt,
      })),
    ]

    for (const r of unified) {
      const value = r.value
      if (!currency && r.currency) currency = r.currency
      const s = (byStatus[r.status] ??= { count: 0, value: 0 })
      s.count++
      const m = (byMethod[r.method] ??= { count: 0, value: 0 })
      m.count++
      // Revenue counts BOTH settled statuses: manual approvals write APPROVED,
      // Chargily settlement writes COMPLETED (transactions) / APPROVED (SMS
      // packs). Gating on APPROVED alone made Chargily-paid rows show in the
      // count but add 0 to revenue.
      if ((SETTLED_TRANSACTION_STATUSES as readonly string[]).includes(r.status) || r.status === 'APPROVED') {
        s.value += value
        m.value += value
        totalRevenue += value
        // Task 2-a FIX 1: shared bucketing helper — hourly ranges now key as
        // 'YYYY-MM-DDTHH' to match pq.range.bucketKeys (was date-only → no
        // match → all-zero revenueTimeseries for today/yesterday).
        const bucketKey = bucketKeyOf(r.createdAt, pq.range.granularity)
        if (bucketValues.has(bucketKey)) bucketValues.set(bucketKey, (bucketValues.get(bucketKey) ?? 0) + value)
      }
    }

    const approvedCount = unified.filter((r) => (SETTLED_TRANSACTION_STATUSES as readonly string[]).includes(r.status) || r.status === 'APPROVED').length

    // ── Billing analyzer upgrade: the Invoice ledger is now the canonical
    // source for issued-document metrics. Revenue figures still come from
    // the unified transaction feed above; invoicing KPIs come from Invoice
    // + InvoiceVerification created in-period (one invoice per settled
    // subscription/SMS payment, QR-verifiable by agencies and customers).
    const [invoiceRows, invoiceVerifyCount] = await Promise.all([
      db.invoice.findMany({
        where: { issuedAt: { gte: start, lte: end } },
        select: { amount: true, currency: true, status: true, sourceType: true, verificationCount: true },
      }),
      db.invoiceVerification.count({ where: { verifiedAt: { gte: start, lte: end } } }),
    ])
    const invoicedAmount = invoiceRows
      .filter((i) => i.status === 'ISSUED')
      .reduce((sum, i) => sum + i.amount, 0)
    const invoiceCurrency = invoiceRows[0]?.currency ?? currency ?? 'DZD'
    const invoiceByType: Record<string, number> = {}
    for (const i of invoiceRows) invoiceByType[i.sourceType] = (invoiceByType[i.sourceType] ?? 0) + 1

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        totals: {
          transactionsInPeriod: unified.length,
          successfulPayments: approvedCount,
          pendingPayments: byStatus.PENDING?.count ?? 0,
          rejectedPayments: byStatus.REJECTED?.count ?? 0,
          totalRevenue,
          currency: currency ?? 'DZD',
          avgTransactionValue: approvedCount > 0 ? round1(totalRevenue / approvedCount) : null,
        },
        byStatus,
        byPaymentMethod: byMethod,
        revenueTimeseries: Array.from(bucketValues.entries()).map(([bucket, value]) => ({ bucket, revenue: value })),
        // Billing manager / invoice KPIs (new canonical document source)
        billing: {
          invoicesIssued: invoiceRows.length,
          invoicedAmount,
          currency: invoiceCurrency,
          cancelledInvoices: invoiceRows.filter((i) => i.status === 'CANCELLED').length,
          qrVerifications: invoiceVerifyCount,
          byType: invoiceByType,
        },
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /admin/analytics/sms — SMS section (SmsLog + SmsPurchase).
app.get('/analytics/sms', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range

    const [sentInPeriod, byStatus, purchaseRows, smsSettingsEnabled] = await Promise.all([
      db.smsLog.count({ where: { createdAt: { gte: start, lte: end } } }),
      db.smsLog.groupBy({ by: ['status'], where: { createdAt: { gte: start, lte: end } }, _count: { id: true } }),
      db.smsPurchase.findMany({ where: { createdAt: { gte: start, lte: end } }, select: { quantity: true, price: true, status: true } }),
      db.smsSettings.findFirst({ select: { enabled: true, provider: true } }),
    ])

    const statusCounts: Record<string, number> = {}
    for (const g of byStatus) statusCounts[g.status] = g._count.id
    const failed = (statusCounts.FAILED ?? 0) + (statusCounts.EXPIRED ?? 0)

    // P0-1: purchased units/value count APPROVED purchases only (PENDING /
    // REJECTED / FAILED packs never granted credit, so they must not inflate
    // the totals). Per-status purchase counts stay data-driven below.
    const purchasedUnits = purchaseRows.filter(p => p.status === 'APPROVED').reduce((sum, p) => sum + p.quantity, 0)
    const purchasedValue = purchaseRows.filter(p => p.status === 'APPROVED').reduce((sum, p) => sum + p.price, 0)
    const purchasesByStatus: Record<string, number> = {}
    for (const p of purchaseRows) purchasesByStatus[p.status] = (purchasesByStatus[p.status] ?? 0) + 1

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        messages: {
          sentInPeriod,
          delivered: statusCounts.DELIVERED ?? 0,
          failed,
          byStatus: statusCounts,
        },
        purchases: {
          count: purchaseRows.length,
          units: purchasedUnits,
          value: purchasedValue,
          byStatus: purchasesByStatus,
        },
        provider: { enabled: smsSettingsEnabled?.enabled ?? false, provider: smsSettingsEnabled?.provider ?? null },
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /admin/analytics/notifications — Notifications section.
app.get('/analytics/notifications', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range

    const [countInPeriod, byType, unreadInPeriod, totalAllTime] = await Promise.all([
      db.notification.count({ where: { createdAt: { gte: start, lte: end } } }),
      db.notification.groupBy({ by: ['type'], where: { createdAt: { gte: start, lte: end } }, _count: { id: true } }),
      db.notification.count({ where: { createdAt: { gte: start, lte: end }, isRead: false } }),
      db.notification.count(),
    ])

    const typeCounts: Record<string, number> = {}
    for (const g of byType) typeCounts[g.type] = g._count.id

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        totals: { countInPeriod, unreadInPeriod, totalAllTime },
        byType: typeCounts,
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /admin/analytics/devices — Devices section (DeviceRegistration + AgencyDevice).
app.get('/analytics/devices', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range
    const now = new Date()
    const heartbeatCutoff = new Date(now.getTime() - 15 * 60 * 1000)

    const [regTotal, regNew, byPlatform, regActive, devRows, uptimeAgg] = await Promise.all([
      db.deviceRegistration.count(),
      db.deviceRegistration.count({ where: { createdAt: { gte: start, lte: end } } }),
      db.deviceRegistration.groupBy({ by: ['platform'], _count: { id: true } }),
      db.deviceRegistration.count({ where: { lastActiveAt: { gte: new Date(now.getTime() - 7 * 24 * 3600e3) } } }),
      db.agencyDevice.findMany({ where: { OR: [{ createdAt: { gte: start, lte: end } }, { updatedAt: { gte: start, lte: end } }, { lastHeartbeatAt: { gte: start, lte: end } }, { statusChangedAt: { gte: start, lte: end } }] }, select: { status: true, type: true, lastHeartbeatAt: true, connectionType: true } }),
      db.agencyDevice.aggregate({ _sum: { totalUptimeSec: true } }),
    ])

    const allDevices = await db.agencyDevice.count()
    const byStatus: Record<string, number> = {}
    const byType: Record<string, number> = {}
    const byConnection: Record<string, number> = {}
    for (const d of devRows) {
      byStatus[d.status] = (byStatus[d.status] ?? 0) + 1
      byType[d.type] = (byType[d.type] ?? 0) + 1
      byConnection[d.connectionType] = (byConnection[d.connectionType] ?? 0) + 1
    }
    const onlineByHeartbeat = devRows.filter((d) => d.lastHeartbeatAt !== null && d.lastHeartbeatAt >= heartbeatCutoff).length

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        agencyDevices: {
          total: allDevices,
          activeInPeriod: devRows.length,
          online: byStatus.ONLINE ?? 0,
          offline: byStatus.OFFLINE ?? 0,
          onlineByHeartbeat15m: onlineByHeartbeat,
          byStatus,
          byType,
          byConnection,
          totalUptimeSec: uptimeAgg._sum.totalUptimeSec ?? 0,
        },
        customerDevices: {
          total: regTotal,
          newInPeriod: regNew,
          activeLast7d: regActive,
          byPlatform: Object.fromEntries(byPlatform.map((g) => [g.platform, g._count.id])),
        },
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /admin/analytics/security-audit — §5.1 Security & Audit. AGGREGATE ONLY:
// never returns raw `details` payloads (§49 export security).
app.get('/analytics/security-audit', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range

    const [countInPeriod, topActions, byEntityType, distinctRows] = await Promise.all([
      db.auditLog.count({ where: { createdAt: { gte: start, lte: end } } }),
      db.auditLog.groupBy({ by: ['action'], where: { createdAt: { gte: start, lte: end } }, _count: { id: true }, orderBy: { _count: { id: 'desc' } }, take: 10 }),
      db.auditLog.groupBy({ by: ['entityType'], where: { createdAt: { gte: start, lte: end } }, _count: { id: true } }),
      db.auditLog.findMany({ where: { createdAt: { gte: start, lte: end }, userId: { not: null } }, select: { userId: true }, distinct: ['userId'] }),
    ])

    const actionCounts = topActions.map((g) => ({ action: g.action, count: g._count.id }))
    const entityCounts: Record<string, number> = {}
    for (const g of byEntityType) entityCounts[g.entityType ?? 'UNSPECIFIED'] = g._count.id

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        totals: { eventsInPeriod: countInPeriod, distinctActors: distinctRows.length },
        topActions: actionCounts,
        byEntityType: entityCounts,
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Task 55-b — SUPER ADMIN Data-Consumption (doc-2 §14 + Task 55 request) ──
//
// GET /analytics/data-consumption — reads the DataUsageEvent ledger written by
// the /api/* recorder middleware (index.ts) + the realtime emit instrumentation
// (lib/realtime-emit.ts). All byte counters are RAW INTEGER BYTES — the
// frontend does the B/KB/MB/GB/TB unit math and the price-per-GB cost
// estimation (contract §3.2).
//
// Semantics implemented EXACTLY per contract §2.4:
//   - resolve the period window FIRST, then filters, then aggregate (doc-2 §4),
//   - network=ALL includes UNKNOWN; WIFI/MOBILE narrow to that bucket only,
//   - events with agencyId=null are platform-level: they stay in totals /
//     timeseries / peaks but get NO byAgency row (ΣbyAgency ≤ totals, by design),
//   - when category/wilaya/agencyId filters are active the EVENT SET is scoped
//     (events without an agency cannot match an agency filter),
//   - empty window → zeroed counters + empty arrays,
//   - ONE Promise.all for the independent aggregations; the metadata joins
//     (agency names / customer names / branch counts) run after it because
//     they depend on the grouped ids.

const DATA_NETWORK_KEYS = ['WIFI', 'MOBILE', 'UNKNOWN'] as const
const DATA_TRAFFIC_KEYS = ['API', 'SYNC', 'REALTIME', 'NOTIFICATIONS', 'FILES', 'UPDATES'] as const

const dataConsumptionQuerySchema = z.object({
  category: z.string().trim().min(1).max(64).optional(),
  wilaya: z.string().trim().min(1).max(4).optional(),
  agencyId: z.string().trim().min(1).max(64).optional(),
  network: z.enum(['ALL', 'WIFI', 'MOBILE']).default('ALL'),
  trafficType: z.enum(['ALL', 'API', 'SYNC', 'REALTIME', 'NOTIFICATIONS', 'FILES', 'UPDATES']).default('ALL'),
})

/** Zero-filled byte timeseries — SAME bucketing convention as the 54-a
 * timeseriesFromDates helper above (resolved range bucketKeys, UTC keys:
 * hourly 'YYYY-MM-DDTHH' / daily 'YYYY-MM-DD' / monthly 'YYYY-MM'). */
function byteTimeseriesFromRows(
  rows: Array<{ createdAt: Date; uploadBytes: number; downloadBytes: number }>,
  range: { bucketKeys: string[]; granularity: string },
): Array<{ date: string; uploadBytes: number; downloadBytes: number; totalBytes: number }> {
  interface BucketAcc { upload: number; download: number }
  const buckets = new Map<string, BucketAcc>()
  for (const key of range.bucketKeys) buckets.set(key, { upload: 0, download: 0 })
  for (const row of rows) {
    const key = range.granularity === 'hourly'
      ? `${utcDateKeyOf(row.createdAt)}T${String(row.createdAt.getUTCHours()).padStart(2, '0')}`
      : range.granularity === 'monthly'
        ? `${row.createdAt.getUTCFullYear()}-${String(row.createdAt.getUTCMonth() + 1).padStart(2, '0')}`
        : utcDateKeyOf(row.createdAt)
    const bucket = buckets.get(key)
    if (!bucket) continue
    bucket.upload += row.uploadBytes
    bucket.download += row.downloadBytes
  }
  return Array.from(buckets.entries()).map(([date, b]) => ({
    date,
    uploadBytes: b.upload,
    downloadBytes: b.download,
    totalBytes: b.upload + b.download,
  }))
}

app.get('/analytics/data-consumption', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '30d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)

    const parsed = dataConsumptionQuerySchema.safeParse({
      category: c.req.query('category') || undefined,
      wilaya: c.req.query('wilaya') || undefined,
      agencyId: c.req.query('agencyId') || undefined,
      network: c.req.query('network') || undefined,
      trafficType: c.req.query('trafficType') || undefined,
    })
    if (!parsed.success) {
      const issue = parsed.error.issues[0]
      const field = issue?.path?.join('.') || 'query'
      return c.json({ success: false, error: `Invalid ${field}: ${issue?.message ?? 'invalid value'}` }, 400)
    }
    const { category, wilaya, agencyId, network, trafficType } = parsed.data
    const { start, end } = pq.range

    // Agency scope: category/wilaya → matching agency ids; an explicit
    // agencyId wins (same convention as buildSectionReservationWhere).
    let scopedAgencyIds: string[] | null = null
    if (category || wilaya) {
      const scoped = await db.agency.findMany({
        where: {
          ...(category ? { category } : {}),
          ...(wilaya ? { wilaya } : {}),
        },
        select: { id: true },
      })
      scopedAgencyIds = scoped.map((a) => a.id)
    }

    const baseWhere: Prisma.DataUsageEventWhereInput = { createdAt: { gte: start, lte: end } }
    if (trafficType !== 'ALL') baseWhere.trafficType = trafficType
    if (agencyId) baseWhere.agencyId = agencyId
    else if (scopedAgencyIds) baseWhere.agencyId = { in: scopedAgencyIds }

    // The fully-filtered set (network filter applied on top of the base).
    const filteredWhere: Prisma.DataUsageEventWhereInput = { ...baseWhere }
    if (network === 'WIFI') filteredWhere.networkType = 'WIFI'
    if (network === 'MOBILE') filteredWhere.networkType = 'MOBILE'

    // ONE Promise.all for the independent aggregations (contract §2.4).
    // cellGroups is deliberately NOT network-filtered so the UNKNOWN bucket
    // (and meta.excludedUnknownNetworkBytes) stays honest when
    // network=WIFI/MOBILE hides it; everything else uses filteredWhere.
    const [cellGroups, agencyGroups, userGroups, deviceRows, seriesRows, recordedSinceAgg] = await Promise.all([
      db.dataUsageEvent.groupBy({ by: ['trafficType', 'networkType'], where: baseWhere, _sum: { uploadBytes: true, downloadBytes: true }, _count: { id: true } }),
      db.dataUsageEvent.groupBy({ by: ['agencyId'], where: { ...filteredWhere, agencyId: { not: null } }, _sum: { uploadBytes: true, downloadBytes: true }, _count: { id: true } }),
      db.dataUsageEvent.groupBy({ by: ['userId'], where: { ...filteredWhere, userId: { not: null } }, _sum: { uploadBytes: true, downloadBytes: true }, _count: { id: true }, _max: { createdAt: true } }),
      db.dataUsageEvent.findMany({ where: { ...filteredWhere, deviceId: { not: null } }, select: { deviceId: true }, distinct: ['deviceId'] }),
      db.dataUsageEvent.findMany({ where: filteredWhere, select: { createdAt: true, uploadBytes: true, downloadBytes: true } }),
      db.dataUsageEvent.aggregate({ _min: { createdAt: true } }),
    ])

    // ── totals / byNetwork / byTrafficType from the traffic×network cells ──
    interface Cell { upload: number; download: number; events: number }
    const cells = new Map<string, Cell>()
    for (const g of cellGroups) {
      cells.set(`${g.trafficType}|${g.networkType}`, {
        upload: g._sum.uploadBytes ?? 0,
        download: g._sum.downloadBytes ?? 0,
        events: g._count.id,
      })
    }
    const cellOf = (traffic: string, net: string): Cell => cells.get(`${traffic}|${net}`) ?? { upload: 0, download: 0, events: 0 }

    const byNetwork = { WIFI: 0, MOBILE: 0, UNKNOWN: 0 }
    const byTrafficType = { API: 0, SYNC: 0, REALTIME: 0, NOTIFICATIONS: 0, FILES: 0, UPDATES: 0 }
    let totalsUpload = 0
    let totalsDownload = 0
    let totalsEvents = 0
    let unknownNetworkBytes = 0
    for (const traffic of DATA_TRAFFIC_KEYS) {
      for (const net of DATA_NETWORK_KEYS) {
        const cell = cellOf(traffic, net)
        if (net === 'UNKNOWN') unknownNetworkBytes += cell.upload + cell.download
        // network=ALL keeps every bucket (incl. UNKNOWN); WIFI/MOBILE keep only theirs.
        if (network !== 'ALL' && net !== network) continue
        byNetwork[net] += cell.upload + cell.download
        byTrafficType[traffic] += cell.upload + cell.download
        totalsUpload += cell.upload
        totalsDownload += cell.download
        totalsEvents += cell.events
      }
    }
    const totalsBytes = totalsUpload + totalsDownload
    // "Excluded" UNKNOWN bytes only mean something when the network filter
    // hides that bucket; network=ALL excludes nothing by definition.
    const excludedUnknownNetworkBytes = network === 'ALL' ? 0 : unknownNetworkBytes

    // ── byAgency (dependent join: metadata + branch counts) ──
    const agencyIdsWithEvents = agencyGroups.map((g) => g.agencyId).filter((id): id is string => id !== null)
    const agencyMetaRows = agencyIdsWithEvents.length > 0
      ? await db.agency.findMany({
          where: { id: { in: agencyIdsWithEvents } },
          select: { id: true, name: true, customCode: true, wilaya: true, category: true, isActive: true, _count: { select: { branches: true } } },
        })
      : []
    const agencyMetaById = new Map(agencyMetaRows.map((a) => [a.id, a]))
    const byAgency = agencyGroups
      .map((g) => {
        if (g.agencyId === null) return null
        const meta = agencyMetaById.get(g.agencyId)
        // Ledger rows referencing a since-deleted agency still count toward
        // totals/averages (loose ledger, no FK) but have no metadata to show.
        if (!meta) return null
        const upload = g._sum.uploadBytes ?? 0
        const download = g._sum.downloadBytes ?? 0
        const rowTotal = upload + download
        return {
          agencyId: g.agencyId,
          agencyName: meta.name,
          agencyCode: meta.customCode,
          wilaya: meta.wilaya,
          category: meta.category,
          isActive: meta.isActive,
          uploadBytes: upload,
          downloadBytes: download,
          totalBytes: rowTotal,
          events: g._count.id,
          branchCount: meta._count.branches,
          sharePercent: totalsBytes > 0 ? round1((rowTotal / totalsBytes) * 100) : 0,
        }
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .sort((a, b) => b.totalBytes - a.totalBytes)

    // ── topCustomers (dependent join: role filter needs the User table) ──
    const userIdsWithEvents = userGroups.map((g) => g.userId).filter((id): id is string => id !== null)
    const customerUsers = userIdsWithEvents.length > 0
      ? await db.user.findMany({ where: { id: { in: userIdsWithEvents }, role: 'CUSTOMER' }, select: { id: true, fullName: true, username: true } })
      : []
    const customerById = new Map(customerUsers.map((u) => [u.id, u]))
    let customerBytes = 0
    let customerCount = 0
    const topCustomers = userGroups
      .map((g) => {
        if (g.userId === null) return null
        const user = customerById.get(g.userId)
        if (!user) return null
        const rowTotal = (g._sum.uploadBytes ?? 0) + (g._sum.downloadBytes ?? 0)
        customerCount += 1
        customerBytes += rowTotal
        return {
          userId: g.userId,
          customerName: user.fullName,
          username: user.username,
          totalBytes: rowTotal,
          events: g._count.id,
          lastActivityAt: (g._max.createdAt ?? new Date(0)).toISOString(),
        }
      })
      .filter((row): row is NonNullable<typeof row> => row !== null)
      .sort((a, b) => b.totalBytes - a.totalBytes)
      .slice(0, 20)

    // ── averages (contract §2.4 semantics, whole bytes) ──
    const agencyCount = agencyGroups.length // distinct agencies with ≥1 event in the filtered window
    const branchCount = agencyMetaRows.reduce((acc, a) => acc + a._count.branches, 0)
    const deviceCount = deviceRows.length
    const averages = {
      perAgency: agencyCount > 0 ? Math.round(totalsBytes / agencyCount) : 0,
      perBranch: branchCount > 0 ? Math.round(totalsBytes / branchCount) : 0,
      perCustomer: customerCount > 0 ? Math.round(customerBytes / customerCount) : 0,
      perDevice: deviceCount > 0 ? Math.round(totalsBytes / deviceCount) : 0,
      agencyCount,
      branchCount,
      customerCount,
      deviceCount,
    }

    // ── peaks: hour-of-day in SERVER-LOCAL time (contract §2.4); peak day on
    // the same UTC date keys as the timeseries (54-a convention) ──
    const hourBytes = new Array<number>(24).fill(0)
    const dayBytes = new Map<string, number>()
    for (const row of seriesRows) {
      const bytes = row.uploadBytes + row.downloadBytes
      hourBytes[row.createdAt.getHours()] += bytes
      const dayKey = utcDateKeyOf(row.createdAt)
      dayBytes.set(dayKey, (dayBytes.get(dayKey) ?? 0) + bytes)
    }
    let peakHour: number | null = null
    let peakHourBytes = 0
    hourBytes.forEach((bytes, hour) => {
      if (bytes > peakHourBytes) {
        peakHourBytes = bytes
        peakHour = hour
      }
    })
    let peakDay: string | null = null
    let peakDayBytes = 0
    for (const [dayKey, bytes] of dayBytes) {
      if (bytes > peakDayBytes) {
        peakDayBytes = bytes
        peakDay = dayKey
      }
    }

    return c.json({
      success: true,
      data: {
        totals: { uploadBytes: totalsUpload, downloadBytes: totalsDownload, totalBytes: totalsBytes, events: totalsEvents },
        byNetwork,
        byTrafficType,
        averages,
        byAgency,
        topCustomers,
        timeseries: byteTimeseriesFromRows(seriesRows, pq.range),
        peaks: { hour: peakHour, hourBytes: peakHourBytes, day: peakDay, dayBytes: peakDayBytes },
        resolved: resolvedWindowPayload(pq.range),
        meta: {
          recordedSince: recordedSinceAgg._min.createdAt ? recordedSinceAgg._min.createdAt.toISOString() : null,
          excludedUnknownNetworkBytes,
        },
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Announcements ──────────────────────────────────────────────────────────

const announcementSchema = z.object({
  message: z.string().min(1, 'Message is required').max(500),
  type: z.enum(['INFO', 'WARNING', 'URGENT']).optional().default('INFO'),
})

// GET /admin/announcements — List global announcements
app.get('/announcements', async (c) => {
  try {
    await requireAuth(c)

    const announcements = await db.globalAnnouncement.findMany({
      orderBy: { createdAt: 'desc' },
      take: 20,
    })

    return c.json({ announcements })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// POST /admin/announcements — Create a global announcement (admin only)
app.post('/announcements', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const body = await c.req.json()
    const validation = validateBody(announcementSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { message, type } = validation.data

    const announcement = await db.globalAnnouncement.create({
      data: {
        message: message.trim(),
        type,
        createdBy: admin.id,
      },
    })

    return c.json({ announcement }, 201)
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// DELETE /admin/announcements — Delete a global announcement
app.delete('/announcements', async (c) => {
  try {
    await requireAdmin(c)

    const id = c.req.query('id')
    if (!id) {
      return c.json({ error: 'id required' }, 400)
    }

    await db.globalAnnouncement.delete({
      where: { id },
    })

    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Audit Logs ─────────────────────────────────────────────────────────────

// GET /admin/audit-logs
app.get('/audit-logs', async (c) => {
  try {
    await requireAdmin(c)

    const limit = parseInt(c.req.query('limit') || '20', 10)
    const offset = parseInt(c.req.query('offset') || '0', 10)
    const action = c.req.query('action')
    const entityType = c.req.query('entityType')
    const userId = c.req.query('userId')
    const search = c.req.query('search')
    const startDate = c.req.query('startDate')
    const endDate = c.req.query('endDate')

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const where: any = {}

    if (action && action !== 'ALL') {
      where.action = action
    }

    if (entityType && entityType !== 'ALL') {
      where.entityType = entityType
    }

    if (userId && userId !== 'ALL') {
      where.userId = userId
    }

    // Date range filter
    if (startDate || endDate) {
      where.createdAt = {}
      if (startDate) {
        where.createdAt.gte = new Date(startDate)
      }
      if (endDate) {
        where.createdAt.lte = new Date(endDate)
      }
    }

    // Search filter: search in action, details, entityType
    if (search && search.trim()) {
      const q = search.trim()
      where.OR = [
        { action: { contains: q, mode: 'insensitive' } },
        { details: { contains: q, mode: 'insensitive' } },
        { entityType: { contains: q, mode: 'insensitive' } },
        { entityId: { contains: q, mode: 'insensitive' } },
        { user: { fullName: { contains: q, mode: 'insensitive' } } },
        { user: { username: { contains: q, mode: 'insensitive' } } },
      ]
    }

    const [auditLogs, total] = await Promise.all([
      db.auditLog.findMany({
        where,
        include: {
          user: {
            select: {
              id: true,
              username: true,
              fullName: true,
              role: true,
              avatarUrl: true,
            },
          },
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      db.auditLog.count({ where }),
    ])

    // Get unique actions and entity types for filter dropdowns
    const [uniqueActions, uniqueEntityTypes, uniqueUsers] = await Promise.all([
      db.auditLog.findMany({
        select: { action: true },
        distinct: ['action'],
        orderBy: { action: 'asc' },
      }),
      db.auditLog.findMany({
        select: { entityType: true },
        distinct: ['entityType'],
        orderBy: { entityType: 'asc' },
      }),
      db.auditLog.findMany({
        where: { userId: { not: null } },
        select: { userId: true, user: { select: { id: true, username: true, fullName: true } } },
        distinct: ['userId'],
      }),
    ])

    return c.json({
      success: true,
      auditLogs,
      total,
      limit,
      offset,
      filters: {
        actions: uniqueActions.map(a => a.action),
        entityTypes: uniqueEntityTypes.map(e => e.entityType).filter(Boolean),
        users: uniqueUsers.map(u => u.user).filter(Boolean),
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Dashboard ──────────────────────────────────────────────────────────────

// GET /admin/dashboard
app.get('/dashboard', async (c) => {
  try {
    await requireAdmin(c)

    const todayStart = getTodayStart()
    const todayEnd = getTodayEnd()

    const [
      totalAgencies,
      activeQueues,
      dailyReservations,
      pendingTransactions,
      approvedTransactionRows,
      approvedSmsPurchaseRows,
      totalUsers,
      openSupportTickets,
      expiredSubscriptions,
      expiringSoonSubscriptions,
    ] = await Promise.all([
      db.agency.count({ where: { isActive: true } }),
      db.agency.count({ where: { isActive: true, isQueueOpen: true } }),
      db.reservation.count({
        where: { joinedAt: { gte: todayStart, lte: todayEnd } },
      }),
      db.transaction.count({ where: { status: 'PENDING' } }),
      // Task 2-a FIX 2: revenue = what was REALLY paid. Prisma cannot coalesce
      // inside _sum, so fetch the rows and reduce amountPaid ?? priceSnapshot
      // ?? amount — the same definition /analytics/payments uses.
      db.transaction.findMany({
        where: { status: { in: [...SETTLED_TRANSACTION_STATUSES] } },
        select: { amount: true, amountPaid: true, priceSnapshot: true },
      }),
      // Revenue parity fix (Agencies Management session): the home dashboard
      // revenue MUST match /analytics/payments, and the analytics endpoint
      // explicitly counts APPROVED SmsPurchase rows as real revenue ("SMS
      // pack purchases are REAL revenue" — admin.ts analytics/payments). The
      // home card was missing them, so it read lower than analytics.
      db.smsPurchase.findMany({
        where: { status: 'APPROVED' },
        select: { price: true },
      }),
      db.user.count({ where: { isActive: true } }),
      // Support desk: OPEN + IN_PROGRESS tickets awaiting admin action
      db.supportTicket.count({ where: { status: { in: ['OPEN', 'IN_PROGRESS'] } } }),
      // Agencies whose subscription has already expired (expiry date in the past)
      db.agency.count({
        where: {
          subscriptionExpiresAt: { lt: new Date(), not: null },
        },
      }),
      // Agencies whose subscription will expire within the next 7 days
      db.agency.count({
        where: {
          subscriptionExpiresAt: {
            gte: new Date(),
            lte: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
          },
        },
      }),
    ])

    // Get recent activity
    const recentActivity = await db.auditLog.findMany({
      take: 10,
      orderBy: { createdAt: 'desc' },
      include: {
        user: { select: { fullName: true, username: true } },
      },
    })

    const totalRevenue = approvedTransactionRows.reduce(
      (sum, t) => sum + (t.amountPaid ?? t.priceSnapshot ?? t.amount),
      0,
    )
      + approvedSmsPurchaseRows.reduce((sum, s) => sum + s.price, 0)

    return c.json({
      stats: {
        totalAgencies,
        activeQueues,
        dailyReservations,
        totalRevenue,
        pendingTransactions,
        totalUsers,
        openSupportTickets,
        expiredSubscriptions,
        expiringSoonSubscriptions,
      },
      recentActivity: recentActivity.map(log => ({
        id: log.id,
        action: log.action,
        entity: log.entityType || '',
        details: log.details || log.action,
        createdAt: log.createdAt.toISOString(),
      })),
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Export Agencies ─────────────────────────────────────────────────────────

// GET /admin/export/agencies
app.get('/export/agencies', async (c) => {
  try {
    await requireAdmin(c)

    const agencies = await db.agency.findMany({
      include: {
        owner: { select: { fullName: true, username: true, email: true, phoneNumber: true } },
        services: { select: { name: true, isActive: true } },
        _count: {
          select: { reservations: true, staff: true, transactions: true, favorites: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    })

    // Convert to CSV
    const headers = [
      'Name', 'Name (AR)', 'Code', 'Category', 'City', 'Wilaya',
      'Phone', 'Email', 'Website', 'Owner', 'Owner Email', 'Owner Phone',
      'Services Count', 'Active Services', 'Total Reservations',
      'Staff Count', 'Transactions', 'Favorites',
      'Subscription', 'Status', 'Is Active',
      'Working Hours', 'Created At',
    ]

    const rows = agencies.map((a) => [
      a.name,
      a.nameAr || '',
      a.customCode,
      a.category,
      a.city,
      a.wilaya,
      a.phone || '',
      a.email || '',
      a.website || '',
      a.owner.fullName,
      a.owner.email || '',
      a.owner.phoneNumber || '',
      a.services.length.toString(),
      a.services.filter((s) => s.isActive).length.toString(),
      a._count.reservations.toString(),
      a._count.staff.toString(),
      a._count.transactions.toString(),
      a._count.favorites.toString(),
      a.subscriptionTier,
      a.subscriptionStatus,
      a.isActive ? 'Yes' : 'No',
      `${a.workingHoursStart}-${a.workingHoursEnd}`,
      a.createdAt.toISOString().split('T')[0],
    ])

    const csvContent = [
      headers.join(','),
      ...rows.map((row) =>
        row.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(',')
      ),
    ].join('\n')

    return c.body(csvContent, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="agencies-export.csv"',
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Export Users ────────────────────────────────────────────────────────────

// GET /admin/export/users
app.get('/export/users', async (c) => {
  try {
    await requireAdmin(c)

    const users = await db.user.findMany({
      include: {
        _count: {
          select: { reservations: true, favorites: true, auditLogs: true, notifications: true },
        },
      },
      orderBy: { createdAt: 'desc' },
    })

    // Convert to CSV
    const headers = [
      'UID', 'Username', 'Full Name', 'Email', 'Phone', 'Role', 'Language',
      'Is Active', 'Free SMS', 'Reservations', 'Favorites',
      'Audit Logs', 'Notifications', 'Created At',
    ]

    const rows = users.map((u) => [
      u.uid || '',
      u.username,
      u.fullName,
      u.email || '',
      u.phoneNumber || '',
      u.role,
      u.language,
      u.isActive ? 'Yes' : 'No',
      u.freeSmsCount.toString(),
      u._count.reservations.toString(),
      u._count.favorites.toString(),
      u._count.auditLogs.toString(),
      u._count.notifications.toString(),
      u.createdAt.toISOString().split('T')[0],
    ])

    const csvContent = [
      headers.join(','),
      ...rows.map((row) =>
        row.map((cell) => `"${cell.replace(/"/g, '""')}"`).join(',')
      ),
    ].join('\n')

    return c.body(csvContent, 200, {
      'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="users-export.csv"',
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── FAQ (singular path) ────────────────────────────────────────────────────

const faqUpdateSchema = faqSchema.extend({
  id: z.string().min(1, 'FAQ ID is required'),
})

// GET /admin/faq
app.get('/faq', async (c) => {
  try {
    await requireAdmin(c)

    const faqs = await db.fAQ.findMany({
      orderBy: [{ order: 'asc' }, { createdAt: 'desc' }],
    })
    return c.json({ faqs })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// POST /admin/faq
app.post('/faq', async (c) => {
  try {
    await requireAdmin(c)

    const body = await c.req.json()
    const validation = validateBody(faqSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { question, answer, questionAr, answerAr, questionFr, answerFr, category, order, isActive } = validation.data

    const faq = await db.fAQ.create({
      data: {
        question,
        answer,
        questionAr: questionAr || null,
        answerAr: answerAr || null,
        questionFr: questionFr || null,
        answerFr: answerFr || null,
        category: category || 'GENERAL',
        order: order ?? 0,
        isActive: isActive ?? true,
      },
    })
    invalidateResponseCacheTag('faqs')

    return c.json({ faq }, 201)
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// PUT /admin/faq
app.put('/faq', async (c) => {
  try {
    await requireAdmin(c)

    const body = await c.req.json()
    const validation = validateBody(faqUpdateSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { id, question, answer, questionAr, answerAr, questionFr, answerFr, category, order, isActive } = validation.data

    const faq = await db.fAQ.update({
      where: { id },
      data: {
        ...(question !== undefined && { question }),
        ...(answer !== undefined && { answer }),
        ...(questionAr !== undefined && { questionAr }),
        ...(answerAr !== undefined && { answerAr }),
        ...(questionFr !== undefined && { questionFr }),
        ...(answerFr !== undefined && { answerFr }),
        ...(category !== undefined && { category }),
        ...(order !== undefined && { order }),
        ...(isActive !== undefined && { isActive }),
      },
    })
    invalidateResponseCacheTag('faqs')

    return c.json({ faq })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// DELETE /admin/faq
app.delete('/faq', async (c) => {
  try {
    await requireAdmin(c)

    const id = c.req.query('id')

    if (!id) {
      return c.json({ error: 'FAQ ID is required' }, 400)
    }

    await db.fAQ.delete({ where: { id } })
    invalidateResponseCacheTag('faqs')
    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── FAQs (plural path) ─────────────────────────────────────────────────────

const faqsUpdateSchema = faqSchema.extend({
  id: z.string().min(1, 'FAQ ID is required'),
})

// GET /admin/faqs — Get all FAQs (including inactive)
app.get('/faqs', async (c) => {
  try {
    await requireAdmin(c)

    const faqs = await db.fAQ.findMany({
      orderBy: { order: 'asc' },
    })
    return c.json({ faqs })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// POST /admin/faqs — Create new FAQ
app.post('/faqs', async (c) => {
  try {
    await requireAdmin(c)

    const body = await c.req.json()
    const validation = validateBody(faqSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { question, questionFr, questionAr, answer, answerFr, answerAr, category, order, isActive } = validation.data

    const faq = await db.fAQ.create({
      data: {
        question,
        questionFr: questionFr || null,
        questionAr: questionAr || null,
        answer,
        answerFr: answerFr || null,
        answerAr: answerAr || null,
        category: category || 'GENERAL',
        order: order ?? 0,
        isActive: isActive !== undefined ? isActive : true,
      },
    })
    invalidateResponseCacheTag('faqs')

    return c.json({ faq }, 201)
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// PUT /admin/faqs — Update FAQ
app.put('/faqs', async (c) => {
  try {
    await requireAdmin(c)

    const body = await c.req.json()
    const validation = validateBody(faqsUpdateSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { id, question, questionFr, questionAr, answer, answerFr, answerAr, category, order, isActive } = validation.data

    const existing = await db.fAQ.findUnique({ where: { id } })
    if (!existing) {
      return c.json({ error: 'FAQ not found' }, 404)
    }

    const faq = await db.fAQ.update({
      where: { id },
      data: {
        ...(question !== undefined && { question }),
        ...(questionFr !== undefined && { questionFr: questionFr || null }),
        ...(questionAr !== undefined && { questionAr: questionAr || null }),
        ...(answer !== undefined && { answer }),
        ...(answerFr !== undefined && { answerFr: answerFr || null }),
        ...(answerAr !== undefined && { answerAr: answerAr || null }),
        ...(category !== undefined && { category }),
        ...(order !== undefined && { order }),
        ...(isActive !== undefined && { isActive }),
      },
    })
    invalidateResponseCacheTag('faqs')

    return c.json({ faq })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// DELETE /admin/faqs — Delete FAQ
app.delete('/faqs', async (c) => {
  try {
    await requireAdmin(c)

    const body = await c.req.json()
    const { id } = body

    if (!id || typeof id !== 'string') {
      return c.json({ error: 'FAQ ID is required' }, 400)
    }

    const existing = await db.fAQ.findUnique({ where: { id } })
    if (!existing) {
      return c.json({ error: 'FAQ not found' }, 404)
    }

    await db.fAQ.delete({ where: { id } })
    invalidateResponseCacheTag('faqs')
    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── FAQs Seed ──────────────────────────────────────────────────────────────

const SEED_FAQS = [
  {
    question: 'How long does activation take?',
    questionFr: "Combien de temps prend l'activation ?",
    questionAr: 'كم يستغرق التفعيل؟',
    answer: 'Your account is typically activated within 1-2 business days after payment verification.',
    answerFr: 'Votre compte est généralement activé sous 1-2 jours ouvrables après vérification du paiement.',
    answerAr: 'يتم تفعيل حسابك عادة خلال 1-2 يوم عمل بعد التحقق من الدفع.',
    category: 'SUBSCRIPTION',
    order: 0,
  },
  {
    question: 'Can I change plans?',
    questionFr: 'Puis-je changer de forfait ?',
    questionAr: 'هل يمكنني تغيير الباقة؟',
    answer: 'Yes, you can upgrade at any time. The price difference will be prorated.',
    answerFr: 'Oui, vous pouvez passer à un forfait supérieur à tout moment. La différence sera calculée au prorata.',
    answerAr: 'نعم، يمكنك الترقية في أي وقت. سيتم احتساب فرق السعر بشكل نسبي.',
    category: 'SUBSCRIPTION',
    order: 1,
  },
  {
    question: 'What happens when my subscription expires?',
    questionFr: "Que se passe-t-il quand l'abonnement expire ?",
    questionAr: 'ماذا يحدث عند انتهاء الاشتراك؟',
    answer: 'Your account reverts to the free tier. All data is preserved for 30 days.',
    answerFr: 'Votre compte revient au forfait gratuit. Toutes les données sont conservées pendant 30 jours.',
    answerAr: 'يعود حسابك إلى الباقة المجانية. يتم الاحتفاظ بجميع البيانات لمدة 30 يوماً.',
    category: 'SUBSCRIPTION',
    order: 2,
  },
  {
    question: 'Is there a free trial?',
    questionFr: 'Y a-t-il un essai gratuit ?',
    questionAr: 'هل توجد فترة تجريبية مجانية؟',
    answer: 'Yes! All new accounts get a 14-day free trial of the Premium plan.',
    answerFr: "Oui ! Tous les nouveaux comptes bénéficient d'un essai gratuit de 14 jours du forfait Premium.",
    answerAr: 'نعم! جميع الحسابات الجديدة تحصل على تجربة مجانية لمدة 14 يوماً من باقة بريميوم.',
    category: 'SUBSCRIPTION',
    order: 3,
  },
  {
    question: 'Can I get a refund?',
    questionFr: 'Puis-je obtenir un remboursement ?',
    questionAr: 'هل يمكنني استرداد المبلغ؟',
    answer: "Refunds are available within 7 days of purchase if the service hasn't been used.",
    answerFr: "Le remboursement est disponible sous 7 jours après l'achat si le service n'a pas été utilisé.",
    answerAr: 'الاسترداد متاح خلال 7 أيام من الشراء إذا لم يتم استخدام الخدمة.',
    category: 'SUBSCRIPTION',
    order: 4,
  },
]

// POST /admin/faqs/seed
app.post('/faqs/seed', async (c) => {
  try {
    await requireAdmin(c)

    // Check if FAQs already exist
    const existingCount = await db.fAQ.count()
    if (existingCount > 0) {
      return c.json({ message: 'FAQs already seeded', count: existingCount })
    }

    const created = await db.$transaction(
      SEED_FAQS.map((faq) => db.fAQ.create({ data: faq }))
    )

    return c.json({ message: 'FAQs seeded successfully', count: created.length })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Loadtest Results ───────────────────────────────────────────────────────

// GET /admin/loadtest-results
app.get('/loadtest-results', async (c) => {
  try {
    await requireAdmin(c)

    const testsDir = path.join(process.cwd(), 'tests')

    let summaryText: string | null = null
    let reportJson: Record<string, unknown> | null = null

    // Read summary text file
    const summaryPath = path.join(testsDir, 'loadtest-summary-10k.txt')
    if (fs.existsSync(summaryPath)) {
      summaryText = fs.readFileSync(summaryPath, 'utf-8')
    }

    // Read JSON report
    const reportPath = path.join(testsDir, 'loadtest-report-10k.json')
    if (fs.existsSync(reportPath)) {
      try {
        const raw = fs.readFileSync(reportPath, 'utf-8')
        reportJson = JSON.parse(raw)
      } catch {
        // ignore parse errors
      }
    }

    // Also check for the basic loadtest results
    const basicSummaryPath = path.join(testsDir, 'loadtest-summary.txt')
    if (!summaryText && fs.existsSync(basicSummaryPath)) {
      summaryText = fs.readFileSync(basicSummaryPath, 'utf-8')
    }

    const basicReportPath = path.join(testsDir, 'loadtest-report.json')
    if (!reportJson && fs.existsSync(basicReportPath)) {
      try {
        const raw = fs.readFileSync(basicReportPath, 'utf-8')
        reportJson = JSON.parse(raw)
      } catch {
        // ignore parse errors
      }
    }

    const hasResults = !!(summaryText || reportJson)

    return c.json({
      success: true,
      hasResults,
      summary: summaryText,
      report: reportJson,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Payment Settings ───────────────────────────────────────────────────────

// GET /admin/payment-settings
app.get('/payment-settings', async (c) => {
  try {
    await requireAdmin(c)

    let settings = await db.paymentSettings.findFirst()
    if (!settings) {
      // Create default settings if none exist
      settings = await db.paymentSettings.create({ data: {} })
    }
    return c.json({ settings })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// PUT /admin/payment-settings
app.put('/payment-settings', async (c) => {
  try {
    await requireAdmin(c)

    let settings = await db.paymentSettings.findFirst()
    if (!settings) {
      settings = await db.paymentSettings.create({ data: {} })
    }

    const body = await c.req.json()
    const validation = validateBody(paymentSettingsSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const validatedData = validation.data

    const updated = await db.paymentSettings.update({
      where: { id: settings.id },
      data: {
        ...(validatedData.ccpEnabled !== undefined && { ccpEnabled: validatedData.ccpEnabled }),
        ...(validatedData.bankEnabled !== undefined && { bankEnabled: validatedData.bankEnabled }),
        ...(validatedData.electronicEnabled !== undefined && { electronicEnabled: validatedData.electronicEnabled }),
        ...(validatedData.ccpAccount !== undefined && { ccpAccount: validatedData.ccpAccount }),
        ...(validatedData.ccpKey !== undefined && { ccpKey: validatedData.ccpKey }),
        ...(validatedData.bankAccount !== undefined && { bankAccount: validatedData.bankAccount }),
        ...(validatedData.bankRib !== undefined && { bankRib: validatedData.bankRib }),
        ...(validatedData.bankName !== undefined && { bankName: validatedData.bankName }),
        ...(validatedData.ewalletNumber !== undefined && { ewalletNumber: validatedData.ewalletNumber }),
        // r21-6 — display-safe transfer details + BaridiMob. Nullable strings:
        // '' from the UI normalizes to null so the public endpoint falls back
        // to the i18n placeholder instructions.
        ...(validatedData.ccpHolderName !== undefined && { ccpHolderName: validatedData.ccpHolderName || null }),
        ...(validatedData.ccpAddress !== undefined && { ccpAddress: validatedData.ccpAddress || null }),
        ...(validatedData.bankHolderName !== undefined && { bankHolderName: validatedData.bankHolderName || null }),
        ...(validatedData.bankAddress !== undefined && { bankAddress: validatedData.bankAddress || null }),
        ...(validatedData.baridiMobEnabled !== undefined && { baridiMobEnabled: validatedData.baridiMobEnabled }),
        ...(validatedData.baridiMobNumber !== undefined && { baridiMobNumber: validatedData.baridiMobNumber || null }),
      },
    })

    // Performance Round — checkout clients read /api/payment-settings (60s
    // TTL): new account details must be visible right away.
    invalidateResponseCacheTag('payment-settings')

    return c.json({ settings: updated })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Performance ────────────────────────────────────────────────────────────

// GET /admin/performance
app.get('/performance', async (c) => {
  try {
    await requireAdmin(c)

    const todayStart = getTodayStart()
    const todayEnd = getTodayEnd()

    // ── Database stats (parallel queries) ──
    const [
      totalUsers,
      totalAgencies,
      totalReservations,
      activeReservations,
      totalNotifications,
      totalAuditLogs,
    ] = await Promise.all([
      db.user.count(),
      db.agency.count(),
      db.reservation.count(),
      db.reservation.count({ where: { status: { in: ['WAITING', 'CALLED'] } } }),
      db.notification.count(),
      db.auditLog.count(),
    ])

    // ── Queue stats ──
    const [totalOpenQueues, totalWaitingCustomers, totalCalledCustomers] = await Promise.all([
      db.agency.count({ where: { isQueueOpen: true, isActive: true } }),
      db.reservation.count({ where: { status: 'WAITING' } }),
      db.reservation.count({ where: { status: 'CALLED' } }),
    ])

    // Queue sizes per open agency
    const queueSizes = await db.reservation.groupBy({
      by: ['agencyId'],
      where: { status: { in: ['WAITING', 'CALLED'] } },
      _count: { id: true },
    })
    const queueSizeValues = queueSizes.map((q) => q._count.id)
    const avgQueueSize = queueSizeValues.length > 0
      ? queueSizeValues.reduce((a, b) => a + b, 0) / queueSizeValues.length
      : 0
    const maxQueueSize = queueSizeValues.length > 0 ? Math.max(...queueSizeValues) : 0

    // Queues by category
    const agenciesByCategory = await db.agency.findMany({
      where: { isQueueOpen: true, isActive: true },
      select: { id: true, category: true },
    })
    const categoryMap = new Map<string, { open: number; waiting: number }>()
    for (const agency of agenciesByCategory) {
      const cat = agency.category || 'Other'
      if (!categoryMap.has(cat)) {
        categoryMap.set(cat, { open: 0, waiting: 0 })
      }
      categoryMap.get(cat)!.open += 1
    }
    // Count waiting per category
    const waitingByCategory = await db.reservation.groupBy({
      by: ['agencyId'],
      where: { status: 'WAITING' },
      _count: { id: true },
    })
    const agencyIdToCategory = new Map(agenciesByCategory.map((a) => [a.id, a.category || 'Other']))
    for (const wbc of waitingByCategory) {
      const cat = agencyIdToCategory.get(wbc.agencyId) || 'Other'
      if (categoryMap.has(cat)) {
        categoryMap.get(cat)!.waiting += wbc._count.id
      }
    }
    const queuesByCategory: Record<string, { open: number; waiting: number }> = {}
    for (const [cat, data] of categoryMap) {
      queuesByCategory[cat] = data
    }

    // ── Today's activity ──
    const [todayJoins, todayCompletions, todayCancellations] = await Promise.all([
      db.reservation.count({
        where: { joinedAt: { gte: todayStart, lte: todayEnd } },
      }),
      db.reservation.count({
        where: { completedAt: { gte: todayStart, lte: todayEnd }, status: 'COMPLETED' },
      }),
      db.reservation.count({
        where: { cancelledAt: { gte: todayStart, lte: todayEnd }, status: 'CANCELLED' },
      }),
    ])

    // Estimate avg wait time from completed reservations today
    const completedToday = await db.reservation.findMany({
      where: {
        completedAt: { gte: todayStart, lte: todayEnd },
        status: 'COMPLETED',
        calledAt: { not: null },
      },
      select: { joinedAt: true, calledAt: true },
      take: 100,
    })
    let avgWaitTime = 0
    if (completedToday.length > 0) {
      const totalWaitMs = completedToday.reduce((acc, r) => {
        if (r.calledAt) {
          return acc + (new Date(r.calledAt).getTime() - new Date(r.joinedAt).getTime())
        }
        return acc
      }, 0)
      avgWaitTime = Math.max(0, Math.round(totalWaitMs / completedToday.length / 1000 / 60)) // minutes
    }

    // ── Database file size (SQLite) ──
    let dbSizeBytes = 0
    try {
      const dbUrl = process.env.DATABASE_URL || ''
      const dbPathMatch = dbUrl.match(/file:(.+)/)
      const dbPath = dbPathMatch ? dbPathMatch[1] : path.join(process.cwd(), 'db', 'dev.db')
      if (fs.existsSync(dbPath)) {
        const stats = fs.statSync(dbPath)
        dbSizeBytes = stats.size
      }
    } catch {
      // ignore
    }

    // ── System info ──
    const memoryUsage = process.memoryUsage()

    return c.json({
      success: true,
      performance: {
        database: {
          totalUsers,
          totalAgencies,
          totalReservations,
          activeReservations,
          totalNotifications,
          totalAuditLogs,
          dbSizeBytes,
        },
        queues: {
          totalOpenQueues,
          totalWaitingCustomers,
          totalCalledCustomers,
          avgQueueSize: Math.round(avgQueueSize * 10) / 10,
          maxQueueSize,
          queuesByCategory,
        },
        today: {
          joins: todayJoins,
          completions: todayCompletions,
          cancellations: todayCancellations,
          avgWaitTime,
        },
        system: {
          uptime: process.uptime(),
          memoryUsage: {
            rss: memoryUsage.rss,
            heapTotal: memoryUsage.heapTotal,
            heapUsed: memoryUsage.heapUsed,
            external: memoryUsage.external,
            arrayBuffers: memoryUsage.arrayBuffers,
          },
          nodeVersion: process.version,
          platform: process.platform,
          cpus: os.cpus().length,
        },
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── SMS Settings (Task 2-a FIX 3 — admin-dashboard.tsx SMS tab contract) ───
//
// The SUPER_ADMIN dashboard calls GET /api/admin/sms-settings on mount, saves
// via PUT (an echoed-back MASKED apiKey is treated as "no change"), and POSTs
// { phoneNumber } (send test) / { action: 'validate' } (gateway check). The
// routes previously did not exist → 404s + a dead SMS tab. Response shapes
// mirror the frontend interfaces EXACTLY (top-level keys — the dashboard does
// NOT unwrap a { success, data } envelope here, same convention as
// /admin/payment-settings):
//   settings: SmsSettingsData (id/provider/apiUrl/apiKey/senderName/enabled/
//             smsPerReminder/maxSmsPerDay/testPhoneNumber/updatedAt/createdAt)
//   stats:    SmsUsageStats (sentToday/sentThisWeek/sentThisMonth/totalSent/
//             failedToday)
//   recentLogs: SmsLogItem[] (id/phoneNumber/message/status/provider/
//             errorMessage/createdAt — 20 newest)
//   providers: SmsProviderInfo[] (id/name/description/defaultApiUrl/
//             senderIdSupport/docsUrl)

/** Mask everything but the last 4 chars; always ≥4 bullets so the frontend's `includes('••••')` round-trip check matches. */
function maskSmsApiKeyForAdmin(key: string): string {
  if (!key) return ''
  if (key.length <= 4) return '••••'
  return '•'.repeat(Math.max(4, key.length - 4)) + key.slice(-4)
}

/** Providers for the SMS tab, from the Task-22 registry (SMS channel only). */
function smsProviderInfos(): Array<{ id: string; name: string; description: string; defaultApiUrl: string; senderIdSupport: boolean; docsUrl: string }> {
  return [PROVIDER_REGISTRY.SMS].map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    defaultApiUrl: p.defaultApiUrl,
    senderIdSupport: p.fields.some((f) => f.target === 'senderId'),
    docsUrl: p.docsUrl,
  }))
}

function serializeSmsSettings(settings: {
  id: string
  provider: string
  apiUrl: string
  apiKey: string
  senderName: string
  enabled: boolean
  smsPerReminder: number
  maxSmsPerDay: number
  testPhoneNumber: string | null
  updatedAt: Date
  createdAt: Date
}) {
  return {
    id: settings.id,
    provider: settings.provider,
    apiUrl: settings.apiUrl,
    apiKey: maskSmsApiKeyForAdmin(settings.apiKey),
    senderName: settings.senderName,
    enabled: settings.enabled,
    smsPerReminder: settings.smsPerReminder,
    maxSmsPerDay: settings.maxSmsPerDay,
    testPhoneNumber: settings.testPhoneNumber,
    updatedAt: settings.updatedAt.toISOString(),
    createdAt: settings.createdAt.toISOString(),
  }
}

/** Full GET payload ({ settings, stats, recentLogs, providers }) — reused by PUT/POST so the dashboard can refresh its state in one round-trip. */
async function buildSmsSettingsResponse(settings: Awaited<ReturnType<typeof getSmsSettings>>) {
  const [stats, recentLogs] = await Promise.all([
    getSmsUsageStats(),
    db.smsLog.findMany({
      orderBy: { createdAt: 'desc' },
      take: 20,
      select: { id: true, phoneNumber: true, message: true, status: true, provider: true, errorMessage: true, createdAt: true },
    }),
  ])
  return {
    settings: serializeSmsSettings(settings),
    stats,
    recentLogs: recentLogs.map((log) => ({
      id: log.id,
      phoneNumber: log.phoneNumber,
      message: log.message,
      status: log.status,
      provider: log.provider,
      errorMessage: log.errorMessage,
      createdAt: log.createdAt.toISOString(),
    })),
    providers: smsProviderInfos(),
  }
}

// Task 2-a: the stale smsSettingsSchema in lib/validations.ts still carries the
// 8 removed legacy providers and lacks the limit/test-phone fields, so this
// route validates inline (per task instructions) against what the dashboard
// actually sends.
const adminSmsSettingsUpdateSchema = z.object({
  provider: z.string().min(1).max(50).optional(),
  apiUrl: z.string().max(500).optional(),
  apiKey: z.string().max(500).optional(),
  senderName: z.string().max(50).optional(),
  enabled: z.boolean().optional(),
  smsPerReminder: z.number().int().min(1).max(10).optional(),
  maxSmsPerDay: z.number().int().min(0).max(10000).optional(),
  testPhoneNumber: z.string().max(30).nullable().optional(),
})

// GET /admin/sms-settings
app.get('/sms-settings', async (c) => {
  try {
    await requireAdmin(c)
    const settings = await getSmsSettings() // creates the default row if missing (same as lib/sms-service)
    return c.json(await buildSmsSettingsResponse(settings))
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// PUT /admin/sms-settings
app.put('/sms-settings', async (c) => {
  try {
    const admin = await requireAdmin(c)

    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ success: false, error: 'Invalid JSON body' }, 400)
    }
    const validation = validateBody(adminSmsSettingsUpdateSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }
    const data = validation.data

    const settings = await getSmsSettings()

    const apiKeyChanged = data.apiKey !== undefined && !data.apiKey.includes('••••')

    const updated = await db.smsSettings.update({
      where: { id: settings.id },
      data: {
        ...(data.provider !== undefined && { provider: data.provider }),
        ...(data.apiUrl !== undefined && { apiUrl: data.apiUrl }),
        ...(data.senderName !== undefined && { senderName: data.senderName }),
        ...(data.enabled !== undefined && { enabled: data.enabled }),
        ...(data.smsPerReminder !== undefined && { smsPerReminder: data.smsPerReminder }),
        ...(data.maxSmsPerDay !== undefined && { maxSmsPerDay: data.maxSmsPerDay }),
        ...(data.testPhoneNumber !== undefined && { testPhoneNumber: data.testPhoneNumber }),
        // A masked key echoed back (contains '••••') means "unchanged" — keep the stored value.
        ...(apiKeyChanged && { apiKey: data.apiKey }),
      },
    })

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'SMS_SETTINGS_UPDATED',
        entityType: 'SMS_SETTINGS',
        entityId: updated.id,
        details: JSON.stringify({
          provider: updated.provider,
          enabled: updated.enabled,
          apiKeyChanged,
        }),
      },
    }).catch(() => {})

    return c.json(await buildSmsSettingsResponse(updated))
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /admin/sms-settings — the dashboard's two SMS-tab buttons:
//   { phoneNumber }     → send a test SMS (lib/sms-service testSms)
//   { action:'validate' } → gateway config check (lib/sms-service validateGatewayConnection)
app.post('/sms-settings', async (c) => {
  try {
    const admin = await requireAdmin(c)

    let body: { phoneNumber?: unknown; action?: unknown }
    try {
      body = await c.req.json()
    } catch {
      return c.json({ success: false, error: 'Invalid JSON body' }, 400)
    }

    if (body.action === 'validate') {
      const result = await validateGatewayConnection()
      return c.json(result) // { valid, error?, provider } — dashboard checks data.valid
    }

    const phoneNumber = typeof body.phoneNumber === 'string' ? body.phoneNumber.trim() : ''
    if (!phoneNumber) {
      return c.json({ success: false, error: 'phoneNumber is required' }, 400)
    }

    const result = await testSms(phoneNumber)
    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'SMS_SEND',
        entityType: 'SMS_SETTINGS',
        entityId: result.logId ?? 'test',
        details: JSON.stringify({ phoneNumber, success: result.success, error: result.error ?? null }),
      },
    }).catch(() => {})

    if (!result.success) {
      return c.json({ success: false, error: result.error ?? 'SMS_SEND_FAILED' }, 400)
    }
    return c.json({ success: true, logId: result.logId })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Stats ──────────────────────────────────────────────────────────────────

// GET /admin/stats
app.get('/stats', async (c) => {
  try {
    await requireAdmin(c)

    const today = new Date()
    today.setHours(0, 0, 0, 0)

    // Run all queries in parallel for performance
    const [
      totalAgencies,
      activeQueues,
      todayReservations,
      totalRevenue,
      pendingTransactions,
      totalUsers,
      totalReservations,
      smsPurchaseRevenue,
    ] = await Promise.all([
      // Total agencies
      db.agency.count({
        where: { isActive: true },
      }),

      // Active queues (agencies with isQueueOpen and not paused)
      db.queueSettings.count({
        where: { isPaused: false },
      }),

      // Today's reservations
      db.reservation.count({
        where: {
          joinedAt: { gte: today },
        },
      }),

      // Total revenue (settled transactions — manual APPROVED + Chargily COMPLETED)
      db.transaction.aggregate({
        where: { status: { in: [...SETTLED_TRANSACTION_STATUSES] } },
        _sum: { amount: true },
      }),

      // Pending transactions count
      db.transaction.count({
        where: { status: 'PENDING' },
      }),

      // Total users
      db.user.count(),

      // Total reservations
      db.reservation.count(),

      // ALL-transactions mandate — SMS pack purchases are revenue too.
      // APPROVED is the settled status for SmsPurchase (Chargily + manual).
      db.smsPurchase.aggregate({
        where: { status: 'APPROVED' },
        _sum: { price: true },
      }),
    ])

    // Get recent reservations for today
    const recentReservations = await db.reservation.findMany({
      where: {
        joinedAt: { gte: today },
      },
      orderBy: { joinedAt: 'desc' },
      take: 5,
      include: {
        agency: {
          select: { name: true },
        },
        service: {
          select: { name: true },
        },
      },
    })

    return c.json({
      success: true,
      stats: {
        totalAgencies,
        activeQueues,
        todayReservations,
        // ALL-transactions mandate — settled subscription revenue + settled
        // SMS pack revenue (APPROVED purchases), so the admin tile matches
        // the revenue analytics (which include both).
        totalRevenue: (totalRevenue._sum.amount || 0) + (smsPurchaseRevenue._sum.price || 0),
        pendingTransactions,
        totalUsers,
        totalReservations,
        recentReservations,
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Transactions ───────────────────────────────────────────────────────────

const reviewTransactionSchema = z.object({
  action: z.enum(['approve', 'reject'], { message: 'Action must be "approve" or "reject"' }),
  reason: z.string().max(500).optional(),
})

// POST /admin/transactions/:id — Review (approve/reject) a transaction
app.post('/transactions/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const id = c.req.param('id')
    const body = await c.req.json()
    const validation = validateBody(reviewTransactionSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { action, reason } = validation.data

    const transaction = await db.transaction.findUnique({ where: { id } })
    if (!transaction) return c.json({ error: 'Transaction not found' }, 404)

    if (transaction.status !== 'PENDING') {
      return c.json(
        { error: `Transaction already ${transaction.status.toLowerCase()}` },
        400
      )
    }

    // Gateway-owned payments (Chargily online checkout — providerRef set) can
    // NEVER be approved/rejected here: an admin must not confirm a charge the
    // gateway has not settled. Manual approve/reject stays for manual receipt
    // payments only; online rows are reconciled through the gateway via
    // POST /admin/transactions/:id/reconcile (verify / mark-settled / mark-failed).
    if (transaction.providerRef) {
      return c.json(
        { error: 'This is an online (Chargily) payment — use the gateway reconciliation actions instead' },
        400
      )
    }

    const newStatus = action === 'approve' ? 'APPROVED' : 'REJECTED'

    const updated = await db.transaction.update({
      where: { id },
      data: {
        status: newStatus,
        reviewedBy: admin.id,
        reviewedAt: new Date(),
        rejectionReason: action === 'reject' ? reason : null,
      },
      include: {
        agency: {
          select: {
            id: true,
            name: true,
            customCode: true,
            subscriptionTier: true,
            subscriptionStatus: true,
          },
        },
      },
    })

    if (action === 'approve') {
      // ─── Chargily HARDWARE transactions ──────────────────────────────
      // Device payments (type=HARDWARE) are not subscriptions: approving
      // one must NOT touch the agency's subscription tier/status. The
      // Chargily webhook settles them automatically; this manual path only
      // exists as an override — it approves the linked hardware order too.
      if (transaction.type === 'HARDWARE') {
        if (transaction.hardwareOrderId) {
          const hwOrder = await db.hardwareOrder.findUnique({
            where: { id: transaction.hardwareOrderId },
          })
          if (hwOrder && hwOrder.status === 'PENDING') {
            await db.hardwareOrder.update({
              where: { id: hwOrder.id },
              data: { status: 'APPROVED' },
            })
          }
        }
        return c.json({ success: true, transaction: updated })
      }

      // ─── Phase: Subscription expiry ───────────────────────────────────
      // Look up the plan to get the billing cycle, then compute the expiry
      // date. ONE_TIME plans never expire (null), MONTHLY = +30 days,
      // YEARLY = +365 days. Also stamps the start of the new period.
      //
      // Period-discount extension: when the agency paid for an extended
      // billing period (3/6/12/24 months via /subscription/pay), the period
      // is encoded in transaction.planName as a `(${period}m)` suffix.
      // We recover it here and use it to compute the exact expiry
      // (now + period months) — overriding the plan's default billingCycle.
      const planRecord = await db.subscriptionPlan.findFirst({
        where: { name: transaction.plan, isActive: true },
      })

      // Parse period from the planName snapshot (e.g. "PREMIUM (3m)" → 3).
      // Falls back to 1 (monthly) when no suffix is present.
      const periodMatch = transaction.planName?.match(/\((\d+)m\)$/)
      const period = periodMatch ? parseInt(periodMatch[1], 10) : 1

      const now = new Date()
      let subscriptionExpiresAt: Date | null = null

      if (period > 1) {
        // Extended billing period — add `period` months to today.
        subscriptionExpiresAt = new Date(now)
        subscriptionExpiresAt.setMonth(subscriptionExpiresAt.getMonth() + period)
      } else if (planRecord) {
        // Default monthly/yearly/one-time behaviour (backward compatible).
        switch (planRecord.billingCycle) {
          case 'MONTHLY':
            subscriptionExpiresAt = new Date(now)
            subscriptionExpiresAt.setDate(subscriptionExpiresAt.getDate() + 30)
            break
          case 'YEARLY':
            subscriptionExpiresAt = new Date(now)
            subscriptionExpiresAt.setDate(subscriptionExpiresAt.getDate() + 365)
            break
          case 'ONE_TIME':
            subscriptionExpiresAt = null // No expiry
            break
          default:
            subscriptionExpiresAt = new Date(now)
            subscriptionExpiresAt.setDate(subscriptionExpiresAt.getDate() + 30) // Default to monthly
        }
      }

      // ── Upgrade / early-renewal stacking (proration counterpart) ──
      // The receipt/checkout flow does NOT touch subscriptionExpiresAt, so
      // it still holds the current window at approval time. When that window
      // is still active, the approved term STACKS on top of the remaining
      // days instead of discarding them (mirrors chargily-fulfill.ts).
      const currentAgency = await db.agency.findUnique({
        where: { id: transaction.agencyId },
        select: { subscriptionStartsAt: true, subscriptionExpiresAt: true },
      })
      const baseExpiry = currentAgency?.subscriptionExpiresAt ?? null
      const stillActive = !!baseExpiry && baseExpiry.getTime() > now.getTime()

      if (subscriptionExpiresAt && stillActive && baseExpiry) {
        const stacked = new Date(baseExpiry)
        stacked.setTime(stacked.getTime() + (subscriptionExpiresAt.getTime() - now.getTime()))
        subscriptionExpiresAt = stacked
      }

      await db.agency.update({
        where: { id: transaction.agencyId },
        data: {
          subscriptionStatus: 'ACTIVE',
          subscriptionTier: transaction.plan,
          subscriptionPlanId: planRecord?.id || undefined,
          subscriptionStartsAt: stillActive ? (currentAgency?.subscriptionStartsAt ?? now) : now,
          subscriptionExpiresAt,
        },
      })
    } else {
      // Rejected - reset agency subscription status
      await db.agency.update({
        where: { id: transaction.agencyId },
        data: {
          subscriptionStatus: 'INACTIVE',
        },
      })
    }

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: action === 'approve' ? 'PAYMENT_APPROVE' : 'PAYMENT_REJECT',
        entityType: 'TRANSACTION',
        entityId: id,
        details: JSON.stringify({ plan: transaction.plan, amount: transaction.amount, reason }),
      },
    }).catch(() => {})

    // Approve/reject flips the agency subscription state that the public
    // revenue tiles (/api/stats) and the agency directory display — drop
    // their cached responses immediately (mirrors the reconcile endpoint).
    invalidateResponseCacheTag('stats', 'agencies')

    // Billing: issue the legal invoice when a manual (receipt) subscription
    // payment is approved (best-effort — backfillable via /api/billing).
    if (action === 'approve' && transaction.type !== 'HARDWARE') {
      try {
        await ensureInvoiceForTransaction(id, { issuedBy: `ADMIN:${admin.id}` })
      } catch (err) {
        console.warn('[admin] Failed to issue invoice for approved transaction:', err)
      }
    }

    // 0.6.81 — admin manual review outcome in the tx stream.
    appendTxEvent({
      stage: action === 'approve' ? 'manual_approved' : 'manual_rejected',
      message: `Manual ${transaction.type === 'HARDWARE' ? 'hardware' : 'subscription'} payment ${action === 'approve' ? 'APPROVED' : 'REJECTED'} by admin — ${transaction.amount} DA${action === 'reject' && reason ? ` (${reason.slice(0, 120)})` : ''}`,
      level: action === 'approve' ? 'info' : 'warn',
      data: { plan: transaction.plan, adminId: admin.id, adminUsername: admin.username, reason: reason || null, subscriptionActivated: action === 'approve' && transaction.type !== 'HARDWARE' },
      identity: { agencyId: transaction.agencyId, role: 'SERVER' },
      ref: transaction.id,
      txType: transaction.type === 'HARDWARE' ? 'hardware' : 'subscription',
      status: action === 'approve' ? 'APPROVED' : 'REJECTED',
      amount: transaction.amount,
      method: transaction.paymentMethod,
    })

    return c.json({ success: true, transaction: updated })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Online (Chargily) payment reconciliation ───────────────────────────────
//
// POST /admin/transactions/:id/reconcile — admin actions on gateway-owned
// payments. The gateway owns the payment lifecycle: admins can NEVER
// "approve" an unpaid charge. Only real gateway states may be reconciled:
//
//   verify        → query the LIVE Chargily checkout and apply its true
//                   state through the idempotent fulfillment path (the same
//                   code the webhook and the poll fallback run). Pure read +
//                   settle — the honest default button.
//   mark-settled  → confirm settlement. Refused (409) while the gateway still
//                   reports 'pending' or reports 'failed'. When the gateway
//                   answers 'paid' the normal fulfillment runs; when the
//                   gateway is UNREACHABLE a documented manual override is
//                   allowed (reconciledBy/At stamped, webhookVerified=false,
//                   audit-logged with override:true) so a lost webhook + dead
//                   gateway API can still be closed out after the admin
//                   verified the payment in the Chargily dashboard.
//   mark-failed   → mirror image for closing abandoned payments. Same rules.

const reconcileTransactionSchema = z.object({
  action: z.enum(['verify', 'mark-settled', 'mark-failed'], {
    message: 'Action must be "verify", "mark-settled" or "mark-failed"',
  }),
  reason: z.string().max(500).optional(),
})

app.post('/transactions/:id/reconcile', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const id = c.req.param('id')
    const body = await c.req.json().catch(() => ({}))
    const validation = validateBody(reconcileTransactionSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }
    const { action, reason } = validation.data

    const transaction = await db.transaction.findUnique({
      where: { id },
      include: {
        agency: { select: { id: true, name: true, subscriptionStatus: true, subscriptionStartsAt: true, subscriptionExpiresAt: true } },
      },
    })
    if (!transaction) return c.json({ success: false, error: 'Transaction not found' }, 404)

    // Online payments only — manual receipt rows have no gateway reference.
    if (!transaction.providerRef) {
      return c.json({ success: false, error: 'This transaction is a manual payment — use approve/reject instead' }, 400)
    }

    // ── Live gateway check (shared by all three actions) ──
    type LiveCheck =
      | { ok: true; live: FulfillmentCheckout; normalized: 'pending' | 'paid' | 'failed' }
      | { ok: false; error: string }

    const liveCheck = async (): Promise<LiveCheck> => {
      try {
        const checkout = await getCheckoutStatus(transaction.providerRef as string)
        return { ok: true, live: checkout as unknown as FulfillmentCheckout, normalized: normalizeChargilyStatus(checkout.status) }
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) }
      }
    }

    const refetchTransaction = () =>
      db.transaction.findUnique({
        where: { id },
        include: {
          agency: { select: { id: true, name: true, customCode: true, subscriptionTier: true, subscriptionStatus: true } },
        },
      })

    // Manual override settlement (gateway unreachable) — mirrors the
    // webhook fulfillment's DB writes without touching lib code:
    // subscription term stacking included, so an override never discards
    // paid days of an active window.
    const applyManualSettled = async () => {
      await db.transaction.update({
        where: { id: transaction.id },
        data: {
          status: 'COMPLETED',
          amountPaid: transaction.amount,
          webhookVerified: false,
          reviewedAt: new Date(),
          reconciledAt: new Date(),
          reconciledBy: admin.id,
          version: { increment: 1 },
        },
      })

      if (transaction.type !== 'HARDWARE') {
        const planRecord = await db.subscriptionPlan.findFirst({
          where: { name: transaction.plan, isActive: true },
        })
        const periodMatch = transaction.planName?.match(/\((\d+)m\)$/)
        const period = periodMatch ? parseInt(periodMatch[1], 10) : 1
        const now = new Date()
        let termExpiry: Date | null = null
        if (period > 1) {
          termExpiry = new Date(now)
          termExpiry.setMonth(termExpiry.getMonth() + period)
        } else {
          switch (planRecord?.billingCycle) {
            case 'YEARLY':
              termExpiry = new Date(now); termExpiry.setDate(termExpiry.getDate() + 365); break
            case 'ONE_TIME':
              termExpiry = null; break
            case 'MONTHLY':
            default:
              termExpiry = new Date(now); termExpiry.setDate(termExpiry.getDate() + 30); break
          }
        }
        const stillActive = !!transaction.agency.subscriptionExpiresAt && transaction.agency.subscriptionExpiresAt.getTime() > now.getTime()
        const base = stillActive ? (transaction.agency.subscriptionExpiresAt as Date) : now
        let subscriptionExpiresAt = termExpiry
        if (termExpiry && stillActive) {
          const stacked = new Date(base)
          stacked.setTime(stacked.getTime() + (termExpiry.getTime() - now.getTime()))
          subscriptionExpiresAt = stacked
        }
        await db.agency.update({
          where: { id: transaction.agencyId },
          data: {
            subscriptionStatus: 'ACTIVE',
            subscriptionTier: transaction.plan,
            subscriptionPlanId: planRecord?.id || undefined,
            subscriptionStartsAt: stillActive ? (transaction.agency.subscriptionStartsAt ?? now) : now,
            subscriptionExpiresAt,
          },
        })
      } else if (transaction.hardwareOrderId) {
        const hwOrder = await db.hardwareOrder.findUnique({ where: { id: transaction.hardwareOrderId } })
        if (hwOrder && hwOrder.status === 'PENDING') {
          await db.hardwareOrder.update({ where: { id: hwOrder.id }, data: { status: 'APPROVED', webhookVerified: false } })
        }
      }
    }

    const applyManualFailed = async () => {
      await db.transaction.update({
        where: { id: transaction.id },
        data: {
          status: 'FAILED',
          webhookVerified: false,
          rejectionReason: reason || 'Manually reconciled as failed by admin (gateway unreachable)',
          reconciledAt: new Date(),
          reconciledBy: admin.id,
          version: { increment: 1 },
        },
      })
      // Mirror fulfillCheckoutFailed: only demote agencies that the checkout
      // creation flipped to PENDING — never downgrade an ACTIVE subscription.
      if (transaction.agency.subscriptionStatus === 'PENDING') {
        await db.agency.update({
          where: { id: transaction.agencyId },
          data: { subscriptionStatus: 'INACTIVE' },
        })
      }
    }

    const auditAndInvalidate = async (details: Record<string, unknown>) => {
      void db.auditLog.create({
        data: {
          userId: admin.id,
          action: 'PAYMENT_RECONCILE',
          entityType: 'TRANSACTION',
          entityId: id,
          details: JSON.stringify({ action, providerRef: transaction.providerRef, ...details }),
        },
      }).catch(() => {})
      // Public revenue tiles (/api/stats) and the agency directory carry
      // settlement state — drop their cached responses immediately.
      invalidateResponseCacheTag('stats', 'agencies')
    }

    if (action === 'verify') {
      const check = await liveCheck()
      if (!check.ok) {
        return c.json({ success: false, error: 'Gateway unreachable', detail: check.error }, 502)
      }
      let applied: Awaited<ReturnType<typeof fulfillCheckoutPaid>> = { handled: false }
      if (check.normalized === 'paid') {
        applied = await fulfillCheckoutPaid(check.live, 'poll')
      } else if (check.normalized === 'failed') {
        applied = await fulfillCheckoutFailed(check.live, 'poll')
      }
      await auditAndInvalidate({ outcome: check.normalized, applied, source: 'verify' })
      return c.json({
        success: true,
        live: {
          checkoutId: check.live.id,
          status: check.live.status,
          normalized: check.normalized,
          paymentMethod: (check.live as { payment_method?: string | null }).payment_method ?? null,
        },
        applied,
        transaction: await refetchTransaction(),
      })
    }

    if (action === 'mark-settled') {
      const check = await liveCheck()
      if (check.ok) {
        // Gateway answered — only REAL states may be reconciled.
        if (check.normalized === 'pending') {
          return c.json({ success: false, error: 'Gateway still reports this checkout as pending — an unpaid charge cannot be settled', live: { status: check.live.status, normalized: check.normalized } }, 409)
        }
        if (check.normalized === 'failed') {
          return c.json({ success: false, error: 'Gateway reports this checkout as failed — use mark-failed instead', live: { status: check.live.status, normalized: check.normalized } }, 409)
        }
        // paid → settle through the standard idempotent fulfillment.
        const applied = await fulfillCheckoutPaid(check.live, 'poll')
        await auditAndInvalidate({ outcome: 'paid', applied, source: 'mark-settled', gatewayConfirmed: true })
        return c.json({ success: true, gatewayConfirmed: true, live: { status: check.live.status, normalized: check.normalized }, applied, transaction: await refetchTransaction() })
      }
      // Gateway unreachable — documented manual override (never for unpaid).
      if (transaction.status !== 'PENDING') {
        return c.json({ success: false, error: `Transaction already ${transaction.status.toLowerCase()}` }, 409)
      }
      await applyManualSettled()
      await auditAndInvalidate({ outcome: 'completed', source: 'mark-settled', override: true, gatewayError: check.error, reason })
      return c.json({ success: true, override: true, gatewayError: check.error, transaction: await refetchTransaction() })
    }

    // action === 'mark-failed'
    const check = await liveCheck()
    if (check.ok) {
      if (check.normalized === 'pending') {
        return c.json({ success: false, error: 'Gateway still reports this checkout as pending — a charge that may still complete cannot be failed. Verify again later.', live: { status: check.live.status, normalized: check.normalized } }, 409)
      }
      if (check.normalized === 'failed') {
        const applied = await fulfillCheckoutFailed(check.live, 'poll')
        await auditAndInvalidate({ outcome: 'failed', applied, source: 'mark-failed', gatewayConfirmed: true })
        return c.json({ success: true, gatewayConfirmed: true, live: { status: check.live.status, normalized: check.normalized }, applied, transaction: await refetchTransaction() })
      }
      // Gateway says paid — refusing to fail a real payment.
      return c.json({ success: false, error: 'Gateway reports this checkout as PAID — it cannot be marked failed', live: { status: check.live.status, normalized: check.normalized } }, 409)
    }
    if (transaction.status !== 'PENDING') {
      return c.json({ success: false, error: `Transaction already ${transaction.status.toLowerCase()}` }, 409)
    }
    await applyManualFailed()
    await auditAndInvalidate({ outcome: 'failed', source: 'mark-failed', override: true, gatewayError: check.error, reason })
    return c.json({ success: true, override: true, gatewayError: check.error, transaction: await refetchTransaction() })
  } catch (error) {
    const err = authErrorResponse(error)
    // `as any` matches the file-wide authErrorResponse status typing (keeps the
    // tsc baseline unchanged — bare err.status is a known TS2769 everywhere).
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Users ──────────────────────────────────────────────────────────────────

// GET /admin/users
app.get('/users', async (c) => {
  try {
    await requireAdmin(c)

    const search = c.req.query('search') || ''
    const role = c.req.query('role') || ''
    const status = c.req.query('status') || ''
    const page = parseInt(c.req.query('page') || '1')
    const rawLimit = parseInt(c.req.query('limit') || '20')
    const limit = Math.min(Math.max(rawLimit, 1), 100)

    // Hide Law 18-07 erased/anonymized shells (`deleted.deleted-*`) retained only for 10-year tax invoices
    const where: Record<string, unknown> = {
      NOT: { username: { startsWith: 'deleted.deleted-' } },
    }

    if (search) {
      where.OR = [
        { username: { contains: search } },
        { fullName: { contains: search } },
        { email: { contains: search } },
      ]
    }

    if (role) {
      where.role = role
    }

    if (status === 'active') {
      where.isActive = true
    } else if (status === 'suspended') {
      where.isActive = false
    }

    const [users, total] = await Promise.all([
      db.user.findMany({
        where,
        select: {
          id: true,
          username: true,
          fullName: true,
          // UID-0.6.14 — immutable account identifier.
          uid: true,
          email: true,
          role: true,
          language: true,
          isActive: true,
          createdAt: true,
          avatarUrl: true,
          phoneNumber: true,
        },
        orderBy: { createdAt: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
      db.user.count({ where }),
    ])

    // Fetch agency names for agency owners (skip DB call when page is empty)
    const userIds = users.map((u) => u.id)
    const agencies = userIds.length
      ? await db.agency.findMany({
          where: { ownerId: { in: userIds } },
          select: { ownerId: true, name: true, nameAr: true, nameFr: true },
        })
      : []
    const agencyMap = Object.fromEntries(agencies.map((a) => [a.ownerId, a]))

    const enrichedUsers = users.map((u) => ({
      ...u,
      agencyName: agencyMap[u.id]?.name || null,
    }))

    return c.json({
      success: true,
      users: enrichedUsers,
      total,
      page,
      totalPages: Math.ceil(total / limit),
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// PATCH /admin/users — Suspend/activate a user (body-based)
app.patch('/users', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const body = await c.req.json()
    const validation = validateBody(adminUserActionSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { userId, action } = validation.data

    const targetUser = await db.user.findUnique({ where: { id: userId } })
    if (!targetUser) {
      return c.json(
        { success: false, error: 'User not found' },
        404
      )
    }

    // Prevent modifying super admin accounts
    if (targetUser.role === 'SUPER_ADMIN') {
      return c.json(
        { success: false, error: 'Cannot modify super admin accounts' },
        403
      )
    }

    if (action === 'suspend') {
      const user = await db.user.update({
        where: { id: userId },
        data: { isActive: false },
        select: { id: true, fullName: true, isActive: true },
      })

      // Also deactivate associated agency if user is an agency owner
      if (targetUser.role === 'AGENCY_OWNER') {
        await db.agency.updateMany({
          where: { ownerId: userId },
          data: { isActive: false },
        })
      }

      // Fire-and-forget audit log so PATCH /users returns immediately.
      void db.auditLog.create({
        data: {
          userId: admin.id,
          action: 'USER_SUSPEND',
          entityType: 'USER',
          entityId: userId,
          details: JSON.stringify({ fullName: targetUser.fullName, role: targetUser.role }),
        },
      }).catch(() => {})

      return c.json({ success: true, user })
    }

    if (action === 'activate') {
      const user = await db.user.update({
        where: { id: userId },
        data: { isActive: true },
        select: { id: true, fullName: true, isActive: true },
      })

      // Also reactivate associated agency if user is an agency owner
      if (targetUser.role === 'AGENCY_OWNER') {
        await db.agency.updateMany({
          where: { ownerId: userId },
          data: { isActive: true },
        })
      }

      // Fire-and-forget audit log so PATCH /users returns immediately.
      void db.auditLog.create({
        data: {
          userId: admin.id,
          action: 'USER_ACTIVATE',
          entityType: 'USER',
          entityId: userId,
          details: JSON.stringify({ fullName: targetUser.fullName, role: targetUser.role }),
        },
      }).catch(() => {})

      return c.json({ success: true, user })
    }

    return c.json(
      { success: false, error: 'Invalid action. Use "suspend" or "activate".' },
      400
    )
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// DELETE /admin/users — Delete a user
app.delete('/users', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const body = await c.req.json()
    const userIdSchema = z.object({ userId: z.string().min(1, 'User ID is required') })
    const validation = validateBody(userIdSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { userId } = validation.data

    // Prevent deleting super admin accounts
    const targetUser = await db.user.findUnique({ where: { id: userId } })
    if (!targetUser) {
      return c.json(
        { success: false, error: 'User not found' },
        404
      )
    }

    if (targetUser.role === 'SUPER_ADMIN') {
      return c.json(
        { success: false, error: 'Cannot delete super admin accounts' },
        403
      )
    }

    // Get ALL owned agencies before deleting (not just findFirst)
    const ownedAgencies = await db.agency.findMany({ where: { ownerId: userId }, select: { id: true } })
    const ownedAgencyIds = ownedAgencies.map((a) => a.id)

    // Statutory 10-year tax invoice retention (Executive Decree 05-468): if this
    // user or their agencies already have issued legal invoices, preserve the
    // user shell via anonymization (releasing email/phone/username for re-signup)
    // and keep Invoice rows intact with `agencyId: null` instead of wiping the ledger!
    const retainedInvoicesCount = await db.invoice.count({
      where: {
        OR: [
          { userId },
          ...(ownedAgencyIds.length ? [{ agencyId: { in: ownedAgencyIds } }] : []),
        ],
      },
    })

    // Use transaction for atomic deletion / invoice-preserving anonymization.
    // Uses dbRaw to bypass the ghost-delete extension (deleteMany crashes
    // inside $transaction in Prisma 6.x).
    await dbRaw.$transaction(async (tx) => {
      // Delete agency-related records first (complete cascade across ALL owned agencies)
      for (const ag of ownedAgencies) {
        await tx.review.deleteMany({ where: { agencyId: ag.id } })
        await tx.favorite.deleteMany({ where: { agencyId: ag.id } })
        await tx.hardwareOrderItem.deleteMany({ where: { order: { agencyId: ag.id } } })
        await tx.hardwareOrder.deleteMany({ where: { agencyId: ag.id } })
        await tx.enterpriseContractRequest.deleteMany({ where: { agencyId: ag.id } })
        await tx.agencyDevice.deleteMany({ where: { agencyId: ag.id } })
        await tx.agencyStaff.deleteMany({ where: { agencyId: ag.id } })
        await tx.queueSettings.deleteMany({ where: { agencyId: ag.id } })
        await tx.reservation.deleteMany({ where: { agencyId: ag.id } })
        await tx.service.deleteMany({ where: { agencyId: ag.id } })
        await tx.announcement.deleteMany({ where: { agencyId: ag.id } })
        await tx.transaction.deleteMany({ where: { agencyId: ag.id } })
        // Detach optional agencyId FK on statutory invoices so the Invoice snapshot
        // survives in the 10-year immutable tax ledger while the Agency row deletes cleanly.
        await tx.invoice.updateMany({ where: { agencyId: ag.id }, data: { agencyId: null } })
        await tx.branch.deleteMany({ where: { agencyId: ag.id } })
        await tx.agency.delete({ where: { id: ag.id } })
      }

      // Delete user's reservations (as customer)
      await tx.reservation.deleteMany({ where: { userId } })
      // Delete user's favorites
      await tx.favorite.deleteMany({ where: { userId } })
      // Delete user's notifications
      await tx.notification.deleteMany({ where: { userId } })
      // Delete user's audit logs
      await tx.auditLog.deleteMany({ where: { userId } })
      // Delete user's staff memberships
      await tx.agencyStaff.deleteMany({ where: { userId } })
      // Delete user's reviews (as customer)
      await tx.review.deleteMany({ where: { userId } })
      // Delete user's SMS purchases
      await tx.smsPurchase.deleteMany({ where: { userId } })
      // Delete user's delayed jobs
      await tx.delayedJob.deleteMany({ where: { userId } })
      // Delete user's device registrations
      await tx.deviceRegistration.deleteMany({ where: { userId } })
      // P2 fix: SupportTicket.userId is a required FK — without this the
      // user.delete below threw P2003 → 500 for any user with tickets.
      await tx.supportTicket.deleteMany({ where: { userId } })
      // Clear transaction reviews
      await tx.transaction.updateMany({
        where: { reviewedBy: userId },
        data: { reviewedBy: null },
      })

      // 0.6.72 — free the identity channels held by any staged-signup row
      // for this user.
      if (targetUser.username || targetUser.email || targetUser.phoneNumber) {
        await tx.pendingRegistration.deleteMany({
          where: {
            OR: [
              ...(targetUser.email ? [{ email: targetUser.email }] : []),
              ...(targetUser.phoneNumber ? [{ phoneNumber: targetUser.phoneNumber }] : []),
              { username: targetUser.username },
            ],
          },
        })
      }

      if (retainedInvoicesCount > 0) {
        // Keep statutory Invoice rows intact (Invoice.userId is non-null in current DB)
        // and scrub/anonymize the user row identically to Law 18-07 erasure so email,
        // phone, and username are immediately freed for re-registration.
        const anonMarker = `deleted-${userId.slice(-8)}-${Date.now().toString(36)}`
        await tx.user.update({
          where: { id: userId },
          data: {
            isActive: false,
            fullName: 'Deleted user',
            fullNameAr: null,
            fullNameFr: null,
            email: null,
            phoneNumber: null,
            avatarUrl: null,
            avatarStorageProvider: null,
            avatarStorageKey: null,
            passwordHash: null,
            fcmToken: null,
            activeSessionId: null,
            emailVerified: false,
            phoneVerified: false,
            wilaya: null,
            commune: null,
            notificationPreferences: '{"queue_called":false,"turn_approaching":false,"completed":false}',
            smsNotificationsEnabled: false,
            isAppOnline: false,
            username: `deleted.${anonMarker}`,
          },
        })
      } else {
        // Zero statutory invoices → safe to physically delete the User row.
        await tx.user.delete({ where: { id: userId } })
      }
    })
    invalidateAuthUserCache(userId)

    // Fire-and-forget audit log so DELETE /users returns immediately after tx commit.
    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'USER_DELETE',
        entityType: 'USER',
        entityId: userId,
        details: JSON.stringify({ fullName: targetUser.fullName, role: targetUser.role, username: targetUser.username }),
      },
    }).catch(() => {})

    return c.json({ success: true, message: 'User deleted successfully' })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Users by ID ────────────────────────────────────────────────────────────

const userActionSchema = z.object({
  action: z.enum(['suspend', 'activate']),
})

// PATCH /admin/users/:id — Suspend/activate a user by ID
app.patch('/users/:id', async (c) => {
  try {
    await requireAdmin(c)

    const id = c.req.param('id')
    const body = await c.req.json()
    const validation = validateBody(userActionSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { action } = validation.data

    let updateData: { isActive: boolean }

    if (action === 'suspend') {
      updateData = { isActive: false }
    } else if (action === 'activate') {
      updateData = { isActive: true }
    } else {
      return c.json(
        { success: false, error: 'Invalid action. Use "suspend" or "activate".' },
        400
      )
    }

    const user = await db.user.update({
      where: { id },
      data: updateData,
      select: { id: true, fullName: true, isActive: true },
    })

    return c.json({ success: true, user })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Users Reset Password ──────────────────────────────────────────────────

// POST /admin/users/:id/reset-password
app.post('/users/:id/reset-password', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const id = c.req.param('id')
    // SECURITY (0.6.126 audit T1-3): was a hardcoded 'password123' hashed with
    // a static repo-default salt in a hex format verifyPassword() can NEVER
    // match (bricked the account). Now: CSPRNG one-time password + the shared
    // scrypt hashPassword() so the user can actually log in with it.
    const newPassword = require('crypto').randomBytes(12).toString('base64url') // 16 chars, ~72 bits

    // Verify user exists
    const user = await db.user.findUnique({
      where: { id },
    })

    if (!user) {
      return c.json({ error: 'User not found' }, 404)
    }

    // Hash the new password with the SAME hasher every login verifies against
    const passwordHash = await hashPassword(newPassword)

    // Update password
    await db.user.update({
      where: { id },
      data: { passwordHash },
    })

    // Create audit log
    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'SETTINGS_UPDATE',
        entityType: 'USER',
        entityId: user.id,
        details: JSON.stringify({ action: 'password_reset', targetUser: user.username }),
      },
    }).catch(() => {})

    return c.json({
      success: true,
      newPassword,
      username: user.username,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Subscription Plans ─────────────────────────────────────────────────────

// GET /admin/subscription-plans — List all plans with their features
app.get('/subscription-plans', async (c) => {
  try {
    await requireAdmin(c)

    const plans = await db.subscriptionPlan.findMany({
      include: {
        features: true,
        _count: {
          select: { agencies: true },
        },
      },
      orderBy: { sortOrder: 'asc' },
    })

    return c.json({ success: true, plans })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// POST /admin/subscription-plans — Create a new plan
app.post('/subscription-plans', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const body = await c.req.json()
    const validation = validateBody(createSubscriptionPlanSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const data = validation.data

    // Check for duplicate name
    const existing = await db.subscriptionPlan.findUnique({ where: { name: data.name } })
    if (existing) {
      return c.json({ success: false, error: 'A plan with this name already exists' }, 409)
    }

    const plan = await db.subscriptionPlan.create({ data })

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'SUBSCRIPTION_PLAN_CREATE',
        entityType: 'SUBSCRIPTION_PLAN',
        entityId: plan.id,
        details: JSON.stringify({ planName: plan.name, displayName: plan.displayName }),
      },
    }).catch(() => {})

    return c.json({ success: true, plan }, 201)
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// PATCH /admin/subscription-plans/:id — Update a plan
app.patch('/subscription-plans/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const id = c.req.param('id')
    const body = await c.req.json()
    const validation = validateBody(updateSubscriptionPlanSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const data = validation.data

    // Check plan exists
    const existing = await db.subscriptionPlan.findUnique({ where: { id } })
    if (!existing) {
      return c.json({ success: false, error: 'Plan not found' }, 404)
    }

    // Check for duplicate name if name is being changed
    if (data.name && data.name !== existing.name) {
      const nameConflict = await db.subscriptionPlan.findUnique({ where: { name: data.name } })
      if (nameConflict) {
        return c.json({ success: false, error: 'A plan with this name already exists' }, 409)
      }
    }

    const plan = await db.subscriptionPlan.update({
      where: { id },
      data,
    })

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'SUBSCRIPTION_PLAN_UPDATE',
        entityType: 'SUBSCRIPTION_PLAN',
        entityId: plan.id,
        details: JSON.stringify({ planName: plan.name, updatedFields: Object.keys(data) }),
      },
    }).catch(() => {})

    return c.json({ success: true, plan })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// DELETE /admin/subscription-plans/:id — Delete a plan (only if no agencies subscribed)
app.delete('/subscription-plans/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const id = c.req.param('id')

    // Check plan exists
    const existing = await db.subscriptionPlan.findUnique({
      where: { id },
      include: { _count: { select: { agencies: true } } },
    })
    if (!existing) {
      return c.json({ success: false, error: 'Plan not found' }, 404)
    }

    // Check if any agencies are subscribed
    if (existing._count.agencies > 0) {
      return c.json({
        success: false,
        error: `Cannot delete plan: ${existing._count.agencies} agency(ies) are currently subscribed to this plan. Please migrate them first.`,
      }, 409)
    }

    await db.subscriptionPlan.delete({ where: { id } })

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'SUBSCRIPTION_PLAN_DELETE',
        entityType: 'SUBSCRIPTION_PLAN',
        entityId: id,
        details: JSON.stringify({ planName: existing.name }),
      },
    }).catch(() => {})

    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Hardware Products ──────────────────────────────────────────────────────

// GET /admin/hardware — List all hardware products (including inactive ones)
app.get('/hardware', async (c) => {
  try {
    await requireAdmin(c)

    const products = await db.hardwareProduct.findMany({
      orderBy: { sortOrder: 'asc' },
    })

    return c.json({ products })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// POST /admin/hardware — Create a new hardware product
app.post('/hardware', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const body = await c.req.json()
    const validation = validateBody(createHardwareProductSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const data = validation.data

    // Check for duplicate name
    const existing = await db.hardwareProduct.findUnique({ where: { name: data.name } })
    if (existing) {
      return c.json({ success: false, error: 'A hardware product with this name already exists' }, 409)
    }

    const product = await db.hardwareProduct.create({ data })

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'HARDWARE_PRODUCT_CREATE',
        entityType: 'HARDWARE_PRODUCT',
        entityId: product.id,
        details: JSON.stringify({ name: product.name, category: product.category, basePrice: product.basePrice }),
      },
    }).catch(() => {})

    return c.json({ success: true, product }, 201)
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Hardware Settings + Commitment Tiers ───────────────────────────────────
//
// NOTE: These literal-path routes MUST be registered before the
// `PATCH /hardware/:id` and `DELETE /hardware/:id` routes below, otherwise
// Hono's first-match-wins routing would treat `settings` as a product id.

// GET /admin/hardware/settings — Get hardware settings + commitment tiers
app.get('/hardware/settings', async (c) => {
  try {
    await requireAdmin(c)

    // Ensure the singleton settings row exists (defensive — the seed script
    // creates it, but if the DB was reset we want to lazily create it here).
    let settings = await db.hardwareSettings.findUnique({ where: { id: 'singleton' } })
    if (!settings) {
      settings = await db.hardwareSettings.create({ data: { id: 'singleton' } })
    }

    const commitmentTiers = await db.hardwareCommitmentTier.findMany({
      orderBy: { sortOrder: 'asc' },
    })

    return c.json({ settings, commitmentTiers })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// PATCH /admin/hardware/settings — Update hardware settings (toggle + discount)
app.patch('/hardware/settings', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const body = await c.req.json()
    const validation = validateBody(updateHardwareSettingsSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const data = validation.data
    if (Object.keys(data).length === 0) {
      return c.json({ success: false, error: 'No fields provided to update' }, 400)
    }

    // Upsert so admins can update settings even before the seed row exists
    const settings = await db.hardwareSettings.upsert({
      where: { id: 'singleton' },
      create: { id: 'singleton', ...data },
      update: data,
    })

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'HARDWARE_SETTINGS_UPDATE',
        entityType: 'HARDWARE_SETTINGS',
        entityId: 'singleton',
        details: JSON.stringify(data),
      },
    }).catch(() => {})

    return c.json({ success: true, settings })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// PATCH /admin/hardware/commitment-tiers/:id — Update a commitment tier
app.patch('/hardware/commitment-tiers/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const id = c.req.param('id')
    const body = await c.req.json()
    const validation = validateBody(updateHardwareCommitmentTierSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const data = validation.data
    if (Object.keys(data).length === 0) {
      return c.json({ success: false, error: 'No fields provided to update' }, 400)
    }

    const existing = await db.hardwareCommitmentTier.findUnique({ where: { id } })
    if (!existing) {
      return c.json({ success: false, error: 'Commitment tier not found' }, 404)
    }

    const tier = await db.hardwareCommitmentTier.update({
      where: { id },
      data,
    })

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'HARDWARE_TIER_UPDATE',
        entityType: 'HARDWARE_COMMITMENT_TIER',
        entityId: tier.id,
        details: JSON.stringify({ months: tier.months, updatedFields: Object.keys(data) }),
      },
    }).catch(() => {})

    return c.json({ success: true, tier })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// PATCH /admin/hardware/:id — Update a hardware product
app.patch('/hardware/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const id = c.req.param('id')
    const body = await c.req.json()
    const validation = validateBody(updateHardwareProductSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const data = validation.data

    const existing = await db.hardwareProduct.findUnique({ where: { id } })
    if (!existing) {
      return c.json({ success: false, error: 'Hardware product not found' }, 404)
    }

    if (data.name && data.name !== existing.name) {
      const nameConflict = await db.hardwareProduct.findUnique({ where: { name: data.name } })
      if (nameConflict) {
        return c.json({ success: false, error: 'A hardware product with this name already exists' }, 409)
      }
    }

    const product = await db.hardwareProduct.update({
      where: { id },
      data,
    })

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'HARDWARE_PRODUCT_UPDATE',
        entityType: 'HARDWARE_PRODUCT',
        entityId: product.id,
        details: JSON.stringify({ name: product.name, updatedFields: Object.keys(data) }),
      },
    }).catch(() => {})

    return c.json({ success: true, product })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// DELETE /admin/hardware/:id — Delete a hardware product
app.delete('/hardware/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const id = c.req.param('id')

    const existing = await db.hardwareProduct.findUnique({ where: { id } })
    if (!existing) {
      return c.json({ success: false, error: 'Hardware product not found' }, 404)
    }

    // Block deletion if any order items reference this product — preserving
    // historical order integrity. Admins should set `isActive: false` instead
    // to remove it from the catalog without breaking old orders.
    const referencedBy = await db.hardwareOrderItem.count({ where: { productId: id } })
    if (referencedBy > 0) {
      return c.json({
        success: false,
        error: `Cannot delete: ${referencedBy} order item(s) reference this product. Set isActive=false instead to hide it from the catalog.`,
      }, 409)
    }

    // Delete inside a transaction — the Prisma Client extension's `delete`
    // hook (ghost-delete trap) is invoked correctly when called via the
    // transaction client `tx`, but `db.hardwareProduct.delete()` directly
    // triggers a known issue where the `query` callback isn't passed to the
    // extension. This matches the pattern used by `DELETE /admin/agencies/:id`.
    await db.$transaction(async (tx) => {
      await tx.hardwareProduct.delete({ where: { id } })
    })

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'HARDWARE_PRODUCT_DELETE',
        entityType: 'HARDWARE_PRODUCT',
        entityId: id,
        details: JSON.stringify({ name: existing.name }),
      },
    }).catch(() => {})

    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Enterprise Contract Requests ───────────────────────────────────────────

// GET /admin/enterprise-requests — List all enterprise contract requests
app.get('/enterprise-requests', async (c) => {
  try {
    await requireAdmin(c)

    const statusFilter = c.req.query('status')
    const where = statusFilter ? { status: statusFilter } : {}

    const requests = await db.enterpriseContractRequest.findMany({
      where,
      include: {
        agency: {
          select: {
            id: true,
            name: true,
            nameAr: true,
            nameFr: true,
            customCode: true,
            subscriptionTier: true,
            subscriptionStatus: true,
            email: true,
            phone: true,
          },
        },
        customPlan: {
          select: {
            id: true,
            name: true,
            displayName: true,
            price: true,
            billingCycle: true,
          },
        },
      },
      orderBy: { createdAt: 'desc' },
    })

    return c.json({ requests })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// POST /admin/enterprise-requests/:id — Update request status (approve/reject/reviewing)
app.post('/enterprise-requests/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const id = c.req.param('id')
    const body = await c.req.json()
    const validation = validateBody(updateEnterpriseRequestStatusSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { status, adminNotes } = validation.data

    const existing = await db.enterpriseContractRequest.findUnique({ where: { id } })
    if (!existing) {
      return c.json({ success: false, error: 'Enterprise request not found' }, 404)
    }

    const request = await db.enterpriseContractRequest.update({
      where: { id },
      data: {
        status,
        ...(adminNotes !== undefined && { adminNotes }),
      },
    })

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: `ENTERPRISE_REQUEST_${status}`,
        entityType: 'ENTERPRISE_REQUEST',
        entityId: id,
        details: JSON.stringify({
          agencyId: existing.agencyId,
          agencyName: existing.agencyName,
          previousStatus: existing.status,
          newStatus: status,
          adminNotes: adminNotes ?? null,
        }),
      },
    }).catch(() => {})

    return c.json({ success: true, request })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// POST /admin/enterprise-requests/:id/create-plan — Create a custom SubscriptionPlan
//
// Workflow: admin reviews an enterprise contract request → designs a custom
// plan (limits + feature flags) → calls this endpoint with the full plan body.
// We then:
//   1. Create the SubscriptionPlan
//   2. Link it to the request via `customPlanId` + mark request APPROVED
//   3. Assign the plan to the requesting agency (subscriptionPlanId + tier +
//      ACTIVE status + start/expiry dates based on the plan's billingCycle)
app.post('/enterprise-requests/:id/create-plan', async (c) => {
  try {
    const admin = await requireAdmin(c)

    const id = c.req.param('id')
    const body = await c.req.json()
    const validation = validateBody(createEnterprisePlanFromRequestSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const data = validation.data

    const request = await db.enterpriseContractRequest.findUnique({ where: { id } })
    if (!request) {
      return c.json({ success: false, error: 'Enterprise request not found' }, 404)
    }

    if (request.status === 'APPROVED' && request.customPlanId) {
      return c.json({
        success: false,
        error: 'This request already has an approved custom plan. Update the plan directly instead.',
      }, 409)
    }

    // Reject duplicate plan names — SubscriptionPlan.name is @unique
    const nameConflict = await db.subscriptionPlan.findUnique({ where: { name: data.name } })
    if (nameConflict) {
      return c.json({ success: false, error: 'A plan with this name already exists' }, 409)
    }

    // Compute the subscription window based on the plan's billing cycle
    const now = new Date()
    let subscriptionExpiresAt: Date | null = null
    switch (data.billingCycle) {
      case 'MONTHLY':
        subscriptionExpiresAt = new Date(now)
        subscriptionExpiresAt.setDate(subscriptionExpiresAt.getDate() + 30)
        break
      case 'YEARLY':
        subscriptionExpiresAt = new Date(now)
        subscriptionExpiresAt.setDate(subscriptionExpiresAt.getDate() + 365)
        break
      case 'ONE_TIME':
        subscriptionExpiresAt = null
        break
      default:
        subscriptionExpiresAt = new Date(now)
        subscriptionExpiresAt.setDate(subscriptionExpiresAt.getDate() + 30)
    }

    // Single transaction: create plan, link to request, assign to agency.
    // The plan is marked as an enterprise custom plan owned by the requesting
    // agency so it does NOT leak into the public subscription catalog.
    const { plan, updatedRequest } = await db.$transaction(async (tx) => {
      const createdPlan = await tx.subscriptionPlan.create({
        data: {
          ...data,
          isEnterprise: true,
          ownerAgencyId: request.agencyId,
        },
      })

      const updated = await tx.enterpriseContractRequest.update({
        where: { id },
        data: {
          status: 'APPROVED',
          customPlanId: createdPlan.id,
          adminNotes: request.adminNotes
            ? `${request.adminNotes}\n[Auto] Custom plan "${createdPlan.name}" created by admin ${admin.id} on ${now.toISOString()}`
            : `[Auto] Custom plan "${createdPlan.name}" created by admin ${admin.id} on ${now.toISOString()}`,
        },
      })

      await tx.agency.update({
        where: { id: request.agencyId },
        data: {
          subscriptionPlanId: createdPlan.id,
          subscriptionTier: createdPlan.name,
          subscriptionStatus: 'ACTIVE',
          subscriptionStartsAt: now,
          subscriptionExpiresAt,
        },
      })

      await tx.auditLog.create({
        data: {
          userId: admin.id,
          action: 'ENTERPRISE_PLAN_CREATE',
          entityType: 'SUBSCRIPTION_PLAN',
          entityId: createdPlan.id,
          details: JSON.stringify({
            planName: createdPlan.name,
            requestId: id,
            agencyId: request.agencyId,
            agencyName: request.agencyName,
            price: createdPlan.price,
            billingCycle: createdPlan.billingCycle,
            subscriptionExpiresAt: subscriptionExpiresAt?.toISOString() ?? null,
          }),
        },
      })

      return { plan: createdPlan, updatedRequest: updated }
    })

    return c.json({ success: true, plan, request: updatedRequest })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// HARDWARE MANAGEMENT ENDPOINTS (ADMIN)
// ═══════════════════════════════════════════════════════════════════════════════

// GET /admin/hardware — list all products (including inactive)
app.get('/hardware', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const products = await db.hardwareProduct.findMany({ orderBy: { sortOrder: 'asc' } })
    return c.json({ products })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// POST /admin/hardware — create product
app.post('/hardware', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const body = await c.req.json()
    const { name, nameAr, nameFr, description, category, basePrice, sortOrder } = body
    if (!name?.trim() || !category?.trim()) {
      return c.json({ error: 'Name and category are required' }, 400)
    }
    const product = await db.hardwareProduct.create({
      data: { name, nameAr, nameFr, description, category, basePrice: basePrice || 0, sortOrder: sortOrder || 0 },
    })
    void db.auditLog.create({ data: { userId: admin.id, action: 'HARDWARE_CREATE', entityType: 'HARDWARE_PRODUCT', entityId: product.id, details: JSON.stringify({ name }) } }).catch(() => {})
    return c.json({ success: true, product })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// PATCH /admin/hardware/:id — update product
app.patch('/hardware/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const id = c.req.param('id')
    const body = await c.req.json()
    const product = await db.hardwareProduct.update({ where: { id }, data: body })
    return c.json({ success: true, product })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// DELETE /admin/hardware/:id — delete product
app.delete('/hardware/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const id = c.req.param('id')
    await db.hardwareProduct.delete({ where: { id } })
    void db.auditLog.create({ data: { userId: admin.id, action: 'HARDWARE_DELETE', entityType: 'HARDWARE_PRODUCT', entityId: id, details: '{}' } }).catch(() => {})
    return c.json({ success: true })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// GET /admin/hardware/settings — get settings + tiers
app.get('/hardware/settings', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const settings = await db.hardwareSettings.findUnique({ where: { id: 'singleton' } })
    const commitmentTiers = await db.hardwareCommitmentTier.findMany({ orderBy: { sortOrder: 'asc' } })
    return c.json({ settings, commitmentTiers })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// PATCH /admin/hardware/settings — update settings
app.patch('/hardware/settings', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const body = await c.req.json()
    const { hardwareEnabled, upfrontDiscount } = body
    const settings = await db.hardwareSettings.upsert({
      where: { id: 'singleton' },
      update: { ...(hardwareEnabled !== undefined ? { hardwareEnabled } : {}), ...(upfrontDiscount !== undefined ? { upfrontDiscount } : {}) },
      create: { id: 'singleton', hardwareEnabled: hardwareEnabled ?? true, upfrontDiscount: upfrontDiscount ?? 0 },
    })
    void db.auditLog.create({ data: { userId: admin.id, action: 'HARDWARE_SETTINGS_UPDATE', entityType: 'SETTINGS', entityId: 'singleton', details: JSON.stringify({ hardwareEnabled, upfrontDiscount }) } }).catch(() => {})
    return c.json({ success: true, settings })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// PATCH /admin/hardware/commitment-tiers/:id — update tier
app.patch('/hardware/commitment-tiers/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const id = c.req.param('id')
    const body = await c.req.json()
    const { extraPercentage, isActive } = body
    const tier = await db.hardwareCommitmentTier.update({
      where: { id },
      data: { ...(extraPercentage !== undefined ? { extraPercentage } : {}), ...(isActive !== undefined ? { isActive } : {}) },
    })
    return c.json({ success: true, tier })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// ENTERPRISE CONTRACT REQUEST ENDPOINTS (ADMIN)
// ═══════════════════════════════════════════════════════════════════════════════

// GET /admin/enterprise-requests — list all requests
app.get('/enterprise-requests', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const status = c.req.query('status')
    const where = status ? { status } : {}
    const requests = await db.enterpriseContractRequest.findMany({
      where,
      orderBy: { createdAt: 'desc' },
    })
    return c.json({ requests })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// POST /admin/enterprise-requests/:id — update request status
app.post('/enterprise-requests/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const id = c.req.param('id')
    const body = await c.req.json()
    const { status, adminNotes } = body
    if (!['PENDING', 'REVIEWING', 'APPROVED', 'REJECTED'].includes(status)) {
      return c.json({ error: 'Invalid status' }, 400)
    }
    const request = await db.enterpriseContractRequest.update({
      where: { id },
      data: { status, adminNotes: adminNotes || undefined },
    })
    void db.auditLog.create({ data: { userId: admin.id, action: 'ENTERPRISE_REQUEST_UPDATE', entityType: 'ENTERPRISE_REQUEST', entityId: id, details: JSON.stringify({ status }) } }).catch(() => {})
    return c.json({ success: true, request })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// POST /admin/enterprise-requests/:id/create-plan — create custom plan from request
app.post('/enterprise-requests/:id/create-plan', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const id = c.req.param('id')
    const body = await c.req.json()
    const { name, displayName, displayNameAr, displayNameFr, description, price, currency, billingCycle, maxServices, maxBranches, maxStaff, maxActiveReservations, maxSmsPerMonth, kioskModeEnabled, analyticsEnabled, priorityListing, customBranding, apiAccess } = body

    const request = await db.enterpriseContractRequest.findUnique({ where: { id } })
    if (!request) return c.json({ error: 'Request not found' }, 404)

    // Create the custom plan — marked as enterprise & owned by the requesting
    // agency so it is isolated from the public subscription catalog.
    const plan = await db.subscriptionPlan.create({
      data: {
        name, displayName: displayName || name, displayNameAr, displayNameFr, description,
        price: price || 0, currency: currency || 'DZD', billingCycle: billingCycle || 'MONTHLY',
        maxServices: maxServices || 99, maxBranches: maxBranches || 99, maxStaff: maxStaff || 99,
        maxActiveReservations: maxActiveReservations || 999, maxSmsPerMonth: maxSmsPerMonth || 999,
        kioskModeEnabled: kioskModeEnabled ?? true, analyticsEnabled: analyticsEnabled ?? true,
        priorityListing: priorityListing ?? true, customBranding: customBranding ?? true, apiAccess: apiAccess ?? true,
        isActive: true, sortOrder: 999,
        isEnterprise: true,
        ownerAgencyId: request.agencyId,
      },
    })

    // Link plan to request and set agency subscription
    await db.enterpriseContractRequest.update({ where: { id }, data: { status: 'APPROVED', customPlanId: plan.id } })
    const now = new Date()
    const expiry = new Date(now); expiry.setDate(expiry.getDate() + 365)
    await db.agency.update({
      where: { id: request.agencyId },
      data: { subscriptionPlanId: plan.id, subscriptionTier: name, subscriptionStatus: 'ACTIVE', subscriptionStartsAt: now, subscriptionExpiresAt: expiry },
    })

    void db.auditLog.create({ data: { userId: admin.id, action: 'ENTERPRISE_PLAN_CREATE', entityType: 'SUBSCRIPTION_PLAN', entityId: plan.id, details: JSON.stringify({ requestId: id, agencyId: request.agencyId }) } }).catch(() => {})
    return c.json({ success: true, plan, request: await db.enterpriseContractRequest.findUnique({ where: { id } }) })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ═══════════════════════════════════════════════════════════════════════════════
// HARDWARE ORDER (REQUEST) MANAGEMENT ENDPOINTS (ADMIN)
// ═══════════════════════════════════════════════════════════════════════════════
//
// Agencies submit hardware orders via POST /agency/hardware/orders. These
// endpoints let admins review, approve, reject, and fulfill those requests.

// GET /admin/hardware/orders — list all hardware orders (with optional status filter)
app.get('/hardware/orders', async (c) => {
  try {
    await requireAdmin(c)
    const status = c.req.query('status')
    const where = status ? { status } : {}
    const orders = await db.hardwareOrder.findMany({
      where,
      include: {
        agency: { select: { id: true, name: true, nameAr: true, customCode: true, city: true } },
        items: { include: { product: { select: { id: true, name: true, nameAr: true, category: true } } } },
      },
      orderBy: { createdAt: 'desc' },
    })
    return c.json({ orders })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// GET /admin/hardware/orders/stats — dashboard stats for hardware requests
// NOTE: Must be defined BEFORE /hardware/orders/:id, otherwise "stats" matches :id.
app.get('/hardware/orders/stats', async (c) => {
  try {
    await requireAdmin(c)
    const [pending, approved, rejected, fulfilled, total] = await Promise.all([
      db.hardwareOrder.count({ where: { status: 'PENDING' } }),
      db.hardwareOrder.count({ where: { status: 'APPROVED' } }),
      db.hardwareOrder.count({ where: { status: 'REJECTED' } }),
      db.hardwareOrder.count({ where: { status: 'FULFILLED' } }),
      db.hardwareOrder.count(),
    ])
    return c.json({ pending, approved, rejected, fulfilled, total })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// GET /admin/hardware/orders/:id — get a single hardware order with full details
app.get('/hardware/orders/:id', async (c) => {
  try {
    await requireAdmin(c)
    const id = c.req.param('id')
    const order = await db.hardwareOrder.findUnique({
      where: { id },
      include: {
        agency: { select: { id: true, name: true, nameAr: true, customCode: true, city: true, phone: true, email: true, ownerId: true } },
        items: { include: { product: { select: { id: true, name: true, nameAr: true, nameFr: true, category: true, basePrice: true } } } },
      },
    })
    if (!order) return c.json({ success: false, error: 'Order not found' }, 404)
    return c.json({ order })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// POST /admin/hardware/orders/:id — update order status (approve / reject / fulfill)
//
// Body: { status: 'APPROVED' | 'REJECTED' | 'FULFILLED', adminNotes?: string }
app.post('/hardware/orders/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const id = c.req.param('id')
    const body = await c.req.json()
    const { status, adminNotes } = body

    if (!['PENDING', 'APPROVED', 'REJECTED', 'FULFILLED'].includes(status)) {
      return c.json({ success: false, error: 'Invalid status. Use PENDING, APPROVED, REJECTED, or FULFILLED.' }, 400)
    }

    const existing = await db.hardwareOrder.findUnique({ where: { id } })
    if (!existing) return c.json({ success: false, error: 'Order not found' }, 404)

    const order = await db.hardwareOrder.update({
      where: { id },
      data: { status },
      include: {
        agency: { select: { id: true, name: true, customCode: true } },
        items: { include: { product: { select: { name: true, category: true } } } },
      },
    })

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: `HARDWARE_ORDER_${status}`,
        entityType: 'HARDWARE_ORDER',
        entityId: id,
        details: JSON.stringify({
          agencyId: existing.agencyId,
          previousStatus: existing.status,
          newStatus: status,
          adminNotes: adminNotes ?? null,
        }),
      },
    }).catch(() => {})

    // 0.6.55 — FULFILLED hardware orders are billable NOW: issue the legal
    // HARDWARE invoice (idempotent) instead of leaving the advertised
    // sourceType as dead code. Best-effort — fulfilment never fails on it.
    if (status === 'FULFILLED') {
      try {
        await ensureInvoiceForHardwareOrder(id, { issuedBy: `ADMIN:${admin.id}` })
      } catch (invErr) {
        console.warn('[admin hardware] invoice issue failed:', invErr)
      }
    }

    return c.json({ success: true, order })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status)
  }
})

// ─── Maps & Location Settings (Task 51) ─────────────────────────────────────
//
// Super Admin configuration for the Agency Location & Maps system. Storage =
// SystemSetting rows under category "maps" (see lib/map-settings.ts for the
// precedence contract: DB → env → built-in defaults, spec §47).

// GET /admin/settings/maps — effective config + MASKED secrets + per-key
// lastUpdatedAt/source. Full secret values NEVER appear in this response
// (spec §45): keys are masked as "••••" + last 4.
app.get('/settings/maps', async (c) => {
  try {
    await requireAdmin(c)

    const settings = await getMapsSettingsAdmin()
    return c.json({ success: true, data: settings })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// PUT /admin/settings/maps — atomic multi-key save. The WHOLE payload is
// validated up front (validate-all-then-write: a bad enum anywhere aborts
// before a single key is written), then every changed key is persisted and
// audit-logged individually. Audit entries log the EVENT (from → to) —
// NEVER a secret value (spec §42).
app.put('/settings/maps', async (c) => {
  try {
    const admin = await requireAdmin(c)

    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ success: false, error: 'Invalid JSON body' }, 400)
    }

    const validation = validateMapsSettingsPayload(body)
    if (!validation.ok || !validation.writes) {
      return c.json({ success: false, error: validation.error || 'Invalid payload' }, 400)
    }
    if (validation.writes.length === 0) {
      return c.json({ success: false, error: 'No map settings provided' }, 400)
    }

    // Snapshot the previous values for audit diffs. Secrets are audited as
    // configured/unconfigured only — never their values.
    const previousValues = new Map<string, string | null>()
    for (const w of validation.writes) {
      const raw = await getSettingRaw(w.key)
      if (raw) {
        previousValues.set(w.key, w.encrypted ? (raw.value ? 'CONFIGURED' : null) : raw.value)
      } else {
        previousValues.set(w.key, null)
      }
    }

    // Persist everything (validation already passed for all keys).
    const persistedKeys = await applyMapsSettingsWrites(validation.writes)

    // Audit each change individually (event name = `${key}.changed`).
    for (const w of validation.writes) {
      const prev = previousValues.get(w.key) ?? null
      const next = w.encrypted ? (w.value === '' ? null : 'CONFIGURED') : w.value
      if (prev === next) continue // unchanged — no event
      try {
        void db.auditLog.create({
          data: {
            userId: admin.id,
            action: `${w.key}.changed`,
            entityType: 'SYSTEM_SETTING',
            entityId: w.key,
            details: JSON.stringify({
              setting: w.label,
              category: 'maps',
              // Secrets: presence change only — NEVER the value (spec §42).
              ...(w.encrypted
                ? { change: prev === null ? 'key-added' : next === null ? 'key-removed' : 'key-replaced' }
                : { from: prev, to: next }),
            }),
          },
        }).catch(() => {})
      } catch (auditErr) {
        console.warn(`[admin settings/maps] audit write failed for ${w.key}:`, (auditErr as Error)?.message)
      }
    }

    const settings = await getMapsSettingsAdmin()
    return c.json({ success: true, data: { persistedKeys, ...settings } })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /admin/settings/maps/validate — live/format validation per target.
// Body: { target: "google" | "openfreemap" | "geocoding", live?: boolean }.
// google: key presence + format + optional live geocoding probe (5s timeout);
// openfreemap: style URL reachable; geocoding: provider-specific. Network
// failures degrade to inconclusive checks, never a 500.
app.post('/settings/maps/validate', async (c) => {
  try {
    await requireAdmin(c)

    let body: unknown
    try {
      body = await c.req.json()
    } catch {
      return c.json({ success: false, error: 'Invalid JSON body' }, 400)
    }
    const { target, live } = (body ?? {}) as { target?: unknown; live?: unknown }
    if (typeof target !== 'string' || !['google', 'openfreemap', 'geocoding'].includes(target)) {
      return c.json({ success: false, error: 'target must be one of: google, openfreemap, geocoding' }, 400)
    }
    const doLive = live !== false

    let result: MapsValidationResult
    if (target === 'google') result = await validateGoogleMaps(doLive)
    else if (target === 'openfreemap') result = await validateOpenFreeMap()
    else result = await validateGeocoding(doLive)

    return c.json({
      success: true,
      data: { target, valid: result.valid, checks: result.checks, ...(result.error ? { error: result.error } : {}) },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Server section (VPS resource analyzer) ─────────────────────────────────
//
// GET /api/admin/analytics/server          — full analyzer payload
//
// Query: period (today|yesterday|7d|30d|90d|this-week|this-month|this-quarter|
// this-year|custom; custom REQUIRES from+to), component (optional engine/
// manager key — '' or absent = ALL).
//
// Answers, for the resolved window: averages per day/week/month/90d (the
// period selector), per-weekday patterns, per-hour-of-day average+peak on any
// weekday, connection-loss episodes (gap-derived + persisted restarts),
// per-resource bottleneck verdicts, and the per-engine/manager activity share.

const SERVER_COMPONENT_KEY_SET = new Set(SERVER_COMPONENTS)

function percentile95(sorted: number[]): number {
  if (sorted.length === 0) return 0
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(0.95 * sorted.length) - 1))
  return sorted[idx]
}

app.get('/analytics/server', async (c) => {
  try {
    await requireAdmin(c)
    const pq = resolvePeriodFromQuery(c, '7d')
    if (!pq.ok) return c.json({ success: false, error: pq.message }, 400)
    const { start, end } = pq.range

    const rawComponent = (c.req.query('component') ?? '').trim()
    const componentFilter = rawComponent && SERVER_COMPONENT_KEY_SET.has(rawComponent) ? rawComponent : ''

    const sampleWhere = { createdAt: { gte: start, lte: end } }

    const [samples, persistedOutages, compGroups, recordedSinceAgg, latest, linkMbps] = await Promise.all([
      db.serverMetricSample.findMany({
        where: sampleWhere,
        select: {
          createdAt: true,
          cpuUsagePct: true,
          cpuIowaitPct: true,
          loadAvg1: true,
          ramUsedMb: true,
          ramTotalMb: true,
          diskUsedGb: true,
          diskTotalGb: true,
          diskReadKbps: true,
          diskWriteKbps: true,
          netUpKbps: true,
          netDownKbps: true,
        },
        orderBy: { createdAt: 'asc' },
      }),
      db.serverOutage.findMany({
        where: { startedAt: { lte: end }, OR: [{ endedAt: null }, { endedAt: { gte: start } }] },
        orderBy: { startedAt: 'asc' },
      }),
      db.serverComponentSample.groupBy({
        by: ['component'],
        where: sampleWhere,
        _sum: { requests: true, errors: true, bytesIn: true, bytesOut: true },
      }),
      db.serverMetricSample.aggregate({ _min: { createdAt: true } }),
      db.serverMetricSample.findFirst({ orderBy: { createdAt: 'desc' } }),
      getLinkMbpsCap(),
    ])

    // ── window stats ────────────────────────────────────────────────────────
    const n = samples.length
    const sum = (arr: number[]) => arr.reduce((a, b) => a + b, 0)
    const avg = (arr: number[]) => (arr.length > 0 ? sum(arr) / arr.length : 0)
    const peakOf = (arr: number[]) => (arr.length > 0 ? Math.max(...arr) : 0)

    const cpuArr = samples.map((s) => s.cpuUsagePct)
    const iowaitArr = samples.map((s) => s.cpuIowaitPct)
    const loadArr = samples.map((s) => s.loadAvg1)
    const ramPctArr = samples.map((s) => (s.ramTotalMb > 0 ? (s.ramUsedMb / s.ramTotalMb) * 100 : 0))
    const diskPctArr = samples
      .filter((s) => s.diskTotalGb > 0)
      .map((s) => (s.diskUsedGb / s.diskTotalGb) * 100)
    const readArr = samples.map((s) => s.diskReadKbps)
    const writeArr = samples.map((s) => s.diskWriteKbps)
    const netUpArr = samples.map((s) => s.netUpKbps)
    const netDownArr = samples.map((s) => s.netDownKbps)

    // Sample spacing is ~60s → total GB moved = KB/s × 60s / 1,048,576 KB/GB.
    const kbpsSeriesToGb = (arr: number[]) => round1((sum(arr) * 60) / 1048576)

    const cores = os.cpus()?.length || 1

    // ── outages: gap-derived (single source of truth) + persisted restarts ──
    interface OutageRow {
      startedAt: string
      endedAt: string | null
      durationSec: number
      reason: string
    }
    const outages: OutageRow[] = []
    const GAP_MS = 5 * 60 * 1000
    for (let i = 1; i < samples.length; i++) {
      const gapMs = samples[i].createdAt.getTime() - samples[i - 1].createdAt.getTime()
      if (gapMs > GAP_MS) {
        outages.push({
          startedAt: new Date(samples[i - 1].createdAt.getTime() + 60_000).toISOString(),
          endedAt: samples[i].createdAt.toISOString(),
          durationSec: Math.round((gapMs - 60_000) / 1000),
          reason: 'unreachable',
        })
      }
    }
    // Ongoing loss right now: newest sample is older than the gap threshold.
    const nowMs = Date.now()
    if (latest && nowMs - latest.createdAt.getTime() > GAP_MS) {
      outages.push({
        startedAt: new Date(latest.createdAt.getTime() + 60_000).toISOString(),
        endedAt: null,
        durationSec: Math.round((nowMs - latest.createdAt.getTime() - 60_000) / 1000),
        reason: 'unreachable',
      })
    }
    // Overlay persisted restart records: a persisted outage that overlaps a
    // gap-derived one REPLACES it (better label); non-overlapping persisted
    // rows (e.g. samples pruned) are appended.
    for (const po of persistedOutages) {
      const pStart = po.startedAt.getTime()
      const pEnd = (po.endedAt ?? new Date(nowMs)).getTime()
      const overlapIdx = outages.findIndex((o) => {
        const oStart = new Date(o.startedAt).getTime()
        const oEnd = o.endedAt ? new Date(o.endedAt).getTime() : nowMs
        return pStart <= oEnd + 2 * 60_000 && pEnd >= oStart - 2 * 60_000
      })
      const row: OutageRow = {
        startedAt: po.startedAt.toISOString(),
        endedAt: po.endedAt ? po.endedAt.toISOString() : null,
        durationSec: po.durationSec,
        reason: po.reason || 'api-restart',
      }
      if (overlapIdx >= 0) outages[overlapIdx] = row
      else outages.push(row)
    }
    outages.sort((a, b) => new Date(a.startedAt).getTime() - new Date(b.startedAt).getTime())

    const periodSec = Math.max(60, Math.round((end.getTime() - start.getTime()) / 1000))
    const outageTotalSec = sum(outages.map((o) => o.durationSec))
    const availabilityPct = Math.max(0, Math.min(100, 100 - (outageTotalSec / periodSec) * 100))

    // ── timeline (downsampled to ≤120 buckets, avg per bucket) ─────────────
    const TIMELINE_TARGET = 120
    const bucketSize = Math.max(1, Math.ceil(n / TIMELINE_TARGET))
    const timeline: Array<{
      t: string; cpu: number; ram: number; diskSpace: number
      diskRead: number; diskWrite: number; netUp: number; netDown: number; load: number
    }> = []
    for (let i = 0; i < n; i += bucketSize) {
      const slice = samples.slice(i, i + bucketSize)
      timeline.push({
        t: slice[0].createdAt.toISOString(),
        cpu: round1(avg(slice.map((s) => s.cpuUsagePct))),
        ram: round1(avg(slice.map((s) => (s.ramTotalMb > 0 ? (s.ramUsedMb / s.ramTotalMb) * 100 : 0)))),
        diskSpace: round1(avg(slice.filter((s) => s.diskTotalGb > 0).map((s) => (s.diskUsedGb / s.diskTotalGb) * 100))),
        diskRead: round1(avg(slice.map((s) => s.diskReadKbps))),
        diskWrite: round1(avg(slice.map((s) => s.diskWriteKbps))),
        netUp: round1(avg(slice.map((s) => s.netUpKbps))),
        netDown: round1(avg(slice.map((s) => s.netDownKbps))),
        load: Math.round(avg(slice.map((s) => s.loadAvg1)) * 100) / 100,
      })
    }

    // ── hourly profile (0-23, avg + peak across every day in the window) ────
    type HourCell = { sums: number[]; peaks: number[]; count: number }
    const makeHourCells = (): HourCell[] => Array.from({ length: 24 }, () => ({ sums: [0, 0, 0], peaks: [0, 0, 0], count: 0 }))
    // index 0=cpu 1=ram 2=net(total Kbps)
    const hourCells = makeHourCells()
    const weekdayCells: Array<HourCell[]> = Array.from({ length: 7 }, makeHourCells)
    for (const s of samples) {
      const h = s.createdAt.getUTCHours()
      const wd = s.createdAt.getUTCDay()
      const ramPct = s.ramTotalMb > 0 ? (s.ramUsedMb / s.ramTotalMb) * 100 : 0
      const netTotal = s.netUpKbps + s.netDownKbps
      const vals = [s.cpuUsagePct, ramPct, netTotal]
      const cells = [hourCells[h], weekdayCells[wd][h]]
      for (const cell of cells) {
        for (let k = 0; k < 3; k++) {
          cell.sums[k] += vals[k]
          cell.peaks[k] = Math.max(cell.peaks[k], vals[k])
        }
        cell.count += 1
      }
    }
    const hourly = hourCells.map((cell, hour) => ({
      hour,
      cpuAvg: cell.count > 0 ? round1(cell.sums[0] / cell.count) : null,
      cpuPeak: cell.count > 0 ? round1(cell.peaks[0]) : null,
      ramAvg: cell.count > 0 ? round1(cell.sums[1] / cell.count) : null,
      ramPeak: cell.count > 0 ? round1(cell.peaks[1]) : null,
      netAvg: cell.count > 0 ? round1(cell.sums[2] / cell.count) : null,
      netPeak: cell.count > 0 ? round1(cell.peaks[2]) : null,
      ioAvg: cell.count > 0 ? round1(avg(samples.filter((s) => s.createdAt.getUTCHours() === hour).map((s) => s.diskReadKbps + s.diskWriteKbps))) : null,
      ioPeak: cell.count > 0 ? round1(peakOf(samples.filter((s) => s.createdAt.getUTCHours() === hour).map((s) => s.diskReadKbps + s.diskWriteKbps))) : null,
      samples: cell.count,
    }))
    const weekday = weekdayCells.map((cells, wd) => {
      const flat = cells.flat()
      const cnt = flat.reduce((a, b) => a + b.count, 0)
      const cpuAvg = cnt > 0 ? flat.reduce((a, b) => a + b.sums[0], 0) / cnt : null
      const cpuPeak = flat.length > 0 ? Math.max(...flat.map((b) => (b.count > 0 ? b.peaks[0] : 0))) : null
      const ramAvg = cnt > 0 ? flat.reduce((a, b) => a + b.sums[1], 0) / cnt : null
      const ramPeak = flat.length > 0 ? Math.max(...flat.map((b) => (b.count > 0 ? b.peaks[1] : 0))) : null
      const netAvg = cnt > 0 ? flat.reduce((a, b) => a + b.sums[2], 0) / cnt : null
      const netPeak = flat.length > 0 ? Math.max(...flat.map((b) => (b.count > 0 ? b.peaks[2] : 0))) : null
      return {
        weekday: wd,
        cpuAvg: cpuAvg !== null ? round1(cpuAvg) : null,
        cpuPeak: cpuPeak !== null ? round1(cpuPeak) : null,
        ramAvg: ramAvg !== null ? round1(ramAvg) : null,
        ramPeak: ramPeak !== null ? round1(ramPeak) : null,
        netAvg: netAvg !== null ? round1(netAvg) : null,
        netPeak: netPeak !== null ? round1(netPeak) : null,
        samples: cnt,
      }
    })
    // 7×24 matrices of AVG cpu / ram / net (null where a cell has no samples)
    // — the weekday×hour heatmap the analyzer renders.
    const matrixOf = (idx: 0 | 1 | 2): Array<Array<number | null>> =>
      weekdayCells.map((cells) =>
        cells.map((cell) => (cell.count > 0 ? round1(cell.sums[idx] / cell.count) : null)),
      )
    const weekdayHour = { cpu: matrixOf(0), ram: matrixOf(1), net: matrixOf(2) }

    // Busiest highlights (max AVERAGE load — peaks live in the hourly series).
    let busiestHour: number | null = null
    let busiestHourVal = -1
    for (const h of hourly) {
      if (h.cpuAvg !== null && h.cpuAvg > busiestHourVal) {
        busiestHourVal = h.cpuAvg
        busiestHour = h.hour
      }
    }
    let busiestWeekday: number | null = null
    let busiestWeekdayVal = -1
    for (const wd of weekday) {
      if (wd.cpuAvg !== null && wd.cpuAvg > busiestWeekdayVal) {
        busiestWeekdayVal = wd.cpuAvg
        busiestWeekday = wd.weekday
      }
    }
    let busiestCell: { weekday: number; hour: number } | null = null
    let busiestCellVal = -1
    for (let wd = 0; wd < 7; wd++) {
      for (let h = 0; h < 24; h++) {
        const v = weekdayHour.cpu[wd][h]
        if (v !== null && v > busiestCellVal) {
          busiestCellVal = v
          busiestCell = { weekday: wd, hour: h }
        }
      }
    }

    // ── bottleneck verdicts (explainable thresholds, worst level wins) ──────
    const cpuAvg = round1(avg(cpuArr))
    const cpuPeak = round1(peakOf(cpuArr))
    const ramAvgPct = round1(avg(ramPctArr))
    const ramPeakPct = round1(peakOf(ramPctArr))
    const diskAvgPct = diskPctArr.length > 0 ? round1(avg(diskPctArr)) : null
    const diskPeakPct = diskPctArr.length > 0 ? round1(peakOf(diskPctArr)) : null
    const iowaitAvg = round1(avg(iowaitArr))
    const loadAvg = round1(avg(loadArr))
    const loadPeak = round1(peakOf(loadArr))
    const netTotalAvgKbps = round1(avg(netUpArr) + avg(netDownArr))
    const netPeakKbps = round1(peakOf(netUpArr.map((v, i) => v + netDownArr[i])))

    // NOTE on units: netUpKbps/netDownKbps are KILOBYTES/s (binary KB). A
    // link of L Mbps carries ≈ L/8 × 1024 KB/s. The cap converts once here so
    // the verdict math stays honest.
    const capKbps = (linkMbps / 8) * 1024

    type Bottleneck = { resource: string; level: 'ok' | 'watch' | 'critical'; reason: string }
    const bottlenecks: Bottleneck[] = []
    const push = (resource: string, worst: 'ok' | 'watch' | 'critical', reasons: string[]) =>
      bottlenecks.push({ resource, level: worst, reason: reasons.join(' · ') || 'ok' })
    const worstOf = (...levels: Array<'ok' | 'watch' | 'critical'>): 'ok' | 'watch' | 'critical' =>
      levels.includes('critical') ? 'critical' : levels.includes('watch') ? 'watch' : 'ok'

    {
      const reasons: string[] = []
      let l1: 'ok' | 'watch' | 'critical' = 'ok'
      let l2: 'ok' | 'watch' | 'critical' = 'ok'
      if (cpuAvg >= 85) { l1 = 'critical'; reasons.push(`avg CPU ${cpuAvg}% ≥ 85%`) }
      else if (cpuAvg >= 70) { l1 = 'watch'; reasons.push(`avg CPU ${cpuAvg}% ≥ 70%`) }
      if (cpuPeak >= 98 || loadPeak >= cores * 2) { l2 = 'critical'; reasons.push(`peak CPU ${cpuPeak}% / load ${loadPeak} vs ${cores} cores`) }
      else if (cpuPeak >= 92 || loadPeak >= cores) { l2 = 'watch'; reasons.push(`peak CPU ${cpuPeak}% / load ${loadPeak} vs ${cores} cores`) }
      push('cpu', worstOf(l1, l2), reasons)
    }
    {
      const reasons: string[] = []
      let l1: 'ok' | 'watch' | 'critical' = 'ok'
      let l2: 'ok' | 'watch' | 'critical' = 'ok'
      if (ramAvgPct >= 90) { l1 = 'critical'; reasons.push(`avg RAM ${ramAvgPct}% ≥ 90%`) }
      else if (ramAvgPct >= 75) { l1 = 'watch'; reasons.push(`avg RAM ${ramAvgPct}% ≥ 75%`) }
      if (ramPeakPct >= 97) { l2 = 'critical'; reasons.push(`peak RAM ${ramPeakPct}% ≥ 97%`) }
      else if (ramPeakPct >= 92) { l2 = 'watch'; reasons.push(`peak RAM ${ramPeakPct}% ≥ 92%`) }
      push('ram', worstOf(l1, l2), reasons)
    }
    if (diskAvgPct !== null) {
      const reasons: string[] = []
      let lvl: 'ok' | 'watch' | 'critical' = 'ok'
      if (diskAvgPct >= 90) { lvl = 'critical'; reasons.push(`disk ${diskAvgPct}% full ≥ 90%`) }
      else if (diskAvgPct >= 80) { lvl = 'watch'; reasons.push(`disk ${diskAvgPct}% full ≥ 80%`) }
      else reasons.push(`disk ${diskAvgPct}% full`)
      push('diskSpace', lvl, reasons)
    }
    {
      const reasons: string[] = []
      let lvl: 'ok' | 'watch' | 'critical' = 'ok'
      if (iowaitAvg >= 30) { lvl = 'critical'; reasons.push(`I/O wait ${iowaitAvg}% ≥ 30%`) }
      else if (iowaitAvg >= 15) { lvl = 'watch'; reasons.push(`I/O wait ${iowaitAvg}% ≥ 15%`) }
      else reasons.push(`I/O wait ${iowaitAvg}%`)
      push('diskIo', lvl, reasons)
    }
    {
      const reasons: string[] = []
      let lvl: 'ok' | 'watch' | 'critical' = 'ok'
      const capPct = capKbps > 0 ? (netTotalAvgKbps / capKbps) * 100 : 0
      if (capPct >= 85) { lvl = 'critical'; reasons.push(`avg traffic ${netTotalAvgKbps} KB/s ≈ ${round1(capPct)}% of the ${linkMbps} Mbps link`) }
      else if (capPct >= 60) { lvl = 'watch'; reasons.push(`avg traffic ${netTotalAvgKbps} KB/s ≈ ${round1(capPct)}% of the ${linkMbps} Mbps link`) }
      else reasons.push(`avg traffic ${netTotalAvgKbps} KB/s of ${Math.round(capKbps)} KB/s cap`)
      push('network', lvl, reasons)
    }

    // ── component share + optional per-component series ─────────────────────
    const totalRequests = sum(compGroups.map((g) => g._sum.requests ?? 0))
    const components = compGroups
      .map((g) => {
        const requests = g._sum.requests ?? 0
        const errors = g._sum.errors ?? 0
        return {
          component: g.component,
          requests,
          errors,
          errorRatePct: requests > 0 ? round1((errors / requests) * 100) : 0,
          bytesIn: g._sum.bytesIn ?? 0,
          bytesOut: g._sum.bytesOut ?? 0,
          sharePct: totalRequests > 0 ? round1((requests / totalRequests) * 100) : 0,
        }
      })
      .sort((a, b) => b.requests - a.requests)

    const compRows = await db.serverComponentSample.findMany({
      where: { createdAt: { gte: start, lte: end }, ...(componentFilter ? { component: componentFilter } : {}) },
      select: { createdAt: true, requests: true, errors: true, bytesIn: true, bytesOut: true },
      orderBy: { createdAt: 'asc' },
    })
    const compBucket = Math.max(1, Math.ceil(compRows.length / TIMELINE_TARGET))
    const componentTimeseries: Array<{ t: string; requests: number; errors: number; bytesIn: number; bytesOut: number }> = []
    for (let i = 0; i < compRows.length; i += compBucket) {
      const slice = compRows.slice(i, i + compBucket)
      componentTimeseries.push({
        t: slice[0].createdAt.toISOString(),
        requests: sum(slice.map((r) => r.requests)),
        errors: sum(slice.map((r) => r.errors)),
        bytesIn: sum(slice.map((r) => r.bytesIn)),
        bytesOut: sum(slice.map((r) => r.bytesOut)),
      })
    }

    const snapshot = latest
      ? {
          at: latest.createdAt.toISOString(),
          cpuUsagePct: latest.cpuUsagePct,
          cpuIowaitPct: latest.cpuIowaitPct,
          loadAvg1: latest.loadAvg1,
          ramUsedMb: latest.ramUsedMb,
          ramTotalMb: latest.ramTotalMb,
          ramUsagePct: latest.ramTotalMb > 0 ? round1((latest.ramUsedMb / latest.ramTotalMb) * 100) : 0,
          diskUsedGb: latest.diskUsedGb,
          diskTotalGb: latest.diskTotalGb,
          diskUsagePct: latest.diskTotalGb > 0 ? round1((latest.diskUsedGb / latest.diskTotalGb) * 100) : 0,
          diskReadKbps: latest.diskReadKbps,
          diskWriteKbps: latest.diskWriteKbps,
          netUpKbps: latest.netUpKbps,
          netDownKbps: latest.netDownKbps,
        }
      : null

    return c.json({
      success: true,
      data: {
        resolved: resolvedWindowPayload(pq.range),
        snapshot,
        window: {
          sampleCount: n,
          availabilityPct: round1(availabilityPct),
          outageCount: outages.length,
          outageTotalSec,
          outageLongestSec: outages.length > 0 ? Math.max(...outages.map((o) => o.durationSec)) : 0,
          linkMbpsCap: linkMbps,
        },
        resources: {
          cpu: { avg: cpuAvg, peak: cpuPeak, p95: round1(percentile95([...cpuArr].sort((a, b) => a - b))) },
          ram: {
            avgPct: ramAvgPct,
            peakPct: ramPeakPct,
            avgUsedMb: round1(avg(samples.map((s) => s.ramUsedMb))),
            totalMb: latest?.ramTotalMb ?? 0,
          },
          diskSpace: {
            avgPct: diskAvgPct,
            peakPct: diskPeakPct,
            usedGb: latest?.diskUsedGb ?? 0,
            totalGb: latest?.diskTotalGb ?? 0,
          },
          diskRead: { avgKbps: round1(avg(readArr)), peakKbps: round1(peakOf(readArr)), totalGb: kbpsSeriesToGb(readArr) },
          diskWrite: { avgKbps: round1(avg(writeArr)), peakKbps: round1(peakOf(writeArr)), totalGb: kbpsSeriesToGb(writeArr) },
          netUp: { avgKbps: round1(avg(netUpArr)), peakKbps: round1(peakOf(netUpArr)), totalGb: kbpsSeriesToGb(netUpArr) },
          netDown: { avgKbps: round1(avg(netDownArr)), peakKbps: round1(peakOf(netDownArr)), totalGb: kbpsSeriesToGb(netDownArr) },
          load: { avg: loadAvg, peak: loadPeak, cores },
        },
        timeline,
        hourly,
        weekday,
        weekdayHour,
        busiest: {
          hour: busiestHour,
          weekday: busiestWeekday,
          weekdayHour: busiestCell,
        },
        outages,
        bottlenecks,
        components,
        componentTimeseries,
        meta: { recordedSince: recordedSinceAgg._min.createdAt ? recordedSinceAgg._min.createdAt.toISOString() : null },
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

export const adminRoutes = app
