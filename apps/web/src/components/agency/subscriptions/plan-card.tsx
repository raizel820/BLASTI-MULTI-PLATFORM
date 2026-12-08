'use client';

/**
 * 0.6.169 — SUBSCRIPTIONS REBUILD · PlanCard.
 *
 * Redesigned plan card: gradient identity chip per tier, tabular money via
 * <Price>, compact limits grid (−1 = unlimited, 0 = hidden), feature checks.
 * Numeric-limit convention unchanged (mirrors plan-benefits.ts).
 */

import { motion } from 'framer-motion';
import { Check, Minus, Sparkles, Star, X } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Price } from '@/components/shared/price';
import type { TranslationKeys } from '@/i18n';
import {
  getBillingCycleLabel,
  getPlanAccent,
  getMonthlyEquivalent,
  type SubscriptionPlan,
} from './types';

type T = (key: TranslationKeys, params?: Record<string, string>) => string;

interface LimitRow {
  label: string;
  value: number;
}

function limitsFor(plan: SubscriptionPlan, t: T): LimitRow[] {
  const rows: LimitRow[] = [
    { label: t('maxBranches'), value: plan.maxBranches },
    { label: t('maxStaff'), value: plan.maxStaff },
    { label: t('maxServices'), value: plan.maxServices },
    { label: t('maxActiveReservations'), value: plan.maxActiveReservations },
  ];
  if (typeof plan.monthlyTicketsCap === 'number' && plan.monthlyTicketsCap > 0) {
    rows.push({ label: t('planBenefitMonthlyTickets'), value: plan.monthlyTicketsCap });
  }
  if (typeof plan.maxSmsPerMonth === 'number' && plan.maxSmsPerMonth > 0) {
    rows.push({ label: t('maxSmsPerMonth'), value: plan.maxSmsPerMonth });
  }
  // 0 = blocked → still show (a real constraint); null/undefined → skip.
  return rows.filter((r) => r.value !== 0);
}

function LimitValue({ value, t }: { value: number; t: T }) {
  if (value < 0) {
    return <span className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400">{t('unlimited')}</span>;
  }
  return <span className="text-[11px] font-bold tabular-nums text-foreground">{value}</span>;
}

export interface PlanCardProps {
  plan: SubscriptionPlan;
  lang: 'ar' | 'fr' | 'en';
  t: T;
  isCurrent: boolean;
  period: number;
  /** 0.6.171 — undefined on the play edition: CTA replaced by a read-only note. */
  onSelect?: () => void;
  index?: number;
}

