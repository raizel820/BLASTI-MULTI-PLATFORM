'use client';

/**
 * 0.6.169 — SUBSCRIPTIONS REBUILD · shared payment-method picker.
 *
 * One source of truth for the "how do you want to pay" UI on EVERY checkout
 * surface (agency subscription activation + customer SMS packs + hardware).
 * Reads the same GET /api/payment-settings contract (5-min module cache kept
 * in chargily-checkout.ts) and renders:
 *   · instant gateway methods (EDAHABIA / CIB via Chargily) when enabled,
 *   · manual transfer methods (CCP / bank / electronic / BaridiMob) with
 *     display-safe account details + copy buttons.
 * RTL-first: logical properties only, amounts always via <Price>.
 */

import { useCallback, useState } from 'react';
import { motion } from 'framer-motion';
import {
  Banknote,
  Building2,
  Check,
  Copy,
  CreditCard,
  Landmark,
  Loader2,
  Smartphone,
  Wallet,
  Zap,
} from 'lucide-react';
import { toast } from 'sonner';
import { Price } from '@/components/shared/price';
import type { Language, TranslationKeys } from '@/i18n';
import type { PublicPaymentSettings } from '@/lib/chargily-checkout';

export type GatewayMethod = 'edahabia' | 'cib';
export type ManualMethod = 'CCP' | 'BANK_TRANSFER' | 'ELECTRONIC' | 'BARIDIMOB';
export type SelectedMethod =
  | { kind: 'gateway'; method: GatewayMethod }
  | { kind: 'manual'; method: ManualMethod }
  | null;

export interface TranslateFn {
  (key: TranslationKeys, params?: Record<string, string>): string;
}

// ─── Instruction builders (display-safe fallbacks kept identical) ────────────

function copyToClipboard(value: string, label: string): void {
  try {
    void navigator.clipboard?.writeText(value);
    toast.success(label);
  } catch {
    /* clipboard unavailable — silent */
  }
}

function DetailRow({ label, value }: { label: string; value?: string | null }) {
  if (!value) return null;
  return (
    <div className="flex items-center justify-between gap-2 rounded-lg bg-background/60 px-3 py-2">
      <span className="text-[11px] font-medium text-muted-foreground">{label}</span>
      <button
        type="button"
        onClick={() => copyToClipboard(value, label)}
        className="group flex min-w-0 items-center gap-1.5"
        aria-label={`${label}: ${value}`}
      >
        <span dir="ltr" className="truncate text-xs font-bold tabular-nums text-foreground">{value}</span>
        <Copy className="h-3.5 w-3.5 shrink-0 text-muted-foreground transition-colors group-hover:text-emerald-600" />
      </button>
    </div>
  );
}

export function ManualMethodDetails({
  method,
  settings,
  t,
}: {
  method: ManualMethod;
  settings: PublicPaymentSettings | null;
  t: TranslateFn;
}) {
  if (method === 'CCP') {
    return (
      <div className="space-y-1.5">
        <DetailRow label={t('ccpAccount')} value={settings?.ccpAccount} />
        <DetailRow label={t('ccpKey')} value={settings?.ccpKey} />
        <DetailRow label={t('ccpHolderName')} value={settings?.ccpHolderName} />
        <DetailRow label={t('ccpAddress')} value={settings?.ccpAddress} />
      </div>
    );
  }
  if (method === 'BANK_TRANSFER') {
    return (
      <div className="space-y-1.5">
        <DetailRow label={t('bankName')} value={settings?.bankName} />
        <DetailRow label={t('bankAccount')} value={settings?.bankAccount} />
        <DetailRow label={t('bankRib')} value={settings?.bankRib} />
        <DetailRow label={t('bankHolderName')} value={settings?.bankHolderName} />
      </div>
    );
  }
  if (method === 'ELECTRONIC') {
    return (
      <div className="space-y-1.5">
        <DetailRow label={t('baridiMobNumber')} value={settings?.ewalletNumber} />
      </div>
    );
  }
  // BARIDIMOB
  return (
    <div className="space-y-1.5">
      <DetailRow label={t('baridiMobNumber')} value={settings?.baridiMobNumber} />
    </div>
  );
}

// ─── Gateway method card (instant payment) ──────────────────────────────────

