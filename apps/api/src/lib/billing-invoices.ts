/**
 * @blasti/api — Billing / Invoice service
 *
 * Legal invoice & receipt engine for BLASTI. One invoice RECORD is created
 * per settled payment (subscription / SMS pack / hardware) with:
 *  - a per-year monotonic sequence number rendered as `0003/2026`
 *    (@@unique([year, number]) → a number can never be reused),
 *  - point-in-time JSON snapshots of the issuer (BLASTI) legal identity,
 *    the recipient (agency/customer) legal identity and the full
 *    transaction detail (tier, price, period, starts/expires, payment
 *    method, Chargily reference),
 *  - a 256-bit random verification token embedded in the invoice QR code.
 *
 * The PDF itself is NEVER generated or stored server-side — clients render
 * it on-demand on the user's device (Electron printToPDF / browser print /
 * Capacitor share) from the invoice record returned by /api/billing.
 */

import { db } from '@blasti/db'
import { randomBytes, createHmac } from 'crypto'
import { getConfig, getConfigByCategory, setConfig } from './config-manager'
import { getOperatorLegalInfo, OPERATOR_NAME_FALLBACK, type OperatorLegalInfo } from './legal-server'
import { resolveAgencyIdForUser } from './sync-helpers'

// ─── Legal info (BLASTI issuer) — ONE shared source: the operator identity ──
// 0.7.03 UNIFICATION: the invoice issuer block and the public legal documents
// now read the SAME server store — the operator legal identity edited in
// Admin → Legal & Agreements (Config keys legal.operator.*, incl. the new
// legal.operator.nis). The Billing Manager's Legal tab saves through this
// module into those SAME keys, so a change made in either console shows up
// in the other immediately, and on every invoice/receipt + legal document.
//
// Legacy bridge: deployments that only ever filled the pre-0.7.03 billing
// keys (blasti_legal_*, category billing_legal) keep those values as a
// PER-FIELD fallback whenever the operator key is unset — nothing regresses,
// and the first save from either console migrates the value into the shared
// store for good.

export const LEGAL_SETTINGS_CATEGORY = 'billing_legal'

export interface BlastiLegalInfo {
  name: string
  address: string
  /// NIF — رقم التعريف الجبائي
  nif: string
  /// NIS — رقم التعريف الإحصائي
  nis: string
  /// RIB / RIP — رقم الحساب البريدي أو الحساب البنكي
  rib: string
  /// RC number or auto-entrepreneur registration
  rc: string
  /// RC | AUTO_ENTREPRENEUR — which legal form the `rc` field holds
  rcType: string
  /// Customer service phone number(s) — CSV when multiple
  servicePhone: string
}

const DEFAULT_LEGAL: BlastiLegalInfo = {
  name: 'BLASTI',
  address: '',
  nif: '',
  nis: '',
  rib: '',
  rc: '',
  rcType: 'RC',
  servicePhone: '',
}

/** LEGACY keys (pre-0.7.03) — read-only fallback for the migration window. */
const LEGAL_KEYS: Record<keyof BlastiLegalInfo, string> = {
  name: 'blasti_legal_name',
  address: 'blasti_legal_address',
  nif: 'blasti_legal_nif',
  nis: 'blasti_legal_nis',
  rib: 'blasti_legal_rib',
  rc: 'blasti_legal_rc',
  rcType: 'blasti_legal_rc_type',
  servicePhone: 'blasti_legal_service_phone',
}

/** The operator-identity em dash = "unset" sentinel from legal-server. */
const OPERATOR_UNSET = '—'

/** Operator value → plain string, or null when never configured. The brand
 * fallback name counts as unset so invoices keep their own 'BLASTI' default
 * (and the legacy name key) until the operator name is really configured. */
function operatorValue(raw: string | undefined): string | null {
  if (typeof raw !== 'string') return null
  const v = raw.trim()
  if (!v || v === OPERATOR_UNSET || v === OPERATOR_NAME_FALLBACK) return null
  return v
}

