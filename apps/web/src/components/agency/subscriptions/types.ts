/**
 * 0.6.169 — SUBSCRIPTIONS REBUILD · shared types + plan utilities.
 *
 * The old subscription surface was a single 5,218-line file. This module
 * splits it into focused pieces; the wire contracts below are UNCHANGED —
 * every endpoint payload keeps the exact same shape, so the API, the desktop
 * local-api mirror and the signed entitlements (0.6.166) keep working.
 */

// ─── Wire types (mirror packages/db/prisma models) ──────────────────────────

export interface PlanFeature {
  id: string;
  planId: string;
  featureKey: string;
  featureName: string;
  featureNameAr: string | null;
  featureNameFr: string | null;
  enabled: boolean;
  limitValue: number | null;
}

export interface SubscriptionPlan {
  id: string;
  name: string;
  displayName: string;
  displayNameAr: string | null;
  displayNameFr: string | null;
  description: string | null;
  descriptionAr: string | null;
  descriptionFr: string | null;
  price: number;
  currency: string;
  billingCycle: string; // 'MONTHLY' | 'YEARLY' | 'ONE_TIME'
  maxServices: number;
  maxBranches: number;
  maxStaff: number;
  maxActiveReservations: number;
  maxSmsPerMonth: number;
  kioskModeEnabled: boolean;
  analyticsEnabled: boolean;
  priorityListing: boolean;
  customBranding: boolean;
  apiAccess: boolean;
  isActive: boolean;
  sortOrder: number;
  // Period-discount fields (mirrors the SubscriptionPlan DB columns). When > 0,
  // the agency can pay for that many months upfront at the discounted rate.
  quarterlyDiscount: number;
  semiAnnualDiscount: number;
  annualDiscount: number;
  biennialDiscount: number;
  triennialDiscount?: number;
  // Benefits-engine fields (numeric limits: -1 = UNLIMITED, 0 = BLOCKED).
  maxCountersPerBranch?: number;
  maxActiveQueuesPerBranch?: number;
  monthlyTicketsCap?: number;
  analyticsLevel?: string; // 'NONE' | 'BASIC' | 'ADVANCED' | 'FULL'
  onlineReservation?: boolean;
  walkInReservation?: boolean;
  maxKiosks?: number;
  maxPrinters?: number;
  dormantLoginAllowed?: boolean;
  dormantOperations?: boolean;
  // Enterprise custom-plan flags — the backend only returns enterprise plans
  // to their owning agency.
  isEnterprise?: boolean;
  ownerAgencyId?: string | null;
  features: PlanFeature[];
}

export interface Transaction {
  id: string;
  amount: number;
  amountPaid?: number | null;
  plan: string;
  planName?: string | null;
  method: string;
  // GET /api/transactions returns the raw column name `paymentMethod` while
  // the subscription payload maps it to `method` — accept both.
  paymentMethod?: string | null;
  status: string;
  rejectionReason?: string | null;
  reviewedAt?: string | null;
  createdAt: string;
}

export interface SubscriptionData {
  currentPlan: string;
  status: string;
  expiresAt?: string;
  subscriptionStartsAt?: string | null;
  subscriptionExpiresAt?: string | null;
  daysRemaining?: number | null;
  isExpired?: boolean;
  isExpiringSoon?: boolean;
  availablePlans: SubscriptionPlan[];
  recentTransactions: Transaction[];
}

export interface FaqItem {
  id: string;
  question: string;
  answer: string;
  category: string;
  order: number;
}

export interface ProrationQuote {
  listTotal?: number;
  discountAmount?: number;
  upgradeCredit?: number;
  creditOverflow?: number;
  minimumApplied?: boolean;
  credit?: {
    eligible?: boolean;
    creditApplied?: number;
    creditOverflow?: number;
    remainingValue?: number;
    daysRemaining?: number;
  };
  chargeAmount?: number;
  currency?: string;
  plan?: string;
  period?: number;
  [key: string]: unknown;
}