export function PlanCard({ plan, lang, t, isCurrent, period, onSelect, index = 0 }: PlanCardProps) {
  const accent = getPlanAccent(plan.name);
  const monthlyEq = getMonthlyEquivalent(plan, period);
  const isPopular = plan.name.toUpperCase() === 'PRO';
  const isEnterprise = plan.isEnterprise || plan.name.toUpperCase() === 'ENTERPRISE';
  const topFeatures = plan.features.filter((f) => f.enabled).slice(0, 4);
  const limits = limitsFor(plan, t);

  return (
    <motion.div
      initial={{ opacity: 0, y: 16 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: Math.min(index * 0.05, 0.3), duration: 0.25 }}
      whileHover={{ y: -3 }}
      className={`relative flex flex-col rounded-3xl border-2 bg-white p-5 shadow-sm transition-shadow hover:shadow-lg dark:bg-gray-900/80 ${accent.ringActive} ${
        isCurrent ? 'ring-2 ring-emerald-500/30' : ''
      }`}
    >
      {/* Popular ribbon */}
      {isPopular && !isCurrent && (
        <span className="absolute -top-2.5 start-4 rounded-full bg-gradient-to-r from-purple-500 to-fuchsia-600 px-2.5 py-0.5 text-[10px] font-extrabold text-white shadow-md">
          ★ {t('popular')}
        </span>
      )}
      {isCurrent && (
        <span className="absolute -top-2.5 start-4 rounded-full bg-gradient-to-r from-emerald-500 to-teal-600 px-2.5 py-0.5 text-[10px] font-extrabold text-white shadow-md">
          ✓ {t('active')}
        </span>
      )}

      {/* Header */}
      <div className="mb-3 flex items-center gap-2.5">
        <span className={`flex h-10 w-10 items-center justify-center rounded-2xl bg-gradient-to-br text-white shadow-sm ${accent.badgeBg}`}>
          {isEnterprise || isPopular ? <Star className="h-5 w-5" /> : <Sparkles className="h-5 w-5" />}
        </span>
        <div className="min-w-0">
          <p className="truncate text-sm font-extrabold text-foreground">
            {lang === 'ar' ? (plan.displayNameAr || plan.displayName) : lang === 'fr' ? (plan.displayNameFr || plan.displayName) : plan.displayName}
          </p>
          <span className={`inline-flex rounded-full px-2 py-px text-[9px] font-bold uppercase tracking-wide ${accent.chipBg}`}>
            {plan.name}
          </span>
        </div>
      </div>

      {/* Price */}
      <div className="mb-3 rounded-2xl bg-muted/40 p-3">
        <div className="flex items-baseline justify-between gap-2">
          <Price
            amount={monthlyEq}
            currency={plan.currency}
            lang={lang}
            amountClassName="text-xl font-black"
            suffix={getBillingCycleLabel(plan.billingCycle, lang)}
          />
        </div>
        {period > 1 && (
          <p className="mt-1 text-[10px] font-semibold text-muted-foreground">
            {t('perMonth')} · {t('months')} {period}
          </p>
        )}
      </div>

      {/* Description */}
      {plan.description && (
        <p className="mb-3 line-clamp-2 text-[11px] leading-relaxed text-muted-foreground">
          {lang === 'ar' ? (plan.descriptionAr || plan.description) : lang === 'fr' ? (plan.descriptionFr || plan.description) : plan.description}
        </p>
      )}

      {/* Limits grid */}
      <div className="mb-3 grid grid-cols-2 gap-1.5">
        {limits.map((row) => (
          <div key={row.label} className="flex items-center justify-between gap-1 rounded-lg bg-muted/30 px-2 py-1.5">
            <span className="truncate text-[10px] text-muted-foreground">{row.label}</span>
            <LimitValue value={row.value} t={t} />
          </div>
        ))}
      </div>

      {/* Feature checks */}
      <ul className="mb-4 flex-1 space-y-1">
        {topFeatures.map((f) => (
          <li key={f.id} className="flex items-start gap-1.5 text-[11px] text-foreground/90">
            <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
            <span className="line-clamp-1">
              {lang === 'ar' ? (f.featureNameAr || f.featureName) : lang === 'fr' ? (f.featureNameFr || f.featureName) : f.featureName}
            </span>
          </li>
        ))}
        {/* Disabled features summary */}
        {plan.features.filter((f) => !f.enabled).length > 0 && (
          <li className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
            <X className="h-3 w-3 shrink-0" />
            {t('planBenefitNotIncluded')} · {plan.features.filter((f) => !f.enabled).length}
            <Minus className="h-2.5 w-2.5 opacity-0" />
          </li>
        )}
      </ul>

      {/* CTA — 0.6.171: the play edition (Google Play) has no payment flows,
          so instead of a dead "select plan" button the card shows a
          policy-safe hint pointing to the other distributions. */}
      {!onSelect && !isCurrent ? (
        <div className="rounded-xl border border-dashed border-muted-foreground/30 bg-muted/30 px-3 py-2.5 text-center text-[10px] font-semibold leading-relaxed text-muted-foreground">
          {t('playPaymentsNote')}
        </div>
      ) : (
        <Button
          onClick={onSelect}
          disabled={isCurrent}
          className={`h-11 w-full rounded-xl text-sm font-extrabold shadow-md transition-all ${
            isCurrent
              ? 'cursor-default bg-muted text-muted-foreground shadow-none'
              : 'bg-gradient-to-r from-emerald-500 to-teal-600 text-white shadow-emerald-500/20 hover:from-emerald-600 hover:to-teal-700'
          }`}
        >
          {isCurrent ? t('active') : t('selectPlan')}
        </Button>
      )}
    </motion.div>
  );
}