export async function getBlastiLegalInfo(): Promise<BlastiLegalInfo> {
  // ONE source: the operator legal identity (Legal & Agreements console).
  let operator: OperatorLegalInfo | null = null
  try {
    operator = await getOperatorLegalInfo()
  } catch (error) {
    console.error('[billing] operator identity read failed (legacy fallback):', error instanceof Error ? error.message : error)
  }

  // LEGACY bridge: pre-0.7.03 billing-only values, read per field.
  let legacy: Record<string, string> = {}
  try {
    legacy = await getConfigByCategory(LEGAL_SETTINGS_CATEGORY)
  } catch { /* no legacy rows — fine */ }
  const legacyValue = (key: string): string | null => {
    const raw = legacy[key]
    return typeof raw === 'string' && raw.trim() !== '' ? raw : null
  }
  const pick = (field: keyof OperatorLegalInfo, legacyField: keyof BlastiLegalInfo): string =>
    operatorValue(operator?.[field]) ?? legacyValue(LEGAL_KEYS[legacyField]) ?? ''

  const isAuto = Boolean(operatorValue(operator?.autoEntrepreneur))
  const hasRc = Boolean(operatorValue(operator?.rc))

  return {
    name: pick('name', 'name') || DEFAULT_LEGAL.name,
    address: pick('address', 'address'),
    nif: pick('nif', 'nif'),
    nis: pick('nis', 'nis'),
    rib: pick('rib', 'rib'),
    rc: operatorValue(operator?.autoEntrepreneur)
      ?? operatorValue(operator?.rc)
      ?? legacyValue(LEGAL_KEYS.rc)
      ?? '',
    rcType: isAuto ? 'AUTO_ENTREPRENEUR' : hasRc ? 'RC' : (legacyValue(LEGAL_KEYS.rcType) ?? 'RC'),
    servicePhone: pick('phone', 'servicePhone'),
  }
}

/** Operator-store save metadata — identical to the Legal & Agreements POST
 * /api/legal-documents/operator handler, so both consoles write rows that
 * look exactly the same in the system_settings table. */
const OPERATOR_SAVE_META = {
  category: 'legal',
  description: 'Operator legal identity (dynamic legal-document + invoice data)',
  valueType: 'string',
} as const

export async function saveBlastiLegalInfo(info: Partial<BlastiLegalInfo>): Promise<BlastiLegalInfo> {
  // Direct 1:1 fields — written straight into the operator identity keys.
  const direct: Array<[keyof BlastiLegalInfo, string, keyof BlastiLegalInfo]> = [
    ['name', 'legal.operator.name', 'name'],
    ['address', 'legal.operator.address', 'address'],
    ['nif', 'legal.operator.nif', 'nif'],
    ['nis', 'legal.operator.nis', 'nis'],
    ['rib', 'legal.operator.rib', 'rib'],
    ['servicePhone', 'legal.operator.phone', 'servicePhone'],
  ]
  for (const [field, configKey, legacyField] of direct) {
    if (info[field] === undefined) continue
    await setConfig(configKey, String(info[field] ?? '').trim(), OPERATOR_SAVE_META)
    // Mirror into the legacy key ONLY while it is still empty: deployments
    // from before the unification see no regression even if some code path
    // (or an older API replica) still reads the legacy row.
    const existingLegacy = await getConfig(LEGAL_KEYS[legacyField])
    if (!existingLegacy) {
      await setConfig(LEGAL_KEYS[legacyField], String(info[field] ?? ''), {
        category: LEGAL_SETTINGS_CATEGORY,
        description: `BLASTI legal info: ${legacyField} (shown on invoices/receipts)`,
        valueType: 'string',
      })
    }
  }

  // rc/rcType — the operator profile is RC **or** auto-entrepreneur (one
  // number + one legal form). rcType selects the operator-store holder and
  // CLEARS the counterpart so the two consoles can never disagree.
  if (info.rc !== undefined || info.rcType !== undefined) {
    const isAuto = String(info.rcType ?? 'RC').trim().toUpperCase() === 'AUTO_ENTREPRENEUR'
    const rcValue = String(info.rc ?? '').trim()
    if (isAuto) {
      await setConfig('legal.operator.autoEntrepreneur', rcValue, OPERATOR_SAVE_META)
      await setConfig('legal.operator.rc', '', OPERATOR_SAVE_META)
    } else {
      await setConfig('legal.operator.rc', rcValue, OPERATOR_SAVE_META)
      await setConfig('legal.operator.autoEntrepreneur', '', OPERATOR_SAVE_META)
    }
  }

  return getBlastiLegalInfo()
}

