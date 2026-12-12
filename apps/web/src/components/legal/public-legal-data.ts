'use client'
/**
 * Public legal documents data helper — shared by PublicLegalSection (the
 * home page teaser) and PublicLegalPage (#/legal/privacy, #/legal/terms).
 *
 * Fetches the ACTIVE localized documents from the unauthenticated
 * GET /api/legal-documents endpoint — the exact active versions referenced
 * by the proof-of-consent ledger (same source the registration consent
 * flow uses, so every public surface shows the document actually in force).
 *
 * Success responses are cached per language at module level (same pattern
 * as legal-consent), so switching between the privacy and agreements pages
 * never refetches.
 */
import { apiFetch } from '@/lib/api-fetch';
import type { TranslationKeys } from '@/i18n';

export interface PublicLegalDocument {
  docType: string;
  version: number;
  title: string;
  content: string;
  effectiveDate: string;
  updatedAt: string;
}

/** i18n label per docType (fallback when the API title is missing). */
export const DOC_TYPE_LABEL_KEY: Record<string, TranslationKeys> = {
  AGREEMENT_CUSTOMER: 'adminLegalDocCustomer',
  AGREEMENT_AGENCY_OWNER: 'adminLegalDocOwner',
  AGREEMENT_STAFF: 'adminLegalDocStaff',
  PRIVACY_POLICY: 'privacyPolicy',
  // 0.7.02 — Full-mode twins (the platform publishes BOTH sets per the pack)
  AGREEMENT_CUSTOMER_FULL: 'adminLegalDocCustomerFull',
  AGREEMENT_AGENCY_OWNER_FULL: 'adminLegalDocOwnerFull',
  AGREEMENT_STAFF_FULL: 'adminLegalDocStaffFull',
  PRIVACY_POLICY_FULL: 'adminLegalDocPrivacyFull',
};

/** The three user-agreement document types, in display order (Zero-PII set). */
export const AGREEMENT_DOC_TYPES = ['AGREEMENT_CUSTOMER', 'AGREEMENT_AGENCY_OWNER', 'AGREEMENT_STAFF'];

/** 0.7.02 — the Full-mode twins, in the same display order. */
export const AGREEMENT_DOC_TYPES_FULL = ['AGREEMENT_CUSTOMER_FULL', 'AGREEMENT_AGENCY_OWNER_FULL', 'AGREEMENT_STAFF_FULL'];

/** 0.7.02 — base docType → its Full-mode twin. */
export const DOC_TYPE_FULL_TWIN: Record<string, string> = {
  AGREEMENT_CUSTOMER: 'AGREEMENT_CUSTOMER_FULL',
  AGREEMENT_AGENCY_OWNER: 'AGREEMENT_AGENCY_OWNER_FULL',
  AGREEMENT_STAFF: 'AGREEMENT_STAFF_FULL',
  PRIVACY_POLICY: 'PRIVACY_POLICY_FULL',
};

const publicLegalCache = new Map<string, PublicLegalDocument[]>();

/** True when the text is Arabic — drives the per-document reading direction. */
export function isArabicContent(text: string | undefined | null): boolean {
  return text ? /[\u0600-\u06FF]/.test(text) : false;
}

/** Locale-aware date formatting with a raw-string fallback (ar/fr/en). */
export function formatLegalDate(value: string | undefined, lang: string): string {
  if (!value) return '';
  try {
    return new Date(value).toLocaleDateString(
      lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-FR' : 'en-GB',
      { dateStyle: 'medium' },
    );
  } catch {
    return value;
  }
}

/**
 * Fetch (or recall from the per-language cache) the active public legal
 * documents. apiFetch never rejects — failures surface as thrown Errors so
 * callers can render their retry state.
 */
export async function fetchPublicLegalDocs(lang: string): Promise<PublicLegalDocument[]> {
  const cached = publicLegalCache.get(lang);
  if (cached && cached.length) return cached;
  const res = await apiFetch('/api/legal-documents?lang=' + encodeURIComponent(lang));
  if (!res.ok) throw new Error('legal-documents ' + res.status);
  const data = await res.json();
  const list: PublicLegalDocument[] = Array.isArray(data?.documents) ? data.documents : [];
  if (!list.length) throw new Error('legal-documents empty');
  publicLegalCache.set(lang, list);
  return list;
}
