'use client'
/**
 * Admin Subscription Plans — 0.6.142 subscription system rebuild (Task 6-b).
 *
 * Rebuilt from scratch around the frozen API contract:
 *  - GET  /api/admin/subscription-plans        → { plans: [...] }
 *  - POST /api/admin/subscription-plans        (create — name + displayName required)
 *  - PATCH/DELETE /api/admin/subscription-plans/:id (partial update / delete —
 *        409 when agencies are still subscribed, server message surfaced)
 *
 * New plan fields: maxCountersPerBranch, maxActiveQueuesPerBranch,
 * monthlyTicketsCap, analyticsLevel, onlineReservation, walkInReservation,
 * maxKiosks, maxPrinters, triennialDiscount, dormantLoginAllowed.
 *
 * Palette: emerald / teal / amber / neutral (no indigo/blue). Touch targets
 * >= 44px, mobile-first responsive grid.
 */
import { apiFetch } from '@/lib/api-fetch';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLanguage } from '@/hooks/use-language';
import { useAppStore } from '@/store/use-app-store';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Skeleton } from '@/components/ui/skeleton';
import {
  AlertTriangle,
  ArrowLeft,
  Ban,
  BarChart3,
  Building2,
  CheckCircle2,
  Crown,
  Footprints,
  Globe,
  Image as ImageIcon,
  ImagePlus,
  Infinity as InfinityIcon,
  Loader2,
  MessageSquare,
  Monitor,
  Package,
  Pencil,
  Plus,
  Printer,
  RefreshCw,
  Rows3,
  Star,
  Ticket,
  Trash2,
  Users,
} from 'lucide-react';
import { toast } from 'sonner';
import { motion } from 'framer-motion';
import type { TranslationKeys } from '@/i18n';

// ─── Types ───────────────────────────────────────────────────────────────────

type BillingCycle = 'MONTHLY' | 'YEARLY' | 'ONE_TIME';
type AnalyticsLevel = 'NONE' | 'BASIC' | 'ADVANCED' | 'FULL';

interface SubscriptionPlan {
  id: string;
  name: string;
  displayName: string;
  displayNameAr: string | null;
  displayNameFr: string | null;
  description: string | null;
  descriptionAr: string | null;
  descriptionFr: string | null;
  price: number;
  currency: string;
  billingCycle: string;
  // Legacy limits
  maxBranches: number;
  maxStaff: number;
  maxServices: number;
  maxActiveReservations: number;
  maxSmsPerMonth: number;
  // 0.6.142 limits (-1 = unlimited, 0 = blocked)
  maxCountersPerBranch: number;
  maxActiveQueuesPerBranch: number;
  monthlyTicketsCap: number;
  maxKiosks: number;
  maxPrinters: number;
  // 0.6.157 — AI poster service (template posters are always unlimited)
  aiPostersPerMonth: number;
  posterImageUploads: boolean;
  // 0.7.17 — internal agency chat feature flag
  agencyChat: boolean;
  // Features
  kioskModeEnabled: boolean;
  analyticsEnabled: boolean;
  analyticsLevel: AnalyticsLevel | string;
  onlineReservation: boolean;
  walkInReservation: boolean;
  priorityListing: boolean;
  customBranding: boolean;
  apiAccess: boolean;
  dormantLoginAllowed: boolean;
  // 0.6.164 — dormant OPERATIONS allowance (plan-driven free-tier gate).
  dormantOperations: boolean;
  isActive: boolean;
  sortOrder: number;
  quarterlyDiscount: number;
  semiAnnualDiscount: number;
  annualDiscount: number;
  biennialDiscount: number;
  triennialDiscount: number;
  isEnterprise: boolean;
  ownerAgencyId: string | null;
  createdAt?: string;
  updatedAt?: string;
  _count?: { agencies: number };
}

type NumericLimitKey =
  | 'maxBranches'
  | 'maxCountersPerBranch'
  | 'maxActiveQueuesPerBranch'
  | 'maxStaff'
  | 'maxServices'
  | 'monthlyTicketsCap'
  | 'maxActiveReservations'
  | 'maxSmsPerMonth'
  | 'maxKiosks'
  | 'maxPrinters'
  // 0.6.157 — AI poster service monthly quota (-1 = unlimited, 0 = blocked).
  | 'aiPostersPerMonth';

interface PlanFormData {
  name: string;
  displayName: string;
  displayNameAr: string;
  displayNameFr: string;
  description: string;
  descriptionAr: string;
  descriptionFr: string;
  price: number;
  currency: string;
  billingCycle: BillingCycle;
  maxBranches: number;
  maxCountersPerBranch: number;
  maxActiveQueuesPerBranch: number;
  maxStaff: number;
  maxServices: number;
  monthlyTicketsCap: number;
  maxActiveReservations: number;
  maxSmsPerMonth: number;
  maxKiosks: number;
  maxPrinters: number;
  // 0.6.157 — AI poster service limits.
  aiPostersPerMonth: number;
  kioskModeEnabled: boolean;
  posterImageUploads: boolean;
  // 0.7.17 — internal agency chat
  agencyChat: boolean;
  analyticsEnabled: boolean;
  analyticsLevel: AnalyticsLevel;
  onlineReservation: boolean;
  walkInReservation: boolean;
  priorityListing: boolean;
  customBranding: boolean;
  apiAccess: boolean;
  dormantLoginAllowed: boolean;
  dormantOperations: boolean;
  isActive: boolean;
  isEnterprise: boolean;
  sortOrder: number;
  quarterlyDiscount: number;
  semiAnnualDiscount: number;
  annualDiscount: number;
  biennialDiscount: number;
  triennialDiscount: number;
}

// ─── Constants & helpers ─────────────────────────────────────────────────────