// ─── Invoice number formatting ─────────────────────────────────────────────

/** Zero-pads the per-year sequence: (3, 2026) → "0003/2026". */
export function formatInvoiceNumber(year: number, number: number): string {
  return `${String(number).padStart(4, '0')}/${year}`
}

// ─── Verification token ────────────────────────────────────────────────────

function generateVerificationToken(): string {
  return randomBytes(24).toString('base64url') // 32 chars, URL-safe
}

/** Public web URL the QR code encodes → lands on the SPA verify view. */
export function buildInvoiceVerifyUrl(token: string): string {
  const base =
    process.env.PUBLIC_BASE_URL ||
    process.env.NEXT_PUBLIC_APP_URL ||
    'https://blastidz.online'
  const clean = base.replace(/\/+$/, '')
  return `${clean}/#/invoice/verify/${encodeURIComponent(token)}`
}

// ─── Snapshots ─────────────────────────────────────────────────────────────

interface AgencyLegalSnapshot {
  name: string
  address: string
  city: string
  wilaya: string
  phone: string
  email: string
  code: string
  nif: string
  nis: string
  rib: string
  rc: string
  servicePhone: string
  legalName: string
  legalAddress: string
}

interface CustomerLegalSnapshot {
  name: string
  phone: string
  email: string
  uid: string
}

function buildAgencySnapshot(agency: {
  name: string; address: string | null; city: string; wilaya: string
  phone: string | null; email: string | null; customCode: string
  legalNif: string | null; legalNis: string | null; legalRib: string | null
  legalRc: string | null; legalServicePhone: string | null
  legalName: string | null; legalAddress: string | null
}): AgencyLegalSnapshot {
  return {
    name: agency.name,
    address: agency.address || '',
    city: agency.city,
    wilaya: agency.wilaya,
    phone: agency.phone || '',
    email: agency.email || '',
    code: agency.customCode,
    nif: agency.legalNif || '',
    nis: agency.legalNis || '',
    rib: agency.legalRib || '',
    rc: agency.legalRc || '',
    servicePhone: agency.legalServicePhone || '',
    legalName: agency.legalName || '',
    legalAddress: agency.legalAddress || '',
  }
}

/** Parse the "(3m)" period suffix from a planName snapshot → 3 (default 1). */
function parsePeriodMonths(planName: string | null | undefined): number {
  const m = planName?.match(/\((\d+)m\)$/)
  return m ? parseInt(m[1], 10) : 1
}

// ─── Invoice creation (idempotent) ─────────────────────────────────────────

const SETTLED = ['APPROVED', 'COMPLETED']

/**
 * Ensure an invoice exists for a settled `Transaction` (SUBSCRIPTION type
 * only — hardware payments are fulfilment orders, not subscription billing
 * documents; they are skipped and return null). Idempotent: an existing
 * invoice for the same transaction is returned untouched.
 */
