/**
 * @blasti/api — Payment Checkout Route (Chargily Pay v2)
 *
 * Unified Chargily checkout creation for ALL payment surfaces:
 *   - Subscriptions      (agency plan + billing period, incl. period discounts)
 *   - SMS credit packs   (customer wallet top-ups)
 *   - Hardware orders    (devices: TV / PC / KIOSK / PRINTER, UPFRONT model)
 *
 * Routes:
 *   POST /api/payment/create-checkout  — Create a Chargily checkout session
 *   GET  /api/payment/checkout/:id     — Get checkout status (with automatic
 *                                        fulfillment fallback when the webhook
 *                                        has not been configured — this makes
 *                                        the integration work with ONLY the
 *                                        API keys entered by the super admin)
 *
 * Payment methods: EDAHABIA (Algérie Poste) and CIB (SATIM) — the two
 * gateways supported by Chargily Pay in Algeria.
 *
 * Docs: https://dev.chargily.com/pay-v2/introduction
 */

import { Hono } from 'hono'
import { db } from '@blasti/db'
import { requireAuth, requireAdmin, requireAgencyAccess, requireAgencyAuthority, authErrorResponse } from '../lib/auth'
import {
  createCheckout,
  getCheckoutStatus,
  getBalance,
  isChargilyConfigured,
  isChargilyLiveMode,
  expireCheckout,
  getChargilyKeyDiagnostics,
} from '../lib/chargily-service'
import { fulfillCheckoutPaid, fulfillCheckoutFailed, normalizeChargilyStatus } from '../lib/chargily-fulfill'
import { validateBody } from '../lib/validations'
import { computeUpgradeCredit, applyProration, computePeriodDiscount } from '../lib/subscription-proration'
import { appendTxEvent } from '../lib/tx-log'
import { z } from 'zod'

const app = new Hono()

// ─── Schemas ────────────────────────────────────────────────────────────────

const SMS_PACKS: Record<string, { quantity: number; price: number }> = {
  '20': { quantity: 20, price: 200 },
  '50': { quantity: 50, price: 400 },
  '100': { quantity: 100, price: 700 },
  '200': { quantity: 200, price: 1200 },
}

const createCheckoutSchema = z.object({
  type: z.enum(['subscription', 'sms', 'hardware'], {
    message: 'type must be subscription, sms or hardware',
  }),
  paymentMethod: z.enum(['edahabia', 'cib']).default('edahabia'),
  locale: z.enum(['ar', 'en', 'fr']).optional(),
  // Optional explicit return base (http/https) — overrides Origin detection
  // (used by the Capacitor/Electron shells whose origin is not a web URL).
  returnUrl: z.string().url().optional(),
  // Optional custom-scheme deep link (Capacitor Android: `blasti://payment/result`)
  // appended (URL-encoded) to the success AND failure URLs. When the payer's
  // browser lands on the result page, it bounces straight back into the app
  // (BROWSABLE intent-filter) which routes to the in-app payment result.
  deepLink: z.string().regex(/^blasti:\/\/\S+$/, 'deepLink must be a blasti:// URL').optional(),
  // subscription:
  agencyId: z.string().min(1).optional(),
  plan: z.string().min(1).optional(),
  period: z.union([z.literal(1), z.literal(3), z.literal(6), z.literal(12), z.literal(24), z.literal(36)]).optional(),
  hardwareOrderIds: z.array(z.string().min(1)).optional(),
  // sms:
  packId: z.enum(['20', '50', '100', '200']).optional(),
  // hardware:
  orderId: z.string().min(1).optional(),
})

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Hosts that can never be PUBLIC redirect targets. The hosted Chargily page
 * runs on the gateway's servers — a redirect to `localhost` / a LAN IP / the
 * device's own WebView origin lands the payer on a dead "site can't be
 * reached" page (mobile/Capacitor: WebView origin = `https://localhost` →
 * after paying, the phone's browser hit http(s)://localhost and died there).
 * When the candidate base is one of these we fall through to the next
 * candidate (NEXTAUTH_URL) instead.
 */
function isNonPublicHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return (
    h === 'localhost' || h.endsWith('.localhost') ||
    h === '127.0.0.1' || h === '0.0.0.0' || h === '[::1]' || h === '::1' ||
    h.startsWith('10.') || h.startsWith('192.168.') || h.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) ||
    h.endsWith('.local')
  );
}

/**
 * Resolve the public base URL for success/failure redirects.
 *
 * Priority:
 *   1. explicit returnUrl from the client (Capacitor/Electron shells)
 *   2. the request Origin header (regular web browsers — works on the
 *      droplet domain, the preview gateway and localhost alike)
 *   3. NEXTAUTH_URL (production env)
 *   4. http://localhost:3000 (dev fallback)
 *
 * Device-local candidates (localhost / LAN IP) are SKIPPED at every step
 * except the dev fallback — they can never be opened by the hosted page's
 * server-side redirect.
 */
function resolveBaseUrl(c: { req: { header(name: string): string | undefined; url: string } }, explicit?: string): string {
  if (explicit && /^https?:\/\//i.test(explicit)) {
    // Use only the origin part (strip any path — we append hash routes).
    try {
      const u = new URL(explicit);
      if (!isNonPublicHost(u.hostname)) return u.origin;
    } catch {
      /* fall through */
    }
  }
  const origin = c.req.header('Origin')
  if (origin && /^https?:\/\//i.test(origin)) {
    try {
      const u = new URL(origin);
      if (!isNonPublicHost(u.hostname)) return u.origin;
    } catch {
      /* fall through */
    }
  }
  // 0.6.36: production domain instead of localhost — when neither an explicit
  // returnUrl nor an Origin header is available (origin-less shell clients),
  // the Chargily hosted page must land on the PUBLIC web app, never localhost.
  return process.env.NEXTAUTH_URL || 'https://blastidz.online'
}

/** Ensure Chargily keys are configured before creating a checkout. */
async function ensureChargilyReady() {
  const configured = await isChargilyConfigured()
  if (!configured) {
    throw Object.assign(new Error('chargily_not_configured'), { status: 503 })
  }
}

/**
 * 0.6.76 — build the hosted-page return URLs for ONE branch, AFTER its local
 * ledger row exists. `ref` is that row's id (Transaction / SmsPurchase): the
 * paying browser has NO localStorage, so the result page used to recover the
 * checkout id via GET /payment/pending — the single most-recent pending row,
 * ambiguous with concurrent payments and wrong across devices. With `ref` in
 * the URL the browser result page (and the app that bounces back from it)
 * polls the EXACT payment. `deep` is the blasti:// scheme shells bounce into.
 */
