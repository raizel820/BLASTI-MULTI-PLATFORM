'use client';

/**
 * AgencyBranchesProfile — 0.6.142, BUILT FROM SCRATCH.
 *
 * The old profile page carried a small Task 83-b branch switcher (one card at
 * a time) and the QR code lived in three places with three different styles.
 * The user asked for a dedicated, redesigned BRANCHES PROFILE page where every
 * branch is a first-class profile with ITS OWN agency code (subCode) and QR
 * code, with a complete print/share/copy workflow.
 *
 * Layout (single scroll, responsive):
 *   ┌ Header: title + actions (manage, refresh) ┐
 *   ┌ Agency identity card — logo, agency code, agency-wide QR + outputs ┐
 *   ┌ Workflow explainer strip (scan → branch profile) ┐
 *   ┌ Branch card grid (1/2/3 cols): per-branch code + QR + outputs ┐
 *   ┌ QR dialog: enlarged code, deep link, PNG/SVG/print/share ┐
 *
 * QRs are generated 100% client-side via the shared lib/qr.ts toolkit (the
 * deep-link base resolves away from loopback origins so desktop-printed codes
 * are actually scannable — the old components encoded window.location.origin,
 * a dead http://127.0.0.1:3080 link when printed from the desktop shell).
 */

import { useState, useEffect, useMemo, useCallback } from 'react';
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { useResumeRefresh } from '@/lib/resume-refresh';
import { apiFetch } from '@/lib/api-fetch';
import { unwrapListPayload } from '@/lib/list-payload';
import { getProxiedUrl } from '@/lib/utils';
import { findCategoryBySlug } from '@/hooks/use-category-terms';
import {
  buildAgencyQrUrl,
  buildBranchQrUrl,
  renderQrPng,
  downloadQrPng,
  downloadQrSvg,
  printQrCard,
  shareOrCopy,
  copyTextToClipboard,
} from '@/lib/qr';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Building2,
  Crown,
  QrCode,
  Copy,
  Download,
  Share2,
  Printer,
  Link2,
  Phone,
  MapPin,
  Users,
  Loader2,
  RefreshCw,
  ScanLine,
  Info,
  GitBranch,
  ArrowRight,
  SlidersHorizontal,
  ImageOff,
  CircleSlash,
} from 'lucide-react';
import { motion } from 'framer-motion';
import { toast } from 'sonner';
import type { TranslationKeys } from '@/i18n';

/* ─── data shapes (tolerant — older local-API payloads render) ─────────── */

interface BranchProfileRow {
  id: string;
  name: string;
  nameAr?: string | null;
  nameFr?: string | null;
  specialName?: string | null;
  subCode?: string | null;
  address?: string | null;
  phone?: string | null;
  city?: string | null;
  wilaya?: string | null;
  isActive: boolean;
  isMain: boolean;
  _count?: { counters?: number; staff?: number };
}

interface AgencyIdentityRow {
  id: string;
  name: string;
  nameAr?: string | null;
  nameFr?: string | null;
  code: string;
  logoUrl?: string | null;
  category?: string | null;
  city?: string | null;
  wilaya?: string | null;
  address?: string | null;
  phone?: string | null;
  isQueueOpen?: boolean;
  isActive?: boolean;
}

interface QrDialogState {
  kind: 'agency' | 'branch';
  title: string;
  subtitle?: string;
  code: string;
  payload: string;
  dataUrl: string | null;
}

const QR_PREVIEW_SIZE = 200;