export async function ensureInvoiceForTransaction(
  transactionId: string,
  opts: { issuedBy?: string } = {},
): Promise<{ id: string; year: number; number: number } | null> {
  const existing = await db.invoice.findUnique({ where: { sourceId: transactionId } })
  if (existing) return { id: existing.id, year: existing.year, number: existing.number }

  const transaction = await db.transaction.findUnique({
    where: { id: transactionId },
    include: {
      agency: {
        select: {
          id: true, name: true, customCode: true, address: true, city: true,
          wilaya: true, phone: true, email: true, ownerId: true,
          subscriptionStartsAt: true, subscriptionExpiresAt: true,
          legalNif: true, legalNis: true, legalRib: true, legalRc: true,
          legalServicePhone: true, legalName: true, legalAddress: true,
        },
      },
    },
  })
  if (!transaction) return null
  if (!SETTLED.includes(transaction.status)) return null
  if (transaction.type === 'HARDWARE') return null // invoiced with the order fulfilment, not here

  const agency = transaction.agency
  if (!agency) return null

  const issuer = await getBlastiLegalInfo()
  const amount = transaction.amountPaid ?? transaction.priceSnapshot ?? transaction.amount
  const currency = transaction.currencySnapshot || 'DZD'
  const periodMonths = parsePeriodMonths(transaction.planName)
  const planRecord = await db.subscriptionPlan.findFirst({ where: { name: transaction.plan } })
  const billingCycle = planRecord?.billingCycle || 'MONTHLY'

  const details = {
    kind: 'SUBSCRIPTION',
    tier: transaction.plan,
    tierDisplayName: planRecord?.displayNameAr || planRecord?.displayName || transaction.planName || transaction.plan,
    planNameSnapshot: transaction.planName || transaction.plan,
    periodMonths,
    billingCycle,
    periodStartsAt: agency.subscriptionStartsAt?.toISOString() || transaction.createdAt.toISOString(),
    periodExpiresAt: agency.subscriptionExpiresAt?.toISOString() || null,
    paymentMethod: transaction.paymentMethod,
    paymentProvider: transaction.paymentProvider,
    providerRef: transaction.providerRef || '',
    chargilyCheckoutId: transaction.providerRef || '',
    webhookVerified: transaction.webhookVerified,
    transactionId: transaction.id,
    paidAt: (transaction.reviewedAt || transaction.updatedAt || transaction.createdAt).toISOString(),
  }

  const token = generateVerificationToken()
  const year = new Date().getFullYear()

  // Per-year monotonic sequence — allocated inside the same interactive
  // transaction as the invoice row so concurrent settlements can never
  // receive the same (year, number).
  const created = await db.$transaction(async (tx) => {
    let next: number
    const counter = await tx.invoiceCounter.findUnique({ where: { year } })
    if (!counter) {
      await tx.invoiceCounter.create({ data: { year, lastNumber: 1 } })
      next = 1
    } else {
      const updated = await tx.invoiceCounter.update({
        where: { year },
        data: { lastNumber: { increment: 1 } },
      })
      next = updated.lastNumber
    }

    return tx.invoice.create({
      data: {
        number: next,
        year,
        sourceType: 'SUBSCRIPTION',
        sourceId: transaction.id,
        agencyId: agency.id,
        userId: agency.ownerId,
        recipientType: 'AGENCY',
        recipientName: agency.name,
        issuerSnapshot: JSON.stringify(issuer),
        recipientSnapshot: JSON.stringify(buildAgencySnapshot(agency)),
        detailsSnapshot: JSON.stringify(details),
        amount,
        currency,
        status: 'ISSUED',
        verificationToken: token,
        issuedBy: opts.issuedBy || 'AUTO',
      },
      select: { id: true, year: true, number: true },
    })
  })

  try {
    await db.auditLog.create({
      data: {
        action: 'INVOICE_ISSUED',
        entityType: 'INVOICE',
        entityId: created.id,
        details: JSON.stringify({
          displayNumber: formatInvoiceNumber(created.year, created.number),
          sourceType: 'SUBSCRIPTION',
          sourceId: transaction.id,
          agencyId: agency.id,
          amount,
        }),
      },
    })
  } catch (err) {
    console.warn('[billing] Failed to write INVOICE_ISSUED audit log:', err)
  }

  return created
}

// ─── Admin subscription adjustment invoices (0.6.142) ──────────────────────

