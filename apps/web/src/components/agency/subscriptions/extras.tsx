'use client';

/**
 * 0.6.169 — SUBSCRIPTIONS REBUILD · support + addon sections.
 *
 * FaqCard (accordion over GET /api/faqs?category=SUBSCRIPTION),
 * EnterpriseCard (custom-plan request CTA → POST /api/agency/enterprise-request)
 * and HardwareSection (catalog + pending orders from GET /api/agency/hardware*).
 * Compact, share the same card language as the rest of the module.
 */

import { useCallback, useState } from 'react';
import { toast } from 'sonner';
import { motion } from 'framer-motion';
import {
  ChevronDown,
  CircleHelp,
  Cpu,
  Loader2,
  MonitorSmartphone,
  Send,
  ShieldQuestion,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Price } from '@/components/shared/price';
import { apiFetch } from '@/lib/api-fetch';
import type { TranslationKeys } from '@/i18n';
import type { EnterpriseRequest, FaqItem, HardwareOrder, HardwareProduct } from './types';

type T = (key: TranslationKeys, params?: Record<string, string>) => string;

// ─── FAQ ────────────────────────────────────────────────────────────────────

export function FaqCard({ items, t }: { items: FaqItem[]; t: T }) {
  const [openId, setOpenId] = useState<string | null>(null);
  if (items.length === 0) return null;

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, delay: 0.15 }}
      className="rounded-3xl border-0 bg-white p-5 shadow-sm dark:bg-gray-900/80"
      aria-label={t('faq')}
    >
      <div className="mb-3 flex items-center gap-2">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300">
          <CircleHelp className="h-5 w-5" />
        </span>
        <h2 className="text-base font-extrabold text-foreground">{t('faq')}</h2>
      </div>
      <div className="space-y-2">
        {items.map((item) => {
          const open = openId === item.id;
          return (
            <div key={item.id} className="rounded-xl border border-border/60 overflow-hidden">
              <button
                type="button"
                onClick={() => setOpenId(open ? null : item.id)}
                aria-expanded={open}
                className="flex min-h-[44px] w-full items-center justify-between gap-2 px-3.5 py-2.5 text-start transition-colors hover:bg-muted/40"
              >
                <span className="text-xs font-bold text-foreground">{item.question}</span>
                <ChevronDown className={`h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 ${open ? 'rotate-180' : ''}`} />
              </button>
              {open && (
                <motion.div
                  initial={{ height: 0, opacity: 0 }}
                  animate={{ height: 'auto', opacity: 1 }}
                  className="overflow-hidden"
                >
                  <p className="border-t border-border/50 px-3.5 py-2.5 text-[11px] leading-relaxed text-muted-foreground">
                    {item.answer}
                  </p>
                </motion.div>
              )}
            </div>
          );
        })}
      </div>
    </motion.section>
  );
}

// ─── Enterprise request ─────────────────────────────────────────────────────

export interface EnterpriseCardProps {
  requests: EnterpriseRequest[];
  t: T;
  onSubmitted: () => void;
}

export function EnterpriseCard({ requests, t, onSubmitted }: EnterpriseCardProps) {
  const [open, setOpen] = useState(false);
  const [branches, setBranches] = useState('3');
  const [counters, setCounters] = useState('6');
  const [email, setEmail] = useState('');
  const [phone, setPhone] = useState('');
  const [message, setMessage] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const pending = requests.find((r) => r.status === 'PENDING' || r.status === 'REVIEWING');

  const submit = useCallback(async () => {
    if (!email.trim() || !message.trim()) {
      toast.error(t('error'));
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiFetch('/api/agency/enterprise-request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contactEmail: email.trim(),
          contactPhone: phone.trim() || undefined,
          branchesNeeded: parseInt(branches, 10) || 1,
          countersNeeded: parseInt(counters, 10) || 1,
          hardwareNeeded: false,
          message: message.trim(),
          requestedFeatures: [],
        }),
      });
      if (res.ok) {
        toast.success(t('enterpriseRequestSubmitted'));
        setOpen(false);
        setMessage('');
        onSubmitted();
      } else {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        toast.error(body.error || t('error'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setSubmitting(false);
    }
  }, [email, phone, branches, counters, message, t, onSubmitted]);

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, delay: 0.12 }}
      className="overflow-hidden rounded-3xl border-0 bg-gradient-to-br from-purple-600 via-purple-600 to-fuchsia-700 p-5 shadow-lg shadow-purple-600/15"
      aria-label={t('enterprisePlan')}
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl bg-white/15 text-white backdrop-blur">
            <ShieldQuestion className="h-5 w-5" />
          </span>
          <div className="min-w-0">
            <p className="text-sm font-extrabold text-white">{t('enterprisePlan')}</p>
            <p className="text-[11px] font-medium text-white/70">{t('enterprisePlanDesc')}</p>
          </div>
        </div>
        <Button
          onClick={() => setOpen((v) => !v)}
          className="h-10 rounded-xl bg-white/15 px-4 text-xs font-extrabold text-white ring-1 ring-white/30 backdrop-blur hover:bg-white/25"
        >
          {pending ? t('reviewing') : t('requestEnterprise')}
        </Button>
      </div>

      {pending && (
        <p className="mt-2 rounded-lg bg-white/10 px-3 py-1.5 text-[10px] font-bold text-white/80">
          {pending.status === 'REVIEWING' ? t('reviewing') : t('pending')} · {new Date(pending.createdAt).toLocaleDateString()}
        </p>
      )}

      {open && !pending && (
        <motion.div initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: 'auto' }} className="overflow-hidden">
          <div className="mt-3 grid grid-cols-2 gap-2">
            <Input
              value={branches}
              onChange={(e) => setBranches(e.target.value)}
              inputMode="numeric"
              placeholder={t('branchesNeeded')}
              className="h-10 rounded-xl border-white/25 bg-white/10 text-xs font-bold text-white placeholder:text-white/50"
            />
            <Input
              value={counters}
              onChange={(e) => setCounters(e.target.value)}
              inputMode="numeric"
              placeholder={t('countersNeeded')}
              className="h-10 rounded-xl border-white/25 bg-white/10 text-xs font-bold text-white placeholder:text-white/50"
            />
            <Input
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              type="email"
              placeholder={t('contactEmailLabel')}
              className="col-span-2 h-10 rounded-xl border-white/25 bg-white/10 text-xs font-bold text-white placeholder:text-white/50"
            />
            <Input
              value={phone}
              onChange={(e) => setPhone(e.target.value)}
              inputMode="tel"
              dir="ltr"
              placeholder={t('contactPhoneLabel')}
              className="col-span-2 h-10 rounded-xl border-white/25 bg-white/10 text-xs font-bold text-white placeholder:text-white/50"
            />
            <Textarea
              value={message}
              onChange={(e) => setMessage(e.target.value)}
              rows={3}
              placeholder={t('enterpriseMessagePlaceholder')}
              className="col-span-2 rounded-xl border-white/25 bg-white/10 text-xs font-medium text-white placeholder:text-white/50"
            />
            <Button
              onClick={submit}
              disabled={submitting}
              className="col-span-2 h-11 rounded-xl bg-white text-sm font-extrabold text-purple-700 hover:bg-purple-50"
            >
              {submitting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Send className="h-4 w-4" />}
              {t('submitRequest')}
            </Button>
          </div>
        </motion.div>
      )}
    </motion.section>
  );
}