const defaultFormData: PlanFormData = {
  name: '',
  displayName: '',
  displayNameAr: '',
  displayNameFr: '',
  description: '',
  descriptionAr: '',
  descriptionFr: '',
  price: 0,
  currency: 'DZD',
  billingCycle: 'MONTHLY',
  maxBranches: 1,
  maxCountersPerBranch: 1,
  maxActiveQueuesPerBranch: 3,
  maxStaff: 3,
  maxServices: 5,
  monthlyTicketsCap: -1,
  maxActiveReservations: 50,
  maxSmsPerMonth: 50,
  maxKiosks: 0,
  maxPrinters: 0,
  // 0.6.157 — AI poster service defaults (10 AI posters/month, uploads off).
  aiPostersPerMonth: 10,
  kioskModeEnabled: false,
  posterImageUploads: false,
  agencyChat: false,
  analyticsEnabled: false,
  analyticsLevel: 'NONE',
  onlineReservation: false,
  walkInReservation: true,
  priorityListing: false,
  customBranding: false,
  apiAccess: false,
  dormantLoginAllowed: false,
  // 0.6.164 — paid plans default OFF (dormant = settings-only); the FREE
  // tier ships ON via the seed/backfill so its benefits are usable.
  dormantOperations: false,
  isActive: true,
  isEnterprise: false,
  sortOrder: 0,
  quarterlyDiscount: 0,
  semiAnnualDiscount: 0,
  annualDiscount: 0,
  biennialDiscount: 0,
  triennialDiscount: 0,
};

const NUMERIC_LIMIT_FIELDS: {
  key: NumericLimitKey;
  labelKey: string;
  icon: typeof Building2;
  // 0.6.157 — optional muted hint line under the field (e.g. the AI posters
  // quota explains the -1/0 semantics + the unlimited-template rule).
  hintKey?: string;
}[] = [
  { key: 'maxBranches', labelKey: 'maxBranches', icon: Building2 },
  { key: 'maxCountersPerBranch', labelKey: 'adminSubMaxCountersPerBranch', icon: Rows3 },
  { key: 'maxActiveQueuesPerBranch', labelKey: 'adminSubMaxQueuesPerBranch', icon: Rows3 },
  { key: 'maxStaff', labelKey: 'maxStaff', icon: Users },
  { key: 'maxServices', labelKey: 'maxServices', icon: Package },
  { key: 'monthlyTicketsCap', labelKey: 'adminSubMonthlyTicketsCap', icon: Ticket },
  { key: 'maxActiveReservations', labelKey: 'maxReservations', icon: MessageSquare },
  { key: 'maxSmsPerMonth', labelKey: 'maxSmsPerMonth', icon: MessageSquare },
  { key: 'maxKiosks', labelKey: 'adminSubMaxKiosks', icon: Monitor },
  { key: 'maxPrinters', labelKey: 'adminSubMaxPrinters', icon: Printer },
  { key: 'aiPostersPerMonth', labelKey: 'adminSubAiPostersPerMonth', icon: ImageIcon, hintKey: 'adminSubAiPostersHint' },
];

const TOGGLE_FIELDS: {
  key: keyof PlanFormData;
  labelKey: string;
  hintKey?: string;
}[] = [
  { key: 'onlineReservation', labelKey: 'adminSubOnlineReservation' },
  { key: 'walkInReservation', labelKey: 'adminSubWalkInReservation' },
  { key: 'priorityListing', labelKey: 'priorityListing' },
  { key: 'customBranding', labelKey: 'customBranding' },
  { key: 'apiAccess', labelKey: 'apiAccess' },
  { key: 'kioskModeEnabled', labelKey: 'kioskModeEnabled' },
  { key: 'posterImageUploads', labelKey: 'adminSubPosterUploads', hintKey: 'adminSubPosterUploadsHint' },
  { key: 'agencyChat', labelKey: 'adminSubAgencyChat', hintKey: 'adminSubAgencyChatHint' },
  { key: 'analyticsEnabled', labelKey: 'analyticsEnabled' },
  { key: 'dormantLoginAllowed', labelKey: 'adminSubDormantLoginAllowed' },
  { key: 'dormantOperations', labelKey: 'adminSubDormantOperations', hintKey: 'adminSubDormantOperationsHint' },
];

const ANALYTICS_LEVELS: {
  value: AnalyticsLevel;
  labelKey: string;
  descKey: string;
}[] = [
  { value: 'NONE', labelKey: 'adminSubAnalyticsNone', descKey: 'adminSubAnalyticsNoneDesc' },
  { value: 'BASIC', labelKey: 'adminSubAnalyticsBasic', descKey: 'adminSubAnalyticsBasicDesc' },
  { value: 'ADVANCED', labelKey: 'adminSubAnalyticsAdvanced', descKey: 'adminSubAnalyticsAdvancedDesc' },
  { value: 'FULL', labelKey: 'adminSubAnalyticsFull', descKey: 'adminSubAnalyticsFullDesc' },
];

const DISCOUNT_FIELDS: {
  key: keyof PlanFormData;
  labelKey: string;
}[] = [
  { key: 'quarterlyDiscount', labelKey: 'adminSubDiscount3Months' },
  { key: 'semiAnnualDiscount', labelKey: 'adminSubDiscount6Months' },
  { key: 'annualDiscount', labelKey: 'adminSubDiscount12Months' },
  { key: 'biennialDiscount', labelKey: 'adminSubDiscount24Months' },
  { key: 'triennialDiscount', labelKey: 'adminSubDiscount36Months' },
];

/** -1 → "Unlimited", 0 → "Blocked", else the number (0.6.142 contract). */
function formatLimit(
  value: number | null | undefined,
  unlimitedLabel: string,
  blockedLabel: string,
): string {
  if (value === null || value === undefined) return '—';
  if (value === -1) return unlimitedLabel;
  if (value === 0) return blockedLabel;
  return String(value);
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, Math.trunc(value)));
}

function normalizeLimit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  const n = Math.trunc(value);
  if (n < -1) return -1;
  return n;
}