// ─── Hardware / Enterprise types ────────────────────────────────────────────

export interface HardwareProduct {
  id: string;
  name: string;
  nameAr?: string | null;
  nameFr?: string | null;
  description?: string | null;
  descriptionAr?: string | null;
  descriptionFr?: string | null;
  category: string; // "TV", "PC", "KIOSK", "PRINTER"
  basePrice: number; // DZD
  isActive: boolean;
  sortOrder: number;
}

export interface CommitmentTier {
  id: string;
  months: number; // 12/24/36/48/60
  label: string;
  labelAr?: string | null;
  labelFr?: string | null;
  extraPercentage: number;
  isActive: boolean;
  sortOrder: number;
}

export interface HardwareSettings {
  hardwareEnabled: boolean;
  upfrontDiscount?: number;
}

export interface HardwareOrderItem {
  id: string;
  productId: string;
  quantity: number;
  unitPrice: number;
  product: HardwareProduct;
}

export interface HardwareOrder {
  id: string;
  paymentModel: string; // "UPFRONT" | "MONTHLY"
  commitmentMonths: number | null;
  totalBasePrice: number;
  extraPercentage: number;
  monthlyExtra: number;
  upfrontTotal: number;
  status: string; // PENDING / APPROVED / REJECTED / FULFILLED
  items: HardwareOrderItem[];
  createdAt: string;
}

export interface EnterpriseRequest {
  id: string;
  agencyName: string;
  contactEmail: string;
  contactPhone?: string | null;
  message: string;
  requestedFeatures: string | string[];
  branchesNeeded: number;
  countersNeeded: number;
  hardwareNeeded: boolean;
  status: string; // PENDING / REVIEWING / APPROVED / REJECTED
  adminNotes?: string | null;
  customPlanId?: string | null;
  createdAt: string;
}

// ─── Plan identity (accent palette per tier) ────────────────────────────────

export interface PlanAccent {
  gradientFrom: string;
  gradientTo: string;
  ringActive: string;
  badgeBg: string;
  chipBg: string;
  textAccent: string;
}

export function getPlanAccent(planName: string): PlanAccent {
  const name = (planName || '').toUpperCase();
  if (name === 'FREE') {
    return {
      gradientFrom: 'from-slate-400',
      gradientTo: 'to-slate-500',
      ringActive: 'border-slate-400 dark:border-slate-500',
      badgeBg: 'from-slate-400 to-slate-500',
      chipBg: 'bg-slate-100 text-slate-700 dark:bg-slate-900/60 dark:text-slate-300',
      textAccent: 'text-slate-600 dark:text-slate-300',
    };
  }
  if (name === 'PREMIUM' || name === 'GOLD') {
    return {
      gradientFrom: 'from-amber-400',
      gradientTo: 'to-orange-500',
      ringActive: 'border-amber-400 dark:border-amber-500',
      badgeBg: 'from-amber-400 to-orange-500',
      chipBg: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300',
      textAccent: 'text-amber-600 dark:text-amber-400',
    };
  }
  if (name === 'PRO' || name === 'ENTERPRISE') {
    return {
      gradientFrom: 'from-purple-500',
      gradientTo: 'to-fuchsia-600',
      ringActive: 'border-purple-400 dark:border-purple-500',
      badgeBg: 'from-purple-500 to-fuchsia-600',
      chipBg: 'bg-purple-100 text-purple-800 dark:bg-purple-900/40 dark:text-purple-300',
      textAccent: 'text-purple-600 dark:text-purple-400',
    };
  }
  // BASIC and any custom plan → brand emerald/teal
  return {
    gradientFrom: 'from-emerald-500',
    gradientTo: 'to-teal-600',
    ringActive: 'border-emerald-400 dark:border-emerald-500',
    badgeBg: 'from-emerald-500 to-teal-600',
    chipBg: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300',
    textAccent: 'text-emerald-600 dark:text-emerald-400',
  };
}

// ─── Billing period helpers (unchanged math, shared by card + checkout) ─────

