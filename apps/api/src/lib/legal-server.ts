// ─── Legal & Agreements — server-side helpers ───────────────────────────────
// Default-document seeding, active-version lookup and the proof-of-consent
// ledger (Law 18-07 requires consent to be demonstrable). All consent writes
// are best-effort: a ledger failure must never block an account creation.

import { db } from '@blasti/db'
import { getConfig } from '../lib/config-manager'
import { isPdpModeEnabled } from '../lib/pdp-mode'
import { legalDocumentDefaults } from './legal'

export type LegalConsentContext = 'registration' | 'staff_create' | 'agency_create'

// ─── Operator legal identity — dynamic document data (0.7.00) ───────────────
// The operator's legal identifiers (name, NIF, RC, auto-entrepreneur card,
// address, contacts, DPO) are stored ON THE SERVER (Config store, Admin →
// Legal & Agreements) and interpolated into every rendered legal document at
// serve time. The stored document rows keep {{...}} templates, so updating a
// value here instantly updates every surface that renders the documents —
// no republication needed.

/** Config keys for the operator legal identity. */
const OPERATOR_CONFIG_KEYS = {
  name: 'legal.operator.name',
  nif: 'legal.operator.nif',
  rc: 'legal.operator.rc',
  autoEntrepreneur: 'legal.operator.autoEntrepreneur',
  address: 'legal.operator.address',
  email: 'legal.operator.email',
  phone: 'legal.operator.phone',
  dpo: 'legal.dpo.contact',
} as const

export interface OperatorLegalInfo {
  name: string
  nif: string
  rc: string
  autoEntrepreneur: string
  address: string
  email: string
  phone: string
  dpo: string
}

/** Fallback when a value was never configured (documents show an em dash). */
const OPERATOR_UNSET = '—'

export async function getOperatorLegalInfo(): Promise<OperatorLegalInfo> {
  const out: OperatorLegalInfo = {
    name: OPERATOR_UNSET,
    nif: OPERATOR_UNSET,
    rc: OPERATOR_UNSET,
    autoEntrepreneur: OPERATOR_UNSET,
    address: OPERATOR_UNSET,
    email: OPERATOR_UNSET,
    phone: OPERATOR_UNSET,
    dpo: OPERATOR_UNSET,
  }
  try {
    for (const [field, key] of Object.entries(OPERATOR_CONFIG_KEYS)) {
      const value = await getConfig(key)
      if (value && value.trim()) {
        ;(out as Record<string, string>)[field] = value.trim().slice(0, 300)
      }
    }
    // Sensible default: the operator name falls back to the platform brand
    // domain identity when never configured, so the notice is never empty.
    if (out.name === OPERATOR_UNSET) out.name = 'Blasti (blastidz.online)'
  } catch (error) {
    console.error('[legal] operator identity read failed (non-blocking):', error instanceof Error ? error.message : error)
  }
  return out
}

/**
 * Replace the operator {{...}} placeholders in a legal document with the
 * server-stored values. Unknown placeholders are removed (never leaked raw).
 */
export function interpolateLegalContent(content: string, info: OperatorLegalInfo): string {
  return content
    .replace(/\{\{OPERATOR_LEGAL_NAME\}\}/g, info.name)
    .replace(/\{\{OPERATOR_NIF\}\}/g, info.nif)
    .replace(/\{\{OPERATOR_RC\}\}/g, info.rc)
    .replace(/\{\{OPERATOR_AUTO_ENTREPRENEUR\}\}/g, info.autoEntrepreneur)
    .replace(/\{\{OPERATOR_ADDRESS\}\}/g, info.address)
    .replace(/\{\{OPERATOR_EMAIL\}\}/g, info.email)
    .replace(/\{\{OPERATOR_PHONE\}\}/g, info.phone)
    .replace(/\{\{DPO_CONTACT\}\}/g, info.dpo)
    .replace(/\{\{[A-Z_]+\}\}/g, OPERATOR_UNSET)
}

/** Localized title/content of the ACTIVE document, with operator placeholders resolved. */
export async function getDisplayableLegalDocument(docType: string, lang: string) {
  const doc = await getActiveLegalDocument(docType)
  if (!doc) return null
  const info = await getOperatorLegalInfo()
  const rawContent = lang === 'ar' && doc.contentAr ? doc.contentAr : lang === 'fr' && doc.contentFr ? doc.contentFr : doc.content
  const rawTitle = lang === 'ar' && doc.titleAr ? doc.titleAr : lang === 'fr' && doc.titleFr ? doc.titleFr : doc.title
  return {
    docType: doc.docType,
    version: doc.version,
    title: rawTitle,
    content: interpolateLegalContent(rawContent, info),
    effectiveDate: doc.effectiveDate,
    updatedAt: doc.updatedAt,
  }
}