function planBadgeClasses(plan: SubscriptionPlan): string {
  const name = plan.name.toUpperCase();
  if (plan.isEnterprise || name.includes('ENTERPRISE')) {
    return 'border-amber-300 dark:border-amber-700 bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400';
  }
  if (name.includes('FREE') || (plan.price === 0 && !plan.isEnterprise)) {
    return 'border-emerald-300 dark:border-emerald-700 bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400';
  }
  return 'border-border text-muted-foreground bg-muted/40';
}

function planCardAccent(plan: SubscriptionPlan): string {
  const name = plan.name.toUpperCase();
  if (plan.isEnterprise || name.includes('ENTERPRISE')) {
    return 'border-amber-200 dark:border-amber-800 bg-gradient-to-br from-amber-50/80 to-white dark:from-amber-900/20 dark:to-gray-900/80';
  }
  if (name.includes('FREE') || plan.price === 0) {
    return 'border-emerald-200 dark:border-emerald-800 bg-gradient-to-br from-emerald-50/80 to-white dark:from-emerald-900/20 dark:to-gray-900/80';
  }
  return 'border-teal-200 dark:border-teal-800 bg-gradient-to-br from-teal-50/60 to-white dark:from-teal-900/15 dark:to-gray-900/80';
}

// ─── Small building blocks ───────────────────────────────────────────────────

function ToggleRow({
  label,
  checked,
  onChange,
  hint,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  /** 0.6.157 — optional muted hint line under the switch row. */
  hint?: string;
}) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-3 rounded-xl border border-border/60 bg-muted/20 px-3 py-2.5 min-h-[44px]">
        <span className="text-xs font-medium text-foreground leading-tight">{label}</span>
        <Switch checked={checked} onCheckedChange={onChange} aria-label={label} />
      </div>
      {hint && <p className="px-1 text-[10px] text-muted-foreground leading-tight">{hint}</p>}
    </div>
  );
}

function LimitField({
  label,
  value,
  onChange,
  unlimitedLabel,
  blockedLabel,
  hint,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  unlimitedLabel: string;
  blockedLabel: string;
  /** 0.6.157 — optional muted hint line under the input row. */
  hint?: string;
}) {
  const isUnlimited = value === -1;
  const isBlocked = value === 0;
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <Label className="text-xs text-muted-foreground">{label}</Label>
        {isUnlimited && (
          <Badge variant="outline" className="border-emerald-300 bg-emerald-50 px-1.5 py-0 text-[10px] font-bold text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/40 dark:text-emerald-300">
            ∞ {unlimitedLabel}
          </Badge>
        )}
        {isBlocked && (
          <Badge variant="outline" className="border-rose-300 bg-rose-50 px-1.5 py-0 text-[10px] font-bold text-rose-700 dark:border-rose-800 dark:bg-rose-950/40 dark:text-rose-300">
            {blockedLabel}
          </Badge>
        )}
      </div>
      <div className="flex items-center gap-1.5">
        <Input
          type="number"
          min={0}
          dir="ltr"
          value={isUnlimited ? '' : value}
          placeholder={isUnlimited ? unlimitedLabel : '0'}
          onChange={(e) => {
            const raw = e.target.value.trim();
            if (raw === '') {
              onChange(-1);
              return;
            }
            onChange(normalizeLimit(Number(raw)));
          }}
          className="h-11 min-h-[44px] flex-1 rounded-xl tabular-nums"
          inputMode="numeric"
          aria-label={label}
        />
        <Button
          type="button"
          variant={isUnlimited ? 'default' : 'outline'}
          className="h-11 w-11 min-h-[44px] min-w-[44px] shrink-0 rounded-xl p-0"
          onClick={() => onChange(-1)}
          title={unlimitedLabel}
          aria-label={unlimitedLabel}
        >
          <InfinityIcon className="h-4 w-4" />
        </Button>
        <Button
          type="button"
          variant={isBlocked ? 'default' : 'outline'}
          className={`h-11 w-11 min-h-[44px] min-w-[44px] shrink-0 rounded-xl p-0 ${
            isBlocked ? 'bg-rose-600 hover:bg-rose-700 text-white' : 'border-rose-200 text-rose-600 hover:bg-rose-50 dark:border-rose-800 dark:hover:bg-rose-900/20'
          }`}
          onClick={() => onChange(0)}
          title={blockedLabel}
          aria-label={blockedLabel}
        >
          <Ban className="h-4 w-4" />
        </Button>
      </div>
      {hint && <p className="text-[10px] text-muted-foreground leading-tight">{hint}</p>}
    </div>
  );
}

// ─── Main component ──────────────────────────────────────────────────────────

