'use client';

/**
 * 0.6.169 — SUBSCRIPTIONS REBUILD · PlansSection.
 *
 * Global billing-period selector (applies to every card at once — the old
 * UI kept per-card period state, which made comparing plans impossible),
 * upgrade/downgrade filter tabs, and the responsive card grid.
 */

import { useMemo, useState } from 'react';
import { motion } from 'framer-motion';
import { ArrowDownRight, ArrowUpRight, LayoutGrid } from 'lucide-react';
import type { TranslationKeys } from '@/i18n';
import { PlanCard } from './plan-card';
import { getAvailablePeriods, getDiscountForPeriod, type SubscriptionPlan } from './types';

type T = (key: TranslationKeys, params?: Record<string, string>) => string;

type PlanFilter = 'all' | 'up' | 'down';

export interface PlansSectionProps {
  plans: SubscriptionPlan[];
  currentPlanId?: string | null;
  currentPlanPrice?: number;
  lang: 'ar' | 'fr' | 'en';
  t: T;
  period: number;
  onPeriodChange: (p: number) => void;
  /** 0.6.171 — undefined on the play edition: cards render read-only. */
  onSelect?: (plan: SubscriptionPlan) => void;
}

/** Period selector shown when ANY plan offers a multi-month discount. */
export function PeriodSelector({
  plans,
  period,
  onChange,
  lang,
}: {
  plans: SubscriptionPlan[];
  period: number;
  onChange: (p: number) => void;
  lang: 'ar' | 'fr' | 'en';
}) {
  // Union of all periods offered across plans (1 always present).
  const allPeriods = useMemo(() => {
    const set = new Set<number>([1]);
    for (const plan of plans) for (const p of getAvailablePeriods(plan)) set.add(p);
    return [...set].sort((a, b) => a - b);
  }, [plans]);

  if (allPeriods.length <= 1) return null;

  return (
    <div className="flex flex-wrap items-center gap-2" role="group" aria-label="billing period">
      {allPeriods.map((p) => {
        // Show the max discount available for this period across paid plans;
        // prefix with "up to" when plans differ so users aren't misled.
        const paidPlans = plans.filter((pl) => !pl.isEnterprise && pl.price > 0);
        const discounts = (paidPlans.length > 0 ? paidPlans : plans).map((pl) => getDiscountForPeriod(pl, p));
        const maxDisc = discounts.length > 0 ? Math.max(...discounts) : 0;
        const minDisc = discounts.length > 0 ? Math.min(...discounts) : 0;
        const differs = maxDisc > 0 && minDisc !== maxDisc;
        const upToPrefix = lang === 'ar' ? 'حتى ' : lang === 'fr' ? "jusqu'à " : 'up to ';
        const selected = period === p;
        return (
          <button
            key={p}
            type="button"
            onClick={() => onChange(p)}
            aria-pressed={selected}
            className={`relative flex min-h-[44px] flex-col items-center justify-center gap-0.5 rounded-xl border-2 px-4 py-1.5 transition-all duration-200 ${
              selected
                ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-950/50 shadow-sm shadow-emerald-500/10'
                : 'border-border bg-white dark:bg-gray-900/60 hover:border-emerald-300 dark:hover:border-emerald-700'
            }`}
          >
            <span className={`text-xs font-extrabold ${selected ? 'text-emerald-700 dark:text-emerald-300' : 'text-foreground'}`}>
              {p === 1 ? (lang === 'ar' ? 'شهري' : lang === 'fr' ? 'Mensuel' : 'Monthly') : `${p} ${lang === 'ar' ? 'شهر' : 'mois'}`}
            </span>
            {maxDisc > 0 && (
              <span className="rounded-full bg-amber-100 px-1.5 py-px text-[9px] font-bold text-amber-700 dark:bg-amber-900/50 dark:text-amber-300">
                {differs ? `${upToPrefix}−${maxDisc}%` : `−${maxDisc}%`}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

export function PlansSection({
  plans,
  currentPlanId,
  currentPlanPrice,
  lang,
  t,
  period,
  onPeriodChange,
  onSelect,
}: PlansSectionProps) {
  const [filter, setFilter] = useState<PlanFilter>('all');

  const visible = useMemo(() => {
    const withTier = plans.filter((p) => {
      if (p.id === currentPlanId) return false; // current plan is in the hero
      if (typeof currentPlanPrice !== 'number') return true;
      if (filter === 'up') return p.price > currentPlanPrice;
      if (filter === 'down') return p.price < currentPlanPrice;
      return true;
    });
    return withTier.sort((a, b) => a.price - b.price);
  }, [plans, currentPlanId, currentPlanPrice, filter]);

  const filters: { id: PlanFilter; label: string; icon: typeof LayoutGrid }[] = [
    { id: 'all', label: t('planComparison'), icon: LayoutGrid },
    { id: 'up', label: t('availableUpgrades'), icon: ArrowUpRight },
    { id: 'down', label: t('availableDowngrades'), icon: ArrowDownRight },
  ];

  // 0.6.170 — empty-state message per tab. The filter tabs ALWAYS stay
  // rendered (bug: an empty upgrade/downgrade list used to swallow the whole
  // block including the navigation buttons, stranding the user on the tab).
  const emptyMessage = filter === 'up' ? t('noUpgradesForPlan') : filter === 'down' ? t('noDowngradesForPlan') : t('noOtherPlans');

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, delay: 0.05 }}
      className="space-y-3"
      aria-label={t('planComparison')}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base font-extrabold text-foreground">{t('planComparison')}</h2>
        <PeriodSelector plans={plans} period={period} onChange={onPeriodChange} lang={lang} />
      </div>

      {/* Filter tabs — always visible so navigation never disappears */}
      <div className="flex gap-1.5" role="tablist" aria-label={t('planComparison')}>
        {filters.map((f) => {
          const Icon = f.icon;
          const active = filter === f.id;
          const count = f.id === 'all'
            ? visible.length
            : plans.filter((p) => {
                if (p.id === currentPlanId) return false;
                if (typeof currentPlanPrice !== 'number') return false;
                if (f.id === 'up') return p.price > currentPlanPrice;
                return p.price < currentPlanPrice;
              }).length;
          return (
            <button
              key={f.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => setFilter(f.id)}
              className={`inline-flex min-h-[36px] items-center gap-1.5 rounded-full px-3.5 text-[11px] font-bold transition-all ${
                active
                  ? 'bg-emerald-500 text-white shadow-sm shadow-emerald-500/25'
                  : 'bg-muted text-muted-foreground hover:text-foreground'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              {f.label}
              <span
                className={`rounded-full px-1.5 py-px text-[9px] font-extrabold ${
                  active ? 'bg-white/25 text-white' : 'bg-background/70 text-muted-foreground'
                }`}
              >
                {count}
              </span>
            </button>
          );
        })}
      </div>

      {/* Grid — or the inline empty state when the active tab has no plans */}
      {visible.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-muted-foreground/30 bg-muted/30 p-6 text-center text-xs font-medium text-muted-foreground">
          {emptyMessage}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
          {visible.map((plan, i) => (
            <PlanCard
              key={plan.id}
              plan={plan}
              lang={lang}
              t={t}
              index={i}
              period={period}
              isCurrent={plan.id === currentPlanId}
              onSelect={onSelect ? () => onSelect(plan) : undefined}
            />
          ))}
        </div>
      )}
    </motion.section>
  );
}
