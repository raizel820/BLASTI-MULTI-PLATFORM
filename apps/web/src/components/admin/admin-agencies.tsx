'use client'
import { apiFetch } from '@/lib/api-fetch';;

import { useState, useEffect } from 'react';
import { useLanguage } from '@/hooks/use-language';
import { apiErrorText } from '@/lib/api-error-i18n';
// 0.6.158 — categories come from the AGENCY CATEGORIES MANAGER dictionary
// (live rows), never a hardcoded inline array.
import { useAgencyCategories } from '@/hooks/use-agency-categories';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Label } from '@/components/ui/label';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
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
import {
  ArrowLeftRight,
  Building2,
  Plus,
  Search,
  Ban,
  CheckCircle2,
  Trash2,
  Loader2,
  Filter,
  Clock,
  CalendarClock,
  AlertTriangle,
  Infinity as InfinityIcon,
  Info,
} from 'lucide-react';
import { toast } from 'sonner';
import { motion } from 'framer-motion';
import type { TranslationKeys } from '@/i18n';
import { translateCategory } from '@/lib/enum-i18n';

interface Agency {
  id: string;
  name: string;
  category: string;
  plan: string;
  status: string;
  // Real fields returned by /api/admin/agencies. The legacy `plan` / `status`
  // aliases above are kept for backward-compat with code that hasn't migrated.
  subscriptionTier?: string;
  subscriptionStatus?: string;
  subscriptionStartsAt?: string | null;
  subscriptionExpiresAt?: string | null;
  subscriptionPlanId?: string | null;
  createdAt: string;
  workingHoursStart?: string;
  workingHoursEnd?: string;
}

/** Slim plan shape for the change-subscription-plan picker (0.6.142). */
interface SubscriptionPlanLite {
  id: string;
  name: string;
  displayName: string;
  displayNameAr?: string | null;
  displayNameFr?: string | null;
  price: number;
  currency: string;
  billingCycle: string;
  maxBranches: number;
  maxStaff: number;
  monthlyTicketsCap: number;
  maxCountersPerBranch?: number;
  isActive: boolean;
  isEnterprise: boolean;
  sortOrder: number;
}

/** Quick-pick months for extend / plan-change (0.6.142 contract). */
const MONTH_OPTIONS = [1, 3, 6, 12, 24, 36] as const;

/** -1 → "Unlimited", 0 → "Blocked", else the number (0.6.142 contract). */
function formatLimitValue(
  value: number | null | undefined,
  unlimitedLabel: string,
  blockedLabel: string,
): string {
  if (value === null || value === undefined) return '—';
  if (value === -1) return unlimitedLabel;
  if (value === 0) return blockedLabel;
  return String(value);
}

const statusOptions = [
  { value: 'ALL', key: 'all' as TranslationKeys },
  { value: 'ACTIVE', key: 'active' as TranslationKeys },
  { value: 'SUSPENDED', key: 'inactive' as TranslationKeys },
];

// 0.6.158 — the category list is the LIVE dictionary from the categories
// manager (built-ins + customs, sortOrder order). Built below in the
// component via useAgencyCategories(); labels are localized per row.