export function getDiscountForPeriod(plan: SubscriptionPlan, period: number): number {
  switch (period) {
    case 3: return plan.quarterlyDiscount ?? 0;
    case 6: return plan.semiAnnualDiscount ?? 0;
    case 12: return plan.annualDiscount ?? 0;
    case 24: return plan.biennialDiscount ?? 0;
    case 36: return plan.triennialDiscount ?? 0;
    default: return 0;
  }
}

/** Periods offered for a plan — 1 always; longer ones only when discounted. */
export function getAvailablePeriods(plan: SubscriptionPlan): number[] {
  const periods = [1];
  if ((plan.quarterlyDiscount ?? 0) > 0) periods.push(3);
  if ((plan.semiAnnualDiscount ?? 0) > 0) periods.push(6);
  if ((plan.annualDiscount ?? 0) > 0) periods.push(12);
  if ((plan.biennialDiscount ?? 0) > 0) periods.push(24);
  if ((plan.triennialDiscount ?? 0) > 0) periods.push(36);
  return periods;
}

export function getPeriodLabel(period: number, lang: 'ar' | 'fr' | 'en'): string {
  switch (period) {
    case 3: return lang === 'ar' ? '3 أشهر' : lang === 'fr' ? '3 mois' : '3 Months';
    case 6: return lang === 'ar' ? '6 أشهر' : lang === 'fr' ? '6 mois' : '6 Months';
    case 12: return lang === 'ar' ? '12 شهر' : lang === 'fr' ? '12 mois' : '12 Months';
    case 24: return lang === 'ar' ? '24 شهر' : lang === 'fr' ? '24 mois' : '24 Months';
    case 36: return lang === 'ar' ? '36 شهر' : lang === 'fr' ? '36 mois' : '36 Months';
    default: return lang === 'ar' ? 'شهري' : lang === 'fr' ? 'Mensuel' : 'Monthly';
  }
}

/** base × period × (1 − discount%) — rounded like the API does. */
export function getTotalForPeriod(plan: SubscriptionPlan, period: number): number {
  const discount = getDiscountForPeriod(plan, period);
  return Math.round(plan.price * period * (1 - discount / 100));
}

/** Monthly-equivalent price for a multi-month commitment. */
export function getMonthlyEquivalent(plan: SubscriptionPlan, period: number): number {
  if (period <= 1) return plan.price;
  return Math.round(getTotalForPeriod(plan, period) / period);
}

export function getBillingCycleLabel(cycle: string, lang: 'ar' | 'fr' | 'en'): string {
  if (cycle === 'YEARLY') {
    return lang === 'ar' ? '/ سنة' : lang === 'fr' ? '/ an' : '/ year';
  }
  if (cycle === 'ONE_TIME') {
    return lang === 'ar' ? 'دفعة واحدة' : lang === 'fr' ? 'paiement unique' : 'one-time';
  }
  return lang === 'ar' ? '/ شهر' : lang === 'fr' ? '/ mois' : '/ month';
}

// ─── Status presentation ────────────────────────────────────────────────────

export type SubStatusTone = 'active' | 'trial' | 'pending' | 'expired' | 'inactive' | 'other';

export function getSubscriptionTone(status?: string | null): SubStatusTone {
  switch ((status || '').toUpperCase()) {
    case 'ACTIVE': return 'active';
    case 'TRIAL': return 'trial';
    case 'PENDING': return 'pending';
    case 'EXPIRED': return 'expired';
    case 'INACTIVE': return 'inactive';
    default: return 'other';
  }
}

export function getTransactionStatusTone(status: string): SubStatusTone {
  switch ((status || '').toUpperCase()) {
    case 'COMPLETED':
    case 'APPROVED': return 'active';
    case 'PENDING': return 'pending';
    case 'FAILED':
    case 'REJECTED': return 'expired';
    case 'CANCELED':
    case 'CANCELLED': return 'inactive';
    default: return 'other';
  }
}
