'use client';

/**
 * SMS Purchase Dialog — 0.6.169 REDESIGN.
 *
 * Same props and flows as before, rebuilt on the shared checkout method
 * picker (components/shared/checkout/payment-methods.tsx) so the customer
 * surface and the agency subscriptions surface feel identical:
 *  · Instant payment (Chargily EDAHABIA / CIB) when the gateway is enabled →
 *    startChargilyCheckout({type:'sms'}) → hosted page, credits auto-settle.
 *  · Manual payment → onManualPurchase(packId) → POST /api/sms/purchase
 *    (PENDING request, admin approves later).
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { BadgeCheck, Check, Loader2, MessageSquare, ShieldCheck } from 'lucide-react';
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
import type { Language } from '@/i18n';
import type { ProfileTranslate } from './profile-types';
import {
  fetchPaymentSettings,
  startChargilyCheckout,
  type PublicPaymentSettings,
} from '@/lib/chargily-checkout';
import { logTx } from '@/lib/remote-logger';

export type SmsPackId = '20' | '50' | '100' | '200';

export interface SmsPurchaseDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  packId: SmsPackId | null;
  onManualPurchase: (packId: string) => void;
  lang: Language;
  t: ProfileTranslate;
}

// Pack prices in DZD (mirrors SMS_PACKS in the API + profile-sms-wallet).
const SMS_PACK_PRICES: Record<SmsPackId, number> = {
  '20': 200,
  '50': 400,
  '100': 700,
  '200': 1200,
};

// ─── Payment-settings cache (module level, 5-min TTL — unchanged) ───────────
let paymentSettingsCache: { data: PublicPaymentSettings; fetchedAt: number } | null = null;
const PAYMENT_SETTINGS_TTL_MS = 5 * 60 * 1000;

async function getCachedPaymentSettings(): Promise<PublicPaymentSettings | null> {
  if (paymentSettingsCache && Date.now() - paymentSettingsCache.fetchedAt < PAYMENT_SETTINGS_TTL_MS) {
    return paymentSettingsCache.data;
  }
  // Only successful responses are cached — a transient network failure must
  // not hide the instant option for the next 5 minutes.
  const data = await fetchPaymentSettings();
  if (data) {
    paymentSettingsCache = { data, fetchedAt: Date.now() };
  }
  return data;
}

export function SmsPurchaseDialog({
  open,
  onOpenChange,
  packId,
  onManualPurchase,
  lang,
  t,
}: SmsPurchaseDialogProps) {
  const [settings, setSettings] = useState<PublicPaymentSettings | null>(null);
  const [method, setMethod] = useState<SelectedMethod>(null);
  const [submitting, setSubmitting] = useState(false);

  const price = packId ? SMS_PACK_PRICES[packId] : 0;

  // Fetch Chargily availability when the dialog opens (cached 5 min).
  useEffect(() => {
    if (!open) return;
    // 0.6.81 — the user touched the SMS purchase UI: funnel starts HERE.
    logTx('purchase_ui_open', `SMS purchase dialog opened for pack ${packId ?? '?'} (${price} DA)`, {
      txType: 'sms',
      packId: packId ?? undefined,
      ...(packId ? { amount: price } : {}),
    });
    let cancelled = false;
    void getCachedPaymentSettings().then((s) => {
      if (!cancelled) setSettings(s);
    });
    return () => {
      cancelled = true;
    };
  }, [open, packId, price]);

  // Reset the transient state whenever the dialog closes.
  useEffect(() => {
    if (!open) {
      setMethod(null);
      setSubmitting(false);
    }
  }, [open]);

  // ── Gateway path ──
  const handleGateway = useCallback(async () => {
    if (!packId || method?.kind !== 'gateway' || submitting) return;
    setSubmitting(true);
    // 0.6.81 — gateway method chosen inside the purchase UI.
    logTx('purchase_ui_interact', `SMS pack ${packId} — instant payment via ${method.method.toUpperCase()}`, {
      txType: 'sms',
      packId,
      amount: SMS_PACK_PRICES[packId],
      method: method.method.toUpperCase(),
    });
    try {
      toast.info(t('redirectingToPayment'));
      await startChargilyCheckout(
        { type: 'sms', packId, paymentMethod: method.method, locale: lang },
        { returnView: 'customer-profile' },
      );
      // The hosted payment page opened — close the dialog; the settle
      // watcher / result view takes over and the profile refetches on settle.
      onOpenChange(false);
    } catch (err) {
      toast.error(err instanceof Error && err.message ? err.message : t('chargilyUnavailable'));
    } finally {
      setSubmitting(false);
    }
  }, [packId, method, submitting, lang, t, onOpenChange]);

  // ── Manual path ──
  const handleManual = useCallback(() => {
    if (!packId || method?.kind !== 'manual') return;
    // 0.6.81 — manual (receipt-verification) path chosen. The server logs
    // manual_submit when the request lands; this marks the UI decision.
    logTx('purchase_ui_interact', `SMS pack ${packId} — manual payment path selected`, {
      txType: 'sms',
      packId,
      amount: SMS_PACK_PRICES[packId],
      method: 'MANUAL',
    });
    onOpenChange(false);
    onManualPurchase(packId);
  }, [packId, method, onOpenChange, onManualPurchase]);

  const isGateway = method?.kind === 'gateway';
  const isManual = method?.kind === 'manual';

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="rounded-3xl sm:max-w-md">
        <DialogHeader className="gap-1">
          <DialogTitle className="flex items-center gap-2">
            <span className="flex h-8 w-8 items-center justify-center rounded-lg bg-gradient-to-br from-emerald-500 to-teal-600 text-white">
              <MessageSquare className="h-4 w-4" />
            </span>
            {t('smsBuyTitle')}
          </DialogTitle>
          <DialogDescription className="text-xs">{t('choosePaymentMethod')}</DialogDescription>
        </DialogHeader>

        {/* Pack summary strip */}
        <div className="flex items-center justify-between rounded-2xl bg-gradient-to-br from-emerald-50 to-teal-50 p-3.5 dark:from-emerald-950/50 dark:to-teal-950/30">
          <div className="min-w-0">
            <p className="text-sm font-extrabold text-foreground">
              <span dir="ltr">{packId ?? '—'}</span> {t('messages')}
            </p>
            <p className="text-[10px] font-medium text-muted-foreground">
              {t('smsPackIncludes')} · {t('smsInstantNote')}
            </p>
          </div>
          <Price
            amount={price}
            lang={lang}
            amountClassName="text-lg font-black"
            className="shrink-0"
          />
        </div>

        {/* Method picker (shared with the agency subscriptions checkout) */}
        <div className="max-h-[42dvh] overflow-y-auto pe-1 custom-scrollbar">
          {settings === null ? (
            <MethodsLoadingSkeleton />
          ) : (
            <PaymentMethodStep
              settings={settings}
              selected={method}
              onChange={setMethod}
              t={t}
              lang={lang}
              amount={price}
            />
          )}
        </div>

        {/* Action */}
        <Button
          onClick={isGateway ? handleGateway : isManual ? handleManual : undefined}
          disabled={!method || submitting}
          className="h-12 w-full rounded-xl bg-gradient-to-r from-emerald-500 to-teal-600 text-sm font-extrabold text-white shadow-lg shadow-emerald-500/25 hover:from-emerald-600 hover:to-teal-700 disabled:opacity-50"
        >
          {submitting ? (
            <Loader2 className="h-5 w-5 animate-spin" />
          ) : isGateway ? (
            <ShieldCheck className="h-5 w-5" />
          ) : isManual ? (
            <Check className="h-5 w-5" />
          ) : (
            <BadgeCheck className="h-5 w-5" />
          )}
          {isGateway ? t('goToPayment') : isManual ? t('submitRequest') : t('choosePaymentMethod')}
        </Button>

        {settings && !settings.chargilyEnabled && (
          <p className="text-center text-[10px] text-muted-foreground">{t('chargilyUnavailable')}</p>
        )}
      </DialogContent>
    </Dialog>
  );
}