export function AdminAgencies() {
  const { t, lang } = useLanguage();
  // 0.6.158 — live agency categories (dictionary manager = single source).
  const { categories: agencyCategoryRows } = useAgencyCategories();
  const localizedCategoryLabel = (row: { slug: string; name: string; nameAr?: string | null; nameFr?: string | null; icon?: string | null }) => {
    const base = lang === 'ar' ? (row.nameAr || row.name) : lang === 'fr' ? (row.nameFr || row.name) : row.name;
    return row.icon ? `${row.icon} ${base}` : base;
  };
  const categoryOptions: { value: string; label: string }[] = agencyCategoryRows.map((row) => ({
    value: row.slug,
    label: localizedCategoryLabel(row),
  }));
  const [agencies, setAgencies] = useState<Agency[]>([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [categoryFilter, setCategoryFilter] = useState('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  // Delete confirmation state
  const [actionLoading, setActionLoading] = useState<string | null>(null);
  const [deleteConfirmId, setDeleteConfirmId] = useState<string | null>(null);

  // Create dialog
  const [createOpen, setCreateOpen] = useState(false);
  const [newName, setNewName] = useState('');
  const [newCategory, setNewCategory] = useState('CLINIC');
  const [creating, setCreating] = useState(false);

  // ── Extend subscription dialog state (0.6.142 rebuild: months OR days,
  // amount in DZD billed, invoice note) ──
  const [extendTarget, setExtendTarget] = useState<Agency | null>(null);
  const [extendOpen, setExtendOpen] = useState(false);
  const [extendMode, setExtendMode] = useState<'months' | 'days'>('months');
  const [extendMonths, setExtendMonths] = useState(1);
  const [extendDays, setExtendDays] = useState(30);
  const [extendAmount, setExtendAmount] = useState(0);
  const [extendNote, setExtendNote] = useState('');
  const [extending, setExtending] = useState(false);

  // ── Change subscription plan dialog state (0.6.142) ──
  const [changeTarget, setChangeTarget] = useState<Agency | null>(null);
  const [changeOpen, setChangeOpen] = useState(false);
  const [planOptions, setPlanOptions] = useState<SubscriptionPlanLite[]>([]);
  const [plansLoading, setPlansLoading] = useState(false);
  const [plansError, setPlansError] = useState<string | null>(null);
  const [selectedPlanId, setSelectedPlanId] = useState('');
  const [changeMonths, setChangeMonths] = useState(1);
  const [changeAmount, setChangeAmount] = useState(0);
  const [changeNote, setChangeNote] = useState('');
  const [changing, setChanging] = useState(false);

  useEffect(() => {
    fetchAgencies();
  }, []);

  const fetchAgencies = async () => {
    setLoading(true);
    try {
      const res = await apiFetch('/api/admin/agencies');
      if (res.ok) {
        const data = await res.json();
        setAgencies(data.agencies ?? []);
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setLoading(false);
    }
  };

  const handleDeleteClick = (id: string) => {
    setDeleteConfirmId(id);
  };

  const handleConfirmDelete = async () => {
    if (!deleteConfirmId) return;
    await handleAction(deleteConfirmId, 'delete');
    setDeleteConfirmId(null);
  };

  const handleAction = async (id: string, action: 'suspend' | 'activate' | 'delete') => {
    setActionLoading(`${id}-${action}`);
    try {
      const res = await apiFetch(`/api/admin/agencies/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      });
      if (res.ok) {
        toast.success(t('success'));
        fetchAgencies();
      } else {
        const data = await res.json();
        toast.error(data.error ? apiErrorText(data.error, lang) : t('error'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setActionLoading(null);
    }
  };

  const handleCreate = async () => {
    if (!newName.trim()) {
      toast.error(t('requiredField'));
      return;
    }
    setCreating(true);
    try {
      const res = await apiFetch('/api/admin/agencies', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: newName.trim(), category: newCategory }),
      });
      if (res.ok) {
        toast.success(t('success'));
        setCreateOpen(false);
        setNewName('');
        fetchAgencies();
      } else {
        const data = await res.json();
        toast.error(data.error ? apiErrorText(data.error, lang) : t('error'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setCreating(false);
    }
  };

  // ─── Subscription helpers (0.6.142 rebuild) ─────────────────────────────
  const unlimitedLabel = t('unlimited');
  const blockedLabel = t('adminSubBlocked' as TranslationKeys);

  const tierLabel = (agency: Agency) => {
    const tier = (agency.subscriptionTier || agency.plan || 'BASIC').toUpperCase();
    if (tier === 'PREMIUM') return t('premiumPlan');
    if (tier === 'BASIC') return t('basicPlan');
    return tier;
  };

  const statusBadge = (agency: Agency) => {
    const s = agency.subscriptionStatus || agency.status;
    const cls =
      s === 'ACTIVE'
        ? 'text-[10px] bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400 border-emerald-200'
        : s === 'EXPIRED'
          ? 'text-[10px] bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-400 border-red-200'
          : s === 'PENDING'
            ? 'text-[10px] bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400 border-amber-200'
            : 'text-[10px] bg-gray-50 text-gray-700 dark:bg-gray-900/30 dark:text-gray-400 border-gray-200';
    const label =
      s === 'ACTIVE' ? t('active') : s === 'EXPIRED' ? t('expired') : s === 'PENDING' ? t('pending') : t('inactive');
    return (
      <Badge variant="outline" className={cls}>
        {label}
      </Badge>
    );
  };

  const cycleLabel = (cycle: string) => {
    switch (cycle) {
      case 'MONTHLY': return t('monthly');
      case 'YEARLY': return t('yearly');
      case 'ONE_TIME': return t('oneTime');
      default: return cycle;
    }
  };

  const cycleDefaultMonths = (cycle: string) => (cycle === 'YEARLY' ? 12 : 1);

  const localizedPlanName = (p: SubscriptionPlanLite) => {
    if (lang === 'ar' && p.displayNameAr) return p.displayNameAr;
    if (lang === 'fr' && p.displayNameFr) return p.displayNameFr;
    return p.displayName || p.name;
  };

  const currentPlanOf = (agency: Agency | null): SubscriptionPlanLite | null =>
    agency?.subscriptionPlanId
      ? planOptions.find((p) => p.id === agency.subscriptionPlanId) ?? null
      : null;

  /** UPGRADE / DOWNGRADE / SAME vs the agency's current plan (sortOrder, then price). */
  const directionFor = (candidate: SubscriptionPlanLite): 'UPGRADE' | 'DOWNGRADE' | 'SAME' | null => {
    const current = currentPlanOf(changeTarget);
    if (!current || !changeTarget) return null;
    if (candidate.id === current.id) return 'SAME';
    const so = (a: SubscriptionPlanLite) => a.sortOrder ?? 0;
    const pr = (a: SubscriptionPlanLite) => a.price ?? 0;
    if (so(candidate) !== so(current)) return so(candidate) > so(current) ? 'UPGRADE' : 'DOWNGRADE';
    if (pr(candidate) !== pr(current)) return pr(candidate) > pr(current) ? 'UPGRADE' : 'DOWNGRADE';
    return 'SAME';
  };

  const benefitLine = (p: SubscriptionPlanLite) => {
    const fmt = (n: number | null | undefined) => formatLimitValue(n, unlimitedLabel, blockedLabel);
    return [
      `${fmt(p.maxBranches)} ${t('maxBranchesShort')}`,
      `${fmt(p.maxCountersPerBranch)} ${t('adminSubCountersShort' as TranslationKeys)}`,
      `${fmt(p.maxStaff)} ${t('maxStaffShort')}`,
      `${fmt(p.monthlyTicketsCap)} ${t('adminSubTicketsShort' as TranslationKeys)}`,
    ].join(' · ');
  };

  // ─── Extend subscription (0.6.142) ──────────────────────────────────────
  // Posts /api/admin/agencies/:id/extend-subscription with { months | days,
  // amount, note } — months extend from the current expiry date (or now if
  // already expired). amount = DZD billed (0 = complimentary), note is free
  // text shown on the generated invoice.
  const openExtendDialog = (agency: Agency) => {
    setExtendTarget(agency);
    setExtendMode('months');
    setExtendMonths(1);
    setExtendDays(30);
    setExtendAmount(0);
    setExtendNote('');
    setExtendOpen(true);
  };

  const handleExtend = async () => {
    if (!extendTarget) return;
    const durationOk = extendMode === 'months' ? extendMonths > 0 : extendDays > 0;
    if (!durationOk) {
      toast.error(t('requiredField'));
      return;
    }
    setExtending(true);
    try {
      const body: Record<string, unknown> = { amount: Number(extendAmount) || 0 };
      if (extendNote.trim()) body.note = extendNote.trim();
      if (extendMode === 'months') body.months = extendMonths;
      else body.days = extendDays;

      const res = await apiFetch(`/api/admin/agencies/${extendTarget.id}/extend-subscription`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const data = await res.json();
        toast.success(t('subscriptionExtended'));
        if (data?.invoice?.displayNumber) {
          toast.success(t('adminSubInvoiceCreated' as TranslationKeys, { number: String(data.invoice.displayNumber) }));
        }
        // Surface the new expiry date (and remaining days) for confirmation
        if (data?.subscriptionExpiresAt) {
          try {
            const d = new Date(data.subscriptionExpiresAt).toLocaleDateString(
              lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-DZ' : 'en-US',
              { year: 'numeric', month: 'short', day: 'numeric' },
            );
            const days =
              typeof data.daysRemaining === 'number'
                ? ` · ${data.daysRemaining} ${t('daysRemaining')}`
                : '';
            toast.info(`${t('currentExpiry')}: ${d}${days}`);
          } catch {
            /* ignore */
          }
        }
        setExtendOpen(false);
        setExtendTarget(null);
        fetchAgencies();
      } else {
        let msg = t('error');
        try {
          const errData = await res.json();
          if (errData?.error) msg = apiErrorText(String(errData.error), lang);
        } catch { /* no body */ }
        toast.error(msg);
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setExtending(false);
    }
  };

  // ─── Change subscription plan (0.6.142) ─────────────────────────────────
  // POST /api/admin/agencies/:id/change-subscription-plan { planId, months?,
  // amount?, note? } → { success, direction, invoice }.
  const fetchPlanOptions = async () => {
    setPlansLoading(true);
    setPlansError(null);
    try {
      const res = await apiFetch('/api/admin/subscription-plans');
      if (res.ok) {
        const data = await res.json();
        const rows: SubscriptionPlanLite[] = Array.isArray(data?.plans) ? data.plans : [];
        // Active + non-enterprise plans first, then by sort order.
        rows.sort((a, b) => {
          const aOk = a.isActive && !a.isEnterprise ? 0 : 1;
          const bOk = b.isActive && !b.isEnterprise ? 0 : 1;
          return aOk - bOk || (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || (a.price ?? 0) - (b.price ?? 0);
        });
        setPlanOptions(rows);
      } else {
        let msg = t('error');
        try {
          const errData = await res.json();
          if (errData?.error) msg = apiErrorText(String(errData.error), lang);
        } catch { /* no body */ }
        setPlansError(msg);
      }
    } catch {
      setPlansError(t('error'));
    } finally {
      setPlansLoading(false);
    }
  };

  const openChangeDialog = (agency: Agency) => {
    setChangeTarget(agency);
    setSelectedPlanId(agency.subscriptionPlanId || '');
    setChangeMonths(1);
    setChangeAmount(0);
    setChangeNote('');
    setChangeOpen(true);
    void fetchPlanOptions();
  };

  const handleChangePlan = async () => {
    if (!changeTarget || !selectedPlanId) return;
    const selected = planOptions.find((p) => p.id === selectedPlanId) ?? null;
    setChanging(true);
    try {
      const body: Record<string, unknown> = {
        planId: selectedPlanId,
        amount: Number(changeAmount) || 0,
      };
      if (changeNote.trim()) body.note = changeNote.trim();
      if (selected && selected.billingCycle !== 'ONE_TIME') body.months = changeMonths;

      const res = await apiFetch(`/api/admin/agencies/${changeTarget.id}/change-subscription-plan`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (res.ok) {
        const data = await res.json();
        toast.success(t('adminSubPlanChanged' as TranslationKeys));
        if (data?.direction === 'UPGRADE') toast.info(t('upgrade'));
        else if (data?.direction === 'DOWNGRADE') toast.info(t('downgrade'));
        if (data?.invoice?.displayNumber) {
          toast.success(t('adminSubInvoiceCreated' as TranslationKeys, { number: String(data.invoice.displayNumber) }));
        }
        setChangeOpen(false);
        setChangeTarget(null);
        fetchAgencies();
      } else {
        let msg = t('error');
        try {
          const errData = await res.json();
          if (errData?.error) msg = apiErrorText(String(errData.error), lang);
        } catch { /* no body */ }
        toast.error(msg);
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setChanging(false);
    }
  };

  // ─── Expiry helpers ─────────────────────────────────────────────────────
  const getDaysRemaining = (agency: Agency): number | null => {
    if (!agency.subscriptionExpiresAt) return null;
    const diffMs = new Date(agency.subscriptionExpiresAt).getTime() - Date.now();
    return Math.max(0, Math.ceil(diffMs / (1000 * 60 * 60 * 24)));
  };

  const isExpired = (agency: Agency): boolean => {
    if (!agency.subscriptionExpiresAt) return false;
    return new Date(agency.subscriptionExpiresAt) < new Date();
  };

  const formatExpiryDate = (dateStr: string | null | undefined) => {
    if (!dateStr) return '';
    try {
      return new Date(dateStr).toLocaleDateString(
        lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-DZ' : 'en-US',
        { year: 'numeric', month: 'short', day: 'numeric' },
      );
    } catch {
      return dateStr;
    }
  };

  const filteredAgencies = agencies.filter((a) => {
    const matchStatus = statusFilter === 'ALL' || a.status === statusFilter;
    const matchCategory = categoryFilter === 'ALL' || a.category.toUpperCase() === categoryFilter;
    const query = searchQuery.toLowerCase().trim();
    const matchSearch = !query || a.name.toLowerCase().includes(query);
    return matchStatus && matchCategory && matchSearch;
  });

  const getCategoryLabel = (cat: string) => translateCategory(cat, t);

  return (
    <div className="p-4 lg:p-6 space-y-5">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-foreground">{t('agencyManagement')}</h1>
        <Button
          size="sm"
          className="bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg h-9"
          onClick={() => setCreateOpen(true)}
        >
          <Plus className="h-4 w-4 me-1.5" />
          {t('createAgency')}
        </Button>
      </div>

      {/* Search & Filter */}
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 dark:border-gray-800/50 dark:backdrop-blur-sm dark:shadow-gray-900/50">
        <CardContent className="p-4 space-y-3">
          <div className="relative">
            <Search className="absolute start-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
            <Input
              placeholder={t('search')}
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              className="ps-10 h-10 rounded-xl"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            {/* Category Filters */}
            <button
              onClick={() => setCategoryFilter('ALL')}
              className={`px-3 py-1.5 rounded-full text-xs font-medium transition-all duration-200 ${
                categoryFilter === 'ALL'
                  ? 'filter-chip-active'
                  : 'bg-gray-100 dark:bg-gray-800 text-muted-foreground hover:bg-gray-200 dark:hover:bg-gray-700'
              }`}
            >
              {t('all')}
            </button>
            {categoryOptions.map((opt) => (
              <button
                key={opt.value}
                onClick={() => setCategoryFilter(opt.value)}
                className={`px-3 py-1.5 rounded-full text-xs font-medium transition-all duration-200 ${
                  categoryFilter === opt.value
                    ? 'filter-chip-active'
                    : 'bg-gray-100 dark:bg-gray-800 text-muted-foreground hover:bg-gray-200 dark:hover:bg-gray-700'
                }`}
              >
                {opt.label}
              </button>
            ))}
          </div>
          <div className="flex gap-2">
            {statusOptions.map((opt) => (
              <button
                key={opt.value}
                onClick={() => setStatusFilter(opt.value)}
                className={`px-3 py-2 rounded-lg text-xs font-medium transition-all duration-200 min-h-10 ${
                  statusFilter === opt.value
                    ? 'bg-emerald-600 text-white shadow-md shadow-emerald-500/20'
                    : 'bg-gray-100 dark:bg-gray-800 text-muted-foreground hover:bg-gray-200 dark:hover:bg-gray-700'
                }`}
              >
                {t(opt.key)}
              </button>
            ))}
          </div>
        </CardContent>
      </Card>

      {/* Agencies List */}
      {loading ? (
        <div className="space-y-3">
          {[...Array(5)].map((_, i) => (
            <Skeleton key={i} className="h-20 rounded-2xl" />
          ))}
        </div>
      ) : filteredAgencies.length === 0 ? (
        <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 dark:border-gray-800/50 dark:backdrop-blur-sm dark:shadow-gray-900/50">
          <CardContent className="py-16 text-center">
            <Building2 className="h-12 w-12 text-muted-foreground mx-auto mb-3" />
            <p className="text-muted-foreground">{t('noData')}</p>
          </CardContent>
        </Card>
      ) : (
        <div className="space-y-3">
          {filteredAgencies.map((agency, idx) => (
            <motion.div
              key={agency.id}
              initial={{ opacity: 0, y: 10 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ delay: idx * 0.03 }}
            >
              <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 dark:border-gray-800/50 dark:backdrop-blur-sm dark:shadow-gray-900/50 hover:shadow-md hover:-translate-y-0.5 transition-all duration-200">
                <CardContent className="p-4">
                  <div className="flex flex-col sm:flex-row sm:items-center gap-3">
                    <div className="flex items-center gap-3 flex-1">
                      <div className={`h-11 w-11 rounded-xl flex items-center justify-center flex-shrink-0 ${
                        (agency.subscriptionStatus || agency.status) === 'ACTIVE'
                          ? 'bg-gradient-to-br from-emerald-200 to-emerald-300 dark:from-emerald-900/40 dark:to-emerald-800/40 shadow-sm'
                          : (agency.subscriptionStatus || agency.status) === 'EXPIRED'
                            ? 'bg-gradient-to-br from-red-200 to-rose-300 dark:from-red-900/40 dark:to-rose-800/40 shadow-sm'
                            : 'bg-gradient-to-br from-amber-200 to-amber-300 dark:from-amber-900/40 dark:to-amber-800/40 shadow-sm'
                      }`}>
                        <Building2 className={`h-5 w-5 ${
                          (agency.subscriptionStatus || agency.status) === 'ACTIVE'
                            ? 'text-emerald-600 dark:text-emerald-400'
                            : (agency.subscriptionStatus || agency.status) === 'EXPIRED'
                              ? 'text-red-600 dark:text-red-400'
                              : 'text-amber-600 dark:text-amber-400'
                        }`} />
                      </div>
                      <div className="min-w-0 flex-1">
                        <p className="text-sm font-semibold text-foreground truncate">
                          {agency.name}
                        </p>
                        <div className="flex items-center gap-2 flex-wrap mt-0.5">
                          <Badge variant="secondary" className="text-[10px]">
                            {getCategoryLabel(agency.category)}
                          </Badge>
                          <Badge variant="outline" className="text-[10px]">
                            {(agency.subscriptionTier || agency.plan || 'BASIC') === 'PREMIUM' ? t('premiumPlan') : t('basicPlan')}
                          </Badge>
                          <Badge
                            variant="outline"
                            className={
                              (agency.subscriptionStatus || agency.status) === 'ACTIVE'
                                ? 'text-[10px] bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400 border-emerald-200'
                                : (agency.subscriptionStatus || agency.status) === 'EXPIRED'
                                  ? 'text-[10px] bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-400 border-red-200'
                                  : (agency.subscriptionStatus || agency.status) === 'PENDING'
                                    ? 'text-[10px] bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400 border-amber-200'
                                    : 'text-[10px] bg-gray-50 text-gray-700 dark:bg-gray-900/30 dark:text-gray-400 border-gray-200'
                            }
                          >
                            {(agency.subscriptionStatus || agency.status) === 'ACTIVE'
                              ? t('active')
                              : (agency.subscriptionStatus || agency.status) === 'EXPIRED'
                                ? t('expired')
                                : (agency.subscriptionStatus || agency.status) === 'PENDING'
                                  ? t('pending')
                                  : t('inactive')}
                          </Badge>
                          {/* Expiry badge */}
                          {(() => {
                            const expired = isExpired(agency);
                            const days = getDaysRemaining(agency);
                            if (expired) {
                              return (
                                <Badge
                                  variant="outline"
                                  className="text-[10px] bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-400 border-red-200"
                                >
                                  <AlertTriangle className="h-2.5 w-2.5 me-0.5" />
                                  {t('expired')}
                                </Badge>
                              );
                            }
                            if (days === null) {
                              // No expiry date set (e.g. ONE_TIME plan, or never activated)
                              if (agency.subscriptionExpiresAt === null) {
                                return (
                                  <Badge
                                    variant="outline"
                                    className="text-[10px] bg-sky-50 text-sky-700 dark:bg-sky-900/30 dark:text-sky-400 border-sky-200"
                                  >
                                    <InfinityIcon className="h-2.5 w-2.5 me-0.5" />
                                    {lang === 'ar' ? 'بلا انتهاء' : lang === 'fr' ? 'Illimité' : 'No expiry'}
                                  </Badge>
                                );
                              }
                              return null;
                            }
                            if (days <= 7) {
                              return (
                                <Badge
                                  variant="outline"
                                  className="text-[10px] bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400 border-amber-200"
                                >
                                  <Clock className="h-2.5 w-2.5 me-0.5" />
                                  {days} {t('daysRemaining')}
                                </Badge>
                              );
                            }
                            return (
                              <Badge
                                variant="outline"
                                className="text-[10px] bg-emerald-50 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400 border-emerald-200"
                              >
                                <Clock className="h-2.5 w-2.5 me-0.5" />
                                {days} {t('daysRemaining')}
                              </Badge>
                            );
                          })()}
                          {agency.subscriptionExpiresAt && (
                            <span className="text-[10px] text-muted-foreground flex items-center gap-0.5" dir="ltr">
                              <CalendarClock className="h-2.5 w-2.5" />
                              {formatExpiryDate(agency.subscriptionExpiresAt)}
                            </span>
                          )}
                          {agency.workingHoursStart && agency.workingHoursEnd && (
                            <span className="text-[10px] text-muted-foreground flex items-center gap-0.5" dir="ltr">
                              <Clock className="h-2.5 w-2.5" />
                              {agency.workingHoursStart}-{agency.workingHoursEnd}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 sm:ms-auto flex-wrap">
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 px-3 border-emerald-200 text-emerald-600 hover:bg-emerald-50 dark:border-emerald-800 dark:hover:bg-emerald-900/20"
                        onClick={() => openExtendDialog(agency)}
                        disabled={!!actionLoading || extending}
                        title={t('extendSubscription')}
                      >
                        <CalendarClock className="h-3.5 w-3.5 me-1" />
                        <span className="hidden sm:inline">{t('extendSubscription')}</span>
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 px-3 border-teal-200 text-teal-700 hover:bg-teal-50 dark:border-teal-800 dark:text-teal-400 dark:hover:bg-teal-900/20"
                        onClick={() => openChangeDialog(agency)}
                        disabled={!!actionLoading || changing}
                        title={t('adminSubChangePlan' as TranslationKeys)}
                      >
                        <ArrowLeftRight className="h-3.5 w-3.5 me-1" />
                        <span className="hidden sm:inline">{t('adminSubChangePlan' as TranslationKeys)}</span>
                      </Button>
                      {(agency.subscriptionStatus || agency.status) === 'ACTIVE' ? (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-8 px-3 border-amber-200 text-amber-600 hover:bg-amber-50 dark:border-amber-800 dark:hover:bg-amber-900/20"
                          onClick={() => handleAction(agency.id, 'suspend')}
                          disabled={!!actionLoading}
                        >
                          <Ban className="h-3.5 w-3.5 me-1" />
                          {t('suspendAgency')}
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-8 px-3 border-emerald-200 text-emerald-600 hover:bg-emerald-50 dark:border-emerald-800 dark:hover:bg-emerald-900/20"
                          onClick={() => handleAction(agency.id, 'activate')}
                          disabled={!!actionLoading}
                        >
                          <CheckCircle2 className="h-3.5 w-3.5 me-1" />
                          {t('active')}
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-8 w-8 p-0 border-red-200 text-red-600 hover:bg-red-50 dark:border-red-800 dark:hover:bg-red-900/20"
                        onClick={() => handleDeleteClick(agency.id)}
                        disabled={!!actionLoading}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  </div>
                </CardContent>
              </Card>
            </motion.div>
          ))}
        </div>
      )}

      {/* Delete Confirmation Dialog */}
      <AlertDialog open={!!deleteConfirmId} onOpenChange={(open) => { if (!open) setDeleteConfirmId(null); }}>
        <AlertDialogContent className="sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle className="flex items-center gap-2 text-red-600">
              <Trash2 className="h-5 w-5" />
              {t('deleteAgency')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {t('confirmDeleteAgency')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="flex-col gap-2 sm:flex-row">
            <AlertDialogCancel className="w-full rounded-xl h-10">
              {t('cancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              onClick={handleConfirmDelete}
              className="w-full bg-red-600 hover:bg-red-700 text-white rounded-xl h-10"
            >
              {t('delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Create Agency Dialog */}
      <Dialog open={createOpen} onOpenChange={setCreateOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('createAgency')}</DialogTitle>
            <DialogDescription className="sr-only">{t('createAgency')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-4 py-2">
            <div className="space-y-2">
              <Label>{t('agencyName')}</Label>
              <Input
                value={newName}
                onChange={(e) => setNewName(e.target.value)}
                placeholder={t('agencyName')}
                className="h-11"
              />
            </div>
            <div className="space-y-2">
              <Label>{t('agencyCategory')}</Label>
              <Select value={newCategory} onValueChange={setNewCategory}>
                <SelectTrigger className="h-11">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {categoryOptions.map((opt) => (
                    <SelectItem key={opt.value} value={opt.value}>
                      {opt.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setCreateOpen(false)}>
              {t('cancel')}
            </Button>
            <Button
              className="bg-emerald-600 hover:bg-emerald-700 text-white"
              onClick={handleCreate}
              disabled={creating}
            >
              {creating ? <Loader2 className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4 me-1.5" />}
              {t('createAgency')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Extend Subscription Dialog (0.6.142 rebuild) ── */}
      <Dialog
        open={extendOpen}
        onOpenChange={(open) => {
          setExtendOpen(open);
          if (!open) setExtendTarget(null);
        }}
      >
        <DialogContent className="sm:max-w-lg max-h-[92vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <CalendarClock className="h-5 w-5 text-emerald-600" />
              {t('extendSubscription')}
            </DialogTitle>
            <DialogDescription>{t('adminSubExtendDesc' as TranslationKeys)}</DialogDescription>
          </DialogHeader>

          {extendTarget && (
            <div className="space-y-4 py-2">
              {/* ── Subscription summary (tier / status / dates / days) ── */}
              <div className="rounded-xl border border-border/50 bg-muted/30 p-3 space-y-2">
                <div className="flex items-center gap-2">
                  <Building2 className="h-4 w-4 text-muted-foreground shrink-0" />
                  <p className="text-sm font-semibold text-foreground truncate">{extendTarget.name}</p>
                </div>
                <div className="flex items-center gap-2 flex-wrap">
                  <Badge variant="outline" className="text-[10px]">
                    {tierLabel(extendTarget)}
                  </Badge>
                  {statusBadge(extendTarget)}
                </div>
                <div className="grid grid-cols-3 gap-2 pt-1.5 border-t border-border/30">
                  <div>
                    <p className="text-[10px] text-muted-foreground">{t('adminSubStartDate' as TranslationKeys)}</p>
                    <p className="text-xs font-medium text-foreground" dir="ltr">
                      {extendTarget.subscriptionStartsAt ? formatExpiryDate(extendTarget.subscriptionStartsAt) : '—'}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] text-muted-foreground">{t('currentExpiry')}</p>
                    <p className="text-xs font-medium text-foreground" dir="ltr">
                      {extendTarget.subscriptionExpiresAt
                        ? formatExpiryDate(extendTarget.subscriptionExpiresAt)
                        : t('noExpirySet')}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10px] text-muted-foreground">{t('daysRemaining')}</p>
                    <p className="text-xs font-medium text-foreground" dir="ltr">
                      {getDaysRemaining(extendTarget) ?? '—'}
                    </p>
                  </div>
                </div>
                {/* Dormant notice — non-ACTIVE subscriptions can log in but only settings work */}
                {(extendTarget.subscriptionStatus || extendTarget.status) !== 'ACTIVE' && (
                  <div className="flex items-start gap-1.5 text-[11px] text-amber-700 dark:text-amber-400">
                    <Info className="h-3 w-3 mt-0.5 shrink-0" />
                    <span>{t('adminSubDormantNotice' as TranslationKeys)}</span>
                  </div>
                )}
              </div>

              {/* ── Duration mode: months OR custom days ── */}
              <div className="grid grid-cols-2 gap-2">
                <Button
                  type="button"
                  variant={extendMode === 'months' ? 'default' : 'outline'}
                  className={`min-h-[44px] rounded-xl ${extendMode === 'months' ? 'bg-emerald-600 hover:bg-emerald-700 text-white' : 'border-emerald-200 text-emerald-600 dark:border-emerald-800'}`}
                  onClick={() => setExtendMode('months')}
                >
                  {t('months')}
                </Button>
                <Button
                  type="button"
                  variant={extendMode === 'days' ? 'default' : 'outline'}
                  className={`min-h-[44px] rounded-xl ${extendMode === 'days' ? 'bg-emerald-600 hover:bg-emerald-700 text-white' : 'border-emerald-200 text-emerald-600 dark:border-emerald-800'}`}
                  onClick={() => setExtendMode('days')}
                >
                  {t('daysToExtend')}
                </Button>
              </div>

              {extendMode === 'months' ? (
                <div className="space-y-2">
                  <Label>{t('months')}</Label>
                  <div className="grid grid-cols-6 gap-2">
                    {MONTH_OPTIONS.map((m) => (
                      <Button
                        key={m}
                        type="button"
                        variant={extendMonths === m ? 'default' : 'outline'}
                        className={`min-h-[44px] rounded-xl px-1 text-xs font-semibold ${
                          extendMonths === m
                            ? 'bg-emerald-600 hover:bg-emerald-700 text-white'
                            : 'border-emerald-200 text-emerald-600 hover:bg-emerald-50 dark:border-emerald-800 dark:hover:bg-emerald-900/20'
                        }`}
                        onClick={() => setExtendMonths(m)}
                      >
                        {m}
                      </Button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="space-y-2">
                  <Label>{t('daysToExtend')}</Label>
                  <Input
                    type="number"
                    min={1}
                    value={extendDays}
                    onChange={(e) => setExtendDays(Math.max(1, Math.trunc(Number(e.target.value)) || 0))}
                    className="h-11 min-h-[44px]"
                    inputMode="numeric"
                  />
                </div>
              )}

              {/* ── Amount billed ── */}
              <div className="space-y-1.5">
                <Label>{t('adminSubAmount' as TranslationKeys)}</Label>
                <Input
                  type="number"
                  min={0}
                  value={extendAmount}
                  onChange={(e) => setExtendAmount(Math.max(0, Number(e.target.value) || 0))}
                  className="h-11 min-h-[44px]"
                  inputMode="numeric"
                />
                <p className="text-[10px] text-muted-foreground">{t('adminSubAmountHint' as TranslationKeys)}</p>
              </div>

              {/* ── Invoice note ── */}
              <div className="space-y-1.5">
                <Label>{t('adminSubNote' as TranslationKeys)}</Label>
                <Textarea
                  value={extendNote}
                  onChange={(e) => setExtendNote(e.target.value)}
                  rows={2}
                  className="rounded-xl min-h-[44px]"
                />
                <p className="text-[10px] text-muted-foreground">{t('adminSubNoteHint' as TranslationKeys)}</p>
              </div>

              {/* ── No-bill warning (amount 0 + empty note) ── */}
              {Number(extendAmount) === 0 && !extendNote.trim() && (
                <div className="flex items-start gap-2 rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-3 text-xs text-amber-700 dark:text-amber-400">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  <span>{t('adminSubNoBillWarning' as TranslationKeys)}</span>
                </div>
              )}

              {/* New expiry preview */}
              {(extendMode === 'months' ? extendMonths > 0 : extendDays > 0) && (
                <div className="flex items-center justify-between text-xs p-2.5 rounded-lg bg-emerald-50/50 dark:bg-emerald-900/10">
                  <span className="text-muted-foreground">
                    {lang === 'ar' ? 'تاريخ الانتهاء الجديد' : lang === 'fr' ? 'Nouvelle expiration' : 'New expiry'}
                  </span>
                  <span className="font-semibold text-emerald-700 dark:text-emerald-400" dir="ltr">
                    {(() => {
                      const base =
                        extendTarget.subscriptionExpiresAt &&
                        new Date(extendTarget.subscriptionExpiresAt) > new Date()
                          ? new Date(extendTarget.subscriptionExpiresAt)
                          : new Date();
                      if (extendMode === 'months') base.setMonth(base.getMonth() + extendMonths);
                      else base.setDate(base.getDate() + extendDays);
                      return formatExpiryDate(base.toISOString());
                    })()}
                  </span>
                </div>
              )}
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setExtendOpen(false)} disabled={extending} className="min-h-[44px]">
              {t('cancel')}
            </Button>
            <Button
              className="bg-emerald-600 hover:bg-emerald-700 text-white min-h-[44px]"
              onClick={() => void handleExtend()}
              disabled={extending || (extendMode === 'months' ? extendMonths <= 0 : extendDays <= 0)}
            >
              {extending ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <CalendarClock className="h-4 w-4 me-1.5" />
              )}
              {t('extendSubscription')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ── Change Subscription Plan Dialog (0.6.142) ── */}
      <Dialog
        open={changeOpen}
        onOpenChange={(open) => {
          setChangeOpen(open);
          if (!open) setChangeTarget(null);
        }}
      >
        <DialogContent className="sm:max-w-lg max-h-[92vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <ArrowLeftRight className="h-5 w-5 text-teal-600" />
              {t('adminSubChangePlan' as TranslationKeys)}
            </DialogTitle>
            <DialogDescription>{t('adminSubChangePlanDesc' as TranslationKeys)}</DialogDescription>
          </DialogHeader>

          {changeTarget && (
            <div className="space-y-4 py-2">
              {/* Current subscription summary */}
              <div className="rounded-xl border border-border/50 bg-muted/30 p-3 flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <Building2 className="h-4 w-4 text-muted-foreground shrink-0" />
                  <p className="text-sm font-semibold text-foreground truncate">{changeTarget.name}</p>
                </div>
                <div className="flex items-center gap-1.5 shrink-0">
                  <Badge variant="outline" className="text-[10px]">
                    {tierLabel(changeTarget)}
                  </Badge>
                  {statusBadge(changeTarget)}
                </div>
              </div>

              {/* Plan radio list — active + non-enterprise first */}
              <div className="space-y-2">
                <Label>{t('adminSubSelectPlan' as TranslationKeys)}</Label>
                {plansLoading ? (
                  <div className="space-y-2">
                    <Skeleton className="h-16 rounded-xl" />
                    <Skeleton className="h-16 rounded-xl" />
                    <Skeleton className="h-16 rounded-xl" />
                  </div>
                ) : plansError ? (
                  <div className="rounded-xl border border-rose-200 dark:border-rose-800 bg-rose-50 dark:bg-rose-900/20 p-3 space-y-2">
                    <p className="text-xs text-rose-700 dark:text-rose-400 flex items-start gap-1.5">
                      <AlertTriangle className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                      {plansError}
                    </p>
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-9 min-h-[36px] rounded-lg"
                      onClick={() => void fetchPlanOptions()}
                    >
                      {t('refresh')}
                    </Button>
                  </div>
                ) : planOptions.length === 0 ? (
                  <p className="text-xs text-muted-foreground py-3 text-center">{t('noSubscriptionPlans')}</p>
                ) : (
                  <div className="space-y-2" role="radiogroup" aria-label={t('adminSubSelectPlan' as TranslationKeys)}>
                    {planOptions.map((p) => {
                      const dir = directionFor(p);
                      const selected = selectedPlanId === p.id;
                      return (
                        <button
                          key={p.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          onClick={() => {
                            setSelectedPlanId(p.id);
                            setChangeMonths(cycleDefaultMonths(p.billingCycle));
                          }}
                          className={`w-full min-h-[64px] text-start rounded-xl border p-3 transition-colors ${
                            selected
                              ? 'border-teal-500 dark:border-teal-600 bg-teal-50/60 dark:bg-teal-900/20 ring-1 ring-teal-500/40'
                              : 'border-border bg-background hover:bg-muted/40'
                          }`}
                        >
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0">
                              <p className="text-sm font-semibold text-foreground truncate">{localizedPlanName(p)}</p>
                              <p className="text-[11px] text-muted-foreground truncate mt-0.5">{benefitLine(p)}</p>
                            </div>
                            <div className="text-end shrink-0 space-y-1">
                              <p className="text-xs font-bold text-foreground" dir="ltr">
                                {Number(p.price) === 0
                                  ? t('free')
                                  : `${Number(p.price).toLocaleString()} ${p.currency || 'DZD'}`}
                              </p>
                              <div className="flex items-center gap-1 justify-end flex-wrap">
                                <Badge variant="outline" className="text-[9px]">
                                  {cycleLabel(p.billingCycle)}
                                </Badge>
                                {dir === 'UPGRADE' && (
                                  <Badge className="text-[9px] bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300">
                                    {t('upgrade')}
                                  </Badge>
                                )}
                                {dir === 'DOWNGRADE' && (
                                  <Badge className="text-[9px] bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300">
                                    {t('downgrade')}
                                  </Badge>
                                )}
                                {dir === 'SAME' && (
                                  <Badge variant="outline" className="text-[9px]">
                                    {t('adminSubSamePlan' as TranslationKeys)}
                                  </Badge>
                                )}
                              </div>
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Duration (hidden for ONE_TIME plans) */}
              {(() => {
                const selected = planOptions.find((p) => p.id === selectedPlanId) ?? null;
                if (!selected || selected.billingCycle === 'ONE_TIME') return null;
                return (
                  <div className="space-y-2">
                    <Label>{t('adminSubDuration' as TranslationKeys)}</Label>
                    <div className="flex flex-wrap gap-2">
                      {MONTH_OPTIONS.map((m) => (
                        <button
                          key={m}
                          type="button"
                          onClick={() => setChangeMonths(m)}
                          aria-pressed={changeMonths === m}
                          className={`min-h-[44px] px-3 rounded-xl text-xs font-medium border transition-colors ${
                            changeMonths === m
                              ? 'bg-teal-600 border-teal-600 text-white'
                              : 'border-border text-muted-foreground hover:bg-muted/50'
                          }`}
                        >
                          {m} {t('months')}
                        </button>
                      ))}
                    </div>
                  </div>
                );
              })()}

              {/* Amount billed */}
              <div className="space-y-1.5">
                <Label>{t('adminSubAmount' as TranslationKeys)}</Label>
                <Input
                  type="number"
                  min={0}
                  value={changeAmount}
                  onChange={(e) => setChangeAmount(Math.max(0, Number(e.target.value) || 0))}
                  className="h-11 min-h-[44px]"
                  inputMode="numeric"
                />
                <p className="text-[10px] text-muted-foreground">{t('adminSubAmountHint' as TranslationKeys)}</p>
              </div>

              {/* Invoice note */}
              <div className="space-y-1.5">
                <Label>{t('adminSubNote' as TranslationKeys)}</Label>
                <Textarea
                  value={changeNote}
                  onChange={(e) => setChangeNote(e.target.value)}
                  rows={2}
                  className="rounded-xl min-h-[44px]"
                />
                <p className="text-[10px] text-muted-foreground">{t('adminSubNoteHint' as TranslationKeys)}</p>
              </div>

              {/* No-bill warning (amount 0 + empty note) */}
              {Number(changeAmount) === 0 && !changeNote.trim() && (
                <div className="flex items-start gap-2 rounded-xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 p-3 text-xs text-amber-700 dark:text-amber-400">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0 mt-0.5" />
                  <span>{t('adminSubNoBillWarning' as TranslationKeys)}</span>
                </div>
              )}
            </div>
          )}

          <DialogFooter>
            <Button variant="outline" onClick={() => setChangeOpen(false)} disabled={changing} className="min-h-[44px]">
              {t('cancel')}
            </Button>
            <Button
              className="bg-teal-600 hover:bg-teal-700 text-white min-h-[44px]"
              onClick={() => void handleChangePlan()}
              disabled={changing || !selectedPlanId}
            >
              {changing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ArrowLeftRight className="h-4 w-4 me-1.5" />
              )}
              {t('adminSubChangePlan' as TranslationKeys)}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
