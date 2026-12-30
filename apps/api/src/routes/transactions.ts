import { Hono } from 'hono'
import { db } from '@blasti/db'
import { requireAuth, requireAgencyAccess, authErrorResponse } from '../lib/auth'
import { validateBody } from '../lib/validations'
import { ensureInvoiceForTransaction } from '../lib/billing-invoices'
import { z } from 'zod'
import { getCheckoutStatus, expireCheckout } from '../lib/chargily-service'
import { fulfillCheckoutFailed, fulfillCheckoutPaid, normalizeChargilyStatus, computeSubscriptionExpiry, type FulfillmentCheckout } from '../lib/chargily-fulfill'
import { appendTxEvent } from '../lib/tx-log'

const app = new Hono()

const createTransactionSchema = z.object({
  agencyId: z.string().min(1, 'Agency ID is required'),
  amount: z.number().int().positive('Amount must be a positive number'),
  // 0.6.55 — the old z.enum(['BASIC','PREMIUM']) pinned creation to a catalog
  // that has been DYNAMIC since subscription plans became DB-managed
  // (ENTERPRISE, custom owner plans…). Any non-empty plan name is accepted
  // and resolved against the SubscriptionPlan catalog below (the snapshot
  // fallback already handles unknown names).
  plan: z.string().min(1, 'Plan is required').max(40, 'Plan name too long'),
  paymentMethod: z.enum(['CCP', 'BANK_TRANSFER', 'E_WALLET', 'CASH'], { message: 'Invalid payment method' }),
  receiptUrl: z.string().optional(),
})