export function AdminSubscriptionPlans() {
  const setView = useAppStore((s) => s.setView);
  const { t, lang } = useLanguage();

  const [plans, setPlans] = useState<SubscriptionPlan[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingPlan, setEditingPlan] = useState<SubscriptionPlan | null>(null);
  const [formData, setFormData] = useState<PlanFormData>({ ...defaultFormData });
  const [saving, setSaving] = useState(false);

  const [deleteTarget, setDeleteTarget] = useState<SubscriptionPlan | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);

  const localizedDisplayName = useCallback(
    (plan: SubscriptionPlan) => {
      if (lang === 'ar' && plan.displayNameAr) return plan.displayNameAr;
      if (lang === 'fr' && plan.displayNameFr) return plan.displayNameFr;
      return plan.displayName;
    },
    [lang],
  );

  const fetchPlans = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const res = await apiFetch('/api/admin/subscription-plans');
      if (res.ok) {
        const data = await res.json();
        const rows: SubscriptionPlan[] = Array.isArray(data?.plans) ? data.plans : [];
        rows.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.price ?? 0) - (b.price ?? 0));
        setPlans(rows);
      } else {
        let msg = t('error');
        try {
          const data = await res.json();
          if (data?.error) msg = String(data.error);
        } catch { /* no body */ }
        setLoadError(msg);
        toast.error(msg);
      }
    } catch {
      setLoadError(t('adminSubLoadFailed' as TranslationKeys));
      toast.error(t('adminSubLoadFailed' as TranslationKeys));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    fetchPlans();
  }, [fetchPlans]);

  const freeCount = useMemo(() => plans.filter((p) => Number(p.price) === 0).length, [plans]);
  const paidCount = plans.length - freeCount;

  const openCreateDialog = () => {
    setEditingPlan(null);
    setFormData({ ...defaultFormData });
    setDialogOpen(true);
  };

  const openEditDialog = (plan: SubscriptionPlan) => {
    setEditingPlan(plan);
    setFormData({
      name: plan.name ?? '',
      displayName: plan.displayName ?? '',
      displayNameAr: plan.displayNameAr ?? '',
      displayNameFr: plan.displayNameFr ?? '',
      description: plan.description ?? '',
      descriptionAr: plan.descriptionAr ?? '',
      descriptionFr: plan.descriptionFr ?? '',
      price: Number(plan.price ?? 0),
      currency: plan.currency || 'DZD',
      billingCycle: (plan.billingCycle as BillingCycle) || 'MONTHLY',
      maxBranches: Number(plan.maxBranches ?? 0),
      maxCountersPerBranch: Number(plan.maxCountersPerBranch ?? 0),
      maxActiveQueuesPerBranch: Number(plan.maxActiveQueuesPerBranch ?? 0),
      maxStaff: Number(plan.maxStaff ?? 0),
      maxServices: Number(plan.maxServices ?? 0),
      monthlyTicketsCap: Number(plan.monthlyTicketsCap ?? 0),
      maxActiveReservations: Number(plan.maxActiveReservations ?? 0),
      maxSmsPerMonth: Number(plan.maxSmsPerMonth ?? 0),
      maxKiosks: Number(plan.maxKiosks ?? 0),
      maxPrinters: Number(plan.maxPrinters ?? 0),
      // 0.6.157 — AI poster service limits (schema default 10 / false).
      aiPostersPerMonth: Number(plan.aiPostersPerMonth ?? 10),
      kioskModeEnabled: !!plan.kioskModeEnabled,
      posterImageUploads: !!plan.posterImageUploads,
      agencyChat: !!plan.agencyChat,
      analyticsEnabled: !!plan.analyticsEnabled,
      analyticsLevel: (plan.analyticsLevel as AnalyticsLevel) || 'NONE',
      onlineReservation: !!plan.onlineReservation,
      walkInReservation: !!plan.walkInReservation,
      priorityListing: !!plan.priorityListing,
      customBranding: !!plan.customBranding,
      apiAccess: !!plan.apiAccess,
      dormantLoginAllowed: !!plan.dormantLoginAllowed,
      dormantOperations: !!((plan as unknown as Record<string, unknown>).dormantOperations),
      isActive: !!plan.isActive,
      isEnterprise: !!plan.isEnterprise,
      sortOrder: Number(plan.sortOrder ?? 0),
      quarterlyDiscount: Number(plan.quarterlyDiscount ?? 0),
      semiAnnualDiscount: Number(plan.semiAnnualDiscount ?? 0),
      annualDiscount: Number(plan.annualDiscount ?? 0),
      biennialDiscount: Number(plan.biennialDiscount ?? 0),
      triennialDiscount: Number(plan.triennialDiscount ?? 0),
    });
    setDialogOpen(true);
  };

  const handleSave = async () => {
    if (!formData.name.trim() || !formData.displayName.trim()) {
      toast.error(t('requiredField'));
      return;
    }
    setSaving(true);
    try {
      const url = editingPlan
        ? `/api/admin/subscription-plans/${editingPlan.id}`
        : '/api/admin/subscription-plans';
      const res = await apiFetch(url, {
        method: editingPlan ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(formData),
      });
      if (res.ok) {
        toast.success(editingPlan ? t('planUpdated') : t('planCreated'));
        setDialogOpen(false);
        fetchPlans();
      } else {
        let msg = t('error');
        try {
          const data = await res.json();
          if (data?.error) msg = String(data.error);
        } catch { /* no body */ }
        toast.error(msg);
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (plan: SubscriptionPlan) => {
    try {
      const res = await apiFetch(`/api/admin/subscription-plans/${plan.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: !plan.isActive }),
      });
      if (res.ok) {
        toast.success(t('planUpdated'));
        fetchPlans();
      } else {
        let msg = t('error');
        try {
          const data = await res.json();
          if (data?.error) msg = String(data.error);
        } catch { /* no body */ }
        toast.error(msg);
      }
    } catch {
      toast.error(t('error'));
    }
  };

  const handleDelete = async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      const res = await apiFetch(`/api/admin/subscription-plans/${deleteTarget.id}`, {
        method: 'DELETE',
      });
      if (res.ok) {
        toast.success(t('planDeleted'));
        setDeleteTarget(null);
        fetchPlans();
      } else {
        // 409 (agencies subscribed) and other failures: surface the API message.
        let msg = t('error');
        try {
          const data = await res.json();
          if (data?.error) msg = String(data.error);
        } catch { /* no body */ }
        setDeleteError(msg);
        toast.error(msg);
      }
    } catch {
      setDeleteError(t('error'));
      toast.error(t('error'));
    } finally {
      setDeleting(false);
    }
  };

  // Discounts live preview — effective monthly price at the biggest discount.
  const maxDiscount = Math.max(
    formData.quarterlyDiscount,
    formData.semiAnnualDiscount,
    formData.annualDiscount,
    formData.biennialDiscount,
    formData.triennialDiscount,
  );
  const effectiveMonthly =
    maxDiscount > 0 ? formData.price * (1 - maxDiscount / 100) : formData.price;

  const cycleLabel = (cycle: string) => {
    switch (cycle) {
      case 'MONTHLY': return t('monthly');
      case 'YEARLY': return t('yearly');
      case 'ONE_TIME': return t('oneTime');
      default: return cycle;
    }
  };

  const analyticsShortLabel = (level: AnalyticsLevel | string) => {
    switch (level) {
      case 'NONE': return t('adminSubAnalyticsNone' as TranslationKeys);
      case 'BASIC': return t('adminSubAnalyticsBasic' as TranslationKeys);
      case 'ADVANCED': return t('adminSubAnalyticsAdvanced' as TranslationKeys);
      case 'FULL': return t('adminSubAnalyticsFull' as TranslationKeys);
      default: return String(level);
    }
  };

  const unlimitedLabel = t('unlimited');
  const blockedLabel = t('adminSubBlocked' as TranslationKeys);

  return (
    <div className="p-4 lg:p-6 space-y-5">
      {/* ── Header ── */}
      <motion.div
        initial={{ opacity: 0, y: -10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
        className="relative rounded-2xl overflow-hidden"
      >
        <div className="premium-header-gradient p-5 md:p-6 text-white">
          <div className="absolute inset-0 overflow-hidden">
            <div className="absolute -top-10 -end-10 w-40 h-40 rounded-full bg-white/10" />
            <div className="absolute -bottom-8 -start-8 w-32 h-32 rounded-full bg-white/5" />
          </div>
          <div className="relative flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <Button
                variant="ghost"
                size="icon"
                className="h-11 w-11 rounded-xl bg-white/20 hover:bg-white/30 text-white"
                onClick={() => setView('admin-dashboard')}
                aria-label={t('back')}
              >
                <ArrowLeft className="h-5 w-5 rtl:rotate-180" />
              </Button>
              <div>
                <h1 className="text-xl md:text-2xl font-bold text-white flex items-center gap-2">
                  <Crown className="h-6 w-6" />
                  {t('subscriptionPlans')}
                </h1>
                <p className="text-xs md:text-sm text-emerald-100 mt-0.5">{t('subscriptionPlansDesc')}</p>
              </div>
            </div>
            <div className="flex items-center gap-2 ms-auto">
              <Badge
                variant="outline"
                className="border-white/40 bg-white/15 text-white text-xs h-8 px-3 rounded-full"
              >
                {t('adminSubFreePaidSummary' as TranslationKeys, { free: String(freeCount), paid: String(paidCount) })}
              </Badge>
              <Button
                variant="ghost"
                size="icon"
                className="h-11 w-11 rounded-xl bg-white/20 hover:bg-white/30 text-white"
                onClick={() => void fetchPlans()}
                disabled={loading}
                aria-label={t('refresh')}
              >
                <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} />
              </Button>
              <Button
                className="bg-white/20 hover:bg-white/30 text-white border border-white/30 backdrop-blur-sm gap-2 rounded-xl min-h-[44px]"
                onClick={openCreateDialog}
              >
                <Plus className="h-4 w-4" />
                <span className="hidden sm:inline">{t('adminSubNewPlan' as TranslationKeys)}</span>
              </Button>
            </div>
          </div>
        </div>
      </motion.div>

      {/* ── Body ── */}
      {loading ? (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="h-72 rounded-2xl" />
          ))}
        </div>
      ) : loadError ? (
        <Card className="border-rose-200 dark:border-rose-800 bg-white dark:bg-gray-900/80">
          <CardContent className="flex flex-col items-center justify-center py-14 text-center">
            <div className="h-14 w-14 rounded-2xl bg-rose-50 dark:bg-rose-900/30 flex items-center justify-center mb-4">
              <AlertTriangle className="h-7 w-7 text-rose-600 dark:text-rose-400" />
            </div>
            <p className="text-sm font-medium text-foreground">{t('adminSubLoadFailed' as TranslationKeys)}</p>
            {loadError !== t('adminSubLoadFailed' as TranslationKeys) && (
              <p className="text-xs text-muted-foreground mt-1 max-w-md break-words">{loadError}</p>
            )}
            <Button
              variant="outline"
              className="mt-4 gap-2 rounded-xl min-h-[44px] border-emerald-200 text-emerald-700 hover:bg-emerald-50 dark:border-emerald-800 dark:text-emerald-400 dark:hover:bg-emerald-900/20"
              onClick={() => void fetchPlans()}
            >
              <RefreshCw className="h-4 w-4" />
              {t('refresh')}
            </Button>
          </CardContent>
        </Card>
      ) : plans.length === 0 ? (
        <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80">
          <CardContent className="flex flex-col items-center justify-center py-16">
            <div className="h-16 w-16 rounded-2xl bg-gray-100 dark:bg-gray-800 flex items-center justify-center mb-4">
              <Package className="h-8 w-8 text-gray-400" />
            </div>
            <p className="text-sm font-medium text-foreground">{t('noSubscriptionPlans')}</p>
            <p className="text-xs text-muted-foreground mt-1">{t('createFirstPlan')}</p>
            <Button className="mt-4 gap-2 rounded-xl min-h-[44px] bg-emerald-600 hover:bg-emerald-700" onClick={openCreateDialog}>
              <Plus className="h-4 w-4" />
              {t('createPlan')}
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {plans.map((plan, idx) => {
            const subscribedCount = plan._count?.agencies;
            return (
              <motion.div
                key={plan.id}
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: Math.min(idx * 0.05, 0.3), duration: 0.3 }}
              >
                <Card className={`border shadow-sm overflow-hidden hover:shadow-md transition-shadow duration-200 ${planCardAccent(plan)}`}>
                  <CardHeader className="pb-2">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0">
                        <CardTitle className="text-base font-bold truncate">{localizedDisplayName(plan)}</CardTitle>
                        <div className="flex items-center flex-wrap gap-1.5 mt-1.5">
                          <Badge variant="outline" className={`font-mono text-[10px] uppercase ${planBadgeClasses(plan)}`}>
                            {plan.name}
                          </Badge>
                          {plan.isEnterprise && (
                            <Badge variant="outline" className="text-[10px] border-amber-300 text-amber-700 dark:border-amber-700 dark:text-amber-400">
                              <Crown className="h-2.5 w-2.5 me-0.5" />
                              {t('adminSubEnterprisePlan' as TranslationKeys)}
                            </Badge>
                          )}
                          {plan.isActive ? (
                            <Badge className="text-[10px] bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300">
                              {t('active')}
                            </Badge>
                          ) : (
                            <Badge variant="secondary" className="text-[10px] bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-400">
                              {t('inactive')}
                            </Badge>
                          )}
                          {typeof subscribedCount === 'number' && (
                            <Badge variant="outline" className="text-[10px]">
                              <Building2 className="h-2.5 w-2.5 me-0.5" />
                              {subscribedCount} {t('subscribedAgencies')}
                            </Badge>
                          )}
                        </div>
                      </div>
                      <div className="text-end shrink-0">
                        {Number(plan.price) === 0 ? (
                          <span className="text-lg font-extrabold text-emerald-700 dark:text-emerald-400">{t('free')}</span>
                        ) : (
                          <>
                            <p className="text-lg font-extrabold text-foreground leading-tight" dir="ltr">
                              {Number(plan.price).toLocaleString()}
                              <span className="text-xs font-semibold text-muted-foreground ms-1">{plan.currency || 'DZD'}</span>
                            </p>
                            <p className="text-[10px] text-muted-foreground">{cycleLabel(plan.billingCycle)}</p>
                          </>
                        )}
                      </div>
                    </div>
                  </CardHeader>

                  <CardContent className="pt-0 space-y-3">
                    {/* Benefits preview — compact icon rows */}
                    <div className="grid grid-cols-2 gap-x-3 gap-y-1.5 rounded-xl bg-background/60 border border-border/40 p-3">
                      {[
                        { icon: Building2, label: t('maxBranchesShort'), value: formatLimit(plan.maxBranches, unlimitedLabel, blockedLabel) },
                        { icon: Rows3, label: t('adminSubCountersShort' as TranslationKeys), value: formatLimit(plan.maxCountersPerBranch, unlimitedLabel, blockedLabel) },
                        { icon: Rows3, label: t('adminSubQueuesShort' as TranslationKeys), value: formatLimit(plan.maxActiveQueuesPerBranch, unlimitedLabel, blockedLabel) },
                        { icon: Users, label: t('maxStaffShort'), value: formatLimit(plan.maxStaff, unlimitedLabel, blockedLabel) },
                        { icon: Ticket, label: t('adminSubTicketsShort' as TranslationKeys), value: formatLimit(plan.monthlyTicketsCap, unlimitedLabel, blockedLabel) },
                        { icon: BarChart3, label: t('adminSubAnalyticsShort' as TranslationKeys), value: analyticsShortLabel(plan.analyticsLevel) },
                        { icon: Globe, label: t('adminSubOnlineShort' as TranslationKeys), value: plan.onlineReservation ? t('active') : blockedLabel },
                        { icon: Footprints, label: t('adminSubWalkInShort' as TranslationKeys), value: plan.walkInReservation ? t('active') : blockedLabel },
                        { icon: Monitor, label: t('adminSubKiosksShort' as TranslationKeys), value: formatLimit(plan.maxKiosks, unlimitedLabel, blockedLabel) },
                        { icon: Printer, label: t('adminSubPrintersShort' as TranslationKeys), value: formatLimit(plan.maxPrinters, unlimitedLabel, blockedLabel) },
                        // 0.6.157 — AI poster service: monthly AI quota (templates
                        // are always unlimited) + custom image upload gate.
                        { icon: ImageIcon, label: t('adminSubPostersShort' as TranslationKeys), value: formatLimit(plan.aiPostersPerMonth, unlimitedLabel, blockedLabel) },
                        { icon: ImagePlus, label: t('adminSubPosterUploadsShort' as TranslationKeys), value: plan.posterImageUploads ? t('active') : blockedLabel },
                        { icon: Star, label: t('adminSubPriorityShort' as TranslationKeys), value: plan.priorityListing ? t('active') : blockedLabel },
                      ].map((row) => (
                        <div key={row.label} className="flex items-center gap-1.5 min-w-0">
                          <row.icon className="h-3.5 w-3.5 shrink-0 text-teal-600 dark:text-teal-400" />
                          <span className="text-[11px] text-muted-foreground truncate">{row.label}</span>
                          <span className="text-[11px] font-semibold text-foreground ms-auto truncate">{row.value}</span>
                        </div>
                      ))}
                    </div>

                    {/* Actions */}
                    <div className="flex items-center gap-2">
                      <Button
                        variant="outline"
                        className="h-11 min-h-[44px] flex-1 rounded-xl gap-1.5 border-teal-200 text-teal-700 hover:bg-teal-50 dark:border-teal-800 dark:text-teal-400 dark:hover:bg-teal-900/20"
                        onClick={() => openEditDialog(plan)}
                      >
                        <Pencil className="h-3.5 w-3.5" />
                        <span className="text-xs">{t('edit')}</span>
                      </Button>
                      <Button
                        variant="outline"
                        className={`h-11 min-h-[44px] flex-1 rounded-xl gap-1.5 ${
                          plan.isActive
                            ? 'border-amber-200 text-amber-700 hover:bg-amber-50 dark:border-amber-800 dark:text-amber-400 dark:hover:bg-amber-900/20'
                            : 'border-emerald-200 text-emerald-700 hover:bg-emerald-50 dark:border-emerald-800 dark:text-emerald-400 dark:hover:bg-emerald-900/20'
                        }`}
                        onClick={() => void handleToggleActive(plan)}
                      >
                        {plan.isActive ? <Ban className="h-3.5 w-3.5" /> : <CheckCircle2 className="h-3.5 w-3.5" />}
                        <span className="text-xs">{plan.isActive ? t('inactive') : t('active')}</span>
                      </Button>
                      <Button
                        variant="outline"
                        className="h-11 w-11 min-h-[44px] min-w-[44px] rounded-xl p-0 border-rose-200 text-rose-600 hover:bg-rose-50 dark:border-rose-800 dark:hover:bg-rose-900/20"
                        onClick={() => {
                          setDeleteTarget(plan);
                          setDeleteError(null);
                        }}
                        aria-label={`${t('delete')} ${plan.name}`}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              </motion.div>
            );
          })}
        </div>
      )}

      {/* ── Editor dialog ── */}
      <Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
        <DialogContent className="sm:max-w-3xl lg:max-w-4xl max-h-[92vh] flex flex-col p-0 gap-0">
          <DialogHeader className="px-4 sm:px-6 pt-5 pb-3 border-b shrink-0">
            <DialogTitle className="flex items-center gap-2 text-base sm:text-lg">
              <Crown className="h-5 w-5 text-emerald-600" />
              {editingPlan ? t('editPlan') : t('createPlan')}
            </DialogTitle>
            <DialogDescription className="text-xs">
              {editingPlan ? `${t('planName')}: ${editingPlan.name}` : t('adminSubEditorDesc' as TranslationKeys)}
            </DialogDescription>
          </DialogHeader>

          <div className="flex-1 min-h-0 overflow-y-auto px-4 sm:px-6 py-4 space-y-6">
            {/* ── 1. Identity ── */}
            <section className="space-y-3">
              <h3 className="text-xs font-bold uppercase tracking-wide text-emerald-700 dark:text-emerald-400">
                {t('adminSubIdentity' as TranslationKeys)}
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">{t('planName')}</Label>
                  <Input
                    value={formData.name}
                    onChange={(e) => setFormData((f) => ({ ...f, name: e.target.value.toUpperCase() }))}
                    placeholder="FREE"
                    className="h-11 min-h-[44px] rounded-xl font-mono uppercase"
                    dir="ltr"
                  />
                  <p className="text-[10px] text-muted-foreground">{t('adminSubNameKeyHint' as TranslationKeys)}</p>
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">{t('sortOrder')}</Label>
                  <Input
                    type="number"
                    value={formData.sortOrder}
                    onChange={(e) => setFormData((f) => ({ ...f, sortOrder: Math.trunc(Number(e.target.value)) || 0 }))}
                    className="h-11 min-h-[44px] rounded-xl"
                    inputMode="numeric"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">{t('displayName')}</Label>
                  <Input
                    value={formData.displayName}
                    onChange={(e) => setFormData((f) => ({ ...f, displayName: e.target.value }))}
                    className="h-11 min-h-[44px] rounded-xl"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">{t('displayNameAr')}</Label>
                  <Input
                    value={formData.displayNameAr}
                    onChange={(e) => setFormData((f) => ({ ...f, displayNameAr: e.target.value }))}
                    className="h-11 min-h-[44px] rounded-xl"
                    dir="rtl"
                  />
                </div>
                <div className="space-y-1.5 sm:col-span-2">
                  <Label className="text-xs text-muted-foreground">{t('displayNameFr')}</Label>
                  <Input
                    value={formData.displayNameFr}
                    onChange={(e) => setFormData((f) => ({ ...f, displayNameFr: e.target.value }))}
                    className="h-11 min-h-[44px] rounded-xl"
                    dir="ltr"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">{t('description')}</Label>
                  <Textarea
                    value={formData.description}
                    onChange={(e) => setFormData((f) => ({ ...f, description: e.target.value }))}
                    rows={2}
                    className="rounded-xl min-h-[44px]"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">{t('descriptionAr')}</Label>
                  <Textarea
                    value={formData.descriptionAr}
                    onChange={(e) => setFormData((f) => ({ ...f, descriptionAr: e.target.value }))}
                    rows={2}
                    className="rounded-xl min-h-[44px]"
                    dir="rtl"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">{t('descriptionFr')}</Label>
                  <Textarea
                    value={formData.descriptionFr}
                    onChange={(e) => setFormData((f) => ({ ...f, descriptionFr: e.target.value }))}
                    rows={2}
                    className="rounded-xl min-h-[44px]"
                    dir="ltr"
                  />
                </div>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <ToggleRow
                  label={`${t('active')} — ${t('planActiveDesc')}`}
                  checked={formData.isActive}
                  onChange={(v) => setFormData((f) => ({ ...f, isActive: v }))}
                />
                <ToggleRow
                  label={t('adminSubEnterprisePlan' as TranslationKeys)}
                  checked={formData.isEnterprise}
                  onChange={(v) => setFormData((f) => ({ ...f, isEnterprise: v }))}
                />
              </div>
            </section>

            {/* ── 2. Pricing ── */}
            <section className="space-y-3">
              <h3 className="text-xs font-bold uppercase tracking-wide text-emerald-700 dark:text-emerald-400">
                {t('pricing')}
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">{t('planPrice')}</Label>
                  <Input
                    type="number"
                    min={0}
                    value={formData.price}
                    onChange={(e) => setFormData((f) => ({ ...f, price: Math.max(0, Number(e.target.value) || 0) }))}
                    className="h-11 min-h-[44px] rounded-xl"
                    inputMode="decimal"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">{t('adminSubCurrency' as TranslationKeys)}</Label>
                  <Select
                    value={formData.currency}
                    onValueChange={(v) => setFormData((f) => ({ ...f, currency: v }))}
                  >
                    <SelectTrigger className="h-11 min-h-[44px] rounded-xl">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="DZD">DZD</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label className="text-xs text-muted-foreground">{t('billingCycle')}</Label>
                  <Select
                    value={formData.billingCycle}
                    onValueChange={(v) => setFormData((f) => ({ ...f, billingCycle: v as BillingCycle }))}
                  >
                    <SelectTrigger className="h-11 min-h-[44px] rounded-xl">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="MONTHLY">{t('monthly')}</SelectItem>
                      <SelectItem value="YEARLY">{t('yearly')}</SelectItem>
                      <SelectItem value="ONE_TIME">{t('oneTime')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              </div>
            </section>

            {/* ── 3. Benefits grid ── */}
            <section className="space-y-3">
              <h3 className="text-xs font-bold uppercase tracking-wide text-emerald-700 dark:text-emerald-400">
                {t('planLimits')}
              </h3>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                {NUMERIC_LIMIT_FIELDS.map((field) => (
                  <LimitField
                    key={field.key}
                    label={t(field.labelKey as TranslationKeys)}
                    value={formData[field.key]}
                    onChange={(v) => setFormData((f) => ({ ...f, [field.key]: v }))}
                    unlimitedLabel={unlimitedLabel}
                    blockedLabel={blockedLabel}
                    hint={field.hintKey ? t(field.hintKey as TranslationKeys) : undefined}
                  />
                ))}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1">
                {TOGGLE_FIELDS.map((field) => (
                  <ToggleRow
                    key={String(field.key)}
                    label={t(field.labelKey as TranslationKeys)}
                    checked={!!formData[field.key]}
                    onChange={(v) => setFormData((f) => ({ ...f, [field.key]: v }))}
                    hint={field.hintKey ? t(field.hintKey as TranslationKeys) : undefined}
                  />
                ))}
              </div>
              {/* Analytics level — 4-option segmented select */}
              <div className="space-y-1.5 pt-1">
                <Label className="text-xs text-muted-foreground">{t('adminSubAnalyticsLevel' as TranslationKeys)}</Label>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                  {ANALYTICS_LEVELS.map((level) => (
                    <Button
                      key={level.value}
                      type="button"
                      variant={formData.analyticsLevel === level.value ? 'default' : 'outline'}
                      className={`h-11 min-h-[44px] rounded-xl text-xs ${
                        formData.analyticsLevel === level.value
                          ? 'bg-teal-600 hover:bg-teal-700 text-white'
                          : ''
                      }`}
                      onClick={() => setFormData((f) => ({ ...f, analyticsLevel: level.value }))}
                    >
                      {t(level.labelKey as TranslationKeys)}
                    </Button>
                  ))}
                </div>
                <p className="text-[10px] text-muted-foreground">
                  {t((ANALYTICS_LEVELS.find((l) => l.value === formData.analyticsLevel)?.descKey ?? 'adminSubAnalyticsNoneDesc') as TranslationKeys)}
                </p>
              </div>
            </section>

            {/* ── 4. Multi-month discounts ── */}
            <section className="space-y-3">
              <h3 className="text-xs font-bold uppercase tracking-wide text-emerald-700 dark:text-emerald-400">
                {t('adminSubDiscounts' as TranslationKeys)}
              </h3>
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                {DISCOUNT_FIELDS.map((field) => (
                  <div key={String(field.key)} className="space-y-1.5">
                    <Label className="text-xs text-muted-foreground">{t(field.labelKey as TranslationKeys)}</Label>
                    <div className="relative">
                      <Input
                        type="number"
                        min={0}
                        max={100}
                        value={formData[field.key] as number}
                        onChange={(e) => setFormData((f) => ({ ...f, [field.key]: clampPercent(Number(e.target.value)) }))}
                        className="h-11 min-h-[44px] rounded-xl pe-7"
                        inputMode="numeric"
                      />
                      <span className="absolute end-3 top-1/2 -translate-y-1/2 text-xs text-muted-foreground pointer-events-none">%</span>
                    </div>
                  </div>
                ))}
              </div>
              {maxDiscount > 0 && (
                <div className="flex items-center justify-between gap-2 text-xs rounded-lg bg-emerald-50/60 dark:bg-emerald-900/10 border border-emerald-200/60 dark:border-emerald-800/60 px-3 py-2.5">
                  <span className="text-muted-foreground">
                    {t('adminSubEffectiveMonthly' as TranslationKeys, { d: String(maxDiscount) })}
                  </span>
                  <span className="font-bold text-emerald-700 dark:text-emerald-400" dir="ltr">
                    {effectiveMonthly.toLocaleString(undefined, { maximumFractionDigits: 2 })} {formData.currency || 'DZD'}
                  </span>
                </div>
              )}
            </section>
          </div>

          <DialogFooter className="px-4 sm:px-6 py-3 border-t shrink-0">
            <Button variant="outline" onClick={() => setDialogOpen(false)} disabled={saving} className="min-h-[44px] rounded-xl">
              {t('cancel')}
            </Button>
            <Button
              className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl min-h-[44px]"
              onClick={() => void handleSave()}
              disabled={saving}
            >
              {saving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4 me-1.5" />}
              {t('save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Delete confirmation (409 message surfaced inline) ── */}
      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => {
          if (!open) {
            setDeleteTarget(null);
            setDeleteError(null);
          }
        }}
      >
        <AlertDialogContent className="sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2 text-rose-600">
              <Trash2 className="h-5 w-5" />
              {t('deletePlan')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget ? `${t('confirmDeletePlan')} "${localizedDisplayName(deleteTarget)}"?` : ''}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteError && (
            <div className="flex items-start gap-2 rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-900/20 p-3 text-xs text-rose-700 dark:text-rose-400">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <span className="break-words">{deleteError}</span>
            </div>
          )}
          <AlertDialogFooter className="flex-col gap-2 sm:flex-row">
            <AlertDialogCancel disabled={deleting} className="w-full rounded-xl h-11">
              {t('cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void handleDelete();
              }}
              disabled={deleting}
              className="w-full bg-rose-600 hover:bg-rose-700 text-white rounded-xl h-11"
            >
              {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : t('delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