/**
 * Create the "former bill" the ADMIN attaches to a manual subscription
 * action (extend / upgrade / downgrade). Unlike the ensure* creators above,
 * this is NOT tied to a settled Transaction — the admin action IS the
 * source — so it uses a dedicated `ADMIN_ADJUSTMENT` sourceType with a
 * synthetic unique sourceId (Invoice.sourceId is @unique) and carries the
 * admin's NOTE inside detailsSnapshot (rendered in the invoice preview and
 * visible to the agency in its invoice section).
 *
 * amount: 0 = courtesy/complimentary action (still documented); > 0 = the
 * billed amount the agency owes / was charged for the change.
 */
export async function createAdminSubscriptionInvoice(
  agency: {
    id: string
    name: string
    customCode: string
    address: string | null
    city: string
    wilaya: string
    phone: string | null
    email: string | null
    ownerId: string
    legalNif: string | null
    legalNis: string | null
    legalRib: string | null
    legalRc: string | null
    legalServicePhone: string | null
    legalName: string | null
    legalAddress: string | null
  },
  payload: {
    action: 'EXTEND' | 'PLAN_CHANGE'
    amount?: number
    note?: string
    adminId: string
    adminName?: string
    details?: Record<string, unknown>
  },
): Promise<{ id: string; year: number; number: number } | null> {
  const amount = Math.max(0, Math.round(Number(payload.amount ?? 0)))
  const note = (payload.note || '').trim()
  if (amount === 0 && !note) return null // nothing to document — no bill

  const issuer = await getBlastiLegalInfo()
  const token = generateVerificationToken()
  const year = new Date().getFullYear()
  const sourceId = `admin-adj-${randomBytes(12).toString('hex')}` // unique, no payment row

  const details = {
    kind: 'ADMIN_ADJUSTMENT',
    action: payload.action,
    note,
    adminId: payload.adminId,
    adminName: payload.adminName || '',
    issuedAt: new Date().toISOString(),
    ...(payload.details || {}),
  }

  const created = await db.$transaction(async (tx) => {
    let next: number
    const counter = await tx.invoiceCounter.findUnique({ where: { year } })
    if (!counter) {
      await tx.invoiceCounter.create({ data: { year, lastNumber: 1 } })
      next = 1
    } else {
      const updated = await tx.invoiceCounter.update({
        where: { year },
        data: { lastNumber: { increment: 1 } },
      })
      next = updated.lastNumber
    }

    return tx.invoice.create({
      data: {
        number: next,
        year,
        sourceType: 'ADMIN_ADJUSTMENT',
        sourceId,
        agencyId: agency.id,
        userId: agency.ownerId,
        recipientType: 'AGENCY',
        recipientName: agency.name,
        issuerSnapshot: JSON.stringify(issuer),
        recipientSnapshot: JSON.stringify(buildAgencySnapshot(agency)),
        detailsSnapshot: JSON.stringify(details),
        amount,
        currency: 'DZD',
        status: 'ISSUED',
        verificationToken: token,
        issuedBy: `ADMIN:${payload.adminId}`,
      },
      select: { id: true, year: true, number: true },
    })
  })

  try {
    await db.auditLog.create({
      data: {
        action: 'INVOICE_ISSUED',
        entityType: 'INVOICE',
        entityId: created.id,
        details: JSON.stringify({
          displayNumber: formatInvoiceNumber(created.year, created.number),
          sourceType: 'ADMIN_ADJUSTMENT',
          sourceId,
          agencyId: agency.id,
          amount,
          action: payload.action,
        }),
      },
    })
  } catch (err) {
    console.warn('[billing] Failed to write INVOICE_ISSUED audit log:', err)
  }

  return created
}

/**
 * Ensure an invoice exists for an approved `SmsPurchase` (customer or user
 * SMS credit pack). Idempotent.
 */