// POST /transactions — Create transaction
app.post('/', async (c) => {
  try {
    const body = await c.req.json()
    const validation = validateBody(createTransactionSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { agencyId, amount, plan, paymentMethod, receiptUrl } = validation.data

    await requireAgencyAccess(c, agencyId)

    const agency = await db.agency.findUnique({ where: { id: agencyId } })
    if (!agency) return c.json({ success: false, error: 'Agency not found' }, 404)

    // Snapshot: look up the current SubscriptionPlan to freeze price & name
    let planName: string | undefined
    let amountPaid: number | undefined
    const subscriptionPlan = await db.subscriptionPlan.findFirst({
      where: { name: plan, isActive: true },
    })
    if (subscriptionPlan) {
      planName = subscriptionPlan.displayName || subscriptionPlan.name
      amountPaid = subscriptionPlan.price
    } else {
      // Fallback: use the plan string and amount from the request
      planName = plan
      amountPaid = amount
    }

    const transaction = await db.transaction.create({
      data: { agencyId, amount, plan, paymentMethod, receiptUrl, status: 'PENDING', amountPaid, planName },
    })

    // 0.8.00 (P1): never knock an ACTIVE/TRIAL agency offline while a renewal/upgrade payment awaits review.
    const existingAgency = await db.agency.findUnique({ where: { id: agencyId }, select: { subscriptionStatus: true } })
    if (!existingAgency || !['ACTIVE', 'TRIAL'].includes(String(existingAgency.subscriptionStatus || '').toUpperCase())) {
      await db.agency.update({ where: { id: agencyId }, data: { subscriptionStatus: 'PENDING' } })
    }

    return c.json({ success: true, transaction }, 201)
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// GET /transactions — List transactions
//
// Query params:
//   status  — PENDING | APPROVED | REJECTED | COMPLETED | FAILED (optional)
//   type    — 'online' (Chargily checkout payments: providerRef set) |
//             'manual' (receipt-upload payments: no gateway reference) |
//             omitted → both (optional)
//   q       — 0.6.55 free-text search: agency name / custom code, payer
//             username / fullName / email, gateway ref, or the row id
//             (optional)
//   from/to — 0.6.55 date-range filters on createdAt, YYYY-MM-DD inclusive
//             (optional)
//   limit / offset — pagination (defaults 20 / 0)
//
// Response extras (0.6.55):
//   totals  — { pending, settled, failed, settledAmount } computed over the
//             SAME filters (both feeds for SUPER_ADMIN) so KPI cards are
//             true page-independently.
//   invoiceSourceIds — the subset of the page's settled rows that ALREADY
//             have an invoice; the console shows "issue invoice" only on
//             settled rows missing from this set.
//
// Online vs manual discrimination: online payments are created by
// payment-checkout.ts which ALWAYS stamps providerRef with the Chargily
// checkout id; manual receipts leave providerRef at its schema default ('').
// The schema default of paymentProvider is 'chargily' for legacy rows, so
// providerRef — not paymentProvider — is the reliable discriminator.
app.get('/', async (c) => {
  try {
    const user = await requireAuth(c)
    const status = c.req.query('status')
    const type = c.req.query('type')
    const q = (c.req.query('q') || '').trim()
    const from = c.req.query('from') || ''
    const to = c.req.query('to') || ''
    const limit = parseInt(c.req.query('limit') || '20', 10)
    const offset = parseInt(c.req.query('offset') || '0', 10)

    const where: Record<string, unknown> = {}
    const whereAnd: Array<Record<string, unknown>> = []
    if (status) where.status = status
    if (type === 'online') {
      where.providerRef = { not: '' }
    } else if (type === 'manual') {
      // 0.6.55 — type + q BOTH add OR-shapes; they must not overwrite each
      // other, so the type discriminator rides the AND list.
      whereAnd.push({ OR: [{ providerRef: '' }, { providerRef: null }] })
    }
    // 0.6.55 — inclusive createdAt date range (legacy rows predate the
    // billing upgrade; admins backfilling invoices filter by month).
    if (/^\d{4}-\d{2}-\d{2}$/.test(from) || /^\d{4}-\d{2}-\d{2}$/.test(to)) {
      const created: Record<string, unknown> = {}
      if (/^\d{4}-\d{2}-\d{2}$/.test(from)) created.gte = new Date(`${from}T00:00:00.000Z`)
      if (/^\d{4}-\d{2}-\d{2}$/.test(to)) created.lte = new Date(`${to}T23:59:59.999Z`)
      where.createdAt = created
    }
    // 0.6.55 — free-text search across the human-identifiable columns.
    if (q) {
      whereAnd.push({ OR: [
        { id: q },
        { providerRef: { contains: q, mode: 'insensitive' } },
        { planName: { contains: q, mode: 'insensitive' } },
        { agency: { is: { OR: [
          { name: { contains: q, mode: 'insensitive' } },
          { customCode: { contains: q, mode: 'insensitive' } },
          { owner: { is: { OR: [
            { username: { contains: q, mode: 'insensitive' } },
            { fullName: { contains: q, mode: 'insensitive' } },
            { email: { contains: q, mode: 'insensitive' } },
          ] } } },
        ] } } },
      ] })
    }
    if (whereAnd.length > 0) where.AND = whereAnd

    // SMS purchase feed filters — same semantics, different columns:
    //   status: SmsPurchase has no COMPLETED (Chargily settles at APPROVED) —
    //           map a COMPLETED filter to APPROVED so the admin's "settled"
    //           query returns the SMS equivalent too.
    //   type:   online = chargily checkout (providerRef stamped), manual =
    //           receipt upload (paymentProvider stays 'manual').
    //   0.6.55 — q also matches the buyer account; from/to match createdAt.
    const smsWhere: Record<string, unknown> = {}
    if (status) smsWhere.status = status === 'COMPLETED' ? 'APPROVED' : status
    if (type === 'online') {
      smsWhere.paymentProvider = 'chargily'
    } else if (type === 'manual') {
      smsWhere.paymentProvider = 'manual'
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(from) || /^\d{4}-\d{2}-\d{2}$/.test(to)) {
      const created: Record<string, unknown> = {}
      if (/^\d{4}-\d{2}-\d{2}$/.test(from)) created.gte = new Date(`${from}T00:00:00.000Z`)
      if (/^\d{4}-\d{2}-\d{2}$/.test(to)) created.lte = new Date(`${to}T23:59:59.999Z`)
      smsWhere.createdAt = created
    }
    if (q) {
      smsWhere.user = { is: { OR: [
        { username: { contains: q, mode: 'insensitive' } },
        { fullName: { contains: q, mode: 'insensitive' } },
        { email: { contains: q, mode: 'insensitive' } },
      ] } }
    }

    if (user.role !== 'SUPER_ADMIN') {
      const ownedAgency = await db.agency.findFirst({
        where: { ownerId: user.id },
        select: { id: true },
      })
      if (ownedAgency) {
        where.agencyId = ownedAgency.id
      } else {
        const staffRecord = await db.agencyStaff.findFirst({
          where: { userId: user.id, isActive: true },
          select: { agencyId: true },
        })
        if (staffRecord) {
          where.agencyId = staffRecord.agencyId
        } else {
          return c.json({ success: true, transactions: [], total: 0, limit, offset })
        }
      }
    }

    const [transactions, total, smsPurchases, smsTotal] = await Promise.all([
      db.transaction.findMany({
        where,
        include: {
          agency: {
            select: {
              id: true, name: true, customCode: true, category: true,
              subscriptionTier: true, subscriptionStatus: true,
              // Payer account contact (admin online-payment reconciliation view)
              owner: { select: { username: true, fullName: true, email: true } },
            },
          },
          reviewer: { select: { id: true, fullName: true, username: true } },
        },
        orderBy: { createdAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      db.transaction.count({ where }),
      // ── ALL-transactions mandate (field report: "admin transactions must
      // include ALL transactions with no exception") — the admin console must
      // show SMS pack purchases NEXT TO subscription payments. For
      // SUPER_ADMIN the SmsPurchase feed is merged into the same
      // desc-by-createdAt page; agency-scoped callers keep the
      // subscription-only view (SmsPurchase has no agency dimension).
      user.role === 'SUPER_ADMIN'
        ? db.smsPurchase.findMany({
            where: smsWhere,
            include: { user: { select: { id: true, username: true, fullName: true, email: true } } },
            orderBy: { createdAt: 'desc' },
            take: limit + offset,
          })
        : Promise.resolve([] as never[]),
      user.role === 'SUPER_ADMIN' ? db.smsPurchase.count({ where: smsWhere }) : Promise.resolve(0),
    ])

    // Normalize SMS purchases into the transaction row shape the admin
    // console renders, tagged with kind so the UI can badge + hide
    // subscription-only actions (review/reconcile).
    const smsRows = (smsPurchases as Array<Record<string, unknown>>).map((p) => ({
      id: p.id,
      kind: 'sms_purchase' as const,
      amount: p.price,
      amountPaid: p.price,
      currencySnapshot: 'DZD',
      plan: 'SMS_PACK',
      planName: `SMS Pack ×${p.quantity}`,
      quantity: p.quantity,
      status: p.status,
      paymentMethod: p.paymentMethod ?? null,
      paymentProvider: p.paymentProvider,
      providerRef: p.providerRef ?? null,
      receiptUrl: p.receiptUrl ?? null,
      webhookVerified: p.webhookVerified,
      reviewedBy: null,
      reviewedAt: null,
      rejectionReason: null,
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
      agency: null,
      reviewer: null,
      user: p.user,
    }))

    // Merge + single desc-by-createdAt page. Both sides were already limited
    // to limit+offset rows, so slicing in memory is bounded.
    const merged = ([
      ...(transactions as Array<Record<string, unknown>>).map((t) => ({ ...t, kind: 'subscription' as const })),
      ...smsRows,
    ] as Array<Record<string, unknown>>)
      .sort((a, b) => new Date(b.createdAt as string).getTime() - new Date(a.createdAt as string).getTime())
      .slice(offset, offset + limit)

    // ── 0.6.55 — page-independent KPI totals (same filters, both feeds). ──
    // Settled = APPROVED/COMPLETED for transactions, APPROVED for SMS packs.
    let totals = { pending: 0, settled: 0, failed: 0, settledAmount: 0 }
    const settledStatuses = ['APPROVED', 'COMPLETED']
    if (user.role === 'SUPER_ADMIN') {
      const txAgg = await db.transaction.aggregate({
        where: { ...(where as object), status: { in: settledStatuses } } as any,
        _count: { _all: true },
        _sum: { amountPaid: true, amount: true },
      })
      const smsAgg = await db.smsPurchase.aggregate({
        where: { ...(smsWhere as object), status: 'APPROVED' } as any,
        _count: { _all: true },
        _sum: { price: true },
      })
      const [txPending, smsPending] = await Promise.all([
        db.transaction.count({ where: { ...(where as object), status: 'PENDING' } as any }),
        db.smsPurchase.count({ where: { ...(smsWhere as object), status: 'PENDING' } as any }),
      ])
      const [txFailed, smsFailed] = await Promise.all([
        db.transaction.count({ where: { ...(where as object), status: { in: ['FAILED', 'REJECTED'] } } as any }),
        db.smsPurchase.count({ where: { ...(smsWhere as object), status: { in: ['FAILED', 'REJECTED'] } } as any }),
      ])
      totals = {
        pending: txPending + smsPending,
        settled: (txAgg._count._all || 0) + (smsAgg._count._all || 0),
        failed: txFailed + smsFailed,
        settledAmount: (txAgg._sum.amountPaid ?? txAgg._sum.amount ?? 0) + (smsAgg._sum.price ?? 0),
      }
    } else {
      const agg = await db.transaction.aggregate({
        where: { ...(where as object), status: { in: settledStatuses } } as any,
        _count: { _all: true },
        _sum: { amountPaid: true, amount: true },
      })
      const [pending, failed] = await Promise.all([
        db.transaction.count({ where: { ...(where as object), status: 'PENDING' } as any }),
        db.transaction.count({ where: { ...(where as object), status: { in: ['FAILED', 'REJECTED'] } } as any }),
      ])
      totals = { pending, settled: agg._count._all || 0, failed, settledAmount: agg._sum.amountPaid ?? agg._sum.amount ?? 0 }
    }

    // Which settled rows on THIS page already carry an invoice — the console
    // offers "issue invoice" only on settled rows missing from this set.
    const settledIds = merged
      .filter((r) => settledStatuses.includes(String(r.status)))
      .map((r) => String(r.id))
    let invoiceSourceIds: string[] = []
    if (settledIds.length > 0) {
      const invoices = await db.invoice.findMany({
        where: { sourceId: { in: settledIds } },
        select: { sourceId: true },
      })
      invoiceSourceIds = invoices.map((i) => i.sourceId)
    }

    return c.json({ success: true, transactions: merged, total: total + smsTotal, limit, offset, totals, invoiceSourceIds })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// PUT /transactions/:id/review — Review (approve/reject) a transaction
app.put('/:id/review', async (c) => {
  try {
    // 0.8.00 SECURITY (P0): manual transaction review is SUPER_ADMIN-only.
    const user = await requireAdmin(c)
    const id = c.req.param('id')
    const body = await c.req.json()
    const transactionReviewSchema = z.object({ status: z.enum(['APPROVED', 'REJECTED']), rejectionReason: z.string().max(500).optional() })
    const validation = validateBody(transactionReviewSchema, body)
    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { status, rejectionReason } = validation.data

    const existingTransaction = await db.transaction.findUnique({ where: { id } })
    if (!existingTransaction) return c.json({ success: false, error: 'Transaction not found' }, 404)
    if (existingTransaction.providerRef) {
      return c.json({ success: false, error: 'Gateway-owned transactions cannot be manually approved or rejected' }, 409)
    }

    const reviewedBy = user.id

    // Optimistic Concurrency Control: include current version in WHERE, increment in data.
    // If two admins approve simultaneously, only the first update will match the version;
    // the second will affect 0 rows → conflict error, preventing double-grant.
    const updateResult = await db.transaction.updateMany({
      where: { id, status: 'PENDING', version: existingTransaction.version },
      data: {
        status,
        reviewedBy,
        reviewedAt: new Date(),
        rejectionReason: status === 'REJECTED' ? rejectionReason : null,
        version: { increment: 1 },
      },
    })

    if (updateResult.count === 0) {
      return c.json({ success: false, error: 'Transaction already reviewed or concurrently modified' }, 409)
    }

    // Fetch the updated record separately for the response
    const updatedTransaction = await db.transaction.findUnique({
      where: { id },
      include: {
        agency: { select: { id: true, name: true, customCode: true, subscriptionTier: true, subscriptionStatus: true } },
      },
    })

    if (status === 'APPROVED') {
      // Use snapshot values (amountPaid / planName) when updating agency tier
      const effectivePlan = existingTransaction.planName || existingTransaction.plan
      // 0.6.163 — FULL ACTIVATION PARITY WITH CHARGILY FULFILLMENT. Manual
      // approval used to set ONLY status+tier: no subscriptionPlanId, no
      // startsAt, no expiry — admin-approved subscriptions NEVER expired and
      // the benefits engine resolved the agency's plan through the FREE
      // fallback (resolveAgencyPlan), silently serving FREE limits to paying
      // agencies. Mirror chargily-fulfill.ts: link the plan row from the
      // transaction's plan snapshot ("BASIC (3m)" → "BASIC") and stamp
      // startsAt + expiry from the (Nm) period / billingCycle.
      // 0.8.00 (P1): Resolve plan by canonical `plan` key (not displayName `planName`)
      // and stack remaining active subscription days when renewing/upgrading.
      const approvedPlanKey = (existingTransaction.plan || existingTransaction.planName || '').split(' (')[0].trim()
      const approvedPlanRow = approvedPlanKey
        ? await db.subscriptionPlan.findFirst({ where: { name: approvedPlanKey } })
        : null
      const currentAgency = await db.agency.findUnique({
        where: { id: existingTransaction.agencyId },
        select: { subscriptionStatus: true, subscriptionExpiresAt: true },
      })
      const now = new Date()
      const baseStart =
        currentAgency?.subscriptionStatus === 'ACTIVE' &&
        currentAgency.subscriptionExpiresAt &&
        currentAgency.subscriptionExpiresAt.getTime() > now.getTime()
          ? currentAgency.subscriptionExpiresAt
          : now
      const { subscriptionExpiresAt: rawExpiry } = computeSubscriptionExpiry(
        existingTransaction.planName || existingTransaction.plan || null,
        approvedPlanRow?.billingCycle ?? null,
      )
      const durationMs = rawExpiry ? Math.max(0, rawExpiry.getTime() - now.getTime()) : 0
      const approvedExpiry = rawExpiry ? new Date(baseStart.getTime() + durationMs) : null
      await db.agency.update({
        where: { id: existingTransaction.agencyId },
        data: {
          subscriptionStatus: 'ACTIVE',
          subscriptionTier: existingTransaction.plan,
          subscriptionPlanId: approvedPlanRow?.id ?? null,
          subscriptionStartsAt: now,
          subscriptionExpiresAt: approvedExpiry,
        },
      })

      // If amountPaid wasn't set at creation (legacy rows), backfill it now
      if (existingTransaction.amountPaid === null || existingTransaction.amountPaid === undefined) {
        await db.transaction.update({
          where: { id: existingTransaction.id },
          data: {
            amountPaid: existingTransaction.amount,
            planName: existingTransaction.plan,
          },
        })
      }

      // Billing: issue the legal invoice for the approved payment (best-effort).
      try {
        await ensureInvoiceForTransaction(existingTransaction.id)
      } catch (err) {
        console.warn('[transactions] Failed to issue invoice for approved payment:', err)
      }
    }

    if (status === 'REJECTED') {
      await db.agency.update({ where: { id: existingTransaction.agencyId }, data: { subscriptionStatus: 'INACTIVE' } })
    }

    void db.auditLog.create({
      data: {
        userId: reviewedBy,
        action: status === 'APPROVED' ? 'PAYMENT_APPROVE' : 'PAYMENT_REJECT',
        entityType: 'TRANSACTION',
        entityId: id,
        details: JSON.stringify({ transactionId: id, agencyId: existingTransaction.agencyId, amount: existingTransaction.amount, plan: existingTransaction.plan, status, rejectionReason }),
      },
    }).catch(() => {})

    return c.json({ success: true, transaction: updatedTransaction })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── Cancel a PENDING payment (0.6.88) ───────────────────────────────────
// POST /transactions/:id/cancel
//
// Field report (log export 2026-11-18): a subscription checkout whose
// embedded gateway page was abandoned WITHOUT paying stayed PENDING forever
// — the agency could not cancel it, the admin console had no cancel either,
// and because subscriptionStatus PENDING counts as a "live" subscription
// (agency-subscription.tsx hasLiveSubscription) the agency was BLOCKED from
// re-subscribing. The 30-min sweeper only runs on an external timer and
// settles >30-min rows; an IMMEDIATE, user-driven cancel was missing.
//
// Gateway-owned rows (providerRef set) are probed FIRST — never cancel a
// payment that actually completed (the payer would lose money):
//   gateway paid .......... settle as PAID instead and refuse the cancel
//   gateway failed ........ settle FAILED through the standard fulfillment
//   gateway pending ....... expire the checkout remotely, then settle FAILED
//   gateway unreachable ... local-cancel ONLY for checkouts older than the
//                           sweeper's 30-min stale window (hosted checkouts
//                           auto-expire; below the window the payer may still
//                           be mid-payment, so we ask the caller to retry)
// Manual receipt rows (providerRef '') cancel locally with no gateway call.
// After a successful cancel the agency's subscriptionStatus is released
// (PENDING → INACTIVE) when no OTHER pending payment remains, un-blocking
// the Subscribe buttons immediately.
app.post('/:id/cancel', async (c) => {
  try {
    const user = await requireAuth(c)
    const id = c.req.param('id')

    const transaction = await db.transaction.findUnique({
      where: { id },
      include: {
        agency: { select: { id: true, name: true, ownerId: true, subscriptionStatus: true } },
      },
    })
    if (!transaction) return c.json({ success: false, error: 'Transaction not found' }, 404)
    if (transaction.status !== 'PENDING') {
      return c.json({ success: false, error: `Only PENDING payments can be canceled (current status: ${transaction.status})` }, 409)
    }

    // Platform admins cancel any agency's payment; otherwise the caller must
    // belong to (own) the agency the payment belongs to.
    const isPlatformAdmin = user.role === 'SUPER_ADMIN' || user.role === 'ADMIN'
    if (!isPlatformAdmin) await requireAgencyAccess(c, transaction.agencyId)

    const source = isPlatformAdmin ? 'admin-cancel' as const : 'agency-cancel' as const
    const cancelReason = isPlatformAdmin
      ? 'Canceled by platform admin before payment completion'
      : 'Canceled by agency before payment completion'
    const now = new Date()
    const ageMs = now.getTime() - new Date(transaction.createdAt).getTime()

    const gatewayPayload = (status: string): FulfillmentCheckout => ({
      id: transaction.providerRef || id,
      status,
      amount: transaction.amount,
      payment_method: transaction.paymentMethod,
      metadata: null,
    })

    if (transaction.providerRef) {
      let checkout: Awaited<ReturnType<typeof getCheckoutStatus>> | null = null
      let gatewayError = ''
      try {
        checkout = await getCheckoutStatus(transaction.providerRef)
      } catch (err) {
        gatewayError = err instanceof Error ? err.message : String(err)
      }

      if (checkout) {
        const normalized = normalizeChargilyStatus(String((checkout as { status?: string }).status || ''))
        if (normalized === 'paid') {
          // Money already moved — NEVER cancel. Settle as paid instead.
          try {
            await fulfillCheckoutPaid({
              ...gatewayPayload(String((checkout as { status?: string }).status || 'paid')),
            }, source)
          } catch (err) {
            console.warn('[transactions] cancel-guard: paid settlement failed:', err)
          }
          return c.json({
            success: false,
            error: 'This payment was already completed at the gateway — it has been settled as PAID instead of canceled.',
          }, 409)
        }
        if (normalized === 'failed') {
          await fulfillCheckoutFailed(gatewayPayload(String((checkout as { status?: string }).status || 'failed')), source)
          const updated = await db.transaction.findUnique({ where: { id } })
          return c.json({ success: true, transaction: updated, canceledVia: 'gateway-failed' })
        }
        // Still pending at the gateway — expire it remotely so no charge can
        // complete after this point, then settle the local row as FAILED.
        try { await expireCheckout(transaction.providerRef) } catch (err) {
          console.warn('[transactions] cancel: gateway expire failed (continuing):', err instanceof Error ? err.message : err)
        }
        await fulfillCheckoutFailed(gatewayPayload('expired'), source)
        const updated = await db.transaction.findUnique({ where: { id } })
        return c.json({ success: true, transaction: updated, canceledVia: 'gateway-expired' })
      }

      // Gateway unreachable — protect the payer below the stale window.
      if (ageMs < 30 * 60 * 1000) {
        return c.json({
          success: false,
          error: `Payment gateway unreachable (${gatewayError || 'unknown error'}) — the payment is too recent to cancel blindly. Please retry in a few minutes.`,
        }, 503)
      }
    }

    // Local cancel (manual receipt rows, or gateway rows past the stale
    // window with the gateway unreachable). OCC guard mirrors /review.
    const updateResult = await db.transaction.updateMany({
      where: { id: transaction.id, status: 'PENDING', version: transaction.version },
      data: {
        status: 'CANCELED',
        rejectionReason: cancelReason,
        reviewedBy: user.id,
        reviewedAt: now,
        version: { increment: 1 },
      },
    })
    if (updateResult.count === 0) {
      return c.json({ success: false, error: 'Transaction already reviewed or concurrently modified' }, 409)
    }

    // Release the agency gate: PENDING subscriptionStatus blocks re-subscribing
    // (hasLiveSubscription counts PENDING as live). Flip to INACTIVE only when
    // THIS was the last pending payment for the agency.
    const agencyId = transaction.agencyId
    const otherPending = await db.transaction.count({
      where: { agencyId, status: 'PENDING', id: { not: transaction.id } },
    })
    if (!otherPending && transaction.agency?.subscriptionStatus === 'PENDING') {
      await db.agency.update({ where: { id: agencyId }, data: { subscriptionStatus: 'INACTIVE' } })
    }

    void db.auditLog.create({
      data: {
        userId: user.id,
        action: isPlatformAdmin ? 'PAYMENT_ADMIN_CANCEL' : 'PAYMENT_AGENCY_CANCEL',
        entityType: 'TRANSACTION',
        entityId: transaction.id,
        details: JSON.stringify({
          transactionId: transaction.id,
          agencyId,
          amount: transaction.amount,
          plan: transaction.planName || transaction.plan,
          providerRef: transaction.providerRef || null,
          gatewayProbed: !!transaction.providerRef,
          ageMinutes: Math.round(ageMs / 60000),
        }),
      },
    }).catch(() => {})

    appendTxEvent({
      stage: 'payment_canceled',
      message: `${isPlatformAdmin ? 'Platform admin' : 'Agency'} canceled the pending ${transaction.planName || transaction.plan} payment (${transaction.amount} DA) before completion`,
      level: 'info',
      data: { source, via: 'local', plan: transaction.plan },
      identity: { agencyId, role: isPlatformAdmin ? 'SUPER_ADMIN' : 'AGENCY_OWNER', userId: user.id, username: user.username || undefined },
      ref: transaction.id,
      checkoutId: transaction.providerRef || null,
      txType: 'subscription',
      status: 'CANCELED',
      amount: transaction.amount,
    })

    const updated = await db.transaction.findUnique({ where: { id } })
    return c.json({ success: true, transaction: updated, canceledVia: 'local' })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

export const transactionRoutes = app
