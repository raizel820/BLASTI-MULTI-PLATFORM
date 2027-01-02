'use client';

/**
 * 0.7.18 — GOOGLE PLAY EDITION · CurrentPlanFeatures.
 *
 * Replaces the purchasable plans grid on the Google Play edition of the
 * subscriptions page. Play policy (and the product requirement) forbids ANY
 * payment mention in the Play AAB — no prices, no plan tiers to buy, no
 * "payments unavailable in this version" notes, no steering to another
 * distribution. What the Play user sees instead is strictly:
 *
 *   • the CURRENT subscription status (CurrentPlanHero, unchanged), and
 *   • the features currently available on that plan — this card.
 *
 * Everything is read-only and derived from the plan the agency ALREADY has
 * (numeric limits + enabled feature flags) — there is no upsell surface
 * anywhere in the component, and nothing renders when there is no plan.
 */

import { motion } from 'framer-motion';
import { Check, Sparkles } from 'lucide-react';
import type { TranslationKeys } from '@/i18n';
import type { PlanFeature, SubscriptionPlan } from './types';

type T = (key: TranslationKeys, params?: Record<string, string>) => string;

interface LimitRow {
  label: string;
  value: number;
}

/** Numeric allowances of the plan (−1 = unlimited, 0 = hidden) — mirrors the
 *  plan-card limits grid so both editions speak the same numbers. */
function limitsFor(plan: SubscriptionPlan, t: T): LimitRow[] {
  const rows: LimitRow[] = [
    { label: t('maxBranches'), value: plan.maxBranches },
    { label: t('maxStaff'), value: plan.maxStaff },
    { label: t('maxServices'), value: plan.maxServices },
    { label: t('maxActiveReservations'), value: plan.maxActiveReservations },
  ];
  if (typeof plan.monthlyTicketsCap === 'number' && plan.monthlyTicketsCap !== 0) {
    rows.push({ label: t('planBenefitMonthlyTickets'), value: plan.monthlyTicketsCap });
  }
  if (typeof plan.maxSmsPerMonth === 'number' && plan.maxSmsPerMonth !== 0) {
    rows.push({ label: t('maxSmsPerMonth'), value: plan.maxSmsPerMonth });
  }
  return rows.filter((r) => r.value !== 0);
}

function LimitValue({ value, t }: { value: number; t: T }) {
  if (value < 0) {
    return <span className="text-[11px] font-bold text-emerald-600 dark:text-emerald-400">{t('unlimited')}</span>;
  }
  return <span className="text-[11px] font-bold tabular-nums text-foreground">{value}</span>;
}

function featureLabel(f: PlanFeature, lang: 'ar' | 'fr' | 'en'): string {
  if (lang === 'ar') return f.featureNameAr || f.featureName;
  if (lang === 'fr') return f.featureNameFr || f.featureName;
  return f.featureName;
}

export interface CurrentPlanFeaturesProps {
  plan: SubscriptionPlan | null;
  lang: 'ar' | 'fr' | 'en';
  t: T;
}

export function CurrentPlanFeatures({ plan, lang, t }: CurrentPlanFeaturesProps) {
  if (!plan) return null;

  const enabled = (plan.features ?? []).filter((f) => f.enabled);
  const limits = limitsFor(plan, t);
  const displayName =
    lang === 'ar'
      ? plan.displayNameAr || plan.displayName
      : lang === 'fr'
        ? plan.displayNameFr || plan.displayName
        : plan.displayName;

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25 }}
      className="rounded-3xl border-0 bg-white p-5 shadow-sm dark:bg-gray-900/80"
      aria-label={t('planFeaturesTitle')}
    >
      <div className="mb-3 flex items-center gap-2">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300">
          <Sparkles className="h-5 w-5" />
        </span>
        <div className="min-w-0">
          <h2 className="text-base font-extrabold text-foreground">{t('planFeaturesTitle')}</h2>
          <p className="text-[10px] text-muted-foreground">
            {t('planFeaturesDesc')} · <span className="font-bold text-foreground">{displayName}</span>
          </p>
        </div>
      </div>

      {/* Numeric allowances */}
      {limits.length > 0 && (
        <div className="mb-3 grid grid-cols-2 gap-1.5">
          {limits.map((row) => (
            <div key={row.label} className="flex items-center justify-between gap-1 rounded-lg bg-muted/30 px-2 py-1.5">
              <span className="truncate text-[10px] text-muted-foreground">{row.label}</span>
              <LimitValue value={row.value} t={t} />
            </div>
          ))}
        </div>
      )}

      {/* Enabled feature checklist */}
      {enabled.length > 0 && (
        <ul className="grid grid-cols-1 gap-1 sm:grid-cols-2">
          {enabled.map((f) => (
            <li key={f.id} className="flex items-start gap-1.5 text-[11px] text-foreground/90">
              <Check className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-500" />
              <span className="line-clamp-1">{featureLabel(f, lang)}</span>
            </li>
          ))}
        </ul>
      )}
    </motion.section>
  );
}
