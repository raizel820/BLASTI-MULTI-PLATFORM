import type { TranslationKeys } from '@/i18n';
import {
  Navigation,
  Stethoscope,
  Hospital,
  Scale,
  Scissors,
} from 'lucide-react';

export interface AgencyListItem {
  id: string;
  name: string;
  nameAr?: string;
  nameFr?: string;
  category: string;
  address: string;
  isSponsored: boolean;
  customCode: string;
  isQueueOpen: boolean;
  isPaused: boolean;
  serviceCount: number;
  waitingCount: number;
  workingHoursStart?: string;
  workingHoursEnd?: string;
  avgServiceTime?: number;
  averageRating?: number;
  reviewCount?: number;
  subscriptionStatus?: string;
  // Task 82 — canonical coordinates (already returned by GET /api/agencies);
  // used to compute the estimated distance when the customer's location
  // access is granted. Optional: older payloads omit them.
  latitude?: number | null;
  longitude?: number | null;
  // Task 5-b — Agencies Management: parsed specialty ids the agency serves
  // (GET /api/agencies now enriches them). Optional: cached/older payloads
  // and desktop local builds omit them → the specialty filter skips them.
  specialtyIds?: string[];
  // 0.6.128 — reservation-card redesign: localized specialty names the agency
  // serves (attachSpecialties output; optional — older payloads omit them).
  specialties?: Array<{ id: string; nameEn: string; nameAr?: string | null; nameFr?: string | null }>;
  // 0.6.128 — CSV of working days ('0=Sunday', e.g. '1,2,3,4,5'); the card's
  // open/closed status combines it with the hours check.
  workingDays?: string | null;
  // 0.6.128 — server-side ETA range to serve all CURRENT (ghost-filtered,
  // date-eligible) reservations; null when the backend predates this round
  // (cards fall back to the client-side ×0.75/×1.3 estimate).
  estimatedWaitRange?: { minMinutes: number; maxMinutes: number } | null;
  // 0.6.128 — agency logo for the redesigned card identity row.
  logoUrl?: string | null;
}

/**
 * 0.6.128 — is `workingDays` (CSV, '0=Sunday') covering today? Mirrors the
 * profile page's day logic (customer-agency-profile isOpen memo). Returns
 * null when the agency has no days data (cards then rely on hours/queue flag
 * only) so callers never show a false "closed".
 */
export function isWorkingToday(workingDays?: string | null): boolean | null {
  if (!workingDays || !workingDays.trim()) return null;
  const todayDow = String(new Date().getDay());
  const days = workingDays.split(',').map((d) => d.trim()).filter(Boolean);
  if (days.length === 0) return null;
  return days.includes(todayDow);
}

export interface AgencyDetail {
  id: string;
  name: string;
  nameAr?: string;
  nameFr?: string;
  category: string;
  address: string;
  isSponsored: boolean;
  customCode: string;
  isQueueOpen: boolean;
  isPaused: boolean;
  currentServingNumber: number;
  lastIssuedNumber: number;
  workingHoursStart?: string;
  workingHoursEnd?: string;
  avgServiceTime?: number;
  services: { id: string; name: string; nameAr?: string; nameFr?: string; waitingCount: number }[];
  averageRating?: number;
  reviewCount?: number;
  subscriptionStatus?: string;
  // Task 51-b: canonical agency location (spec §2). Optional — older
  // payloads / desktop local builds omit them entirely.
  latitude?: number | null;
  longitude?: number | null;
  postalCode?: string | null;
  locationVerified?: string | null;
}

export interface ActiveReservation {
  agencyName: string;
  position: number;
  agencyId: string;
}

export interface CategoryKey {
  key: TranslationKeys;
  value: string;
  icon: React.ElementType;
}

/**
 * Task A (R-6) — reduced to the 4 product agency types (doctor, clinic,
 * law office, barber). Legacy custom (user-created) categories, if any rows
 * still exist, are appended dynamically in CategoryFilters.tsx via
 * useAgencyCategories(); they use the Tag icon and are matched/displayed
 * by their user-entered name (uppercased for the case-insensitive filter).
 */
export const categoryKeys: CategoryKey[] = [
  { key: 'catAll', value: 'ALL', icon: Navigation },
  { key: 'catDoctor', value: 'DOCTOR', icon: Stethoscope },
  { key: 'catClinic', value: 'CLINIC', icon: Hospital },
  { key: 'catLawFirm', value: 'LAW_FIRM', icon: Scale },
  { key: 'catBarber', value: 'BARBER', icon: Scissors },
];

export function getAgencyName(a: AgencyListItem | AgencyDetail, lang: string): string {
  if (lang === 'ar' && a.nameAr) return a.nameAr;
  if (lang === 'fr' && a.nameFr) return a.nameFr;
  return a.name;
}

export function getCategoryLabel(cat: string, t: (key: TranslationKeys) => string): string {
  const found = categoryKeys.find((c) => c.value === cat.toUpperCase());
  return found ? t(found.key) : cat;
}

export function isOpenNow(start: string, end: string): boolean | null {
  if (!start || !end) return null;
  const now = new Date();
  const [sh, sm] = start.split(':').map(Number);
  const [eh, em] = end.split(':').map(Number);
  const cur = now.getHours() * 60 + now.getMinutes();
  const startMin = sh * 60 + sm;
  const endMin = eh * 60 + em;
  // Handle overnight hours (e.g. 22:00 - 06:00)
  if (startMin > endMin) {
    return cur >= startMin || cur < endMin;
  }
  return cur >= startMin && cur < endMin;
}

/**
 * 0.6.128 — combined card status: 'open' | 'paused' | 'closed'. Adds the two
 * signals the old card ignored: the workingDays CSV (a Sunday-closed agency
 * used to show "open" all Sunday) and the working-hours window.
 */
export type CardQueueStatus = 'open' | 'paused' | 'closed';

export function getCardQueueStatus(agency: {
  isQueueOpen: boolean;
  isPaused: boolean;
  workingHoursStart?: string | null;
  workingHoursEnd?: string | null;
  workingDays?: string | null;
}): CardQueueStatus {
  if (agency.isPaused) return 'paused';
  if (!agency.isQueueOpen) return 'closed';
  const dayOpen = isWorkingToday(agency.workingDays);
  if (dayOpen === false) return 'closed';
  const hours = agency.workingHoursStart && agency.workingHoursEnd
    ? isOpenNow(agency.workingHoursStart, agency.workingHoursEnd)
    : null;
  if (hours === false) return 'closed';
  return 'open';
}

/**
 * 0.6.128 — ETA range for the card. Prefers the server-computed range
 * (ghost-filtered, duration-aware) and falls back to the historic client-side
 * ×0.75/×1.3 estimate for older payloads.
 */
export function getCardEtaRange(agency: {
  waitingCount: number;
  avgServiceTime?: number;
  estimatedWaitRange?: { minMinutes: number; maxMinutes: number } | null;
}): { min: number; max: number } {
  if (agency.estimatedWaitRange) {
    return {
      min: Math.max(1, Math.round(agency.estimatedWaitRange.minMinutes)),
      max: Math.max(1, Math.round(agency.estimatedWaitRange.maxMinutes)),
    };
  }
  const avg = agency.avgServiceTime || 10;
  return {
    min: Math.max(1, Math.round(agency.waitingCount * avg * 0.75)),
    max: Math.max(1, Math.round(agency.waitingCount * avg * 1.3)),
  };
}
