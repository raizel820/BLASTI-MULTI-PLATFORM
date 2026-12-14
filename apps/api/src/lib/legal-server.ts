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

/** Config keys for the operator legal identity + platform legal facts (0.7.02). */
const OPERATOR_CONFIG_KEYS = {
  name: 'legal.operator.name',
  legalStatus: 'legal.operator.legalStatus',
  nif: 'legal.operator.nif',
  nis: 'legal.operator.nis',
  rc: 'legal.operator.rc',
  autoEntrepreneur: 'legal.operator.autoEntrepreneur',
  rib: 'legal.operator.rib',
  address: 'legal.operator.address',
  email: 'legal.operator.email',
  phone: 'legal.operator.phone',
  dpo: 'legal.dpo.contact',
  dpoName: 'legal.dpo.name',
  dpoEmail: 'legal.dpo.email',
  hostingProvider: 'legal.hosting.provider',
  hostingCountry: 'legal.hosting.country',
  anpdpRef: 'legal.anpdp.ref',
  communicationProviders: 'legal.communication.providers',
} as const

export interface OperatorLegalInfo {
  name: string
  legalStatus: string
  nif: string
  nis: string
  rc: string
  autoEntrepreneur: string
  rib: string
  address: string
  email: string
  phone: string
  dpo: string
  dpoName: string
  dpoEmail: string
  hostingProvider: string
  hostingCountry: string
  anpdpRef: string
  communicationProviders: string
  /** Combined PDF variable {{OPERATOR_AUTO_ENTREPRENEUR_OR_RC}} — computed. */
  autoEntrepreneurOrRc: string
}

/** Fallback when a value was never configured (documents show an em dash). */
const OPERATOR_UNSET = '—'

/** Brand-domain fallback used for `name` when never configured — the billing
 * issuer block treats this exact value as "unset" so its own DEFAULT ('BLASTI')
 * and the legacy keys keep precedence for invoices (0.7.03 unification). */
export const OPERATOR_NAME_FALLBACK = 'Blasti (blastidz.online)'

export async function getOperatorLegalInfo(): Promise<OperatorLegalInfo> {
  const out: OperatorLegalInfo = {
    name: OPERATOR_UNSET,
    legalStatus: OPERATOR_UNSET,
    nif: OPERATOR_UNSET,
    nis: OPERATOR_UNSET,
    rc: OPERATOR_UNSET,
    autoEntrepreneur: OPERATOR_UNSET,
    rib: OPERATOR_UNSET,
    address: OPERATOR_UNSET,
    email: OPERATOR_UNSET,
    phone: OPERATOR_UNSET,
    dpo: OPERATOR_UNSET,
    dpoName: OPERATOR_UNSET,
    dpoEmail: OPERATOR_UNSET,
    hostingProvider: OPERATOR_UNSET,
    hostingCountry: OPERATOR_UNSET,
    anpdpRef: OPERATOR_UNSET,
    communicationProviders: OPERATOR_UNSET,
    autoEntrepreneurOrRc: OPERATOR_UNSET,
  }
  try {
    for (const [field, key] of Object.entries(OPERATOR_CONFIG_KEYS) as Array<[keyof OperatorLegalInfo, string]>) {
      const value = await getConfig(key)
      if (value && value.trim()) {
        out[field] = value.trim().slice(0, 300)
      }
    }
    // Sensible default: the operator name falls back to the platform brand
    // domain identity when never configured, so the notice is never empty.
    if (out.name === OPERATOR_UNSET) out.name = OPERATOR_NAME_FALLBACK
    // 0.7.02 — PDF variable {{OPERATOR_AUTO_ENTREPRENEUR_OR_RC}}: the combined
    // card-or-register number. The auto-entrepreneur card wins when both are
    // set (the operator profile is either one or the other).
    if (out.autoEntrepreneur !== OPERATOR_UNSET) out.autoEntrepreneurOrRc = out.autoEntrepreneur
    else if (out.rc !== OPERATOR_UNSET) out.autoEntrepreneurOrRc = out.rc
  } catch (error) {
    console.error('[legal] operator identity read failed (non-blocking):', error instanceof Error ? error.message : error)
  }
  return out
}

/**
 * Replace the operator {{...}} placeholders in a legal document with the
 * server-stored values. Unknown placeholders are removed (never leaked raw).
 *
 * 0.7.02 — full variable set from the uploaded legal pack (الحزمة القانونية
 * الشاملة): legal status, combined card-or-RC, split DPO name/email, hosting
 * provider/country, ANPDP reference, communication providers. {{DPO_CONTACT}}
 * stays as the legacy single-field form.
 */
export function interpolateLegalContent(content: string, info: OperatorLegalInfo): string {
  return content
    .replace(/\{\{OPERATOR_LEGAL_NAME\}\}/g, info.name)
    .replace(/\{\{OPERATOR_LEGAL_STATUS\}\}/g, info.legalStatus)
    .replace(/\{\{OPERATOR_AUTO_ENTREPRENEUR_OR_RC\}\}/g, info.autoEntrepreneurOrRc)
    .replace(/\{\{OPERATOR_NIF\}\}/g, info.nif)
    .replace(/\{\{OPERATOR_NIS\}\}/g, info.nis)
    .replace(/\{\{OPERATOR_RC\}\}/g, info.rc)
    .replace(/\{\{OPERATOR_AUTO_ENTREPRENEUR\}\}/g, info.autoEntrepreneur)
    .replace(/\{\{OPERATOR_RIB\}\}/g, info.rib)
    .replace(/\{\{OPERATOR_ADDRESS\}\}/g, info.address)
    .replace(/\{\{OPERATOR_EMAIL\}\}/g, info.email)
    .replace(/\{\{OPERATOR_PHONE\}\}/g, info.phone)
    .replace(/\{\{DPO_CONTACT\}\}/g, info.dpo)
    .replace(/\{\{DPO_NAME\}\}/g, info.dpoName)
    .replace(/\{\{DPO_EMAIL\}\}/g, info.dpoEmail)
    .replace(/\{\{HOSTING_PROVIDER_NAME\}\}/g, info.hostingProvider)
    .replace(/\{\{HOSTING_COUNTRY\}\}/g, info.hostingCountry)
    .replace(/\{\{ANPDP_REF_NUMBER\}\}/g, info.anpdpRef)
    .replace(/\{\{COMMUNICATION_PROVIDERS\}\}/g, info.communicationProviders)
    .replace(/\{\{[A-Z_]+\}\}/g, OPERATOR_UNSET)
}