function buildReturnUrls(baseUrl: string, deepLink?: string, ref?: string): { successUrl: string; failureUrl: string } {
  const refQuery = ref ? `&ref=${encodeURIComponent(ref)}` : ''
  const deepQuery = deepLink ? `&deep=${encodeURIComponent(deepLink)}` : ''
  return {
    successUrl: `${baseUrl}/#/payment/result?status=success${refQuery}${deepQuery}`,
    failureUrl: `${baseUrl}/#/payment/result?status=failed${refQuery}${deepQuery}`,
  }
}

// ─── POST /create-checkout — Create a Chargily checkout session ───────

app.post('/create-checkout', async (c) => {
  // PRODUCTION FIX: hoisted so the outer catch can attribute checkout_failed
  // events to the authenticated user (when auth already succeeded).
  let user: Awaited<ReturnType<typeof requireAuth>> | null = null
  try {
    user = await requireAuth(c)
    const body = await c.req.json()
    const validation = validateBody(createCheckoutSchema, body)

    if (validation.error) {
      return c.json({ success: false, error: validation.error.error, details: validation.error.details }, 400)
    }

    const { type, paymentMethod, locale, returnUrl, deepLink } = validation.data
    await ensureChargilyReady()

    const baseUrl = resolveBaseUrl(c, returnUrl)
    // Static redirect targets are built PER BRANCH (buildReturnUrls) once the
    // local ledger row exists — its id rides in the URL as `ref` and the
    // shells' `deep` blasti:// link bounces the payer's browser into the app
    // that started the payment (see payment-deep-link.ts).

    // 0.6.38 — per-checkout webhook: pin settlement to THIS server so the
    // confirmation no longer depends on a dashboard-configured webhook URL
    // or the 30-minute stale-checkout sweeper. Chargily POSTs checkout.paid /
    // checkout.failed here the moment the payer completes (chargily-service
    // maps webhookEndpoint → webhook_endpoint). Falls back to NEXTAUTH_URL;
    // empty when neither is set (unchanged legacy behavior).
    const webhookBase = (process.env.PUBLIC_BASE_URL || process.env.NEXTAUTH_URL || '').replace(/\/+$/, '')
    const webhookEndpoint = webhookBase ? `${webhookBase}/api/payment/webhook` : undefined

    // ─────────────────────────────────────────────────────────────
    // SUBSCRIPTION (optionally bundling pending UPFRONT hardware orders)
    // ─────────────────────────────────────────────────────────────
    if (type === 'subscription') {
      const { agencyId, plan, period, hardwareOrderIds } = validation.data
      if (!agencyId || !plan) {
        return c.json({ success: false, error: 'agencyId and plan are required for subscription checkouts' }, 400)
      }

      // Verify the user has access to this agency + purchase authority
      // (same gate as the manual POST /agency/subscription/pay).
      await requireAgencyAccess(c, agencyId)
      await requireAgencyAuthority(c, agencyId, 'canPurchaseSubscription')

      const agency = await db.agency.findUnique({ where: { id: agencyId } })
      if (!agency) {
        return c.json({ success: false, error: 'Agency not found' }, 404)
      }

      const planRecord = await db.subscriptionPlan.findFirst({
        where: { name: plan, isActive: true },
      })
      if (!planRecord) {
        return c.json({ success: false, error: 'Invalid or inactive plan' }, 400)
      }
      if (planRecord.isEnterprise && planRecord.ownerAgencyId && planRecord.ownerAgencyId !== agencyId) {
        return c.json({ success: false, error: 'This enterprise plan is not available for your agency' }, 403)
      }

      // Period discount — shared computation (same as /agency/subscription/pay).
      const effectivePeriod = period ?? 1
      const discountPercent = computePeriodDiscount(planRecord, effectivePeriod)

      const listTotal = Math.round(planRecord.price * effectivePeriod * (1 - discountPercent / 100))
      const planNameSnapshot = effectivePeriod > 1 ? `${plan} (${effectivePeriod}m)` : plan

      // ── Upgrade / early-renewal proration ──
      // An agency with an ACTIVE subscription gets the unused per-day value
      // of its current window credited against the new purchase (paid amount,
      // remaining days, and the period discounts of the target plan all
      // accounted for). Zero credit when there is no active window.
      const creditInfo = await computeUpgradeCredit(agencyId)
      const proration = applyProration(listTotal, creditInfo.remainingValue)
      const subscriptionAmount = proration.chargeAmount

      // Optional hardware add-on: bundle pending UPFRONT orders from the
      // same agency into the SAME checkout (one payment for everything).
      let hardwareAmount = 0
      const bundledOrders: { id: string; upfrontTotal: number }[] = []
      if (hardwareOrderIds && hardwareOrderIds.length > 0) {
        const orders = await db.hardwareOrder.findMany({
          where: {
            id: { in: hardwareOrderIds },
            agencyId, // only this agency's orders
            status: 'PENDING',
            paymentModel: 'UPFRONT',
          },
        })
        for (const order of orders) {
          hardwareAmount += order.upfrontTotal
          bundledOrders.push({ id: order.id, upfrontTotal: order.upfrontTotal })
        }
      }

      const totalAmount = subscriptionAmount + hardwareAmount

      // ── Pending Transaction FIRST — its id is shown on the hosted
      // checkout page (description + metadata) so every payment is
      // traceable, then linked to the Chargily checkout id after creation.
      let transaction = await db.transaction.create({
        data: {
          agencyId,
          amount: totalAmount,
          plan,
          paymentMethod: paymentMethod === 'edahabia' ? 'EDAHABIA' : 'CIB',
          status: 'PENDING',
          paymentProvider: 'chargily',
          amountPaid: totalAmount,
          planName: planNameSnapshot,
          priceSnapshot: planRecord.price,
          currencySnapshot: planRecord.currency,
          type: 'SUBSCRIPTION',
        },
      })

      const agencyAddress = [agency.address, agency.city, agency.wilaya, agency.postalCode]
        .filter(Boolean)
        .join(', ')

      // 0.6.46 — the hosted Chargily page must NEVER ask the payer to type
      // their contact by hand. A fresh agency often has no email/phone yet;
      // fall back to the PAYING USER's account contact so the gateway page
      // comes pre-filled (the exact "i have to fill the field myself" report).
      const payerContact = agency.email && agency.phone
        ? null
        : await db.user.findUnique({
            where: { id: user.id },
            select: { email: true, phoneNumber: true },
          })

      const { successUrl, failureUrl } = buildReturnUrls(baseUrl, deepLink, transaction.id)

      let checkout
      try {
        checkout = await createCheckout({
          amount: totalAmount,
          description: `BLASTI ${planRecord.displayName || plan} Subscription - ${agency.name}${
            bundledOrders.length > 0 ? ` (+${bundledOrders.length} hardware order${bundledOrders.length > 1 ? 's' : ''})` : ''
          } | Ref: ${transaction.id}`,
          metadata: {
            agencyId,
            plan,
            period: String(effectivePeriod),
            userId: user.id,
            transactionType: 'subscription',
            transactionId: transaction.id,
            // Proration transparency — visible in the Chargily dashboard:
            listTotal: String(listTotal),
            discountPercent: String(discountPercent),
            creditApplied: String(proration.creditApplied),
            ...(creditInfo.eligible ? { upgradeFrom: creditInfo.currentTier || '' } : {}),
            ...(proration.minimumApplied ? { minimumChargeApplied: 'true' } : {}),
            ...(bundledOrders.length > 0
              ? { hardwareOrderIds: bundledOrders.map((o) => o.id).join(',') }
              : {}),
          },
          successUrl,
          failureUrl,
          webhookEndpoint,
          // Full identity — agency first, payer account as fallback.
          customerName: agency.name || user.fullName,
          customerEmail: agency.email || payerContact?.email || undefined,
          customerPhone: agency.phone || payerContact?.phoneNumber || undefined,
          customerAddress: agencyAddress || undefined,
          paymentMethod,
          locale: locale || 'ar',
        })
      } catch (err) {
        // No orphan PENDING ledger row when the gateway refuses the checkout.
        await db.transaction
          .update({
            where: { id: transaction.id },
            data: { status: 'FAILED', rejectionReason: 'Chargily checkout creation failed', reviewedAt: new Date() },
          })
          .catch(() => undefined)
        // 0.6.81 — the funnel needs the refusal, not just the ledger row.
        appendTxEvent({
          stage: 'checkout_failed',
          message: `Subscription checkout refused by the gateway: ${err instanceof Error ? err.message.slice(0, 200) : 'unknown error'}`,
          level: 'warn',
          data: { plan, period: effectivePeriod, discountPercent, creditApplied: proration.creditApplied, bundledHardware: bundledOrders.length },
          identity: { userId: user.id, username: user.username, role: user.role, agencyId },
          ref: transaction.id,
          txType: 'subscription',
          status: 'FAILED',
          amount: totalAmount,
          method: paymentMethod.toUpperCase(),
        })
        throw err
      }

      transaction = await db.transaction.update({
        where: { id: transaction.id },
        data: { providerRef: checkout.id },
      })

      // Link the bundled hardware orders to the same checkout id (only when unassigned)
      if (bundledOrders.length > 0) {
        await db.hardwareOrder.updateMany({
          where: { id: { in: bundledOrders.map((o) => o.id) }, providerRef: null },
          data: { providerRef: checkout.id, paymentProvider: 'chargily' },
        })
      }

      // 0.8.00 (P1): never knock an already ACTIVE/TRIAL agency offline before payment completes!
      const isCurrentlyLive = ['ACTIVE', 'TRIAL'].includes(String(agency.subscriptionStatus || '').toUpperCase())
      if (!isCurrentlyLive) {
        await db.agency.update({
          where: { id: agencyId },
          data: {
            subscriptionStatus: 'PENDING',
            subscriptionTier: plan,
            subscriptionPlanId: planRecord.id,
          },
        })
      }

      // 0.6.81 — server-authoritative "checkout exists" event (the client
      // logs creating/redirect; this row is the ledger truth).
      appendTxEvent({
        stage: 'checkout_created',
        message: `Subscription checkout created — ${totalAmount} DA for plan ${plan} (${effectivePeriod}m)${bundledOrders.length > 0 ? ` + ${bundledOrders.length} hardware order(s)` : ''}`,
        level: 'info',
        data: { plan, period: effectivePeriod, discountPercent, listTotal, creditApplied: proration.creditApplied, chargeAmount: proration.chargeAmount, subscriptionAmount, hardwareAmount, bundledHardware: bundledOrders.length, agencyName: agency.name, checkoutUrl: checkout.checkout_url.slice(0, 120) },
        identity: { userId: user.id, username: user.username, role: user.role, agencyId },
        ref: transaction.id,
        checkoutId: checkout.id,
        txType: 'subscription',
        status: 'PENDING',
        amount: totalAmount,
        method: paymentMethod.toUpperCase(),
      })

      void db.auditLog.create({
        data: {
          userId: user.id,
          action: 'PAYMENT_CHECKOUT_CREATED',
          entityType: 'TRANSACTION',
          entityId: transaction.id,
          details: JSON.stringify({
            checkoutId: checkout.id,
            agencyId,
            plan,
            period: effectivePeriod,
            amount: totalAmount,
            listTotal,
            discountPercent,
            creditApplied: proration.creditApplied,
            minimumApplied: proration.minimumApplied,
            subscriptionAmount,
            hardwareAmount,
            paymentMethod,
          }),
        },
      }).catch(() => {})

      return c.json({
        success: true,
        data: {
          checkoutUrl: checkout.checkout_url,
          checkoutId: checkout.id,
          transactionId: transaction.id,
          amount: totalAmount,
          currency: planRecord.currency || 'DZD',
          type: 'subscription',
          hardwareOrderIds: bundledOrders.map((o) => o.id),
          proration: {
            eligible: creditInfo.eligible,
            upgradeFrom: creditInfo.currentTier,
            daysRemaining: creditInfo.daysRemaining,
            paidAmount: creditInfo.paidAmount,
            listTotal,
            discountPercent,
            creditApplied: proration.creditApplied,
            chargeAmount: proration.chargeAmount,
            minimumApplied: proration.minimumApplied,
          },
        },
      })
    }

    // ─────────────────────────────────────────────────────────────
    // SMS PACK (customer wallet top-up)
    // ─────────────────────────────────────────────────────────────
    if (type === 'sms') {
      const { packId } = validation.data
      if (!packId) {
        return c.json({ success: false, error: 'packId is required for sms checkouts' }, 400)
      }
      const pack = SMS_PACKS[packId]

      // Pending purchase FIRST — its id rides in the checkout metadata and
      // the hosted page description for traceability.
      let purchase = await db.smsPurchase.create({
        data: {
          userId: user.id,
          quantity: pack.quantity,
          price: pack.price,
          status: 'PENDING',
          paymentMethod: paymentMethod === 'edahabia' ? 'EDAHABIA' : 'CIB',
          paymentProvider: 'chargily',
        },
      })

      // Payer contact (customers buy SMS with their own identity).
      const payer = await db.user.findUnique({
        where: { id: user.id },
        select: { fullName: true, email: true, phoneNumber: true },
      })

      const { successUrl, failureUrl } = buildReturnUrls(baseUrl, deepLink, purchase.id)

      let checkout
      try {
        checkout = await createCheckout({
          amount: pack.price,
          description: `BLASTI SMS Pack - ${pack.quantity} credits | Ref: ${purchase.id}`,
          metadata: {
            userId: user.id,
            packId,
            quantity: String(pack.quantity),
            transactionType: 'sms',
            smsPurchaseId: purchase.id,
          },
          successUrl,
          failureUrl,
          webhookEndpoint,
          customerName: payer?.fullName || user.fullName,
          customerEmail: payer?.email || undefined,
          customerPhone: payer?.phoneNumber || undefined,
          paymentMethod,
          locale: locale || 'ar',
        })
      } catch (err) {
        await db.smsPurchase
          .update({ where: { id: purchase.id }, data: { status: 'FAILED', webhookVerified: true } })
          .catch(() => undefined)
        // 0.6.81 — the funnel needs the refusal, not just the ledger row.
        appendTxEvent({
          stage: 'checkout_failed',
          message: `SMS pack checkout refused by the gateway: ${err instanceof Error ? err.message.slice(0, 200) : 'unknown error'}`,
          level: 'warn',
          data: { packId, quantity: pack.quantity },
          identity: { userId: user.id, username: user.username, role: user.role },
          ref: purchase.id,
          txType: 'sms',
          status: 'FAILED',
          amount: pack.price,
          method: paymentMethod.toUpperCase(),
        })
        throw err
      }

      purchase = await db.smsPurchase.update({
        where: { id: purchase.id },
        data: { providerRef: checkout.id },
      })

      // 0.6.81 — server-authoritative "checkout exists" event.
      appendTxEvent({
        stage: 'checkout_created',
        message: `SMS pack checkout created — ${pack.price} DA for ${pack.quantity} credits`,
        level: 'info',
        data: { packId, quantity: pack.quantity, checkoutUrl: checkout.checkout_url.slice(0, 120) },
        identity: { userId: user.id, username: user.username, role: user.role },
        ref: purchase.id,
        checkoutId: checkout.id,
        txType: 'sms',
        status: 'PENDING',
        amount: pack.price,
        method: paymentMethod.toUpperCase(),
      })

      void db.auditLog.create({
        data: {
          userId: user.id,
          action: 'SMS_PURCHASE_CHECKOUT_CREATED',
          entityType: 'SMS_PURCHASE',
          entityId: purchase.id,
          details: JSON.stringify({
            checkoutId: checkout.id,
            quantity: pack.quantity,
            price: pack.price,
            paymentMethod,
          }),
        },
      }).catch(() => {})

      return c.json({
        success: true,
        data: {
          checkoutUrl: checkout.checkout_url,
          checkoutId: checkout.id,
          smsPurchaseId: purchase.id,
          amount: pack.price,
          currency: 'DZD',
          type: 'sms',
          quantity: pack.quantity,
        },
      })
    }

    // ─────────────────────────────────────────────────────────────
    // HARDWARE ORDER (devices: TV / PC / KIOSK / PRINTER)
    // ─────────────────────────────────────────────────────────────
    // type === 'hardware'
    const { orderId } = validation.data
    if (!orderId) {
      return c.json({ success: false, error: 'orderId is required for hardware checkouts' }, 400)
    }

    const order = await db.hardwareOrder.findUnique({
      where: { id: orderId },
      include: { items: { include: { product: true } } },
    })
    if (!order) {
      return c.json({ success: false, error: 'Hardware order not found' }, 404)
    }

    // The caller must have access to the order's agency.
    await requireAgencyAccess(c, order.agencyId)

    if (order.status !== 'PENDING') {
      return c.json({ success: false, error: `Order is already ${order.status.toLowerCase()}` }, 400)
    }
    if (order.paymentModel !== 'UPFRONT') {
      return c.json(
        { success: false, error: 'Only UPFRONT hardware orders can be paid online. Monthly-commitment orders are invoiced with the subscription.' },
        400,
      )
    }
    if (order.upfrontTotal <= 0) {
      return c.json({ success: false, error: 'This order has no amount to pay' }, 400)
    }

    const agency = await db.agency.findUnique({ where: { id: order.agencyId } })
    const itemsSummary = order.items
      .map((i) => `${i.quantity}× ${i.product.name}`)
      .join(', ')

    // Ledger entry FIRST so the transaction id appears on the hosted page.
    let transaction = await db.transaction.create({
      data: {
        agencyId: order.agencyId,
        amount: order.upfrontTotal,
        plan: 'HARDWARE',
        paymentMethod: paymentMethod === 'edahabia' ? 'EDAHABIA' : 'CIB',
        status: 'PENDING',
        paymentProvider: 'chargily',
        amountPaid: order.upfrontTotal,
        planName: itemsSummary || 'Hardware order',
        currencySnapshot: 'DZD',
        type: 'HARDWARE',
        hardwareOrderId: order.id,
      },
    })

    const hwAddress = agency
      ? [agency.address, agency.city, agency.wilaya, agency.postalCode].filter(Boolean).join(', ')
      : ''

    // 0.6.46 — payer contact fallback (same rule as the subscription site):
    // the hosted page must never ask for details the platform already knows.
    const hwPayerContact = agency?.email && agency?.phone
      ? null
      : await db.user.findUnique({
          where: { id: user.id },
          select: { email: true, phoneNumber: true },
        })

    const { successUrl, failureUrl } = buildReturnUrls(baseUrl, deepLink, transaction.id)

    let checkout
    try {
      checkout = await createCheckout({
        amount: order.upfrontTotal,
        description: `BLASTI Hardware - ${itemsSummary || 'Devices'}${agency ? ` - ${agency.name}` : ''} | Ref: ${transaction.id}`,
        metadata: {
          agencyId: order.agencyId,
          orderId: order.id,
          userId: user.id,
          transactionType: 'hardware',
          transactionId: transaction.id,
        },
        successUrl,
        failureUrl,
        webhookEndpoint,
        customerName: agency?.name || user.fullName,
        customerEmail: agency?.email || hwPayerContact?.email || undefined,
        customerPhone: agency?.phone || hwPayerContact?.phoneNumber || undefined,
        customerAddress: hwAddress || undefined,
        paymentMethod,
        locale: locale || 'ar',
      })
    } catch (err) {
      await db.transaction
        .update({
          where: { id: transaction.id },
          data: { status: 'FAILED', rejectionReason: 'Chargily checkout creation failed', reviewedAt: new Date() },
        })
        .catch(() => undefined)
      // 0.6.81 — the funnel needs the refusal, not just the ledger row.
      appendTxEvent({
        stage: 'checkout_failed',
        message: `Hardware checkout refused by the gateway: ${err instanceof Error ? err.message.slice(0, 200) : 'unknown error'}`,
        level: 'warn',
        data: { orderId: order.id, itemsSummary },
        identity: { userId: user.id, username: user.username, role: user.role, agencyId: order.agencyId },
        ref: transaction.id,
        txType: 'hardware',
        status: 'FAILED',
        amount: order.upfrontTotal,
        method: paymentMethod.toUpperCase(),
      })
      throw err
    }

    transaction = await db.transaction.update({
      where: { id: transaction.id },
      data: { providerRef: checkout.id },
    })

    // Link the order to the checkout — the fulfillment pass approves it.
    await db.hardwareOrder.update({
      where: { id: order.id },
      data: { providerRef: checkout.id, paymentProvider: 'chargily' },
    })

    // 0.6.81 — server-authoritative "checkout exists" event.
    appendTxEvent({
      stage: 'checkout_created',
      message: `Hardware checkout created — ${order.upfrontTotal} DA (${itemsSummary || 'devices'})`,
      level: 'info',
      data: { orderId: order.id, itemsSummary, checkoutUrl: checkout.checkout_url.slice(0, 120) },
      identity: { userId: user.id, username: user.username, role: user.role, agencyId: order.agencyId },
      ref: transaction.id,
      checkoutId: checkout.id,
      txType: 'hardware',
      status: 'PENDING',
      amount: order.upfrontTotal,
      method: paymentMethod.toUpperCase(),
    })

    void db.auditLog.create({
      data: {
        userId: user.id,
        action: 'PAYMENT_CHECKOUT_CREATED',
        entityType: 'HARDWARE_ORDER',
        entityId: order.id,
        details: JSON.stringify({
          checkoutId: checkout.id,
          agencyId: order.agencyId,
          amount: order.upfrontTotal,
          paymentMethod,
          type: 'hardware',
        }),
      },
    }).catch(() => {})

    return c.json({
      success: true,
      data: {
        checkoutUrl: checkout.checkout_url,
        checkoutId: checkout.id,
        transactionId: transaction.id,
        orderId: order.id,
        amount: order.upfrontTotal,
        currency: 'DZD',
        type: 'hardware',
      },
    })
  } catch (error: unknown) {
    // ── PRODUCTION FIX (tx-stream error-path coverage) ──────────────────────
    // Every failure that escapes the per-type inner branches used to leave NO
    // trace in the transaction stream: gateway unconfigured (503), auth
    // rejection (401/403), gateway API rejection (502) and generic 500s — a
    // payer's failed attempt was invisible in the Transactions tab. Each exit
    // below now emits checkout_failed (appendTxEvent never throws; the
    // emission itself is additionally guarded so logging can never break the
    // HTTP response).
    const emitOuterCheckoutFailed = (httpStatus: number, code: string, extra?: Record<string, unknown>) => {
      try {
        appendTxEvent({
          stage: 'checkout_failed',
          message: `Checkout attempt failed (${code}, HTTP ${httpStatus})`,
          level: 'warn' as const,
          data: { phase: 'outer-catch', httpStatus, code, ...(extra ?? {}) },
          ...(user
            ? { identity: { userId: user.id, username: user.username, role: user.role, agencyId: user.agencyId } }
            : {}),
          origin: 'server' as const,
        })
      } catch { /* never block the response on logging */ }
    }
    // Surface the chargily-not-configured and Chargily API errors usefully.
    const err = error as { status?: number; message?: string }
    if (err?.message === 'chargily_not_configured') {
      emitOuterCheckoutFailed(503, 'chargily_not_configured')
      return c.json(
        {
          success: false,
          error: 'Chargily is not configured. Ask the platform administrator to enter the Chargily API keys in Platform Settings.',
          code: 'chargily_not_configured',
        },
        503,
      )
    }
    const authErr = authErrorResponse(error)
    if (authErr.status === 401 || authErr.status === 403) {
      emitOuterCheckoutFailed(authErr.status as number, 'auth-rejected')
      return c.json({ success: false, error: authErr.error }, authErr.status as 400)
    }
    if (error instanceof Error && error.message.startsWith('Chargily mode mismatch')) {
      console.error('[payment-checkout] Chargily mode mismatch:', error.message)
      emitOuterCheckoutFailed(503, 'mode-mismatch')
      return c.json(
        {
          success: false,
          error: 'Online payment is temporarily unavailable. Please try again later or use manual payment.',
          code: 'gateway_unavailable',
        },
        503,
      )
    }
    if (error instanceof Error && error.message.startsWith('Chargily API error')) {
      console.error('[payment-checkout] Chargily API rejected the checkout:', error.message)
      const statusMatch = error.message.match(/Chargily API error: (\d+)/)
      const gatewayStatus = statusMatch?.[1] ?? ''
      emitOuterCheckoutFailed(502, 'gateway-rejected', gatewayStatus ? { gatewayStatus } : undefined)
      // Do NOT leak internal admin/key instructions to end-user payers; keep full
      // diagnostics in server logs, tx-log, and SUPER_ADMIN /test endpoints.
      let hint = 'Online payment could not be initialized. Please try again later or use manual payment.'
      if (gatewayStatus === '422') {
        hint = 'The payment details could not be accepted by the gateway. Please review your details or contact support.'
      } else if (gatewayStatus.startsWith('5')) {
        hint = 'The payment gateway is temporarily unavailable. Please try again shortly.'
      }
      return c.json(
        { success: false, error: hint, gatewayStatus: gatewayStatus || undefined },
        502,
      )
    }
    console.error('[payment-checkout] Error creating checkout:', error)
    emitOuterCheckoutFailed(500, error instanceof Error ? 'internal-error' : 'unknown')
    return c.json({ success: false, error: 'Failed to create checkout session' }, 500)
  }
})