export function GatewayMethodCard({
  method,
  selected,
  onSelect,
  disabled,
  t,
  label,
  sub,
}: {
  method: GatewayMethod;
  selected: boolean;
  onSelect: () => void;
  disabled?: boolean;
  t: TranslateFn;
  label?: string;
  sub?: string;
}) {
  const isEdahabia = method === 'edahabia';
  const title = label ?? (isEdahabia ? t('payEdahabiaFull') : t('payCibFull'));
  return (
    <motion.button
      type="button"
      whileTap={{ scale: 0.985 }}
      onClick={onSelect}
      disabled={disabled}
      aria-pressed={selected}
      className={`group relative flex min-h-[64px] w-full items-center gap-3 rounded-2xl border-2 p-3.5 text-start transition-all duration-200 disabled:opacity-60 ${
        selected
          ? 'border-emerald-500 bg-gradient-to-br from-emerald-50 to-teal-50 dark:from-emerald-950/60 dark:to-teal-950/40 shadow-md shadow-emerald-500/10'
          : 'border-border bg-white dark:bg-gray-900/60 hover:border-emerald-300 dark:hover:border-emerald-700 hover:shadow-sm'
      }`}
    >
      <span
        className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-xl text-white shadow-sm transition-transform duration-200 group-hover:scale-105 ${
          isEdahabia ? 'bg-gradient-to-br from-emerald-500 to-teal-600' : 'bg-gradient-to-br from-teal-500 to-cyan-600'
        }`}
      >
        {isEdahabia ? <Landmark className="h-5 w-5" /> : <CreditCard className="h-5 w-5" />}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block text-sm font-bold text-foreground">{title}</span>
        <span className="mt-0.5 flex items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
          <Zap className="h-3 w-3 fill-emerald-500/20" />
          {sub ?? t('smsChargilyOptionDesc')}
        </span>
      </span>
      <span
        className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 transition-colors ${
          selected ? 'border-emerald-500 bg-emerald-500 text-white' : 'border-muted-foreground/40'
        }`}
      >
        {selected && <Check className="h-3 w-3" />}
      </span>
    </motion.button>
  );
}

// ─── Manual method card ─────────────────────────────────────────────────────

const MANUAL_META: Record<ManualMethod, { icon: typeof Banknote; key: TranslationKeys; descKey: TranslationKeys }> = {
  CCP: { icon: Wallet, key: 'ccpTransfer', descKey: 'paymentInstructionsDesc' },
  BANK_TRANSFER: { icon: Building2, key: 'bankTransfer', descKey: 'paymentInstructionsDesc' },
  ELECTRONIC: { icon: Smartphone, key: 'electronicPayment', descKey: 'paymentInstructionsDesc' },
  BARIDIMOB: { icon: Banknote, key: 'baridiMobTransfer', descKey: 'baridiMobInstructions' },
};