export async function ensureInvoiceForSmsPurchase(
  purchaseId: string,
  opts: { issuedBy?: string } = {},
): Promise<{ id: string; year: number; number: number } | null> {
  const existing = await db.invoice.findUnique({ where: { sourceId: purchaseId } })
  if (existing) return { id: existing.id, year: existing.year, number: existing.number }

  const purchase = await db.smsPurchase.findUnique({
    where: { id: purchaseId },
    include: { user: { select: { id: true, fullName: true, phoneNumber: true, email: true, uid: true } } },
  })
  if (!purchase) return null
  if (purchase.status !== 'APPROVED') return null

  const user = purchase.user
  const issuer = await getBlastiLegalInfo()
  const userAgencyId = await resolveAgencyIdForUser(purchase.userId).catch(() => null)

  const details = {
    kind: 'SMS',
    quantity: purchase.quantity,
    unitPrice: purchase.quantity > 0 ? Math.round(purchase.price / purchase.quantity) : purchase.price,
    price: purchase.price,
    paymentMethod: purchase.paymentMethod || 'CHARGILY',
    paymentProvider: purchase.paymentProvider,
    providerRef: purchase.providerRef || '',
    chargilyCheckoutId: purchase.providerRef || '',
    webhookVerified: purchase.webhookVerified,
    smsPurchaseId: purchase.id,
    paidAt: (purchase.updatedAt || purchase.createdAt).toISOString(),
  }

  const token = generateVerificationToken()
  const year = new Date().getFullYear()

  const created = await db.$transaction(async (tx) => {
    let next: number
    const counter = await tx.invoiceCounter.findUnique({ where: { year } })
    if (!counter) {
      await tx.invoiceCounter.create({ data: { year, lastNumber: 1 } })
      next = 1
    } else {
      const updated = await tx.invoiceCounter.update({
        where: { year },
        data: { lastNumber: { increment: 1 } },
      })
      next = updated.lastNumber
    }

    return tx.invoice.create({
      data: {
        number: next,
        year,
        sourceType: 'SMS',
        sourceId: purchase.id,
        agencyId: userAgencyId || null,
        userId: purchase.userId,
        recipientType: 'CUSTOMER',
        recipientName: user.fullName,
        issuerSnapshot: JSON.stringify(issuer),
        recipientSnapshot: JSON.stringify({
          name: user.fullName,
          phone: user.phoneNumber || '',
          email: user.email || '',
          uid: user.uid || '',
        } satisfies CustomerLegalSnapshot),
        detailsSnapshot: JSON.stringify(details),
        amount: purchase.price,
        currency: 'DZD',
        status: 'ISSUED',
        verificationToken: token,
        issuedBy: opts.issuedBy || 'AUTO',
      },
      select: { id: true, year: true, number: true },
    })
  })

  try {
    await db.auditLog.create({
      data: {
        action: 'INVOICE_ISSUED',
        entityType: 'INVOICE',
        entityId: created.id,
        details: JSON.stringify({
          displayNumber: formatInvoiceNumber(created.year, created.number),
          sourceType: 'SMS',
          sourceId: purchase.id,
          userId: purchase.userId,
          amount: purchase.price,
        }),
      },
    })
  } catch (err) {
    console.warn('[billing] Failed to write INVOICE_ISSUED audit log:', err)
  }

  return created
}

/**
 * 0.6.55 — Ensure an invoice exists for a FULFILLED `HardwareOrder`.
 * Closes the dead-code gap found in the 0.6.55 audit: the schema advertised
 * `sourceType: 'HARDWARE'` but no fulfillment path ever issued the document.
 * Idempotent like the other ensure* helpers; only FULFILLED orders (the paid
 * state — approved-but-unshipped orders are not yet billable) get an invoice.
 */