// ─── GET /subscription-quote — Proration preview (read-only) ─────────────
//
// Returns what an agency would be charged for a plan + period RIGHT NOW,
// including the upgrade / early-renewal credit for the current ACTIVE
// subscription window (paid amount × remaining days, target-plan discounts
// applied). The agency payment dialog shows this breakdown BEFORE checkout.

app.get('/subscription-quote', async (c) => {
  try {
    const user = await requireAuth(c)
    const agencyId = c.req.query('agencyId') || ''
    const plan = c.req.query('plan') || ''
    const period = Number(c.req.query('period') || '1')

    if (!agencyId || !plan) {
      return c.json({ success: false, error: 'agencyId and plan are required' }, 400)
    }
    if (![1, 3, 6, 12, 24, 36].includes(period)) {
      return c.json({ success: false, error: 'period must be one of 1, 3, 6, 12, 24, 36' }, 400)
    }

    await requireAgencyAccess(c, agencyId)
    await requireAgencyAuthority(c, agencyId, 'canPurchaseSubscription')

    const planRecord = await db.subscriptionPlan.findFirst({
      where: { name: plan, isActive: true },
    })
    if (!planRecord) {
      return c.json({ success: false, error: 'Invalid or inactive plan' }, 400)
    }
    if (planRecord.isEnterprise && planRecord.ownerAgencyId && planRecord.ownerAgencyId !== agencyId) {
      return c.json({ success: false, error: 'This enterprise plan is not available for your agency' }, 403)
    }

    const discountPercent = computePeriodDiscount(planRecord, period)
    const listTotal = Math.round(planRecord.price * period * (1 - discountPercent / 100))
    const creditInfo = await computeUpgradeCredit(agencyId)
    const proration = applyProration(listTotal, creditInfo.remainingValue)

    return c.json({
      success: true,
      data: {
        plan: {
          name: planRecord.name,
          displayName: planRecord.displayName,
          price: planRecord.price,
          currency: planRecord.currency,
        },
        period,
        discountPercent,
        listTotal,
        credit: {
          eligible: creditInfo.eligible,
          upgradeFrom: creditInfo.currentTier,
          currentPlanName: creditInfo.currentPlanName,
          currentExpiresAt: creditInfo.currentExpiresAt?.toISOString() ?? null,
          daysRemaining: creditInfo.daysRemaining,
          totalDays: creditInfo.totalDays,
          paidAmount: creditInfo.paidAmount,
          remainingValue: creditInfo.remainingValue,
          creditApplied: proration.creditApplied,
          creditOverflow: proration.creditOverflow,
        },
        chargeAmount: proration.chargeAmount,
        minimumApplied: proration.minimumApplied,
      },
    })
  } catch (error) {
    const authErr = authErrorResponse(error)
    if (authErr.status === 401 || authErr.status === 403) {
      return c.json({ success: false, error: authErr.error }, authErr.status as 400)
    }
    console.error('[payment-checkout] subscription quote error:', error)
    return c.json({ success: false, error: 'Failed to compute subscription quote' }, 500)
  }
})