// ─── Hardware ───────────────────────────────────────────────────────────────

const HW_ICONS: Record<string, typeof Cpu> = {
  TV: MonitorSmartphone,
  PC: Cpu,
  KIOSK: MonitorSmartphone,
  PRINTER: Cpu,
};

export interface HardwareSectionProps {
  products: HardwareProduct[];
  orders: HardwareOrder[];
  enabled: boolean;
  t: T;
  /** Pay a pending UPFRONT order through the checkout dialog (same flow).
   *  0.6.171 — undefined on the play edition: the pay CTA is hidden and the
   *  real checkout code is excluded from the bundle by the build alias. */
  onPayOrder?: (orderId: string) => void;
}

export function HardwareSection({ products, orders, enabled, t, onPayOrder }: HardwareSectionProps) {
  if (!enabled) return null;
  const pendingOrders = orders.filter((o) => o.status === 'PENDING');

  return (
    <motion.section
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.25, delay: 0.13 }}
      className="rounded-3xl border-0 bg-white p-5 shadow-sm dark:bg-gray-900/80"
      aria-label={t('hardwareCatalog')}
    >
      <div className="mb-3 flex items-center gap-2">
        <span className="flex h-9 w-9 items-center justify-center rounded-xl bg-emerald-100 text-emerald-700 dark:bg-emerald-900/50 dark:text-emerald-300">
          <Cpu className="h-5 w-5" />
        </span>
        <div className="min-w-0">
          <h2 className="text-base font-extrabold text-foreground">{t('hardwareCatalog')}</h2>
          <p className="text-[10px] text-muted-foreground">{t('hardwareCatalogDesc')}</p>
        </div>
      </div>

      {/* Pending orders */}
      {pendingOrders.length > 0 && (
        <div className="mb-3 space-y-2">
          {pendingOrders.map((order) => (
            <div key={order.id} className="flex items-center justify-between gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2.5 dark:border-amber-900/60 dark:bg-amber-950/30">
              <div className="min-w-0">
                <p className="truncate text-xs font-bold text-foreground">
                  {t('hardwareOrders')} · {order.items.map((i) => `${i.product.name} ×${i.quantity}`).join(', ')}
                </p>
                <p className="text-[10px] font-semibold text-amber-700 dark:text-amber-400">{t('pending')}</p>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Price amount={order.upfrontTotal} lang="ar" amountClassName="text-xs font-extrabold" />
                {onPayOrder && (
                  <Button
                    size="sm"
                    onClick={() => onPayOrder(order.id)}
                    className="h-8 rounded-lg bg-gradient-to-r from-emerald-500 to-teal-600 px-3 text-[11px] font-extrabold text-white"
                  >
                    {t('payNow')}
                  </Button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}

      {/* Catalog */}
      <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {products
          .filter((p) => p.isActive)
          .slice(0, 4)
          .map((product) => {
            const Icon = HW_ICONS[product.category] ?? Cpu;
            return (
              <div key={product.id} className="rounded-2xl border border-border/60 bg-muted/20 p-3 text-center">
                <Icon className="mx-auto mb-1.5 h-5 w-5 text-emerald-600 dark:text-emerald-400" />
                <p className="truncate text-[11px] font-bold text-foreground">{product.name}</p>
                <Price amount={product.basePrice} lang="ar" amountClassName="text-[11px] font-bold" className="mt-0.5 justify-center" />
              </div>
            );
          })}
      </div>
    </motion.section>
  );
}
