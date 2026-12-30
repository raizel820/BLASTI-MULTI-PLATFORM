'use client';

/**
 * 0.6.169 — SUBSCRIPTIONS REBUILD · CheckoutDialog.
 *
 * A complete rewrite of the old PaymentDialog: a three-step activation
 * wizard — (1) Plan & period with live proration quote, (2) payment method
 * (shared PaymentMethodStep), (3) confirm — gateway redirect or manual
 * receipt upload. Same wire contracts as before:
 *   · Chargily  → POST /api/payment/create-checkout (via startChargilyCheckout)
 *   · Manual    → POST /api/agency/subscription/pay (FormData + receipt URL)
 *   · Quote     → GET  /api/payment/subscription-quote (silent-fail preview)
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { AnimatePresence, motion } from 'framer-motion';
import { BadgeCheck, Check, ChevronLeft, ChevronRight, FileUp, Loader2, ShieldCheck, Trash2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Price } from '@/components/shared/price';
import {
  PaymentMethodStep,
  MethodsLoadingSkeleton,
  type SelectedMethod,
} from '@/components/shared/checkout/payment-methods';
import { useUpload } from '@/hooks/use-upload';
import { useLanguage } from '@/hooks/use-language';
import { startChargilyCheckout } from '@/lib/chargily-checkout';
import { apiFetch } from '@/lib/api-fetch';
import { logTx } from '@/lib/remote-logger';
import type { TranslationKeys } from '@/i18n';
import {
  getAvailablePeriods,
  getDiscountForPeriod,
  getPeriodLabel,
  getTotalForPeriod,
  getMonthlyEquivalent,
  getPlanAccent,
  type ProrationQuote,
  type SubscriptionPlan,
} from './types';

// ─── Local t() wrapper ──────────────────────────────────────────────────────

type T = (key: TranslationKeys, params?: Record<string, string>) => string;

// ─── Quote fetch (silent-fail preview, same endpoint as before) ─────────────

async function fetchQuote(agencyId: string, planName: string, period: number): Promise<ProrationQuote | null> {
  try {
    const res = await apiFetch(`/api/payment/subscription-quote?agencyId=${encodeURIComponent(agencyId)}&plan=${encodeURIComponent(planName)}&period=${period}`);
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: ProrationQuote } | ProrationQuote | null;
    if (!body || typeof body !== 'object') return null;
    const inner = 'data' in body ? body.data : body;
    return inner && typeof inner === 'object' ? (inner as ProrationQuote) : null;
  } catch {
    return null;
  }
}

// ─── Stepper ────────────────────────────────────────────────────────────────

function Stepper({ step, labels }: { step: number; labels: string[] }) {
  return (
    <div className="flex items-center gap-1.5 px-1 pb-1" role="list" aria-label="checkout steps">
      {labels.map((label, i) => {
        const idx = i + 1;
        const done = step > idx;
        const active = step === idx;
        return (
          <div key={label} className="flex min-w-0 flex-1 items-center gap-1.5" role="listitem">
            <span
              aria-current={active ? 'step' : undefined}
              className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-full text-[11px] font-extrabold transition-colors duration-300 ${
                done
                  ? 'bg-emerald-500 text-white'
                  : active
                    ? 'bg-emerald-500 text-white shadow-sm shadow-emerald-500/30'
                    : 'bg-muted text-muted-foreground'
              }`}
            >
              {done ? <Check className="h-3.5 w-3.5" /> : idx}
            </span>
            <span
              className={`min-w-0 flex-1 truncate text-[11px] font-bold transition-colors duration-300 ${
                active || done ? 'text-foreground' : 'text-muted-foreground'
              }`}
            >
              {label}
            </span>
            {i < labels.length - 1 && <span className={`h-px w-4 shrink-0 ${step > idx ? 'bg-emerald-400' : 'bg-border'}`} />}
          </div>
        );
      })}
    </div>
  );
}

// ─── Period pill ────────────────────────────────────────────────────────────

function PeriodPill({
  period,
  discount,
  selected,
  onSelect,
  lang,
}: {
  period: number;
  discount: number;
  selected: boolean;
  onSelect: () => void;
  lang: 'ar' | 'fr' | 'en';
}) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-pressed={selected}
      className={`relative flex min-h-[56px] min-w-[76px] flex-col items-center justify-center gap-0.5 rounded-xl border-2 px-3 py-2 transition-all duration-200 ${
        selected
          ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-950/50 shadow-sm shadow-emerald-500/10'
          : 'border-border hover:border-emerald-300 dark:hover:border-emerald-700'
      }`}
    >
      <span className={`text-xs font-extrabold ${selected ? 'text-emerald-700 dark:text-emerald-300' : 'text-foreground'}`}>
        {getPeriodLabel(period, lang)}
      </span>
      {discount > 0 && (
        <span className="rounded-full bg-amber-100 px-1.5 py-px text-[9px] font-bold text-amber-700 dark:bg-amber-900/50 dark:text-amber-300">
          −{discount}%
        </span>
      )}
    </button>
  );
}

// ─── Summary row ────────────────────────────────────────────────────────────

function SummaryRow({
  label,
  amount,
  currency,
  tone,
  bold,
}: {
  label: string;
  amount: number | null;
  currency?: string | null;
  tone?: 'muted' | 'credit' | 'total';
  bold?: boolean;
}) {
  return (
    <div className="flex items-center justify-between gap-3 py-1">
      <span className={`text-xs ${tone === 'total' ? 'font-bold text-foreground' : 'text-muted-foreground'}`}>{label}</span>
      {amount != null ? (
        <Price
          amount={amount}
          currency={currency}
          lang="ar"
          amountClassName={`tabular-nums ${tone === 'credit' ? 'text-xs font-bold text-emerald-600 dark:text-emerald-400' : tone === 'total' ? 'text-base font-extrabold text-emerald-700 dark:text-emerald-300' : bold ? 'text-xs font-bold' : 'text-xs font-semibold'}`}
          className="shrink-0"
        />
      ) : (
        <span className="text-xs text-muted-foreground">—</span>
      )}
    </div>
  );
}

// ─── Main dialog ────────────────────────────────────────────────────────────

export interface CheckoutDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  selectedPlan: SubscriptionPlan | null;
  /** Public payment settings fetched by the parent (already cached there). */
  settings: Awaited<ReturnType<typeof import('@/lib/chargily-checkout').fetchPaymentSettings>>;
  onSuccess: () => void;
  agencyId?: string | null;
  /** 0.6.169 — hardware mode: pay an existing PENDING UPFRONT order.
   *  Gateway-only (same as before); step 1 is skipped, the order summary
   *  replaces the plan/period picker. */
  hardwareOrder?: { id: string; label: string; total: number } | null;
}