export function AgencyBranchesProfile() {
  useResumeRefresh();
  const { t, lang } = useLanguage();
  const user = useAppStore((s) => s.user);
  const setView = useAppStore((s) => s.setView);

  /* ─── state ─── */
  const [loading, setLoading] = useState(true);
  const [profile, setProfile] = useState<AgencyIdentityRow | null>(null);
  const [branches, setBranches] = useState<BranchProfileRow[]>([]);
  const [qrCache, setQrCache] = useState<Record<string, string>>({});
  const [qrDialog, setQrDialog] = useState<QrDialogState | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  const agencyId = user?.agencyId || '';

  /* ─── localized labels ─── */
  const agencyName = useMemo(() => {
    if (!profile) return '';
    if (lang === 'ar' && profile.nameAr) return profile.nameAr;
    if (lang === 'fr' && profile.nameFr) return profile.nameFr;
    return profile.name;
  }, [profile, lang]);

  const branchName = useCallback(
    (b: BranchProfileRow) => {
      if (b.specialName) return b.specialName;
      if (lang === 'ar' && b.nameAr) return b.nameAr;
      if (lang === 'fr' && b.nameFr) return b.nameFr;
      return b.name;
    },
    [lang],
  );

  const categoryLabel = useMemo(() => {
    if (!profile?.category) return null;
    const cat = findCategoryBySlug(profile.category);
    if (!cat) return profile.category;
    if (lang === 'ar') return cat.nameAr || cat.name;
    if (lang === 'fr') return cat.nameFr || cat.name;
    return cat.name;
  }, [profile, lang]);

  /* ─── data fetching ─── */

  const fetchProfile = useCallback(async () => {
    const params = agencyId ? `?agencyId=${agencyId}` : '';
    const res = await apiFetch(`/api/agency/profile${params}`);
    if (!res.ok) throw new Error('profile unavailable');
    const data = await res.json();
    const p = data?.profile ?? data?.agency ?? data;
    if (!p?.id) throw new Error('malformed profile');
    // GET /api/agency/profile returns the agency code under `code` (the
    // customCode column) — normalize once here for the identity card.
    setProfile({
      id: p.id,
      name: p.name ?? '',
      nameAr: p.nameAr ?? null,
      nameFr: p.nameFr ?? null,
      code: p.code ?? p.customCode ?? '',
      logoUrl: p.logoUrl ?? null,
      category: p.category ?? null,
      city: p.city ?? null,
      wilaya: p.wilaya ?? null,
      address: p.address ?? null,
      phone: p.phone ?? null,
      isQueueOpen: typeof p.isQueueOpen === 'boolean' ? p.isQueueOpen : undefined,
      isActive: typeof p.isActive === 'boolean' ? p.isActive : undefined,
    });
  }, [agencyId]);

  const fetchBranches = useCallback(async () => {
    const params = agencyId ? `?agencyId=${agencyId}` : '';
    const res = await apiFetch(`/api/agency/branches${params}`);
    if (!res.ok) throw new Error('branches unavailable');
    const data = await res.json();
    setBranches(unwrapListPayload<BranchProfileRow>(data, ['branches']));
  }, [agencyId]);

  const loadAll = useCallback(async () => {
    setLoading(true);
    try {
      await Promise.all([fetchProfile(), fetchBranches()]);
    } catch {
      toast.error(t('branchProfilesLoadFailed' as TranslationKeys));
    } finally {
      setLoading(false);
    }
  }, [fetchProfile, fetchBranches, t]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  /* ─── QR generation (client-side, offline-safe) ─── */

  useEffect(() => {
    if (!profile?.code) return;
    const key = 'agency';
    if (qrCache[key]) return;
    let cancelled = false;
    renderQrPng(buildAgencyQrUrl(profile.code), {
      dark: '#065f46',
      width: QR_PREVIEW_SIZE,
    })
      .then((url) => { if (!cancelled) setQrCache((c) => ({ ...c, [key]: url })); })
      .catch(() => { /* placeholder icon renders instead */ });
    return () => { cancelled = true; };
  }, [profile?.code]);

  useEffect(() => {
    let cancelled = false;
    const missing = branches.filter((b) => b.subCode && !qrCache[`branch:${b.id}`]);
    if (missing.length === 0) return;
    (async () => {
      const updates: Record<string, string> = {};
      await Promise.all(
        missing.map(async (b) => {
          try {
            updates[`branch:${b.id}`] = await renderQrPng(buildBranchQrUrl(b.subCode as string), {
              dark: '#047857',
              width: QR_PREVIEW_SIZE,
            });
          } catch { /* skipped — placeholder icon */ }
        }),
      );
      if (!cancelled && Object.keys(updates).length > 0) {
        setQrCache((c) => ({ ...c, ...updates }));
      }
    })();
    return () => { cancelled = true; };
  }, [branches]);

  /* ─── output workflow actions ─── */

  const copyCode = async (code: string) => {
    const ok = await copyTextToClipboard(code);
    toast.success(ok ? t('branchSubCodeCopied' as TranslationKeys) : t('copyFailed' as TranslationKeys));
  };

  const copyLink = async (url: string) => {
    const ok = await copyTextToClipboard(url);
    toast.success(ok ? t('copyLinkToast' as TranslationKeys) : t('copyFailed' as TranslationKeys));
  };

  const share = async (url: string, title: string) => {
    const result = await shareOrCopy(url, title);
    if (result === 'copied') toast.success(t('copyLinkToast' as TranslationKeys));
    if (result === 'failed') toast.error(t('copyFailed' as TranslationKeys));
  };

  const pngDownload = async (state: { payload: string; code: string; kind: string }) => {
    setBusyAction(`png:${state.code}`);
    try {
      await downloadQrPng(
        state.payload,
        `blasti-${state.kind}-${state.code}.png`,
        { width: 720 },
      );
      toast.success(t('qrDownloadStarted' as TranslationKeys));
    } catch {
      toast.error(t('copyFailed' as TranslationKeys));
    } finally {
      setBusyAction(null);
    }
  };

  const svgDownload = async (state: { payload: string; code: string; kind: string }) => {
    setBusyAction(`svg:${state.code}`);
    try {
      await downloadQrSvg(state.payload, `blasti-${state.kind}-${state.code}.svg`);
      toast.success(t('qrDownloadStarted' as TranslationKeys));
    } catch {
      toast.error(t('copyFailed' as TranslationKeys));
    } finally {
      setBusyAction(null);
    }
  };

  const printCard = (state: QrDialogState) => {
    const opened = printQrCard({
      payload: state.payload,
      title: state.title,
      subtitle: state.subtitle,
      code: state.code,
      dark: state.kind === 'agency' ? '#065f46' : '#047857',
    });
    if (!opened) toast.error(t('qrPrintFailed' as TranslationKeys));
  };

  const openAgencyQr = () => {
    if (!profile?.code) return;
    const key = 'agency';
    setQrDialog({
      kind: 'agency',
      title: agencyName || 'BLASTI',
      subtitle: t('agencyWide' as TranslationKeys),
      code: profile.code,
      payload: buildAgencyQrUrl(profile.code),
      dataUrl: qrCache[key] ?? null,
    });
  };

  const openBranchQr = (b: BranchProfileRow) => {
    if (!b.subCode) return;
    const key = `branch:${b.id}`;
    setQrDialog({
      kind: 'branch',
      title: branchName(b),
      subtitle: b.isMain ? t('mainBranchBadge' as TranslationKeys) : undefined,
      code: b.subCode,
      payload: buildBranchQrUrl(b.subCode),
      dataUrl: qrCache[key] ?? null,
    });
  };

  /* ─── derived ─── */
  const activeBranches = branches.filter((b) => b.isActive).length;
  const mainBranch = branches.find((b) => b.isMain) ?? null;

  /* ─── loading skeleton ─── */
  if (loading) {
    return (
      <div className="p-4 lg:p-6 max-w-7xl mx-auto space-y-6" aria-busy="true">
        <div className="flex items-center justify-between">
          <Skeleton className="h-9 w-56" />
          <Skeleton className="h-10 w-40" />
        </div>
        <Skeleton className="h-44 w-full rounded-3xl" />
        <Skeleton className="h-12 w-full rounded-2xl" />
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          <Skeleton className="h-72 rounded-3xl" />
          <Skeleton className="h-72 rounded-3xl" />
          <Skeleton className="h-72 rounded-3xl" />
        </div>
      </div>
    );
  }

  return (
    <div className="p-4 lg:p-6 max-w-7xl mx-auto space-y-6">
      {/* ─── header ─────────────────────────────────────────────── */}
      <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="flex items-center gap-3">
          <div className="h-11 w-11 rounded-2xl bg-emerald-100 dark:bg-emerald-900/40 grid place-items-center shrink-0">
            <QrCode className="h-6 w-6 text-emerald-700 dark:text-emerald-400" />
          </div>
          <div>
            <h1 className="text-xl lg:text-2xl font-bold text-foreground">{t('branchProfiles' as TranslationKeys)}</h1>
            <p className="text-sm text-muted-foreground">{t('branchProfilesSubtitle' as TranslationKeys)}</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={() => void loadAll()}
            aria-label={t('branchProfilesRefresh' as TranslationKeys)}
            className="min-h-[44px] gap-1.5 rounded-xl"
          >
            <RefreshCw className="h-4 w-4" />
            <span className="hidden sm:inline">{t('branchProfilesRefresh' as TranslationKeys)}</span>
          </Button>
          <Button
            size="sm"
            onClick={() => setView('agency-branches')}
            className="min-h-[44px] gap-1.5 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 text-white"
          >
            <SlidersHorizontal className="h-4 w-4" />
            {t('branchProfilesManage' as TranslationKeys)}
          </Button>
        </div>
      </div>

      {/* ─── agency identity card ───────────────────────────────── */}
      {profile && (
        <motion.div initial={{ opacity: 0, y: 14 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35 }}>
          <Card className="overflow-hidden border-emerald-200/60 dark:border-emerald-900/40">
            <CardContent className="p-0">
              <div className="flex flex-col lg:flex-row">
                {/* identity */}
                <div className="flex-1 p-5 lg:p-6 flex items-start gap-4">
                  {profile.logoUrl ? (
                    <img
                      src={getProxiedUrl(profile.logoUrl)}
                      alt={agencyName}
                      className="h-16 w-16 lg:h-20 lg:w-20 rounded-2xl object-cover border border-emerald-100 dark:border-emerald-900/50 bg-white"
                    />
                  ) : (
                    <div className="h-16 w-16 lg:h-20 lg:w-20 rounded-2xl bg-emerald-50 dark:bg-emerald-900/30 grid place-items-center border border-emerald-100 dark:border-emerald-900/50">
                      <Building2 className="h-8 w-8 text-emerald-600" />
                    </div>
                  )}
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-lg lg:text-xl font-bold text-foreground truncate">{agencyName}</h2>
                      {categoryLabel && (
                        <Badge variant="secondary" className="rounded-full">{categoryLabel}</Badge>
                      )}
                      {profile.isQueueOpen === true && (
                        <Badge className="rounded-full bg-emerald-100 text-emerald-800 dark:bg-emerald-900/50 dark:text-emerald-300 border-0">
                          <span className="h-1.5 w-1.5 rounded-full bg-emerald-500 me-1" />
                          {t('queueOpen' as TranslationKeys)}
                        </Badge>
                      )}
                    </div>
                    {(profile.address || (profile.city && profile.wilaya)) && (
                      <p className="text-sm text-muted-foreground mt-1 flex items-center gap-1.5">
                        <MapPin className="h-3.5 w-3.5 shrink-0" />
                        <span className="truncate">
                          {profile.address || `${profile.city ?? ''} ${profile.wilaya ?? ''}`}
                        </span>
                      </p>
                    )}
                    {profile.phone && (
                      <p className="text-sm text-muted-foreground mt-0.5 flex items-center gap-1.5">
                        <Phone className="h-3.5 w-3.5 shrink-0" />{profile.phone}
                      </p>
                    )}
                    {/* AGENCY CODE — the umbrella code every branch hangs off */}
                    <button
                      type="button"
                      onClick={() => void copyCode(profile.code)}
                      className="mt-3 inline-flex items-center gap-2 rounded-xl border border-dashed border-emerald-300 dark:border-emerald-700 bg-emerald-50/70 dark:bg-emerald-900/30 px-3 py-2 hover:bg-emerald-100/70 dark:hover:bg-emerald-900/50 transition-colors"
                      aria-label={`${t('agencyCode' as TranslationKeys)}: ${profile.code}`}
                    >
                      <span className="text-[10px] uppercase tracking-wider text-emerald-700/80 dark:text-emerald-400/80 font-semibold">
                        {t('agencyCode' as TranslationKeys)}
                      </span>
                      <span className="font-mono text-base lg:text-lg font-bold text-emerald-800 dark:text-emerald-300 tracking-wider">
                        {profile.code}
                      </span>
                      <Copy className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                    </button>
                  </div>
                </div>

                {/* agency-wide QR */}
                <div className="lg:w-72 border-t lg:border-t-0 lg:border-s border-emerald-100/70 dark:border-emerald-900/40 p-5 lg:p-6 flex lg:flex-col items-center gap-4 bg-gradient-to-br from-emerald-50/60 to-transparent dark:from-emerald-950/20">
                  <button
                    type="button"
                    onClick={openAgencyQr}
                    className="rounded-2xl border border-emerald-200/70 dark:border-emerald-800/50 bg-white p-2 shadow-sm hover:shadow-md hover:-translate-y-0.5 transition-all shrink-0"
                    aria-label={t('branchProfilesAgencyQr' as TranslationKeys)}
                  >
                    {qrCache['agency'] ? (
                      <img
                        src={qrCache['agency']}
                        alt={t('branchProfilesAgencyQr' as TranslationKeys)}
                        width={QR_PREVIEW_SIZE}
                        height={QR_PREVIEW_SIZE}
                        className="h-[120px] w-[120px] lg:h-[136px] lg:w-[136px] object-contain"
                      />
                    ) : (
                      <div className="h-[120px] w-[120px] lg:h-[136px] lg:w-[136px] grid place-items-center text-emerald-300">
                        <Loader2 className="h-6 w-6 animate-spin" />
                      </div>
                    )}
                  </button>
                  <div className="min-w-0 lg:text-center">
                    <p className="text-sm font-semibold text-foreground">{t('branchProfilesAgencyQr' as TranslationKeys)}</p>
                    <p className="text-xs text-muted-foreground mt-0.5">{t('branchQrDesc' as TranslationKeys)}</p>
                    <div className="flex lg:justify-center gap-1.5 mt-2">
                      <Button variant="outline" size="sm" onClick={openAgencyQr} className="h-8 rounded-lg gap-1 px-2.5">
                        <QrCode className="h-3.5 w-3.5" />{t('branchProfileQrAction' as TranslationKeys)}
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            </CardContent>
          </Card>
        </motion.div>
      )}

      {/* ─── workflow explainer ─────────────────────────────────── */}
      <div className="rounded-2xl border border-emerald-100 dark:border-emerald-900/40 bg-emerald-50/60 dark:bg-emerald-950/20 p-4 flex items-start gap-3">
        <div className="h-9 w-9 rounded-xl bg-emerald-100 dark:bg-emerald-900/50 grid place-items-center shrink-0">
          <ScanLine className="h-5 w-5 text-emerald-700 dark:text-emerald-400" />
        </div>
        <div className="min-w-0">
          <p className="text-sm font-semibold text-emerald-900 dark:text-emerald-200">
            {t('branchProfilesWorkflowTitle' as TranslationKeys)}
          </p>
          <p className="text-sm text-emerald-800/80 dark:text-emerald-300/80 mt-0.5">
            {t('branchProfilesWorkflow' as TranslationKeys)}
          </p>
        </div>
      </div>

      {/* ─── branches grid ──────────────────────────────────────── */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <GitBranch className="h-5 w-5 text-muted-foreground" />
          <h3 className="text-lg font-bold text-foreground">{t('branchSwitcher' as TranslationKeys)}</h3>
          <Badge variant="secondary" className="rounded-full">
            {branches.length} {activeBranches < branches.length ? `· ${activeBranches} ✓` : ''}
          </Badge>
        </div>
        {mainBranch && (
          <span className="text-xs text-muted-foreground hidden sm:flex items-center gap-1">
            <Crown className="h-3.5 w-3.5 text-amber-500" />
            {t('mainBranchBadge' as TranslationKeys)}: {branchName(mainBranch)}
          </span>
        )}
      </div>

      {branches.length === 0 ? (
        <Card className="border-dashed">
          <CardContent className="py-14 flex flex-col items-center text-center gap-3">
            <div className="h-14 w-14 rounded-2xl bg-muted grid place-items-center">
              <Building2 className="h-7 w-7 text-muted-foreground" />
            </div>
            <div>
              <p className="font-semibold text-foreground">{t('noBranchesTitle' as TranslationKeys)}</p>
              <p className="text-sm text-muted-foreground mt-1 max-w-sm">{t('noBranchesBody' as TranslationKeys)}</p>
            </div>
            <Button
              onClick={() => setView('agency-branches')}
              className="gap-1.5 rounded-xl bg-gradient-to-r from-emerald-600 to-teal-600 text-white"
            >
              <GitBranch className="h-4 w-4" />
              {t('branchProfilesGoManager' as TranslationKeys)}
              <ArrowRight className="h-4 w-4 rtl:rotate-180" />
            </Button>
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          {branches.map((b, idx) => {
            const qrKey = `branch:${b.id}`;
            const deepLink = b.subCode ? buildBranchQrUrl(b.subCode) : null;
            return (
              <motion.div
                key={b.id}
                initial={{ opacity: 0, y: 16 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.3, delay: Math.min(idx * 0.05, 0.3) }}
              >
                <Card
                  className={`h-full overflow-hidden ${b.isActive ? '' : 'opacity-75'} border-emerald-100/80 dark:border-emerald-900/30 hover:shadow-md transition-shadow`}
                >
                  <CardContent className="p-5 flex flex-col h-full gap-3">
                    {/* head */}
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-start gap-2.5 min-w-0">
                        <div
                          className={`h-10 w-10 rounded-xl grid place-items-center shrink-0 ${
                            b.isMain
                              ? 'bg-amber-100 dark:bg-amber-900/40'
                              : 'bg-emerald-100 dark:bg-emerald-900/40'
                          }`}
                        >
                          {b.isMain ? (
                            <Crown className="h-5 w-5 text-amber-600 dark:text-amber-400" />
                          ) : (
                            <Building2 className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <p className="font-semibold text-foreground truncate">{branchName(b)}</p>
                          <div className="flex items-center gap-1.5 mt-0.5">
                            {b.isMain && (
                              <Badge className="rounded-full bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-300 border-0 text-[10px] px-1.5">
                                {t('mainBranchBadge' as TranslationKeys)}
                              </Badge>
                            )}
                            {!b.isActive && (
                              <Badge variant="destructive" className="rounded-full text-[10px] px-1.5 gap-1">
                                <CircleSlash className="h-3 w-3" />
                                {t('branchInactiveBadge' as TranslationKeys)}
                              </Badge>
                            )}
                          </div>
                        </div>
                      </div>
                    </div>

                    {/* branch code chip */}
                    {b.subCode ? (
                      <button
                        type="button"
                        onClick={() => void copyCode(b.subCode as string)}
                        className="w-full inline-flex items-center justify-between gap-2 rounded-xl border border-dashed border-emerald-300 dark:border-emerald-700 bg-emerald-50/70 dark:bg-emerald-900/30 px-3 py-2 hover:bg-emerald-100/70 dark:hover:bg-emerald-900/50 transition-colors"
                        aria-label={`${t('branchSubCode' as TranslationKeys)}: ${b.subCode}`}
                      >
                        <span className="text-[10px] uppercase tracking-wider text-emerald-700/80 dark:text-emerald-400/80 font-semibold">
                          {t('branchSubCode' as TranslationKeys)}
                        </span>
                        <span className="flex items-center gap-1.5">
                          <span className="font-mono text-sm font-bold text-emerald-800 dark:text-emerald-300 tracking-wider">
                            {b.subCode}
                          </span>
                          <Copy className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                        </span>
                      </button>
                    ) : (
                      <div className="rounded-xl border border-dashed border-muted-foreground/30 bg-muted/50 px-3 py-2 text-xs text-muted-foreground flex items-center gap-1.5">
                        <Info className="h-3.5 w-3.5 shrink-0" />
                        {t('branchNoSubCodeHint' as TranslationKeys)}
                      </div>
                    )}

                    {/* QR preview */}
                    <button
                      type="button"
                      onClick={() => openBranchQr(b)}
                      disabled={!b.subCode}
                      className="mx-auto rounded-2xl border border-emerald-200/70 dark:border-emerald-800/50 bg-white p-2 shadow-sm hover:shadow-md hover:-translate-y-0.5 transition-all disabled:opacity-40 disabled:hover:translate-y-0 disabled:hover:shadow-sm"
                      aria-label={`${t('branchQrTitle' as TranslationKeys)} — ${branchName(b)}`}
                    >
                      {qrCache[qrKey] ? (
                        <img
                          src={qrCache[qrKey]}
                          alt={`${t('branchQrTitle' as TranslationKeys)} — ${branchName(b)}`}
                          width={QR_PREVIEW_SIZE}
                          height={QR_PREVIEW_SIZE}
                          className="h-[150px] w-[150px] object-contain"
                        />
                      ) : b.subCode ? (
                        <div className="h-[150px] w-[150px] grid place-items-center text-emerald-300">
                          <Loader2 className="h-6 w-6 animate-spin" />
                        </div>
                      ) : (
                        <div className="h-[150px] w-[150px] grid place-items-center text-muted-foreground/40">
                          <ImageOff className="h-7 w-7" />
                        </div>
                      )}
                    </button>
                    <p className="text-center text-[11px] text-muted-foreground -mt-1">
                      {t('branchQrDesc' as TranslationKeys)}
                    </p>

                    {/* meta */}
                    <div className="text-xs text-muted-foreground space-y-1">
                      {(b.address || (b.city && b.wilaya)) && (
                        <p className="flex items-center gap-1.5">
                          <MapPin className="h-3.5 w-3.5 shrink-0" />
                          <span className="truncate">{b.address || `${b.city ?? ''} ${b.wilaya ?? ''}`}</span>
                        </p>
                      )}
                      {b.phone && (
                        <p className="flex items-center gap-1.5"><Phone className="h-3.5 w-3.5 shrink-0" />{b.phone}</p>
                      )}
                      <p className="flex items-center gap-3 pt-0.5">
                        <span className="inline-flex items-center gap-1">
                          <QrCode className="h-3.5 w-3.5" />
                          {t('branchCounters' as TranslationKeys).replace('{n}', String(b._count?.counters ?? 0))}
                        </span>
                        <span className="inline-flex items-center gap-1">
                          <Users className="h-3.5 w-3.5" />
                          {t('branchStaffCount' as TranslationKeys).replace('{n}', String(b._count?.staff ?? 0))}
                        </span>
                      </p>
                    </div>

                    {/* actions */}
                    <div className="mt-auto pt-2 grid grid-cols-4 gap-1.5">
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!b.subCode}
                        onClick={() => openBranchQr(b)}
                        className="h-9 rounded-lg gap-1 px-1.5 text-[11px]"
                        aria-label={t('branchProfileQrAction' as TranslationKeys)}
                      >
                        <QrCode className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!deepLink}
                        onClick={() => void copyLink(deepLink as string)}
                        className="h-9 rounded-lg gap-1 px-1.5 text-[11px]"
                        aria-label={t('copyLink' as TranslationKeys)}
                      >
                        <Link2 className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!deepLink}
                        onClick={() => void share(deepLink as string, `${branchName(b)} — BLASTI`)}
                        className="h-9 rounded-lg gap-1 px-1.5 text-[11px]"
                        aria-label={t('qrShareLink' as TranslationKeys)}
                      >
                        <Share2 className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={!b.subCode}
                        onClick={() => printCard({
                          kind: 'branch',
                          title: branchName(b),
                          subtitle: b.isMain ? t('mainBranchBadge' as TranslationKeys) : undefined,
                          code: b.subCode as string,
                          payload: buildBranchQrUrl(b.subCode as string),
                          dataUrl: qrCache[qrKey] ?? null,
                        })}
                        className="h-9 rounded-lg gap-1 px-1.5 text-[11px]"
                        aria-label={t('qrPrintCard' as TranslationKeys)}
                      >
                        <Printer className="h-4 w-4" />
                      </Button>
                    </div>
                  </CardContent>
                </Card>
              </motion.div>
            );
          })}
        </div>
      )}

      {/* ─── QR dialog ──────────────────────────────────────────── */}
      <Dialog open={!!qrDialog} onOpenChange={(open) => { if (!open) setQrDialog(null); }}>
        <DialogContent className="max-w-sm rounded-3xl">
          {qrDialog && (
            <>
              <DialogHeader>
                <DialogTitle className="flex items-center gap-2">
                  <QrCode className="h-5 w-5 text-emerald-600" />
                  {qrDialog.kind === 'agency'
                    ? t('branchProfilesAgencyQr' as TranslationKeys)
                    : t('branchQrTitle' as TranslationKeys)}
                </DialogTitle>
                <DialogDescription>
                  {qrDialog.title}
                  {qrDialog.subtitle ? ` · ${qrDialog.subtitle}` : ''}
                </DialogDescription>
              </DialogHeader>

              <div className="flex flex-col items-center gap-4">
                <div className="rounded-3xl border border-emerald-200/70 dark:border-emerald-800/50 bg-white p-4 shadow-sm">
                  {qrDialog.dataUrl ? (
                    <img
                      src={qrDialog.dataUrl}
                      alt={qrDialog.title}
                      width={320}
                      height={320}
                      className="h-56 w-56 sm:h-64 sm:w-64 object-contain"
                    />
                  ) : (
                    <div className="h-56 w-56 sm:h-64 sm:w-64 grid place-items-center text-emerald-300">
                      <Loader2 className="h-7 w-7 animate-spin" />
                    </div>
                  )}
                </div>

                {/* the code — one tap copy */}
                <button
                  type="button"
                  onClick={() => void copyCode(qrDialog.code)}
                  className="inline-flex items-center gap-2 rounded-xl border border-dashed border-emerald-300 dark:border-emerald-700 bg-emerald-50/70 dark:bg-emerald-900/30 px-4 py-2.5 hover:bg-emerald-100/70 dark:hover:bg-emerald-900/50 transition-colors"
                >
                  <span className="font-mono text-lg font-bold text-emerald-800 dark:text-emerald-300 tracking-wider">
                    {qrDialog.code}
                  </span>
                  <Copy className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                </button>

                {/* deep link row */}
                <button
                  type="button"
                  onClick={() => void copyLink(qrDialog.payload)}
                  className="w-full flex items-center gap-2 rounded-xl bg-muted/60 hover:bg-muted px-3 py-2 transition-colors text-xs text-muted-foreground"
                >
                  <Link2 className="h-3.5 w-3.5 shrink-0" />
                  <span className="truncate flex-1 text-start font-mono">{qrDialog.payload}</span>
                  <Copy className="h-3.5 w-3.5 shrink-0" />
                </button>

                <p className="text-[11px] text-muted-foreground text-center">{t('qrDialogHowTo' as TranslationKeys)}</p>

                {/* output actions */}
                <div className="grid grid-cols-2 gap-2 w-full">
                  <Button
                    variant="outline"
                    onClick={() => void pngDownload(qrDialog)}
                    disabled={busyAction === `png:${qrDialog.code}`}
                    className="rounded-xl gap-1.5 min-h-[44px]"
                  >
                    {busyAction === `png:${qrDialog.code}` ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                    {t('qrDownloadPng' as TranslationKeys)}
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => void svgDownload(qrDialog)}
                    disabled={busyAction === `svg:${qrDialog.code}`}
                    className="rounded-xl gap-1.5 min-h-[44px]"
                  >
                    {busyAction === `svg:${qrDialog.code}` ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                    {t('qrDownloadSvg' as TranslationKeys)}
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => printCard(qrDialog)}
                    className="rounded-xl gap-1.5 min-h-[44px]"
                  >
                    <Printer className="h-4 w-4" />{t('qrPrintCard' as TranslationKeys)}
                  </Button>
                  <Button
                    variant="outline"
                    onClick={() => void share(qrDialog.payload, `${qrDialog.title} — BLASTI`)}
                    className="rounded-xl gap-1.5 min-h-[44px]"
                  >
                    <Share2 className="h-4 w-4" />{t('qrShareLink' as TranslationKeys)}
                  </Button>
                </div>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}

export default AgencyBranchesProfile;
