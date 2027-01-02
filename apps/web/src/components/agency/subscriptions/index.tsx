'use client';

/**
 * 0.6.169 — SUBSCRIPTIONS REBUILD · orchestrator.
 *
 * Replaces the former 5,218-line agency-subscription.tsx monolith with a
 * modular surface: CurrentPlanHero → PlansSection → TransactionsCard →
 * InvoicesPanel → HardwareSection → EnterpriseCard → FaqCard, all wired to
 * the redesigned three-step CheckoutDialog.
 *
 * Data flow / endpoints are BYTE-IDENTICAL to the old surface:
 *   GET  /api/agency/subscription          (subscription + plans + usage)
 *   GET  /api/transactions?limit=20        (payment history, fallback to
 *                                           recentTransactions on failure)
 *   GET  /api/faqs?category=SUBSCRIPTION
 *   GET  /api/agency/hardware (+ /orders, /enterprise-request)
 *   POST /api/agency/subscription/cancel   (cancel workflow)
 *   POST /api/payment/create-checkout      (via startChargilyCheckout)
 *   POST /api/agency/subscription/pay      (manual receipt)
 *   `blasti:payment-settled` window event  (silent double refetch, 4s apart)
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { motion } from 'framer-motion';
import { Info, Loader2, TriangleAlert } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { InvoicesPanel } from '@/components/shared/billing/invoices-panel';
// 0.6.171 — ABSOLUTE specifier (never relative './checkout-dialog'): the
// play-edition build alias redirects `@/…` imports of payment modules to
// no-op stubs, so this wizard's code is excluded from the Google Play AAB.
import { CheckoutDialog } from '@/components/agency/subscriptions/checkout-dialog';
import { CurrentPlanHero } from './current-plan-hero';
import { CurrentPlanFeatures } from './current-plan-features';
import { PlansSection } from './plans-section';
import { TransactionsCard } from './transactions-card';
import { EnterpriseCard, FaqCard, HardwareSection } from './extras';
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { apiFetch } from '@/lib/api-fetch';
import { fetchPaymentSettings, type PublicPaymentSettings } from '@/lib/chargily-checkout';
import { IN_APP_PAYMENTS_ENABLED } from '@/lib/app-edition';
import { logTx } from '@/lib/remote-logger';
import type { TranslationKeys } from '@/i18n';
import type {
  EnterpriseRequest,
  FaqItem,
  HardwareOrder,
  HardwareProduct,
  HardwareSettings,
  SubscriptionData,
  SubscriptionPlan,
  Transaction,
} from './types';

type T = (key: TranslationKeys, params?: Record<string, string>) => string;

const DORMANT_BANNER_KEY = 'blasti-sub-dormant-banner-dismissed';

export function AgencySubscription() {
  const user = useAppStore((s) => s.user);
  const { t, lang } = useLanguage() as unknown as { t: T; lang: 'ar' | 'fr' | 'en' };

  const [data, setData] = useState<SubscriptionData | null>(null);
  const [loading, setLoading] = useState(true);
  // Staff without subscription authority get 403 → graceful no-access card.
  const [noAccess, setNoAccess] = useState(false);

  const [paymentHistory, setPaymentHistory] = useState<Transaction[] | null>(null);
  const [faqs, setFaqs] = useState<FaqItem[]>([]);
  const [hardwareProducts, setHardwareProducts] = useState<HardwareProduct[]>([]);
  const [hardwareOrders, setHardwareOrders] = useState<HardwareOrder[]>([]);
  const [hardwareSettings, setHardwareSettings] = useState<HardwareSettings>({ hardwareEnabled: false, upfrontDiscount: 0 });
  const [enterpriseRequests, setEnterpriseRequests] = useState<EnterpriseRequest[]>([]);
  const [settings, setSettings] = useState<PublicPaymentSettings | null>(null);

  // Checkout dialog state (plans + hardware pay share one dialog).
  const [checkoutOpen, setCheckoutOpen] = useState(false);
  const [selectedPlan, setSelectedPlan] = useState<SubscriptionPlan | null>(null);
  const [payOrder, setPayOrder] = useState<{ id: string; label: string; total: number } | null>(null);

  // Global billing period — applies to the plans grid AND the checkout.
  const [period, setPeriod] = useState(1);

  // Cancel-subscription confirm.
  const [cancelDialogOpen, setCancelDialogOpen] = useState(false);
  const [cancelLoading, setCancelLoading] = useState(false);

  // Dormant banner (session-scoped dismissal, unchanged).
  const [dormantBannerDismissed, setDormantBannerDismissed] = useState<boolean>(() => {
    try {
      return sessionStorage.getItem(DORMANT_BANNER_KEY) === '1';
    } catch {
      return false;
    }
  });

  const plansRef = useRef<HTMLDivElement>(null);
  const scrollToPlans = useCallback(() => {
    plansRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  // ─── Data fetching ────────────────────────────────────────────────────────

  const fetchSubscription = useCallback(async (silent = false, bypassCache = false) => {
    if (!silent) setLoading(true);
    try {
      const params = user?.agencyId ? `?agencyId=${user.agencyId}` : '';
      const res = await apiFetch(`/api/agency/subscription${params}`, bypassCache ? { cacheTtl: 0 } : undefined);
      if (res.ok) {
        const body = (await res.json()) as SubscriptionData | { data?: SubscriptionData };
        const inner = body && typeof body === 'object' && 'data' in body ? body.data : (body as SubscriptionData);
        setData(inner ?? null);
        setNoAccess(false);
      } else if (res.status === 403) {
        setNoAccess(true);
      }
    } catch {
      /* offline-first: keep whatever we have */
    } finally {
      if (!silent) setLoading(false);
    }
  }, [user?.agencyId]);

  const fetchPaymentHistory = useCallback(async (silent = false, bypassCache = false) => {
    try {
      const res = await apiFetch('/api/transactions?limit=20', bypassCache ? { cacheTtl: 0 } : undefined);
      if (res.ok) {
        const body = (await res.json()) as { transactions?: Transaction[] };
        setPaymentHistory(body.transactions ?? []);
        return;
      }
      throw new Error('fallback');
    } catch {
      if (!silent) setPaymentHistory(null); // fall back to recentTransactions
    }
  }, []);

  const fetchFaqs = useCallback(async () => {
    try {
      const res = await apiFetch('/api/faqs?category=SUBSCRIPTION');
      if (res.ok) {
        const body = (await res.json()) as { data?: FaqItem[] } | FaqItem[];
        setFaqs(Array.isArray(body) ? body : (body.data ?? []));
      }
    } catch { /* ignore */ }
  }, []);

  const fetchHardware = useCallback(async () => {
    try {
      const res = await apiFetch('/api/agency/hardware');
      if (res.ok) {
        const body = (await res.json()) as {
          products?: HardwareProduct[];
          settings?: HardwareSettings;
        };
        setHardwareProducts(body.products ?? []);
        if (body.settings) setHardwareSettings(body.settings);
      }
    } catch { /* ignore */ }
  }, []);

  const fetchHardwareOrders = useCallback(async () => {
    try {
      const res = await apiFetch('/api/agency/hardware/orders');
      if (res.ok) {
        const body = (await res.json()) as { orders?: HardwareOrder[] };
        setHardwareOrders(body.orders ?? []);
      }
    } catch { /* ignore */ }
  }, []);

  const fetchEnterpriseRequests = useCallback(async () => {
    try {
      const res = await apiFetch('/api/agency/enterprise-request');
      if (res.ok) {
        const body = (await res.json()) as { requests?: EnterpriseRequest[] } | EnterpriseRequest[];
        setEnterpriseRequests(Array.isArray(body) ? body : (body.requests ?? []));
      }
    } catch { /* ignore */ }
  }, []);

  useEffect(() => {
    logTx('page_enter', 'Subscriptions page opened (0.6.169 rebuild)', {
      txType: 'subscription',
      ...(user?.agencyId ? { agencyId: user.agencyId } : {}),
      ...(user ? { role: user.role } : {}),
    });
    void fetchSubscription();
    // 0.7.18 — STRICT play edition: the subscriptions page shows ONLY the
    // current subscription status + the features it already includes.
    // Transactions, invoices, FAQ, hardware and the enterprise request are
    // payment-adjacent surfaces — they must not exist (or even fetch) in the
    // Google Play AAB, and their endpoints are not called there either.
    if (IN_APP_PAYMENTS_ENABLED) {
      void fetchPaymentHistory();
      void fetchFaqs();
      void fetchHardware();
      void fetchHardwareOrders();
      void fetchEnterpriseRequests();
      // 0.6.171 — play edition: no payment settings fetch (manual methods
      // exist only for the payment flows that Play excludes).
      void fetchPaymentSettings().then(setSettings);
    }
  }, []);

  // Live settlement refresh — immediate + 4s double pass (unchanged contract)
  // plus visibility/focus cache-bypass refresh so returning from Chargily never
  // displays stale FREE state until manual reload.
  useEffect(() => {
    if (process.env.NEXT_PUBLIC_BLASTI_EDITION === 'play' || !IN_APP_PAYMENTS_ENABLED) return;
    const refresh = () => {
      void fetchSubscription(true, true);
      void fetchPaymentHistory(true, true);
      void fetchHardwareOrders();
    };
    const onSettled = () => {
      refresh();
      setTimeout(refresh, 4000);
    };
    const onVisible = () => {
      if (typeof document === 'undefined' || !document.hidden) refresh();
    };
    window.addEventListener('blasti:payment-settled', onSettled);
    window.addEventListener('focus', onVisible);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('blasti:payment-settled', onSettled);
      window.removeEventListener('focus', onVisible);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [fetchSubscription, fetchPaymentHistory, fetchHardwareOrders]);

  // ─── Derived ──────────────────────────────────────────────────────────────

  const isFree = (data?.currentPlan || '').toUpperCase() === 'FREE' || !data?.currentPlan;
  const cycleDays = useMemo(() => {
    const plan = data?.availablePlans?.find((p) => p.name === data?.currentPlan);
    if (plan?.billingCycle === 'YEARLY') return 365;
    if (plan?.billingCycle === 'ONE_TIME') return 3650;
    return 30;
  }, [data]);

  const transactions: Transaction[] = paymentHistory ?? data?.recentTransactions ?? [];

  // 0.7.18 — the plan object the agency currently holds. On the Google Play
  // edition its features are rendered instead of the purchasable plans grid.
  const currentPlan = data?.availablePlans?.find((p) => p.name === data?.currentPlan) ?? null;
  const hasUpgrades = useMemo(() => {
    if (!data?.availablePlans?.length) return isFree;
    const curPrice = currentPlan?.price ?? 0;
    return data.availablePlans.some((p) => !p.isEnterprise && p.id !== currentPlan?.id && p.price > curPrice);
  }, [data?.availablePlans, currentPlan, isFree]);

  // ─── Actions ──────────────────────────────────────────────────────────────

  const openPlanCheckout = useCallback((plan: SubscriptionPlan) => {
    setPayOrder(null);
    setSelectedPlan(plan);
    setCheckoutOpen(true);
  }, []);

  const openHardwarePay = useCallback((order: HardwareOrder) => {
    setSelectedPlan(null);
    setPayOrder({
      id: order.id,
      label: order.items.map((i) => `${i.product.name} ×${i.quantity}`).join(', '),
      total: order.upfrontTotal,
    });
    setCheckoutOpen(true);
  }, []);

  const handleCancelSubscription = useCallback(async () => {
    setCancelLoading(true);
    try {
      const res = await apiFetch('/api/agency/subscription/cancel', { method: 'POST' });
      if (res.ok) {
        toast.success(t('subscriptionCancelled'));
        setCancelDialogOpen(false);
        void fetchSubscription(true);
      } else {
        toast.error(t('error'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setCancelLoading(false);
    }
  }, [t, fetchSubscription]);

  const refreshAll = useCallback(() => {
    void fetchSubscription(true);
    if (process.env.NEXT_PUBLIC_BLASTI_EDITION !== 'play' && IN_APP_PAYMENTS_ENABLED) {
      void fetchPaymentHistory(true);
      void fetchHardwareOrders();
    }
  }, [fetchSubscription, fetchPaymentHistory, fetchHardwareOrders]);

  // ─── Render ───────────────────────────────────────────────────────────────

  if (noAccess) {
    return (
      <div className="flex min-h-[60vh] flex-col items-center justify-center gap-3 p-6 text-center">
        <Info className="h-8 w-8 text-muted-foreground" />
        <p className="text-sm font-bold text-foreground">{t('noSubscriptionAccess')}</p>
        <p className="max-w-xs text-xs text-muted-foreground">{t('contactAdminForChanges')}</p>
      </div>
    );
  }

  return (
    <div className="mx-auto w-full max-w-6xl space-y-5 p-4 sm:p-6">
      {/* Page header */}
      <motion.header
        initial={{ opacity: 0, y: -8 }}
        animate={{ opacity: 1, y: 0 }}
        className="space-y-0.5"
      >
        <h1 className="text-xl font-black text-foreground sm:text-2xl">{t('subscriptionsSectionTitle')}</h1>
        {/* 0.7.18 — the direct-edition subtitle mentions payments & invoices;
            the Google Play AAB shows the neutral status subtitle instead. */}
        <p className="text-xs text-muted-foreground">
          {IN_APP_PAYMENTS_ENABLED ? t('subscriptionsSectionSub') : t('subscriptionsSubNeutral')}
        </p>
      </motion.header>

      {/* Dormant banner */}
      {data?.status && !['ACTIVE', 'TRIAL'].includes(data.status.toUpperCase()) && !isFree && !dormantBannerDismissed && (
        <div className="flex items-start justify-between gap-3 rounded-2xl border border-amber-300/60 bg-amber-50 p-4 dark:border-amber-800/60 dark:bg-amber-950/30">
          <div className="flex items-start gap-2.5">
            <TriangleAlert className="mt-0.5 h-5 w-5 shrink-0 text-amber-600" />
            <div>
              <p className="text-xs font-extrabold text-amber-800 dark:text-amber-300">{t('agencySubDormantTitle')}</p>
              <p className="mt-0.5 text-[11px] leading-relaxed text-amber-700/90 dark:text-amber-400/80">{t('agencySubDormantBody')}</p>
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {IN_APP_PAYMENTS_ENABLED && (
              <Button size="sm" onClick={scrollToPlans} className="h-8 rounded-lg bg-amber-600 px-3 text-[11px] font-bold text-white hover:bg-amber-700">
                {t('agencySubDormantRenew')}
              </Button>
            )}
            <button
              type="button"
              onClick={() => {
                setDormantBannerDismissed(true);
                try { sessionStorage.setItem(DORMANT_BANNER_KEY, '1'); } catch { /* private mode */ }
              }}
              className="rounded-lg p-1.5 text-amber-600 hover:bg-amber-100 dark:hover:bg-amber-900/40"
              aria-label={t('agencySubDormantDismiss')}
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {/* Current plan hero */}
      {loading ? (
        <div className="h-52 animate-pulse rounded-3xl bg-muted/50" />
      ) : data ? (
        <CurrentPlanHero
          sub={data}
          t={t}
          isFree={isFree}
          cycleDays={cycleDays}
          paymentsEnabled={IN_APP_PAYMENTS_ENABLED}
          canUpgrade={hasUpgrades}
          onRenew={scrollToPlans}
          onUpgrade={scrollToPlans}
          onCancel={() => setCancelDialogOpen(true)}
        />
      ) : (
        <Card className="border-0 shadow-sm">
          <CardContent className="py-8 text-center text-sm font-medium text-muted-foreground">
            <Loader2 className="mx-auto mb-2 h-5 w-5 animate-spin" />
            {t('error')}
          </CardContent>
        </Card>
      )}

      {/* 0.7.18 — DIRECT editions only (web / desktop / website APK): the
          explicit clarification that payment is not supported on the Google
          Play version of the app. The Play AAB itself NEVER renders this —
          that edition carries no payment wording at all. */}
      {IN_APP_PAYMENTS_ENABLED && (
        <div className="flex items-start gap-2 rounded-2xl border border-sky-200 bg-sky-50 p-3.5 dark:border-sky-900/60 dark:bg-sky-950/30">
          <Info className="mt-0.5 h-4 w-4 shrink-0 text-sky-600" />
          <p className="text-[11px] leading-relaxed text-sky-800 dark:text-sky-300">{t('playStorePaymentNote')}</p>
        </div>
      )}

      {/* Plans grid — DIRECT editions only. On Google Play the purchasable
          plans grid (prices + tiers + subscribe CTAs) is REPLACED by the
          read-only "features currently available" card: the Play edition
          shows subscription status and features, nothing else (0.7.18). */}
      {IN_APP_PAYMENTS_ENABLED ? (
        <div ref={plansRef} className="scroll-mt-20">
          <PlansSection
            plans={data?.availablePlans ?? []}
            currentPlanId={data?.availablePlans?.find((p) => p.name === data?.currentPlan)?.id ?? null}
            currentPlanPrice={data?.availablePlans?.find((p) => p.name === data?.currentPlan)?.price}
            lang={lang}
            t={t}
            period={period}
            onPeriodChange={setPeriod}
            onSelect={openPlanCheckout}
          />
        </div>
      ) : (
        <CurrentPlanFeatures plan={currentPlan} lang={lang} t={t} />
      )}

      {/* Payment history — direct editions only (excluded from the Google
          Play AAB: purchase rows are payment wording, 0.7.18). */}
      {IN_APP_PAYMENTS_ENABLED && (
        <TransactionsCard transactions={transactions} t={t} onRefresh={refreshAll} />
      )}

      {/* Invoices (shared billing panel) — direct editions only (0.7.18). */}
      {IN_APP_PAYMENTS_ENABLED && (
        <motion.section
          initial={{ opacity: 0, y: 12 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.25, delay: 0.11 }}
        >
          <Card className="border-0 shadow-sm">
            <CardHeader className="pb-2">
              <CardTitle className="text-base">{t('billingInvoicesForAgency')}</CardTitle>
              <p className="text-[11px] text-muted-foreground">{t('billingInvoicesSubtitle')}</p>
            </CardHeader>
            <CardContent className="pt-0">
              <InvoicesPanel title="" />
            </CardContent>
          </Card>
        </motion.section>
      )}

      {/* Hardware + enterprise + FAQ — direct editions only. All three are
          payment/upsell-adjacent surfaces (hardware order payment, custom
          paid-plan request, server-managed FAQ answers that may discuss
          payment) — excluded from the Google Play AAB (0.7.18). */}
      {IN_APP_PAYMENTS_ENABLED && (
        <HardwareSection
          products={hardwareProducts}
          orders={hardwareOrders}
          enabled={hardwareSettings.hardwareEnabled}
          t={t}
          onPayOrder={(orderId) => {
            const order = hardwareOrders.find((o) => o.id === orderId);
            if (order) openHardwarePay(order);
          }}
        />
      )}
      {IN_APP_PAYMENTS_ENABLED && (
        <EnterpriseCard requests={enterpriseRequests} t={t} onSubmitted={fetchEnterpriseRequests} />
      )}
      {IN_APP_PAYMENTS_ENABLED && <FaqCard items={faqs} t={t} />}

      {/* Checkout dialog (plans + hardware pay) — stubbed to a no-op render
          in the play edition by the build-time alias. */}
      <CheckoutDialog
        open={checkoutOpen}
        onOpenChange={setCheckoutOpen}
        selectedPlan={selectedPlan}
        settings={settings}
        onSuccess={refreshAll}
        agencyId={user?.agencyId}
        hardwareOrder={payOrder}
      />

      {/* Cancel subscription */}
      <AlertDialog open={cancelDialogOpen} onOpenChange={setCancelDialogOpen}>
        <AlertDialogContent className="rounded-2xl">
          <AlertDialogHeader>
            <AlertDialogTitle>{t('cancelSubscriptionConfirm')}</AlertDialogTitle>
            <AlertDialogDescription>{t('cancelSubscriptionWarning')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="rounded-xl">{t('cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void handleCancelSubscription();
              }}
              disabled={cancelLoading}
              className="rounded-xl bg-rose-600 text-white hover:bg-rose-700"
            >
              {cancelLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
              {t('cancelSubscription')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