/** Localized title/content of the ACTIVE document, with operator placeholders resolved.
 *  0.7.02 — {{DOCUMENT_VERSION}} and {{LAST_UPDATED_DATE}} resolve from the
 *  document row itself (per PDF: version + last-update date are dynamic data). */
export async function getDisplayableLegalDocument(docType: string, lang: string) {
  const doc = await getActiveLegalDocument(docType)
  if (!doc) return null
  const info = await getOperatorLegalInfo()
  const rawContent = lang === 'ar' && doc.contentAr ? doc.contentAr : lang === 'fr' && doc.contentFr ? doc.contentFr : doc.content
  const rawTitle = lang === 'ar' && doc.titleAr ? doc.titleAr : lang === 'fr' && doc.titleFr ? doc.titleFr : doc.title
  const locale = lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-FR' : 'en-GB'
  const lastUpdated = (() => {
    try {
      const d = doc.updatedAt instanceof Date ? doc.updatedAt : new Date(doc.updatedAt)
      return isNaN(d.getTime()) ? OPERATOR_UNSET : d.toLocaleDateString(locale)
    } catch {
      return OPERATOR_UNSET
    }
  })()
  return {
    docType: doc.docType,
    version: doc.version,
    title: rawTitle,
    // 0.7.02 — resolve the document-row variables FIRST (the identity
    // interpolator's catch-all would otherwise wipe unknown placeholders).
    content: interpolateLegalContent(
      rawContent
        .replace(/\{\{DOCUMENT_VERSION\}\}/g, `v${doc.version}`)
        .replace(/\{\{LAST_UPDATED_DATE\}\}/g, lastUpdated),
      info,
    ),
    effectiveDate: doc.effectiveDate,
    updatedAt: doc.updatedAt,
  }
}

/**
 * Seed the default legal documents. Each starts as version 1 / active, so a
 * fresh deployment immediately has all consent surfaces available. Safe to
 * call concurrently: guarded by a count check and a per-docType conflict
 * re-check.
 *
 * 0.6.120 — audited-default refresh: when the table is NOT empty, rows still
 * carrying the system seed signature (createdBy 'system-default' AND version 1
 * — i.e. never republished or edited by an admin) are refreshed in place to
 * the current audited master text, so existing deployments receive the
 * corrected legal citations without touching admin-published documents.
 *
 * 0.7.02 — the pack grew from 4 to 8 documents (Zero-PII guest-mode set +
 * Full-mode set per the uploaded legal pack). The non-empty branch now ALSO
 * creates docTypes that do not exist yet, so existing deployments receive
 * the four new Full-mode documents without touching their published rows.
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
        if (!active) {
          // 0.7.02 — brand-new docType (e.g. the Full-mode set on an existing
          // deployment): seed it exactly like the empty-table branch would.
          const anyVersion = await db.legalDocument.findFirst({ where: { docType: doc.docType }, select: { id: true } })
          if (!anyVersion) {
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
          continue
        }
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
 *
 * 0.7.02 — MODE-AWARE: the uploaded legal pack defines TWO document sets —
 * the Zero-PII (anonymous guest) set and the Full-mode set. When the platform
 * Personal Data Protection (Zero-PII) mode is OFF the platform runs in Full
 * mode, so registrations consent to the *_FULL documents; when it is ON (the
 * default), registrations consent to the Zero-PII documents. Falls back to
 * the Zero-PII type whenever the Full-mode twin has no active version.
 */
const BASE_TO_FULL: Record<string, string> = {
  AGREEMENT_STAFF: 'AGREEMENT_STAFF_FULL',
  AGREEMENT_AGENCY_OWNER: 'AGREEMENT_AGENCY_OWNER_FULL',
  AGREEMENT_CUSTOMER: 'AGREEMENT_CUSTOMER_FULL',
  PRIVACY_POLICY: 'PRIVACY_POLICY_FULL',
}

export function getConsentDocTypesForRole(role: string | null | undefined, fullMode = false): string[] {
  const base = (() => {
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
  })()
  if (!fullMode) return base
  return base.map((t) => BASE_TO_FULL[t] ?? t)
}

/**
 * Async mode resolver: the platform mode decides WHICH document set governs
 * consent (Zero-PII set under PDP mode, Full set otherwise). Used by every
 * consent-recording path; falls back to the Zero-PII set on resolver errors.
 */
export async function resolveConsentDocTypesForRole(role: string | null | undefined): Promise<string[]> {
  let fullMode = false
  try {
    fullMode = !(await isPdpModeEnabled())
  } catch {
    fullMode = false
  }
  return getConsentDocTypesForRole(role, fullMode)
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
    // 0.7.02 — consent proofs reference the document set governing the
    // CURRENT platform mode (Zero-PII vs Full) — see resolveConsentDocTypesForRole.
    const docTypes = await resolveConsentDocTypesForRole(role)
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