export function CheckoutDialog({
  open,
  onOpenChange,
  selectedPlan,
  settings,
  onSuccess,
  agencyId,
  hardwareOrder = null,
}: CheckoutDialogProps) {
  const { t, lang } = useLanguage() as unknown as { t: T; lang: 'ar' | 'fr' | 'en' };
  const isHardware = !!hardwareOrder;
  const accent = selectedPlan && !isHardware ? getPlanAccent(selectedPlan.name) : null;

  const [step, setStep] = useState<1 | 2 | 3>(1);
  const [period, setPeriod] = useState(1);
  const [method, setMethod] = useState<SelectedMethod>(null);
  const [quote, setQuote] = useState<ProrationQuote | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const receiptRef = useRef<HTMLInputElement>(null);
  const upload = useUpload({ type: 'receipt' });

  // Reset on open/close.
  useEffect(() => {
    if (open) {
      setStep(isHardware ? 2 : 1);
      setPeriod(1);
      setMethod(null);
      setQuote(null);
      upload.reset();
      logTx('purchase_ui_open', isHardware
        ? `hardware checkout opened for order ${hardwareOrder?.id}`
        : `subscription checkout opened for ${selectedPlan?.name ?? '?'}`, {
        txType: isHardware ? 'hardware' : 'subscription',
        ...(isHardware ? { ref: hardwareOrder?.id } : { plan: selectedPlan?.name }),
      });
    }
  }, [open, selectedPlan?.id, hardwareOrder?.id]);

  // Fetch the proration preview whenever plan+period settle.
  useEffect(() => {
    if (!open || !selectedPlan || !agencyId) return;
    let cancelled = false;
    void fetchQuote(agencyId, selectedPlan.name, period).then((q) => {
      if (!cancelled) setQuote(q);
    });
    return () => { cancelled = true; };
  }, [open, selectedPlan, period, agencyId]);

  const periods = useMemo(
    () => (selectedPlan ? getAvailablePeriods(selectedPlan) : [1]),
    [selectedPlan],
  );

  const total = selectedPlan ? getTotalForPeriod(selectedPlan, period) : 0;
  const discount = selectedPlan ? getDiscountForPeriod(selectedPlan, period) : 0;
  const listTotal = selectedPlan ? selectedPlan.price * period : 0;
  const monthlyEq = selectedPlan ? getMonthlyEquivalent(selectedPlan, period) : 0;
  const credit = typeof quote?.upgradeCredit === 'number' ? Math.max(0, quote.upgradeCredit) : 0;
  const charge = isHardware ? (hardwareOrder?.total ?? 0) : Math.max(0, total - credit);
  // 0.6.170 — a genuinely $0 plan (the FREE tier) never routes through a
  // payment flow: step 1's CTA activates it instantly (POST
  // /api/agency/subscription/activate-free). Fully-covered PAID upgrades
  // (charge 0 via credit) keep the normal wizard — they still create a real
  // transaction for the admin stream.
  const isFreeCheckout = !isHardware && !!selectedPlan && selectedPlan.price === 0;

  // ── Submit: free-plan instant activation ──
  const handleFreeActivate = useCallback(async () => {
    if (!selectedPlan || submitting) return;
    setSubmitting(true);
    logTx('purchase_ui_interact', `free plan activation requested (${selectedPlan.name})`, {
      txType: 'subscription',
      plan: selectedPlan.name,
      period: 1,
      method: 'free',
    });
    try {
      const res = await apiFetch('/api/agency/subscription/activate-free', { method: 'POST' });
      if (res.ok) {
        toast.success(t('freePlanActivated'));
        logTx('checkout_created', `free plan activated (${selectedPlan.name})`, {
          txType: 'subscription',
          plan: selectedPlan.name,
          method: 'free',
          status: 'ACTIVE',
        });
        onSuccess();
        onOpenChange(false);
      } else {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        toast.error(body.error || t('error'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setSubmitting(false);
    }
  }, [selectedPlan, submitting, t, onSuccess, onOpenChange]);

  // ── Submit: gateway path ──
  const handleGateway = useCallback(async () => {
    if (submitting) return;
    if (isHardware) {
      if (method?.kind !== 'gateway' || !hardwareOrder) return;
      setSubmitting(true);
      try {
        toast.info(t('redirectingToPayment'));
        await startChargilyCheckout(
          {
            type: 'hardware',
            paymentMethod: method.method,
            locale: lang,
            orderId: hardwareOrder.id,
          },
          { returnView: 'agency-subscription' },
        );
        onSuccess();
        onOpenChange(false);
      } catch (err) {
        toast.error(err instanceof Error && err.message ? err.message : t('error'));
      } finally {
        setSubmitting(false);
      }
      return;
    }
    if (!selectedPlan || method?.kind !== 'gateway') return;
    setSubmitting(true);
    logTx('purchase_ui_interact', `subscription ${selectedPlan.name} × ${period}m via ${method.method.toUpperCase()}`, {
      txType: 'subscription',
      plan: selectedPlan.name,
      period,
      method: method.method.toUpperCase(),
    });
    try {
      toast.info(t('redirectingToPayment'));
      await startChargilyCheckout(
        {
          type: 'subscription',
          paymentMethod: method.method,
          locale: lang,
          ...(agencyId ? { agencyId } : {}),
          plan: selectedPlan.name,
          period,
        },
        { returnView: 'agency-subscription' },
      );
      onSuccess();
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : t('error'));
    } finally {
      setSubmitting(false);
    }
  }, [selectedPlan, method, submitting, period, lang, agencyId, t, onSuccess, onOpenChange, isHardware, hardwareOrder]);

  // ── Submit: manual receipt path ──
  const handleManualSubmit = useCallback(async () => {
    if (!selectedPlan || method?.kind !== 'manual' || submitting) return;
    if (!upload.url) {
      toast.error(t('uploadReceipt'));
      receiptRef.current?.click();
      return;
    }
    setSubmitting(true);
    logTx('purchase_ui_interact', `subscription ${selectedPlan.name} × ${period}m via ${method.method} (manual receipt)`, {
      txType: 'subscription',
      plan: selectedPlan.name,
      period,
      method: method.method,
    });
    try {
      const fd = new FormData();
      fd.append('plan', selectedPlan.name);
      fd.append('method', method.method);
      fd.append('receiptUrl', upload.url);
      if (agencyId) fd.append('agencyId', agencyId);
      fd.append('period', String(period));
      const res = await apiFetch('/api/agency/subscription/pay', { method: 'POST', body: fd });
      if (res.ok) {
        toast.success(t('receiptUploadedSuccess'));
        logTx('checkout_created', `manual subscription request submitted (${selectedPlan.name} × ${period}m)`, {
          txType: 'subscription',
          plan: selectedPlan.name,
          period,
          method: method.method,
          status: 'PENDING',
        });
        onSuccess();
        onOpenChange(false);
      } else {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        toast.error(body.error || t('error'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setSubmitting(false);
    }
  }, [selectedPlan, method, submitting, upload.url, agencyId, period, t, onSuccess, onOpenChange]);

  // ── Receipt picker ──
  const onPickReceipt = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const file = e.target.files?.[0];
      if (!file) return;
      await upload.upload(file);
    },
    [upload],
  );

  const canNextFromMethod = method != null;
  const isGateway = method?.kind === 'gateway';
  const manualMethod = method?.kind === 'manual' ? method.method : '';
  const periodLabel = getPeriodLabel(period, lang);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="rounded-3xl sm:max-w-lg">
        <DialogHeader className="gap-1">
          <DialogTitle className="flex items-center gap-2">
            <span className={`inline-flex h-8 max-w-[180px] items-center truncate rounded-full bg-gradient-to-r px-3 text-xs font-extrabold text-white ${accent?.badgeBg ?? 'from-emerald-500 to-teal-600'}`}>
              {isHardware ? hardwareOrder?.label : (selectedPlan?.displayName || selectedPlan?.name)}
            </span>
            <span className="text-sm font-bold">{t('paymentDialogTitle')}</span>
          </DialogTitle>
          <DialogDescription className="text-xs">{t('paymentDialogDesc')}</DialogDescription>
        </DialogHeader>

        <Stepper
          step={step}
          labels={isFreeCheckout
            ? [t('stepPlanPeriod' as TranslationKeys)]
            : isHardware
              ? [t('stepPaymentMethod'), t('stepConfirm' as TranslationKeys)]
              : [t('stepPlanPeriod' as TranslationKeys), t('stepPaymentMethod'), t('stepConfirm' as TranslationKeys)]}
        />

        <div className="max-h-[55dvh] overflow-y-auto pe-1 custom-scrollbar">
          <AnimatePresence mode="wait" initial={false}>
            {/* ─── STEP 1 · plan & period (subscription only) ─── */}
            {step === 1 && selectedPlan && (
              <motion.div
                key="step-plan"
                initial={{ opacity: 0, x: 12 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -12 }}
                transition={{ duration: 0.18 }}
                className="space-y-4"
              >
                {/* Period pills */}
                <div className="flex flex-wrap gap-2">
                  {periods.map((p) => (
                    <PeriodPill
                      key={p}
                      period={p}
                      discount={getDiscountForPeriod(selectedPlan, p)}
                      selected={period === p}
                      onSelect={() => setPeriod(p)}
                      lang={lang}
                    />
                  ))}
                </div>

                {/* Price breakdown card */}
                <div className="rounded-2xl border border-emerald-100 bg-gradient-to-br from-emerald-50/80 to-teal-50/60 p-4 dark:border-emerald-900/50 dark:from-emerald-950/40 dark:to-teal-950/30">
                  <div className="mb-2 flex items-baseline justify-between gap-2">
                    <div className="min-w-0">
                      <p className="truncate text-sm font-extrabold text-foreground">
                        {selectedPlan.displayName || selectedPlan.name}
                      </p>
                      <p className="text-[11px] text-muted-foreground">{periodLabel}</p>
                    </div>
                    <Price
                      amount={total}
                      currency={selectedPlan.currency}
                      lang={lang}
                      amountClassName="text-xl font-black"
                      className="shrink-0"
                    />
                  </div>
                  <div className="divide-y divide-border/40 border-t border-border/40 pt-1">
                    {period > 1 && (
                      <SummaryRow label={t('listPrice')} amount={listTotal} currency={selectedPlan.currency} />
                    )}
                    {discount > 0 && (
                      <SummaryRow
                        label={`${t('discountApplied')} (−${discount}%)`}
                        amount={listTotal - total}
                        currency={selectedPlan.currency}
                        tone="credit"
                      />
                    )}
                    {period > 1 && monthlyEq > 0 && (
                      <SummaryRow label={t('perMonth')} amount={monthlyEq} currency={selectedPlan.currency} />
                    )}
                    {credit > 0 && (
                      <SummaryRow label={t('prorationCredit' as TranslationKeys)} amount={-credit} currency={selectedPlan.currency} tone="credit" />
                    )}
                    <SummaryRow
                      label={t('dueToday' as TranslationKeys)}
                      amount={charge}
                      currency={selectedPlan.currency}
                      tone="total"
                    />
                  </div>
                </div>

                {/* Transparent downgrade / minimum-charge notice */}
                {(() => {
                  const overflow = Number(quote?.credit?.creditOverflow ?? quote?.creditOverflow ?? 0);
                  const minApplied = Boolean(quote?.minimumApplied);
                  if (!minApplied && overflow <= 0) return null;
                  const msg = lang === 'ar'
                    ? `${minApplied ? 'الحد الأدنى للدفع الإلكتروني هو 100 دج. ' : ''}${overflow > 0 ? `يوجد رصيد متبقٍ قدره ${overflow.toLocaleString()} دج غير مستخدَم في هذه الخطة.` : ''}`
                    : lang === 'fr'
                      ? `${minApplied ? 'Le montant minimal en ligne est de 100 DZD. ' : ''}${overflow > 0 ? `Crédit excédentaire non consommé : ${overflow.toLocaleString()} DZD.` : ''}`
                      : `${minApplied ? 'Minimum online checkout is 100 DZD. ' : ''}${overflow > 0 ? `Unused remaining credit on downgrade: ${overflow.toLocaleString()} DZD.` : ''}`;
                  return (
                    <div className="flex items-start gap-2 rounded-xl border border-amber-200 bg-amber-50 p-3 text-[11px] font-medium leading-relaxed text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-200 tabular-nums">
                      <span>⚠️ {msg}</span>
                    </div>
                  );
                })()}

                {/* 0.6.170 — FREE plan: instant activation, no payment steps */}
                {isFreeCheckout && (
                  <div className="flex items-start gap-2.5 rounded-xl bg-emerald-50 p-3 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300">
                    <BadgeCheck className="mt-0.5 h-4 w-4 shrink-0" />
                    <p className="text-[11px] font-medium leading-relaxed">{t('freePlanInstantNote')}</p>
                  </div>
                )}

                <Button
                  onClick={isFreeCheckout ? handleFreeActivate : () => setStep(2)}
                  disabled={submitting}
                  className="h-11 w-full rounded-xl bg-gradient-to-r from-emerald-500 to-teal-600 text-sm font-bold text-white shadow-md shadow-emerald-500/20 hover:from-emerald-600 hover:to-teal-700 disabled:opacity-50"
                >
                  {submitting && isFreeCheckout ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
                  {isFreeCheckout ? t('activateFreePlan') : t('continueToPayment' as TranslationKeys)}
                  {!isFreeCheckout && (lang === 'ar' ? <ChevronLeft className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />)}
                </Button>
              </motion.div>
            )}

            {/* ─── STEP 2 · payment method ─── */}
            {step === 2 && (
              <motion.div
                key="step-method"
                initial={{ opacity: 0, x: 12 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -12 }}
                transition={{ duration: 0.18 }}
                className="space-y-3"
              >
                {settings === null ? (
                  <MethodsLoadingSkeleton />
                ) : (
                  <PaymentMethodStep
                    settings={settings}
                    selected={method}
                    onChange={setMethod}
                    t={t}
                    lang={lang}
                    amount={charge}
                    currency={selectedPlan?.currency}
                    gatewayOnly={isHardware}
                  />
                )}
                <div className="flex gap-2 pt-1">
                  {!isHardware && (
                    <Button
                      variant="outline"
                      onClick={() => setStep(1)}
                      className="h-11 rounded-xl text-sm font-bold"
                      aria-label={t('back')}
                    >
                      {lang === 'ar' ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
                      {t('back')}
                    </Button>
                  )}
                  <Button
                    onClick={() => setStep(3)}
                    disabled={!canNextFromMethod}
                    className="h-11 flex-1 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-600 text-sm font-bold text-white shadow-md shadow-emerald-500/20 hover:from-emerald-600 hover:to-teal-700 disabled:opacity-50"
                  >
                    {t('confirm')}
                  </Button>
                </div>
              </motion.div>
            )}

            {/* ─── STEP 3 · confirm ─── */}
            {step === 3 && method && (isHardware || selectedPlan) && (
              <motion.div
                key="step-confirm"
                initial={{ opacity: 0, x: 12 }}
                animate={{ opacity: 1, x: 0 }}
                exit={{ opacity: 0, x: -12 }}
                transition={{ duration: 0.18 }}
                className="space-y-3"
              >
                {/* Order summary */}
                <div className="rounded-2xl border border-border bg-muted/30 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <p className="text-xs font-bold uppercase tracking-wide text-muted-foreground">{t('paymentSummary')}</p>
                    <BadgeCheck className="h-4 w-4 text-emerald-500" />
                  </div>
                  <div className="mt-2 space-y-1.5 text-xs">
                    <div className="flex justify-between gap-2">
                      <span className="text-muted-foreground">{isHardware ? t('hardwareOrders') : t('selectPlan')}</span>
                      <span className="min-w-0 truncate font-bold text-foreground">
                        {isHardware ? hardwareOrder?.label : (selectedPlan?.displayName || selectedPlan?.name)}
                      </span>
                    </div>
                    {!isHardware && (
                      <div className="flex justify-between gap-2">
                        <span className="text-muted-foreground">{t('billingPeriod')}</span>
                        <span className="font-bold text-foreground">{periodLabel}</span>
                      </div>
                    )}
                    <div className="flex justify-between gap-2">
                      <span className="text-muted-foreground">{t('choosePaymentMethod')}</span>
                      <span className="font-bold text-foreground">
                        {isGateway ? method.method.toUpperCase() : manualMethod}
                      </span>
                    </div>
                    <div className="flex items-center justify-between border-t border-border/50 pt-1.5">
                      <span className="font-bold text-foreground">{t('totalAmount')}</span>
                      <Price amount={charge} currency={selectedPlan?.currency} lang={lang} amountClassName="text-base font-black" className="shrink-0" />
                    </div>
                  </div>
                </div>

                {/* Gateway confirm */}
                {isGateway ? (
                  <>
                    <div className="flex items-start gap-2.5 rounded-xl bg-emerald-50 p-3 text-emerald-800 dark:bg-emerald-950/50 dark:text-emerald-300">
                      <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0" />
                      <p className="text-[11px] font-medium leading-relaxed">{t('chargilySecureNote')}</p>
                    </div>
                    <Button
                      onClick={handleGateway}
                      disabled={submitting}
                      className="h-12 w-full rounded-xl bg-gradient-to-r from-emerald-500 to-teal-600 text-sm font-extrabold text-white shadow-lg shadow-emerald-500/25 hover:from-emerald-600 hover:to-teal-700"
                    >
                      {submitting ? <Loader2 className="h-5 w-5 animate-spin" /> : <BadgeCheck className="h-5 w-5" />}
                      {t('goToPayment')}
                    </Button>
                  </>
                ) : (
                  <>
                    {/* Manual receipt upload */}
                    <input
                      ref={receiptRef}
                      type="file"
                      accept="image/jpeg,image/png,image/gif,image/webp,image/svg+xml,application/pdf"
                      className="hidden"
                      onChange={onPickReceipt}
                    />
                    {upload.url ? (
                      <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-300 bg-emerald-50 p-3 dark:border-emerald-800 dark:bg-emerald-950/40">
                        <div className="flex min-w-0 items-center gap-2">
                          <BadgeCheck className="h-4 w-4 shrink-0 text-emerald-600" />
                          <span className="min-w-0 truncate text-xs font-bold text-emerald-800 dark:text-emerald-300">
                            {upload.filename || t('receiptAttached' as TranslationKeys)}
                          </span>
                        </div>
                        <button
                          type="button"
                          onClick={() => upload.reset()}
                          className="rounded-lg p-1.5 text-muted-foreground hover:bg-background hover:text-rose-600"
                          aria-label={t('cancel')}
                        >
                          <Trash2 className="h-4 w-4" />
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        onClick={() => receiptRef.current?.click()}
                        disabled={upload.uploading}
                        className="flex min-h-[88px] w-full flex-col items-center justify-center gap-1.5 rounded-xl border-2 border-dashed border-emerald-300 bg-emerald-50/40 transition-colors hover:border-emerald-500 hover:bg-emerald-50 dark:border-emerald-800 dark:bg-emerald-950/20 dark:hover:border-emerald-600"
                      >
                        {upload.uploading ? (
                          <Loader2 className="h-5 w-5 animate-spin text-emerald-600" />
                        ) : (
                          <FileUp className="h-5 w-5 text-emerald-600" />
                        )}
                        <span className="text-xs font-bold text-emerald-800 dark:text-emerald-300">{t('uploadReceipt')}</span>
                        <span className="text-[10px] text-muted-foreground">{t('receiptNote')}</span>
                      </button>
                    )}
                    {upload.error && <p className="text-[11px] font-medium text-rose-600">{upload.error}</p>}

                    <Button
                      onClick={handleManualSubmit}
                      disabled={submitting || upload.uploading || !upload.url}
                      className="h-12 w-full rounded-xl bg-gradient-to-r from-emerald-500 to-teal-600 text-sm font-extrabold text-white shadow-lg shadow-emerald-500/25 hover:from-emerald-600 hover:to-teal-700 disabled:opacity-50"
                    >
                      {submitting ? <Loader2 className="h-5 w-5 animate-spin" /> : <Check className="h-5 w-5" />}
                      {t('submitPayment')}
                    </Button>
                  </>
                )}

                <button
                  type="button"
                  onClick={() => setStep(2)}
                  className="mx-auto flex items-center gap-1 text-[11px] font-bold text-muted-foreground hover:text-emerald-600"
                >
                  {lang === 'ar' ? <ChevronRight className="h-3 w-3" /> : <ChevronLeft className="h-3 w-3" />}
                  {t('stepPaymentMethod')}
                </button>
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </DialogContent>
    </Dialog>
  );
}