export async function ensureInvoiceForHardwareOrder(
  orderId: string,
  opts: { issuedBy?: string } = {},
): Promise<{ id: string; year: number; number: number } | null> {
  const existing = await db.invoice.findUnique({ where: { sourceId: orderId } })
  if (existing) return { id: existing.id, year: existing.year, number: existing.number }

  const order = await db.hardwareOrder.findUnique({
    where: { id: orderId },
    include: {
      agency: {
        select: {
          id: true, name: true, customCode: true, address: true, city: true,
          wilaya: true, phone: true, email: true, ownerId: true,
          legalNif: true, legalNis: true, legalRib: true, legalRc: true,
          legalServicePhone: true, legalName: true, legalAddress: true,
        },
      },
      items: { include: { product: { select: { name: true, category: true } } } },
    },
  })
  if (!order) return null
  if (order.status !== 'FULFILLED') return null
  const agency = order.agency
  if (!agency) return null

  const issuer = await getBlastiLegalInfo()
  const amount = order.upfrontTotal || order.totalBasePrice
  const details = {
    kind: 'HARDWARE',
    paymentModel: order.paymentModel,
    commitmentMonths: order.commitmentMonths ?? null,
    items: order.items.map((i) => ({
      name: i.product?.name || 'Hardware item',
      sku: '',
      category: i.product?.category || '',
      quantity: i.quantity,
      unitPrice: i.unitPrice,
      lineTotal: i.unitPrice * i.quantity,
    })),
    hardwareOrderId: order.id,
    paidAt: (order.updatedAt || order.createdAt).toISOString(),
  }

  const token = generateVerificationToken()
  const year = new Date().getFullYear()

  const created = await db.$transaction(async (tx) => {
    let next: number
    const counter = await tx.invoiceCounter.findUnique({ where: { year } })
    if (!counter) {
      await tx.invoiceCounter.create({ data: { year, lastNumber: 1 } })
      next = 1
    } else {
      const updated = await tx.invoiceCounter.update({
        where: { year },
        data: { lastNumber: { increment: 1 } },
      })
      next = updated.lastNumber
    }

    return tx.invoice.create({
      data: {
        number: next,
        year,
        sourceType: 'HARDWARE',
        sourceId: order.id,
        agencyId: agency.id,
        userId: agency.ownerId,
        recipientType: 'AGENCY',
        recipientName: agency.name,
        issuerSnapshot: JSON.stringify(issuer),
        recipientSnapshot: JSON.stringify(buildAgencySnapshot(agency)),
        detailsSnapshot: JSON.stringify(details),
        amount,
        currency: 'DZD',
        status: 'ISSUED',
        verificationToken: token,
        issuedBy: opts.issuedBy || 'AUTO',
      },
      select: { id: true, year: true, number: true },
    })
  })

  try {
    await db.auditLog.create({
      data: {
        action: 'INVOICE_ISSUED',
        entityType: 'INVOICE',
        entityId: created.id,
        details: JSON.stringify({
          displayNumber: formatInvoiceNumber(created.year, created.number),
          sourceType: 'HARDWARE',
          sourceId: order.id,
          agencyId: agency.id,
          amount,
        }),
      },
    })
  } catch (err) {
    console.warn('[billing] Failed to write INVOICE_ISSUED audit log:', err)
  }

  return created
}

// ─── Verification ──────────────────────────────────────────────────────────

export interface InvoiceVerificationResult {
  valid: boolean
  reason?: 'NOT_FOUND' | 'CANCELLED'
  invoice?: {
    displayNumber: string
    year: number
    number: number
    sourceType: string
    status: string
    amount: number
    currency: string
    recipientName: string
    recipientType: string
    issuerName: string
    issuedAt: string
    verificationCount: number
    lastVerifiedAt: string | null
  }
}

let cachedSealKey: Buffer | string | null = null

function getInvoiceSealKey(): Buffer | string {
  if (cachedSealKey) return cachedSealKey
  if (process.env.INVOICE_SEAL_SECRET) {
    cachedSealKey = process.env.INVOICE_SEAL_SECRET
    return cachedSealKey
  }
  // Domain-separated subkey derivation so SESSION_SECRET / JWT_SECRET is never
  // used raw inside a public QR verification hash.
  const baseSecret =
    process.env.SESSION_SECRET ||
    process.env.JWT_SECRET ||
    'blasti-invoice-seal-dev-fallback'
  cachedSealKey = createHmac('sha256', baseSecret).update('blasti:invoice-integrity-seal:v1').digest()
  return cachedSealKey
}

