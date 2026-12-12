// ─── Legal & Agreements — default document set (merged) ─────────────────────
// Merges the master English texts with the Arabic/French translations and
// exposes one flat list consumed by ensureDefaultLegalDocuments() on boot.
// Arabic/French live in sibling files so they can be maintained independently
// of the English masters.
//
// 0.7.02 — EIGHT documents per the uploaded comprehensive legal pack
// (الحزمة القانونية الشاملة لمنصة بلاصتي, AR/FR/EN): each of the four
// document kinds exists TWICE — once for the Anonymous Guest (Zero-PII)
// operating mode and once for the Full Standard Mode. The platform's
// Personal Data Protection toggle decides which set governs consent
// (see resolveConsentDocTypesForRole in legal-server.ts).

import { customerAgreementDefault, type LegalDocDefault } from './defaults-customer-agreement'
import { agencyOwnerAgreementDefault } from './defaults-agency-owner-agreement'
import { staffAgreementDefault } from './defaults-staff-agreement'
import { privacyPolicyDefault } from './defaults-privacy-policy'
import { customerAgreementFullDefault } from './defaults-customer-agreement-full'
import { agencyOwnerAgreementFullDefault } from './defaults-agency-owner-agreement-full'
import { staffAgreementFullDefault } from './defaults-staff-agreement-full'
import { privacyPolicyFullDefault } from './defaults-privacy-policy-full'
import { legalDefaultsAr } from './ar-defaults'
import { legalDefaultsFr } from './fr-defaults'

export type { LegalDocDefault }

const rawDefaults: LegalDocDefault[] = [
  // Zero-PII (Anonymous Guest Mode) set — sections 1.1–1.4 of the pack.
  customerAgreementDefault,
  agencyOwnerAgreementDefault,
  staffAgreementDefault,
  privacyPolicyDefault,
  // Full Standard Mode set — sections 2.1–2.4 of the pack.
  customerAgreementFullDefault,
  agencyOwnerAgreementFullDefault,
  staffAgreementFullDefault,
  privacyPolicyFullDefault,
]

const TRANSLATION_KEYS = [
  'AGREEMENT_CUSTOMER',
  'AGREEMENT_AGENCY_OWNER',
  'AGREEMENT_STAFF',
  'PRIVACY_POLICY',
  'AGREEMENT_CUSTOMER_FULL',
  'AGREEMENT_AGENCY_OWNER_FULL',
  'AGREEMENT_STAFF_FULL',
  'PRIVACY_POLICY_FULL',
] as const

/** Canonical doc types + the display order used by the admin console. */
export const LEGAL_DOC_TYPES = TRANSLATION_KEYS as unknown as string[]

export const LEGAL_DOC_TYPE_LABELS: Record<string, string> = {
  AGREEMENT_AGENCY_OWNER: 'User Agreement — Agency Owner (Zero-PII)',
  AGREEMENT_STAFF: 'User Agreement — Staff (Zero-PII)',
  AGREEMENT_CUSTOMER: 'User Agreement — Customer (Zero-PII)',
  PRIVACY_POLICY: 'Privacy Policy (Zero-PII)',
  AGREEMENT_AGENCY_OWNER_FULL: 'User Agreement — Agency Owner (Full Mode)',
  AGREEMENT_STAFF_FULL: 'User Agreement — Staff (Full Mode)',
  AGREEMENT_CUSTOMER_FULL: 'User Agreement — Customer (Full Mode)',
  PRIVACY_POLICY_FULL: 'Privacy Policy (Full Mode)',
}

/**
 * The eight default legal documents with every language variant merged in.
 * Titles fall back to the English master when a translation is missing so a
 * partial translation file can never produce a title-less document.
 */
export const legalDocumentDefaults: Array<LegalDocDefault & { titleAr: string; titleFr: string; contentAr: string; contentFr: string }> =
  rawDefaults.map((doc) => {
    const ar = legalDefaultsAr[doc.docType]
    const fr = legalDefaultsFr[doc.docType]
    return {
      ...doc,
      titleAr: ar?.title || doc.title,
      titleFr: fr?.title || doc.title,
      contentAr: ar?.content || doc.content,
      contentFr: fr?.content || doc.content,
    }
  })