// ─── GET /checkout/:id — Get checkout status (with fulfillment fallback) ──
//
// Called by the payment-result page when the customer returns from the
// hosted Chargily checkout. If the webhook already settled the payment the
// local status is returned immediately. If the webhook has NOT been
// configured (or is late), the Chargily API is queried directly and the
// SAME fulfillment logic runs here — so payments complete with only the
// API keys configured, no webhook setup required.

app.get('/checkout/:id', async (c) => {
  try {
    const user = await requireAuth(c)
    const checkoutId = c.req.param('id')

    if (!/^[a-zA-Z0-9_-]+$/.test(checkoutId)) {
      return c.json({ success: false, error: 'Invalid checkout id' }, 400)
    }

    // 0.6.76 — the id in the path may be EITHER the Chargily checkout id
    // (providerRef) OR a local ledger row id: the static return URLs now carry
    // `ref=<record id>` (buildReturnUrls) because the paying browser has no
    // localStorage, so the result page polls by the exact record instead of
    // guessing via GET /payment/pending.
    const transaction = await db.transaction.findFirst({
      where: { OR: [{ providerRef: checkoutId }, { id: checkoutId }] },
    })
    const smsPurchase = await db.smsPurchase.findFirst({
      where: { OR: [{ providerRef: checkoutId }, { id: checkoutId }] },
    })
    // Chargily-facing id — when the caller passed a local record id, resolve
    // the real checkout ref for the remote status call and the settlement pass.
    const remoteRef = transaction?.providerRef || smsPurchase?.providerRef || checkoutId

    if (!transaction && !smsPurchase) {
      return c.json({ success: false, error: 'Checkout not found' }, 404)
    }

    // Ownership: super admin sees everything; otherwise the caller must be
    // connected to the transaction's agency or own the SMS purchase.
    if (user.role !== 'SUPER_ADMIN') {
      if (transaction) {
        try {
          await requireAgencyAccess(c, transaction.agencyId)
        } catch {
          return c.json({ success: false, error: 'Access denied' }, 403)
        }
      }
      if (smsPurchase && smsPurchase.userId !== user.id) {
        return c.json({ success: false, error: 'Access denied' }, 403)
      }
    }

    // Local record type for the client UI.
    const type = transaction
      ? transaction.type === 'HARDWARE'
        ? 'hardware'
        : 'subscription'
      : 'sms'

    // ── Local status first (webhook may already have settled everything) ──
    const localPending =
      (transaction && transaction.status === 'PENDING') ||
      (smsPurchase && smsPurchase.status === 'PENDING')

    if (!localPending) {
      // Everything is already settled locally — no need to call Chargily.
      const status = transaction
        ? transaction.status
        : smsPurchase
          ? smsPurchase.status === 'APPROVED'
            ? 'paid'
            : smsPurchase.status === 'FAILED'
              ? 'failed'
              : smsPurchase.status
          : 'unknown'

      return c.json({
        success: true,
        data: {
          checkoutId,
          transactionId: transaction?.id,
          smsPurchaseId: smsPurchase?.id,
          status,
          normalizedStatus: normalizeChargilyStatus(
            transaction
              ? transaction.status === 'COMPLETED'
                ? 'paid'
                : transaction.status === 'FAILED' ||
                    transaction.status === 'CANCELED' ||
                    transaction.status === 'REJECTED'
                  ? 'failed'
                  : 'pending'
              : smsPurchase?.status === 'APPROVED'
                ? 'paid'
                : smsPurchase?.status === 'FAILED'
                  ? 'failed'
                  : 'pending',
          ),
          amount: transaction?.amount ?? smsPurchase?.price ?? 0,
          currency: transaction?.currencySnapshot || 'DZD',
          type,
          plan: transaction?.plan,
          planName: transaction?.planName,
          smsQuantity: smsPurchase?.quantity,
          source: 'local',
        },
      })
    }

    // ── Still pending locally → ask Chargily for the live status ──
    let remoteStatus: string | null = null
    let remoteCheckoutUrl: string | undefined
    try {
      const remote = await getCheckoutStatus(remoteRef)
      remoteStatus = remote.status
      remoteCheckoutUrl = remote.checkout_url
    } catch (err) {
      console.warn('[payment-checkout] Failed to fetch Chargily status:', err)
      // Unreachable / keys rotated — return the local pending state.
      return c.json({
        success: true,
        data: {
          checkoutId,
          transactionId: transaction?.id,
          smsPurchaseId: smsPurchase?.id,
          status: 'pending',
          normalizedStatus: 'pending',
          amount: transaction?.amount ?? smsPurchase?.price ?? 0,
          currency: transaction?.currencySnapshot || 'DZD',
          type,
          plan: transaction?.plan,
          planName: transaction?.planName,
          smsQuantity: smsPurchase?.quantity,
          source: 'local',
        },
      })
    }

    // ── Fulfillment fallback: Chargily says paid/failed but we are still
    //    pending → run the SAME settlement the webhook would have run.
    const normalized = normalizeChargilyStatus(remoteStatus || 'pending')
    if (normalized === 'paid') {
      await fulfillCheckoutPaid(
        {
          id: remoteRef,
          status: remoteStatus || 'paid',
          amount: 0,
          payment_method: null,
          metadata: null,
        },
        'poll',
      )
    } else if (normalized === 'failed') {
      await fulfillCheckoutFailed(
        {
          id: remoteRef,
          status: remoteStatus || 'failed',
          amount: 0,
          payment_method: null,
          metadata: null,
        },
        'poll',
      )
    }

    // Re-read the settled state.
    const [txAfter, smsAfter] = await Promise.all([
      transaction ? db.transaction.findUnique({ where: { id: transaction.id } }) : null,
      smsPurchase ? db.smsPurchase.findUnique({ where: { id: smsPurchase.id } }) : null,
    ])

    const finalStatus = txAfter
      ? txAfter.status === 'COMPLETED'
        ? 'paid'
        : txAfter.status === 'FAILED' || txAfter.status === 'CANCELED' || txAfter.status === 'REJECTED'
          ? 'failed'
          : remoteStatus || txAfter.status
      : smsAfter
        ? smsAfter.status === 'APPROVED'
          ? 'paid'
          : smsAfter.status === 'FAILED'
            ? 'failed'
            : remoteStatus || smsAfter.status
        : remoteStatus

    return c.json({
      success: true,
      data: {
        checkoutId,
        transactionId: txAfter?.id ?? transaction?.id,
        smsPurchaseId: smsAfter?.id ?? smsPurchase?.id,
        status: finalStatus,
        normalizedStatus: normalizeChargilyStatus(
          txAfter
            ? txAfter.status === 'COMPLETED'
              ? 'paid'
              : txAfter.status === 'FAILED' ||
                  txAfter.status === 'CANCELED' ||
                  txAfter.status === 'REJECTED'
                ? 'failed'
                : 'pending'
            : smsAfter?.status === 'APPROVED'
              ? 'paid'
              : smsAfter?.status === 'FAILED'
                ? 'failed'
                : 'pending',
        ),
        amount: txAfter?.amount ?? smsAfter?.price ?? 0,
        currency: txAfter?.currencySnapshot || 'DZD',
        type,
        plan: txAfter?.plan,
        planName: txAfter?.planName,
        smsQuantity: smsAfter?.quantity,
        checkoutUrl: normalized === 'pending' ? remoteCheckoutUrl : undefined,
        source: 'chargily',
      },
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

// ─── GET /test — Validate the configured Chargily keys (super admin) ──────
//
// Used by the Payment Engine settings card: calls the Chargily balance
// endpoint with the currently configured keys so the super admin can verify
// the keys are correct without making a real payment.

app.get('/test', async (c) => {
  try {
    await requireAdmin(c)

    const configured = await isChargilyConfigured()
    if (!configured) {
      return c.json(
        {
          success: false,
          error:
            'No usable Chargily SECRET key found. Enter the SECRET key (test_sk_… in sandbox / sk_… in live) — the PUBLIC key (test_pk_…) is never valid server-side.',
          code: 'not_configured',
        },
        400,
      )
    }

    const [balance, live, diagnostics] = await Promise.all([
      getBalance(),
      isChargilyLiveMode(),
      getChargilyKeyDiagnostics(),
    ])
    const dzd = balance.wallets?.find((w) => w.currency === 'dzd')

    return c.json({
      success: true,
      data: {
        mode: live ? 'live' : 'sandbox',
        livemode: balance.livemode,
        wallets: balance.wallets,
        dzdBalance: dzd?.balance ?? null,
        diagnostics,
      },
    })
  } catch (error: unknown) {
    const err = error as { status?: number; message?: string }
    if (err?.status === 401 || err?.status === 403) {
      const authErr = authErrorResponse(error)
      return c.json({ success: false, error: authErr.error }, authErr.status as 400)
    }
    const diagnostics = await getChargilyKeyDiagnostics().catch(() => undefined)
    if (error instanceof Error && error.message.startsWith('Chargily mode mismatch')) {
      return c.json({ success: false, error: error.message, code: 'mode_mismatch', diagnostics }, 400)
    }
    if (error instanceof Error && error.message.startsWith('Chargily API error')) {
      // Surface WHY Chargily rejected the call: 401/403 = wrong key (the
      // public …pk_… key is never valid server-side) or mode mismatch
      // (test_… keys only work in sandbox).
      const statusMatch = error.message.match(/Chargily API error: (\d+)/)
      const status = statusMatch?.[1] ?? ''
      let hint = 'Chargily rejected the keys. Verify the API key/secret and the mode (sandbox vs live).'
      if (status === '401' || status === '403') {
        hint =
          'Chargily rejected the keys (HTTP ' +
          status +
          '). Use the SECRET key (test_sk_… / live_sk_…) — the PUBLIC key (test_pk_…) is never valid server-side — and make sure the mode matches the keys (test_… = sandbox).'
      }
      return c.json(
        { success: false, error: hint, details: error.message, diagnostics },
        400,
      )
    }
    if (error instanceof Error && error.message.includes('not configured')) {
      return c.json({ success: false, error: error.message, code: 'not_configured', diagnostics }, 400)
    }
    console.error('[payment-test] Error testing Chargily connection:', error)
    return c.json({ success: false, error: 'Connection test failed' }, 500)
  }
})

// ─── GET /test-checkout — Full checkout-creation probe (super admin) ──────
//
// The balance probe (/test) only validates the KEYS. This probe exercises
// the REAL checkout-creation path — the exact POST /checkouts call an agency
// payment performs — against the configured gateway, then expires the
// checkout immediately so nothing is payable and no money can move.
// It catches payload-level rejections (API contract changes, amount rules…)
// that the balance check cannot see.

app.get('/test-checkout', async (c) => {
  try {
    await requireAdmin(c)

    const configured = await isChargilyConfigured()
    if (!configured) {
      return c.json(
        {
          success: false,
          error:
            'No usable Chargily SECRET key found. Enter the SECRET key (test_sk_… in sandbox / sk_… in live) — the PUBLIC key (test_pk_…) is never valid server-side.',
          code: 'not_configured',
        },
        400,
      )
    }

    const live = await isChargilyLiveMode()
    const probeAmount = 100 // DZD — the practical EDAHABIA minimum
    const baseUrl = resolveBaseUrl(c)
    const successUrl = `${baseUrl}/#/payment/result?status=success`
    const failureUrl = `${baseUrl}/#/payment/result?status=failed`

    const checkout = await createCheckout({
      amount: probeAmount,
      description: 'BLASTI payment-engine self-test (auto-expired)',
      metadata: { transactionType: 'selftest' },
      successUrl,
      failureUrl,
      customerName: 'BLASTI Self-Test',
      paymentMethod: 'edahabia',
      locale: 'en',
    })

    // Expire immediately — the checkout becomes unpayable, nothing moves.
    let expired = false
    try {
      await expireCheckout(checkout.id)
      expired = true
    } catch (err) {
      console.warn('[payment-test-checkout] Failed to expire the probe checkout:', err)
    }

    const diagnostics = await getChargilyKeyDiagnostics().catch(() => undefined)
    return c.json({
      success: true,
      data: {
        mode: live ? 'live' : 'sandbox',
        checkoutId: checkout.id,
        // Pay v2 sends major units (DZD), not centimes.
        amountSent: probeAmount,
        amountEchoed: checkout.amount,
        currency: checkout.currency,
        expired,
        diagnostics,
      },
    })
  } catch (error: unknown) {
    const err = error as { status?: number; message?: string }
    if (err?.status === 401 || err?.status === 403) {
      const authErr = authErrorResponse(error)
      return c.json({ success: false, error: authErr.error }, authErr.status as 400)
    }
    if (err?.message === 'chargily_not_configured') {
      return c.json({ success: false, error: 'Chargily is not configured', code: 'not_configured' }, 503)
    }
    const diagnostics = await getChargilyKeyDiagnostics().catch(() => undefined)
    if (error instanceof Error && error.message.startsWith('Chargily mode mismatch')) {
      return c.json({ success: false, error: error.message, code: 'mode_mismatch', diagnostics }, 400)
    }
    if (error instanceof Error && error.message.startsWith('Chargily API error')) {
      console.error('[payment-test-checkout] Chargily rejected the probe checkout:', error.message)
      const statusMatch = error.message.match(/Chargily API error: (\d+)/)
      const gatewayStatus = statusMatch?.[1] ?? ''
      let hint =
        'Chargily rejected a test checkout — the keys may work for balance but the payment request itself is being refused. Check the technical details.'
      if (gatewayStatus === '401' || gatewayStatus === '403') {
        hint =
          'Chargily rejected the keys (HTTP ' + gatewayStatus + '). Verify the SECRET key and the mode (sandbox vs live).'
      }
      return c.json(
        { success: false, error: hint, gatewayStatus: gatewayStatus || undefined, details: error.message, diagnostics },
        400,
      )
    }
    if (error instanceof Error && error.message.includes('not configured')) {
      return c.json({ success: false, error: error.message, code: 'not_configured' }, 400)
    }
    console.error('[payment-test-checkout] Error:', error)
    return c.json({ success: false, error: 'Checkout test failed' }, 500)
  }
})

// ─── GET /pending — Latest pending Chargily checkout for the caller ──────
//
// Fallback lookup used by the payment-result page when the checkout id is
// not in localStorage (e.g. the customer finished the payment in a
// different browser than the one that started it).

app.get('/pending', async (c) => {
  try {
    const user = await requireAuth(c)
    const oneHourAgo = new Date(Date.now() - 60 * 60 * 1000)

    // SMS purchases are user-scoped.
    const smsPurchase = await db.smsPurchase.findFirst({
      where: {
        userId: user.id,
        paymentProvider: 'chargily',
        status: 'PENDING',
        createdAt: { gte: oneHourAgo },
      },
      orderBy: { createdAt: 'desc' },
    })

    // Transactions are agency-scoped — resolve the caller's agency (DB fallback if JWT lacks agencyId).
    let transaction = null
    let resolvedAgencyId = user.agencyId || null
    if (!resolvedAgencyId && user.role === 'AGENCY_OWNER') {
      const owned = await db.agency.findFirst({ where: { ownerId: user.id }, select: { id: true } })
      resolvedAgencyId = owned?.id ?? null
    }
    if (resolvedAgencyId) {
      transaction = await db.transaction.findFirst({
        where: {
          agencyId: resolvedAgencyId,
          paymentProvider: 'chargily',
          status: 'PENDING',
          createdAt: { gte: oneHourAgo },
        },
        orderBy: { createdAt: 'desc' },
      })
    } else if (user.role === 'SUPER_ADMIN') {
      transaction = await db.transaction.findFirst({
        where: {
          paymentProvider: 'chargily',
          status: 'PENDING',
          createdAt: { gte: oneHourAgo },
        },
        orderBy: { createdAt: 'desc' },
      })
    }

    if (!transaction && !smsPurchase) {
      return c.json({ success: true, data: null })
    }

    // Prefer the most recent of the two.
    const txTime = transaction?.createdAt?.getTime() ?? 0
    const smsTime = smsPurchase?.createdAt?.getTime() ?? 0
    const isTransaction = txTime >= smsTime
    const primary = isTransaction ? transaction : smsPurchase

    return c.json({
      success: true,
      data: primary
        ? {
            checkoutId: primary.providerRef,
            type: isTransaction ? 'subscription' : 'sms',
            amount: isTransaction ? (transaction?.amount ?? 0) : (smsPurchase?.price ?? 0),
          }
        : null,
    })
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: false, error: err.error }, err.status as 400)
  }
})

export const paymentCheckoutRoutes = app
