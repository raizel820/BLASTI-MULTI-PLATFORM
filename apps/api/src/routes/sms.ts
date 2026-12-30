import { Hono } from 'hono'
import { db, Prisma } from '@blasti/db'
import { requireAuth, requireAdmin, authErrorResponse, AuthError } from '../lib/auth'
import { checkRateLimit, RateLimitError, SMS_RATE_LIMIT } from '../lib/rate-limit'
import { validateBody } from '../lib/validations'
import { z } from 'zod'
import { recordSyncChange, resolveAgencyIdForUser } from '../lib/sync-helpers'
import { ensureInvoiceForSmsPurchase } from '../lib/billing-invoices'
import { appendTxEvent } from '../lib/tx-log'
import { smsPurchasePendingCopy, smsPurchaseApprovedCopy, smsPurchaseRejectedCopy } from '../lib/notification-copy'

const app = new Hono()

const smsPurchaseSchema = z.object({
  packId: z.enum(['20', '50', '100', '200'], { message: 'Invalid pack ID. Allowed: 20, 50, 100, 200' }),
})

/**
 * Phase 1e: SMS packs now require admin approval or webhook confirmation
 * before credits are granted. Direct DB increments are removed.
 * Purchase creates a PENDING record that must be approved.
 */
const ALLOWED_PACKS: Record<string, { quantity: number; price: number }> = {
  '20': { quantity: 20, price: 200 },
  '50': { quantity: 50, price: 400 },
  '100': { quantity: 100, price: 700 },
  '200': { quantity: 200, price: 1200 },
}