export function ManualMethodCard({
  method,
  selected,
  onSelect,
  settings,
  t,
}: {
  method: ManualMethod;
  selected: boolean;
  onSelect: () => void;
  settings: PublicPaymentSettings | null;
  t: TranslateFn;
}) {
  const [open, setOpen] = useState(false);
  const meta = MANUAL_META[method];
  const Icon = meta.icon;
  const active = selected;

  return (
    <div
      className={`rounded-2xl border-2 transition-all duration-200 ${
        active ? 'border-emerald-500 shadow-sm shadow-emerald-500/10' : 'border-border hover:border-emerald-300 dark:hover:border-emerald-700'
      }`}
    >
      <button
        type="button"
        onClick={() => { onSelect(); setOpen(true); }}
        aria-expanded={active && open}
        className="flex min-h-[56px] w-full items-center gap-3 p-3.5 text-start"
      >
        <span
          className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl transition-colors ${
            active
              ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300'
              : 'bg-muted text-muted-foreground'
          }`}
        >
          <Icon className="h-5 w-5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-bold text-foreground">{t(meta.key)}</span>
          <span className="block truncate text-[11px] text-muted-foreground">{t(meta.descKey)}</span>
        </span>
        <span
          className={`flex h-5 w-5 shrink-0 items-center justify-center rounded-full border-2 transition-colors ${
            active ? 'border-emerald-500 bg-emerald-500 text-white' : 'border-muted-foreground/40'
          }`}
        >
          {active && <Check className="h-3 w-3" />}
        </span>
      </button>
      {active && open && (
        <motion.div
          initial={{ opacity: 0, height: 0 }}
          animate={{ opacity: 1, height: 'auto' }}
          className="overflow-hidden"
        >
          <div className="space-y-2 border-t border-border/60 p-3">
            <ManualMethodDetails method={method} settings={settings} t={t} />
          </div>
        </motion.div>
      )}
    </div>
  );
}

// ─── Full method step ───────────────────────────────────────────────────────

export interface PaymentMethodStepProps {
  settings: PublicPaymentSettings | null;
  selected: SelectedMethod;
  onChange: (m: SelectedMethod) => void;
  t: TranslateFn;
  lang: Language;
  amount: number;
  currency?: string | null;
  /** Hide manual-transfer methods (hardware orders pay via the gateway). */
  gatewayOnly?: boolean;
}

/** The complete "choose how to pay" body — gateway first, manual below. */
export function PaymentMethodStep({
  settings,
  selected,
  onChange,
  t,
  lang,
  amount,
  currency,
  gatewayOnly = false,
}: PaymentMethodStepProps) {
  const chargilyEnabled = !!settings?.chargilyEnabled;
  const manualMethods: ManualMethod[] = (
    [
      'CCP',
      'BANK_TRANSFER',
      'ELECTRONIC',
      ...(settings?.baridiMobEnabled ? (['BARIDIMOB'] as const) : []),
    ] as ManualMethod[]
  ).filter((m) => {
    if (m === 'CCP') return settings?.ccpEnabled !== false;
    if (m === 'BANK_TRANSFER') return settings?.bankEnabled !== false;
    if (m === 'ELECTRONIC') return settings?.electronicEnabled !== false;
    return true;
  });

  const onGateway = useCallback(
    (method: GatewayMethod) => onChange({ kind: 'gateway', method }),
    [onChange],
  );
  const onManual = useCallback(
    (method: ManualMethod) => onChange({ kind: 'manual', method }),
    [onChange],
  );

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <p className="text-xs font-bold uppercase tracking-wide text-muted-foreground">
          {t('choosePaymentMethod')}
        </p>
        <Price amount={amount} currency={currency} lang={lang} className="text-sm" amountClassName="text-sm font-extrabold" />
      </div>

      {chargilyEnabled ? (
        <div className="space-y-2">
          <GatewayMethodCard
            method="edahabia"
            selected={selected?.kind === 'gateway' && selected.method === 'edahabia'}
            onSelect={() => onGateway('edahabia')}
            t={t}
          />
          <GatewayMethodCard
            method="cib"
            selected={selected?.kind === 'gateway' && selected.method === 'cib'}
            onSelect={() => onGateway('cib')}
            t={t}
          />
          <p className="text-center text-[10px] leading-relaxed text-muted-foreground">
            {t('chargilySecureNote')}
          </p>
        </div>
      ) : (
        <div className="rounded-xl border border-dashed border-muted-foreground/30 bg-muted/30 p-3 text-center text-[11px] text-muted-foreground">
          {t('chargilyUnavailable')}
        </div>
      )}

      {!gatewayOnly && (
        <>
          <div className="relative py-0.5 text-center">
            <div className="absolute inset-x-4 top-1/2 h-px bg-border" />
            <span className="relative rounded-full bg-background px-3 text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">
              {t('payManualSection')}
            </span>
          </div>

          <div className="space-y-2">
            {manualMethods.map((m) => (
              <ManualMethodCard
                key={m}
                method={m}
                selected={selected?.kind === 'manual' && selected.method === m}
                onSelect={() => onManual(m)}
                settings={settings}
                t={t}
              />
            ))}
          </div>

          <p className="text-center text-[10px] text-muted-foreground">{t('paymentInstructionsDesc')}</p>
        </>
      )}
    </div>
  );
}

/** Small loading spinner row used while settings load. */
export function MethodsLoadingSkeleton() {
  return (
    <div className="flex items-center justify-center gap-2 py-10 text-muted-foreground">
      <Loader2 className="h-4 w-4 animate-spin" />
      <span className="text-xs font-medium">…</span>
    </div>
  );
}
