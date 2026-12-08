'use client';

/**
 * SMS Wallet — 0.6.169 REDESIGN.
 *
 * Same props/flow as before (ProfileSmsWalletProps contract unchanged), new
 * presentation: dark emerald brand panel for the balance, cleaner pack grid
 * with per-SMS cost, proper <Price> money tokens (RTL-safe).
 */

import { Star, Zap } from 'lucide-react';
import { motion } from 'framer-motion';
import { Price } from '@/components/shared/price';
import type { ProfileSmsWalletProps } from './profile-types';
import { IN_APP_PAYMENTS_ENABLED } from '@/lib/app-edition';

const smsPacks = [
  { count: 20, price: 200 },
  { count: 50, price: 400 },
  { count: 100, price: 700 },
  { count: 200, price: 1200 },
];

export function ProfileSmsWallet({
  smsCount,
  purchasedSms,
  totalAvailable,
  totalPercent,
  smsPurchasing,
  smsPurchasingPackId,
  onPurchaseSms,
  t,
  lang,
}: ProfileSmsWalletProps) {
  const used = Math.max(0, smsCount + purchasedSms - totalAvailable);
  const ring = Math.max(0, Math.min(100, totalPercent));
  const r = 30;
  const c = 2 * Math.PI * r;

  return (
    <motion.div
      initial={{ opacity: 0, y: 15 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: 0.2 }}
      className="space-y-4"
    >
      {/* ─── Balance panel (brand gradient) ─── */}
      <div className="relative overflow-hidden rounded-3xl bg-gradient-to-br from-emerald-600 via-emerald-600 to-teal-700 p-5 shadow-lg shadow-emerald-600/15">
        <div className="pointer-events-none absolute -end-8 -top-10 h-32 w-32 rounded-full bg-emerald-400/20 blur-2xl" />
        <div className="relative flex items-center justify-between gap-4">
          <div>
            <p className="text-[10px] font-bold uppercase tracking-widest text-white/60">{t('smsWallet')}</p>
            <p className="mt-1 text-3xl font-black text-white tabular-nums">{totalAvailable}</p>
            <p className="text-[11px] font-semibold text-white/70">{t('totalSmsAvailable')}</p>
          </div>
          {/* Progress ring */}
          <div className="relative h-[76px] w-[76px] shrink-0" role="img" aria-label={`${ring}%`}>
            <svg className="h-[76px] w-[76px] -rotate-90" viewBox="0 0 76 76">
              <circle cx="38" cy="38" r={r} className="fill-none stroke-white/20" strokeWidth="6" />
              <circle
                cx="38" cy="38" r={r}
                className="fill-none stroke-white"
                strokeWidth="6"
                strokeLinecap="round"
                strokeDasharray={c}
                strokeDashoffset={c * (1 - ring / 100)}
                style={{ transition: 'stroke-dashoffset 1s ease-out' }}
              />
            </svg>
            <div className="absolute inset-0 flex items-center justify-center">
              <span className="text-sm font-black text-white tabular-nums">{ring}%</span>
            </div>
          </div>
        </div>

        {/* Breakdown */}
        <div className="relative mt-4 grid grid-cols-3 gap-2">
          <div className="rounded-xl bg-white/10 px-2 py-2 text-center backdrop-blur">
            <p className="text-[9px] font-semibold text-white/60">{t('freeSmsCount')}</p>
            <p className="text-sm font-black text-white tabular-nums">{smsCount}</p>
          </div>
          <div className="rounded-xl bg-white/10 px-2 py-2 text-center backdrop-blur">
            <p className="text-[9px] font-semibold text-white/60">{t('smsPurchased')}</p>
            <p className="text-sm font-black text-white tabular-nums">{purchasedSms}</p>
          </div>
          <div className="rounded-xl bg-white/10 px-2 py-2 text-center backdrop-blur">
            <p className="text-[9px] font-semibold text-white/60">{t('noAnalyticsData') || 'Used'}</p>
            <p className="text-sm font-black text-white tabular-nums">{used}</p>
          </div>
        </div>
      </div>

      {/* ─── Packs ─── */}
      <div className="rounded-3xl border-0 bg-white p-5 shadow-sm dark:bg-gray-900/80">
        <p className="mb-3 flex items-center gap-2 text-sm font-extrabold text-foreground">
          <Zap className="h-4 w-4 text-emerald-600" />
          {t('smsPacksTitle')}
        </p>

        {!IN_APP_PAYMENTS_ENABLED ? (
          /* Google Play edition: purchases stripped (Play Payments policy).
             The wallet stays visible; a muted notice replaces the grid. */
          <div className="rounded-xl border border-dashed border-gray-300 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/40 p-4 text-center">
            <p className="text-xs font-medium text-foreground">{t('paymentsUnavailablePlay')}</p>
            <p className="mt-1 text-[10px] leading-snug text-muted-foreground">{t('paymentsUnavailablePlayDesc')}</p>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2.5">
            {smsPacks.map((pack) => {
              const packId = String(pack.count);
              const isPurchasingThisPack = smsPurchasing && smsPurchasingPackId === packId;
              const isBestValue = pack.count === 200;
              return (
                <motion.button
                  key={pack.count}
                  whileHover={{ scale: 1.03, y: -2 }}
                  whileTap={{ scale: 0.97 }}
                  onClick={() => onPurchaseSms(packId)}
                  disabled={smsPurchasing}
                  className={`relative flex min-h-[92px] flex-col items-center justify-center gap-0.5 rounded-2xl border-2 p-3.5 text-center transition-all duration-200 ${
                    isBestValue
                      ? 'border-emerald-500 bg-gradient-to-br from-emerald-50 to-teal-50 shadow-sm shadow-emerald-500/10 dark:from-emerald-950/50 dark:to-teal-950/40'
                      : 'border-border hover:border-emerald-300 dark:hover:border-emerald-700'
                  }`}
                >
                  {isBestValue && (
                    <span className="absolute -top-2.5 left-1/2 -translate-x-1/2 rounded-full bg-gradient-to-r from-amber-500 to-orange-500 px-2.5 py-0.5 text-[9px] font-extrabold text-white shadow-md">
                      <Star className="me-0.5 inline h-2.5 w-2.5 fill-white" />
                      {t('bestValue')}
                    </span>
                  )}
                  <p className="text-lg font-black text-foreground tabular-nums" dir="ltr">{pack.count}</p>
                  <p className="text-[10px] font-medium text-muted-foreground">{t('smsPackIncludes')}</p>
                  <Price
                    amount={pack.price}
                    lang={lang}
                    amountClassName="text-xs font-extrabold"
                    className="mt-0.5"
                  />
                  <p className="text-[9px] font-semibold text-emerald-600 dark:text-emerald-400">
                    {t('perSmsCost')} ≈{' '}
                    <Price amount={Math.round(pack.price / pack.count)} lang={lang} amountClassName="text-[9px] font-bold" className="inline-flex" />
                  </p>
                </motion.button>
              );
            })}
          </div>
        )}
      </div>
    </motion.div>
  );
}