// POST /sms/purchase — Purchase an SMS pack (creates PENDING record, no credits yet)
app.post('/purchase', async (c) => {
  try {
    const user = await requireAuth(c)

    checkRateLimit(user.id, SMS_RATE_LIMIT)

    const body = await c.req.json()
    const validation = validateBody(smsPurchaseSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { packId } = validation.data
    const pack = ALLOWED_PACKS[packId]
    const userId = user.id

    // Deduplication: 5-minute cooldown per pack per user
    const fiveMinutesAgo = new Date(Date.now() - 5 * 60 * 1000)
    const recentPurchase = await db.smsPurchase.findFirst({
      where: { userId, quantity: pack.quantity, createdAt: { gte: fiveMinutesAgo } },
    })

    if (recentPurchase) {
      return c.json({ error: 'You already purchased this pack recently. Please wait a few minutes.' }, 429)
    }

    // Phase 1e: Create PENDING purchase — NO direct increment of freeSmsCount
    // Credits are only granted when admin approves or webhook confirms payment
    const purchase = await db.smsPurchase.create({
      data: {
        userId,
        quantity: pack.quantity,
        price: pack.price,
        status: 'PENDING', // Must be approved before credits are granted
      },
    })

    // Notify user that purchase is pending approval (0.7.04 — trilingual)
    await db.notification.create({
      data: {
        userId,
        type: 'SMS_PURCHASE_PENDING',
        ...smsPurchasePendingCopy(pack.quantity, pack.price),
      },
    })

    // 0.6.81 — manual (receipt-verification) purchase intent in the tx stream.
    appendTxEvent({
      stage: 'manual_submit',
      message: `Manual SMS pack request — ${pack.price} DA for ${pack.quantity} credits (awaiting admin review)`,
      level: 'info',
      data: { packId, quantity: pack.quantity },
      identity: { userId: user.id, username: user.username, role: user.role },
      ref: purchase.id,
      txType: 'sms',
      status: 'PENDING',
      amount: pack.price,
      method: 'MANUAL',
    })

    return c.json({
      success: true,
      purchaseId: purchase.id,
      status: 'PENDING',
      message: 'Purchase created. Credits will be added once payment is verified.',
    })
  } catch (error: unknown) {
    if (error instanceof RateLimitError) {
      return c.json({ success: false, error: error.message, retryAfter: error.retryAfter }, 429)
    }
    if (error instanceof AuthError) {
      const err = authErrorResponse(error)
      return c.json({ success: err.success, error: err.error }, err.status as any)
    }
    if (error instanceof Prisma.PrismaClientKnownRequestError) {
      return c.json({ success: false, error: 'Database error occurred' }, 500)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /sms/purchase — Get user's SMS purchase history
// Task 2-b: purchases carry status/paymentProvider/createdAt (full model rows) and the
// response adds aggregates computed over ALL the user's purchases (not just the 10 returned):
//   totalPurchased / totalSpent — SUM(quantity)/SUM(price) of APPROVED purchases only
//   pendingCount                — COUNT of purchases still awaiting approval
app.get('/purchase', async (c) => {
  try {
    const user = await requireAuth(c)
    const userId = user.id

    const purchases = await db.smsPurchase.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      take: 10,
    })

    // Aggregates over the user's ENTIRE purchase history — one groupBy on status
    const statusAgg = await db.smsPurchase.groupBy({
      by: ['status'],
      where: { userId },
      _sum: { quantity: true, price: true },
      _count: { status: true },
    })

    let totalPurchased = 0
    let totalSpent = 0
    let pendingCount = 0
    for (const row of statusAgg) {
      if (row.status === 'APPROVED') {
        totalPurchased = row._sum.quantity ?? 0
        totalSpent = row._sum.price ?? 0
      } else if (row.status === 'PENDING') {
        pendingCount = row._count.status
      }
    }

    return c.json({ success: true, purchases, totalPurchased, totalSpent, pendingCount })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /sms/approve/:id — Admin approves an SMS purchase and grants credits
// Phase 1e: This is the ONLY way credits are added (replacing direct DB increments)
app.post('/approve/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const purchaseId = c.req.param('id')

    const purchase = await db.smsPurchase.findUnique({ where: { id: purchaseId } })
    if (!purchase) {
      return c.json({ success: false, error: 'Purchase not found' }, 404)
    }

    if (purchase.providerRef) {
      return c.json({ success: false, error: 'Gateway-owned SMS purchases cannot be manually approved' }, 409)
    }
    if (purchase.status !== 'PENDING') {
      return c.json({ success: false, error: `Purchase already ${purchase.status.toLowerCase()}` }, 400)
    }

    // Phase 1e: Atomic conditional claim — approve purchase AND increment credits ONCE
    const userAgencyId = await resolveAgencyIdForUser(purchase.userId)
    const result = await db.$transaction(async (tx) => {
      const claim = await tx.smsPurchase.updateMany({
        where: { id: purchaseId, status: 'PENDING' },
        data: { status: 'APPROVED' },
      })
      if (claim.count === 0) return null
      const updatedPurchase = await tx.smsPurchase.findUniqueOrThrow({ where: { id: purchaseId } })

      await tx.user.update({
        where: { id: purchase.userId },
        data: { freeSmsCount: { increment: purchase.quantity } },
      })
      if (userAgencyId) {
        await recordSyncChange({ tx, agencyId: userAgencyId, model: 'User', recordId: purchase.userId, operation: 'update' })
      }

      // 0.7.14 — trilingual copy (ar|fr|en).
      const approvedCopy = smsPurchaseApprovedCopy(purchase.quantity)
      const notif = await tx.notification.create({
        data: {
          userId: purchase.userId,
          type: 'SMS_PURCHASED',
          title: approvedCopy.title,
          message: approvedCopy.message,
        },
      })
      if (userAgencyId) {
        await recordSyncChange({ tx, agencyId: userAgencyId, model: 'Notification', recordId: notif.id, operation: 'create' })
      }

      return updatedPurchase
    })

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'SMS_PURCHASE_APPROVE',
        entityType: 'SMS_PURCHASE',
        entityId: purchaseId,
        details: JSON.stringify({ approvedFor: purchase.userId, quantity: purchase.quantity }),
      },
    }).catch(() => {})

    // 0.6.81 — admin review outcome in the tx stream.
    appendTxEvent({
      stage: 'manual_approved',
      message: `Manual SMS purchase APPROVED by admin — ${purchase.quantity} credits granted`,
      level: 'info',
      data: { approvedFor: purchase.userId, quantity: purchase.quantity, adminId: admin.id, adminUsername: admin.username },
      identity: { userId: purchase.userId, role: 'SERVER' },
      ref: purchaseId,
      txType: 'sms',
      status: 'APPROVED',
      amount: purchase.price,
      method: 'MANUAL',
    })

    // Billing: issue the legal receipt for the approved SMS pack (best-effort).
    try {
      await ensureInvoiceForSmsPurchase(purchaseId)
    } catch (err) {
      console.warn('[sms] Failed to issue receipt for approved SMS purchase:', err)
    }

    return c.json({ success: true, purchase: result })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// POST /sms/reject/:id — Admin rejects an SMS purchase
app.post('/reject/:id', async (c) => {
  try {
    const admin = await requireAdmin(c)
    const purchaseId = c.req.param('id')

    const purchase = await db.smsPurchase.findUnique({ where: { id: purchaseId } })
    if (!purchase) {
      return c.json({ success: false, error: 'Purchase not found' }, 404)
    }

    if (purchase.providerRef) {
      return c.json({ success: false, error: 'Gateway-owned SMS purchases cannot be manually rejected' }, 409)
    }
    if (purchase.status !== 'PENDING') {
      return c.json({ success: false, error: `Purchase already ${purchase.status.toLowerCase()}` }, 400)
    }

    const userAgencyId = await resolveAgencyIdForUser(purchase.userId)
    const result = await db.$transaction(async (tx) => {
      const claim = await tx.smsPurchase.updateMany({
        where: { id: purchaseId, status: 'PENDING' },
        data: { status: 'REJECTED' },
      })
      if (claim.count === 0) return null
      const updatedPurchase = await tx.smsPurchase.findUniqueOrThrow({ where: { id: purchaseId } })

      // 0.7.14 — trilingual copy (ar|fr|en).
      const rejectedCopy = smsPurchaseRejectedCopy(purchase.quantity)
      const notif = await tx.notification.create({
        data: {
          userId: purchase.userId,
          type: 'SMS_PURCHASE_REJECTED',
          title: rejectedCopy.title,
          message: rejectedCopy.message,
        },
      })
      if (userAgencyId) {
        await recordSyncChange({ tx, agencyId: userAgencyId, model: 'Notification', recordId: notif.id, operation: 'create' })
      }

      return updatedPurchase
    })

    void db.auditLog.create({
      data: {
        userId: admin.id,
        action: 'SMS_PURCHASE_REJECT',
        entityType: 'SMS_PURCHASE',
        entityId: purchaseId,
        details: JSON.stringify({ rejectedFor: purchase.userId, quantity: purchase.quantity }),
      },
    }).catch(() => {})

    // 0.6.81 — admin review outcome in the tx stream.
    appendTxEvent({
      stage: 'manual_rejected',
      message: `Manual SMS purchase REJECTED by admin — no credits granted`,
      level: 'warn',
      data: { rejectedFor: purchase.userId, quantity: purchase.quantity, adminId: admin.id, adminUsername: admin.username },
      identity: { userId: purchase.userId, role: 'SERVER' },
      ref: purchaseId,
      txType: 'sms',
      status: 'REJECTED',
      amount: purchase.price,
      method: 'MANUAL',
    })

    return c.json({ success: true, purchase: result })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

export const smsRoutes = app