/**
 * Seed the four default legal documents on first boot (empty table). Each
 * starts as version 1 / active, so a fresh deployment immediately has all
 * consent surfaces available. Safe to call concurrently: guarded by a count
 * check and a per-docType conflict re-check.
 *
 * 0.6.120 — audited-default refresh: when the table is NOT empty, rows still
 * carrying the system seed signature (createdBy 'system-default' AND version 1
 * — i.e. never republished or edited by an admin) are refreshed in place to
 * the current audited master text, so existing deployments receive the
 * corrected legal citations without touching admin-published documents.
 */
export async function ensureDefaultLegalDocuments(): Promise<void> {
  try {
    const count = await db.legalDocument.count()
    if (count > 0) {
      for (const doc of legalDocumentDefaults) {
        const active = await db.legalDocument.findFirst({
          where: { docType: doc.docType, isActive: true },
          orderBy: { version: 'desc' },
        })
        if (!active) continue
        if (active.createdBy !== 'system-default' || active.version !== 1) continue
        if (
          active.content === doc.content &&
          active.contentFr === doc.contentFr &&
          active.contentAr === doc.contentAr
        ) continue
        await db.legalDocument.update({
          where: { id: active.id },
          data: {
            title: doc.title,
            titleFr: doc.titleFr,
            titleAr: doc.titleAr,
            content: doc.content,
            contentFr: doc.contentFr,
            contentAr: doc.contentAr,
            updatedBy: 'system-default',
          },
        })
      }
      return
    }
    for (const doc of legalDocumentDefaults) {
      const exists = await db.legalDocument.findFirst({ where: { docType: doc.docType }, select: { id: true } })
      if (exists) continue
      await db.legalDocument.create({
        data: {
          docType: doc.docType,
          version: 1,
          title: doc.title,
          titleFr: doc.titleFr,
          titleAr: doc.titleAr,
          content: doc.content,
          contentFr: doc.contentFr,
          contentAr: doc.contentAr,
          isActive: true,
          effectiveDate: new Date(),
          createdBy: 'system-default',
          updatedBy: 'system-default',
        },
      })
    }
  } catch (error) {
    console.error('[legal] default seeding failed:', error instanceof Error ? error.message : error)
  }
}

/** The single ACTIVE version of a document type (null when none published). */
export async function getActiveLegalDocument(docType: string) {
  return db.legalDocument.findFirst({
    where: { docType, isActive: true },
    orderBy: { version: 'desc' },
  })
}

/**
 * The agreement document types a given role must consent to, in display
 * order. SUPER_ADMIN registrations (admin console) accept the owner
 * agreement — there is no separate platform-admin agreement.
 */
export function getConsentDocTypesForRole(role: string | null | undefined): string[] {
  switch (role) {
    case 'AGENCY_STAFF':
      return ['AGREEMENT_STAFF', 'PRIVACY_POLICY']
    case 'AGENCY_OWNER':
    case 'SUPER_ADMIN':
      return ['AGREEMENT_AGENCY_OWNER', 'PRIVACY_POLICY']
    case 'CUSTOMER':
    default:
      return ['AGREEMENT_CUSTOMER', 'PRIVACY_POLICY']
  }
}

/**
 * Record proof-of-consent rows for a user (one per document version).
 * Best-effort and never throws: the boolean consent gate on the request body
 * is the enforceable check; this ledger is the durable evidence trail.
 */
export async function recordUserConsents(
  userId: string,
  role: string | null | undefined,
  opts: { context: LegalConsentContext; requestIp?: string | null; userAgent?: string | null },
): Promise<void> {
  try {
    // 0.7.00 PDP MODE — while the platform Personal Data Protection Mode is
    // active, IP addresses are NEVER recorded with consent proofs (or any
    // other surface): the requestIp passed by callers is dropped here at the
    // single chokepoint every registration path funnels through.
    const requestIp = (await isPdpModeEnabled()) ? null : (opts.requestIp || null)
    const docTypes = getConsentDocTypesForRole(role)
    for (const docType of docTypes) {
      const doc = await getActiveLegalDocument(docType)
      if (!doc) continue
      await db.consentRecord.create({
        data: {
          userId,
          docType,
          docVersion: doc.version,
          context: opts.context,
          requestIp,
          userAgent: requestIp === null ? null : ((opts.userAgent || '').slice(0, 300) || null),
        },
      })
    }
  } catch (error) {
    console.error('[legal] consent ledger write failed (non-blocking):', error instanceof Error ? error.message : error)
  }
}
