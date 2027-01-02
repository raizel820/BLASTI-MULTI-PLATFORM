'use client';

/**
 * 0.6.169 — SUBSCRIPTIONS REBUILD · CurrentPlanHero.
 *
 * Emerald brand banner for the agency's live subscription state — plan
 * identity, status pill, days-remaining ring, usage slots and the primary
 * workflow CTAs (renew / upgrade / cancel). FREE plan renders its own
 * slate-toned variant with the same structure.
 */

import { motion } from 'framer-motion';
import { CalendarClock, Crown, RefreshCw, ShieldCheck, Sparkles, TrendingUp, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import type { TranslationKeys } from '@/i18n';
import { getSubscriptionTone, type SubscriptionData } from './types';

type T = (key: TranslationKeys, params?: Record<string, string>) => string;

// ─── Status pill ────────────────────────────────────────────────────────────

function StatusPill({ status, t, isFree = false }: { status?: string | null; t: T; isFree?: boolean }) {
  const tone = getSubscriptionTone(status);
  // 0.6.169 — a FREE plan is never "cancelled"/"expired": inactive simply
  // means the free tier is running on its permanent allowance.
  if (isFree && (tone === 'inactive' || tone === 'expired' || tone === 'other')) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-white/20 px-3 py-1 text-[11px] font-extrabold text-white">
        <span className="h-1.5 w-1.5 rounded-full bg-slate-300" />
        {t('freePlanIncluded')}
      </span>
    );
  }
  const map = {
    active: { label: t('subscriptionActive'), cls: 'bg-white/20 text-white', dot: 'bg-emerald-300' },
    trial: { label: t('subscriptionActive'), cls: 'bg-white/20 text-white', dot: 'bg-cyan-300' },
    pending: { label: t('pending'), cls: 'bg-amber-400/25 text-amber-100', dot: 'bg-amber-300' },
    expired: { label: t('subscriptionExpired'), cls: 'bg-rose-500/25 text-rose-100', dot: 'bg-rose-300' },
    inactive: { label: t('subscriptionCancelled'), cls: 'bg-white/15 text-white/80', dot: 'bg-white/50' },
    other: { label: t('subscriptionCancelled'), cls: 'bg-white/15 text-white/80', dot: 'bg-white/50' },
  } as const;
  const m = map[tone];
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11px] font-extrabold ${m.cls}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${m.dot}`} />
      {m.label}
    </span>
  );
}

// ─── Days-remaining ring ────────────────────────────────────────────────────

function DaysRing({ days, total = 30, t }: { days: number; total?: number; t: T }) {
  const pct = Math.max(0, Math.min(1, days / Math.max(1, total)));
  const r = 26;
  const c = 2 * Math.PI * r;
  return (
    <div className="relative h-16 w-16 shrink-0" role="img" aria-label={`${days}d`}>
      <svg className="h-16 w-16 -rotate-90" viewBox="0 0 64 64">
        <circle cx="32" cy="32" r={r} className="fill-none stroke-white/20" strokeWidth="5" />
        <circle
          cx="32" cy="32" r={r}
          className="fill-none stroke-white stroke-linecap-round"
          strokeWidth="5"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - pct)}
          style={{ transition: 'stroke-dashoffset 0.8s ease-out' }}
        />
      </svg>
      <div className="absolute inset-0 flex flex-col items-center justify-center">
        <span className="text-lg font-black leading-none text-white tabular-nums">{days}</span>
        <span className="text-[9px] font-semibold text-white/70">{t('daysRemaining')}</span>
      </div>
    </div>
  );
}

// ─── Hero ───────────────────────────────────────────────────────────────────

export interface CurrentPlanHeroProps {
  sub: SubscriptionData;
  t: T;
  isFree: boolean;
  /** Multiplier for the ring: the plan's typical cycle length in days. */
  cycleDays?: number;
  /** 0.6.171 — false on the play edition: renew/upgrade CTAs are hidden
   *  (plans are read-only there; payments run in the other distributions). */
  paymentsEnabled?: boolean;
  /** False when the agency is already on the highest self-serve plan. */
  canUpgrade?: boolean;
  onRenew: () => void;
  onUpgrade: () => void;
  onCancel: () => void;
}

export function CurrentPlanHero({ sub, t, isFree, cycleDays = 30, paymentsEnabled = true, canUpgrade = true, onRenew, onUpgrade, onCancel }: CurrentPlanHeroProps) {
  const expired = sub.isExpired || sub.status === 'EXPIRED';
  const expiringSoon = sub.isExpiringSoon;
  const days = typeof sub.daysRemaining === 'number' ? Math.max(0, sub.daysRemaining) : 0;

  return (
    <motion.section
      initial={{ opacity: 0, y: 14 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3 }}
      className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-emerald-600 via-emerald-600 to-teal-700 p-5 shadow-lg shadow-emerald-600/15 sm:p-6"
      aria-label={t('currentPlan')}
    >
      {/* Decorative glows */}
      <div className="pointer-events-none absolute -end-10 -top-10 h-40 w-40 rounded-full bg-emerald-400/20 blur-2xl" />
      <div className="pointer-events-none absolute -bottom-14 -start-8 h-44 w-44 rounded-full bg-teal-400/15 blur-2xl" />

      <div className="relative">
        <div className="mb-3 flex items-center justify-between gap-2">
          <p className="text-[11px] font-bold uppercase tracking-widest text-white/70">{t('currentPlan')}</p>
          <StatusPill status={sub.status} t={t} isFree={isFree} />
        </div>

        <div className="flex flex-wrap items-center justify-between gap-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2.5">
              <span className={`flex h-12 w-12 items-center justify-center rounded-2xl bg-white/15 text-white backdrop-blur ${isFree ? '' : ''}`}>
                {isFree ? <Sparkles className="h-6 w-6" /> : <Crown className="h-6 w-6" />}
              </span>
              <div className="min-w-0">
                <p className="truncate text-2xl font-black text-white sm:text-3xl">{sub.currentPlan}</p>
                {/* 0.7.18 — the free-plan caption ends with "يمكنك الترقية في أي وقت"
                    on direct editions (upgrade steering); the Play AAB gets the
                    neutral caption. */}
                <p className="text-xs font-semibold text-white/70">
                  {isFree
                    ? (paymentsEnabled ? t('freePlanIncludedDesc') : t('freePlanIncludedNeutral'))
                    : t('subscription')}
                </p>
              </div>
            </div>
          </div>

          {!isFree && !expired && days > 0 && <DaysRing days={days} total={cycleDays} t={t} />}
        </div>

        {/* Alerts + expiry line */}
        <div className="mt-4 space-y-2">
          {expiringSoon && !expired && (
            <div className="flex items-center gap-2 rounded-xl bg-amber-400/20 px-3 py-2 text-[11px] font-bold text-amber-100">
              <TriangleAlert className="h-4 w-4 shrink-0" />
              {t('subscriptionExpiringSoon')}
            </div>
          )}
          {expired && (
            <div className="flex items-center gap-2 rounded-xl bg-rose-500/25 px-3 py-2 text-[11px] font-bold text-rose-100">
              <TriangleAlert className="h-4 w-4 shrink-0" />
              {/* 0.7.18 — the Play edition shows the neutral status text only:
                  the direct-edition copy ends with "يرجى التجديد" (renewal
                  steering = a payment hint, forbidden in the Play AAB). */}
              {paymentsEnabled ? t('subscriptionExpiredDesc') : t('subscriptionExpiredNeutral')}
            </div>
          )}
          {!expired && sub.subscriptionExpiresAt && (
            <div className="flex items-center gap-2 text-[11px] font-semibold text-white/75">
              <CalendarClock className="h-3.5 w-3.5 shrink-0" />
              <span dir="auto">
                {t('expiresOn' as TranslationKeys, { date: new Date(sub.subscriptionExpiresAt).toLocaleDateString(langLocaleSafe()) })}
              </span>
            </div>
          )}
        </div>

        {/* CTAs — renew/upgrade lead to the plan checkout; both are hidden
            on the play edition where payments are excluded by policy. */}
        <div className="mt-4 flex flex-wrap gap-2">
          {paymentsEnabled && !isFree && (
            <Button
              onClick={onRenew}
              className="h-11 min-w-[120px] rounded-xl bg-white px-4 text-sm font-extrabold text-emerald-700 shadow-sm hover:bg-emerald-50"
            >
              <RefreshCw className="h-4 w-4" />
              {t('renewNow')}
            </Button>
          )}
          {paymentsEnabled && canUpgrade && (
            <Button
              onClick={onUpgrade}
              className="h-11 min-w-[120px] rounded-xl bg-emerald-500/30 px-4 text-sm font-extrabold text-white ring-1 ring-white/30 backdrop-blur hover:bg-emerald-500/45"
            >
              <TrendingUp className="h-4 w-4" />
              {t('upgrade')}
            </Button>
          )}
          {!isFree && (
            <Button
              onClick={onCancel}
              variant="ghost"
              className="h-11 rounded-xl px-4 text-sm font-bold text-white/80 hover:bg-white/10 hover:text-white"
            >
              {t('cancelSubscription')}
            </Button>
          )}
        </div>

        {/* Trust line — names the payment gateway, so it only renders where
            in-app payments actually exist (0.6.171). */}
        {paymentsEnabled && (
          <div className="mt-3 flex items-center gap-1.5 text-[10px] font-semibold text-white/60">
            <ShieldCheck className="h-3.5 w-3.5" />
            <span className="uppercase tracking-wide">{t('chargilySecureNote')}</span>
          </div>
        )}
      </div>
    </motion.section>
  );
}

function langLocaleSafe(): string {
  // Dates render in the device locale — the literal date string itself is
  // dir="auto" so it never bidi-collapses with surrounding Arabic.
  return typeof navigator !== 'undefined' ? navigator.language || 'ar' : 'ar';
}
