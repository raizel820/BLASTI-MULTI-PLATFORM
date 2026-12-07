'use client';

import { useState, useEffect, useCallback } from 'react';
import { apiClient } from '@/lib/api-client';

/**
 * usePlanBenefits (0.6.163) — the client-side single source of truth for the
 * PLAN CONTRACT: the FREE plan allows ticket issuance up to its monthly cap,
 * but every OTHER function is disabled until a paid plan is subscribed.
 *
 * Consumes the `benefits` field of GET /api/agency/subscription — the agency's
 * EFFECTIVE SubscriptionPlan row resolved server-side (linked plan → FREE
 * catalog fallback → null). The server remains the authoritative enforcer
 * (402 PLAN_LIMIT / SUBSCRIPTION_DORMANT); this hook only PRE-LOCKS the UI so
 * free-tier operators see disabled surfaces + upgrade CTAs instead of
 * post-hoc error toasts.
 *
 * Fail-open contract (mirrors use-subscription.ts): while loading, on fetch
 * errors, and whenever `benefits` is null (missing catalog), every flag is
 * TRUE — a broken/absent catalog must never brick a working agency, and the
 * server still denies with 402 where it matters.
 */

/** Numeric plan-limit convention: -1 = UNLIMITED, 0 = BLOCKED, N>0 = capped. */
export function planLimitAllows(value: number | null | undefined): boolean {
  if (value === null || value === undefined) return true; // fail-open
  return value !== 0;
}

/** Shape of the resolved SubscriptionPlan the API exposes (fields we gate on). */
export interface PlanBenefits {
  id: string;
  name: string;
  displayName: string;
  maxCountersPerBranch: number;
  maxActiveQueuesPerBranch: number;
  monthlyTicketsCap: number;
  analyticsLevel: string;
  analyticsEnabled: boolean;
  onlineReservation: boolean;
  walkInReservation: boolean;
  maxKiosks: number;
  maxPrinters: number;
  priorityListing: boolean;
  aiPostersPerMonth: number;
  posterImageUploads: boolean;
}

interface SubscriptionWithBenefits {
  status?: string;
  currentPlan?: string;
  benefits?: PlanBenefits | null;
}

export interface UsePlanBenefitsResult {
  /** The resolved plan row, or null while loading / missing catalog. */
  benefits: PlanBenefits | null;
  /** true when the effective plan is the FREE catalog tier. */
  isFreeTier: boolean;
  /** Analytics: plan analyticsLevel !== 'NONE' (and legacy flag not false). */
  canUseAnalytics: boolean;
  /** Kiosk device slots available on this plan (maxKiosks !== 0). */
  canUseKiosks: boolean;
  /** Printer device slots available on this plan (maxPrinters !== 0). */
  canUsePrinters: boolean;
  /** Custom poster image uploads (paid-tier flag). */
  canUploadPosterImages: boolean;
  /** AI poster generation available (aiPostersPerMonth !== 0). */
  canUseAiPosters: boolean;
  /** Online customer reservations (join button surfaces). */
  canTakeOnlineReservations: boolean;
  loading: boolean;
}

export function usePlanBenefits(agencyId?: string | null): UsePlanBenefitsResult {
  const [benefits, setBenefits] = useState<PlanBenefits | null>(null);
  const [loading, setLoading] = useState(false);

  const fetchBenefits = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiClient.get<SubscriptionWithBenefits>('/api/agency/subscription', {
        params: agencyId ? { agencyId } : undefined,
        retries: 1,
        timeout: 8000,
      });
      const b = res.data?.benefits;
      setBenefits(b && typeof b === 'object' ? b : null);
    } catch {
      // Transport failure → fail-open (server still enforces the real gates).
      setBenefits(null);
    } finally {
      setLoading(false);
    }
  }, [agencyId]);

  useEffect(() => {
    fetchBenefits();
  }, [fetchBenefits]);

  const isFreeTier = benefits?.name === 'FREE';
  const analyticsAllowed =
    !!benefits && benefits.analyticsEnabled !== false && String(benefits.analyticsLevel || 'BASIC').toUpperCase() !== 'NONE';

  return {
    benefits,
    isFreeTier,
    canUseAnalytics: benefits ? analyticsAllowed : true,
    canUseKiosks: benefits ? planLimitAllows(benefits.maxKiosks) : true,
    canUsePrinters: benefits ? planLimitAllows(benefits.maxPrinters) : true,
    canUploadPosterImages: benefits ? benefits.posterImageUploads === true : true,
    canUseAiPosters: benefits ? planLimitAllows(benefits.aiPostersPerMonth) : true,
    canTakeOnlineReservations: benefits ? benefits.onlineReservation !== false : true,
    loading,
  };
}