/**
 * Compute a deterministic HMAC-SHA256 integrity seal over an invoice's
 * immutable point-in-time snapshot fields so any post-issuance tampering
 * (amount, recipient, issuer, tx detail, issuedAt) immediately changes the
 * public seal shown on the QR verification page.
 */
export function computeInvoiceIntegritySeal(inv: {
  year: number
  number: number
  sourceType: string
  amount: number
  currency: string
  recipientName: string
  recipientType: string
  issuerSnapshot: string
  recipientSnapshot?: string
  detailsSnapshot?: string
  issuedAt: Date
}): string {
  const secret = getInvoiceSealKey()
  const canonical = JSON.stringify([
    inv.year,
    inv.number,
    inv.sourceType,
    inv.amount,
    inv.currency,
    inv.recipientName,
    inv.recipientType,
    inv.issuerSnapshot,
    inv.recipientSnapshot ?? '',
    inv.detailsSnapshot ?? '',
    inv.issuedAt.toISOString(),
  ])
  return createHmac('sha256', secret).update(canonical).digest('hex').slice(0, 16)
}

/** Public verify-url summary — never leaks legal RIBs or full details. */
function toPublicSummary(inv: {
  year: number; number: number; sourceType: string; status: string
  amount: number; currency: string; recipientName: string; recipientType: string
  issuerSnapshot: string; recipientSnapshot?: string; detailsSnapshot?: string
  issuedAt: Date; verificationCount: number
  lastVerifiedAt: Date | null
}) {
  let issuerName = 'BLASTI'
  try {
    const parsed = JSON.parse(inv.issuerSnapshot) as { name?: string }
    if (parsed?.name) issuerName = parsed.name
  } catch { /* keep default */ }
  return {
    displayNumber: formatInvoiceNumber(inv.year, inv.number),
    year: inv.year,
    number: inv.number,
    sourceType: inv.sourceType,
    status: inv.status,
    amount: inv.amount,
    currency: inv.currency,
    recipientName: inv.recipientName,
    recipientType: inv.recipientType,
    issuerName,
    integritySeal: computeInvoiceIntegritySeal(inv),
    issuedAt: inv.issuedAt.toISOString(),
    verificationCount: inv.verificationCount,
    lastVerifiedAt: inv.lastVerifiedAt ? inv.lastVerifiedAt.toISOString() : null,
  }
}

/**
 * Verify an invoice by its QR token: returns the public summary and marks
 * the invoice "checked" (counter + lastCheckedAt + audit row). Safe to call
 * anonymously (role PUBLIC) or with a session (records the verifier role).
 */
export async function verifyInvoiceByToken(
  token: string,
  verifier: { role?: string; id?: string; ip?: string } = {},
): Promise<InvoiceVerificationResult> {
  const invoice = await db.invoice.findUnique({ where: { verificationToken: token } })
  if (!invoice) return { valid: false, reason: 'NOT_FOUND' }

  if (invoice.status === 'CANCELLED') {
    return { valid: false, reason: 'CANCELLED', invoice: toPublicSummary(invoice) }
  }

  const now = new Date()
  await db.$transaction([
    db.invoice.update({
      where: { id: invoice.id },
      data: { verificationCount: { increment: 1 }, lastVerifiedAt: now },
    }),
    db.invoiceVerification.create({
      data: {
        invoiceId: invoice.id,
        verifierRole: verifier.role || 'PUBLIC',
        verifierId: verifier.id || null,
        ip: verifier.ip || null,
      },
    }),
  ])

  return { valid: true, invoice: toPublicSummary({ ...invoice, verificationCount: invoice.verificationCount + 1, lastVerifiedAt: now }) }
}
