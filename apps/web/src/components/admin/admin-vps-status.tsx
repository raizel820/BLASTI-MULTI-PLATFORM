'use client';
import { apiFetch } from '@/lib/api-fetch';
import { apiErrorText } from '@/lib/api-error-i18n';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { Progress } from '@/components/ui/progress';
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
import { motion } from 'framer-motion';
import { toast } from 'sonner';
import {
  Cpu,
  MemoryStick,
  HardDrive,
  Activity,
  Server,
  GitBranch,
  GitPullRequest,
  Rocket,
  CheckCircle2,
  AlertTriangle,
  Loader2,
  RefreshCw,
  Clock,
  Terminal,
  Wrench,
  Layers,
  Info,
} from 'lucide-react';

// ─── Types ─────────────────────────────────────────────────────────

interface VpsRepo {
  dir?: string;
  branch?: string;
  sha?: string;
  short?: string;
  subject?: string;
  commitTime?: string;
  dirtyFiles?: number;
  remoteUrl?: string;
  slug?: string | null;
  error?: string;
}

interface ToolInfo {
  name: string;
  installed: boolean;
  version: string | null;
  path: string | null;
}

interface SdkPackages {
  platforms: string[];
  buildTools: string[];
  platformTools: boolean;
  cmdlineTools: boolean;
  sources: boolean;
}

interface BuildToolchain {
  javaHome: string | null;
  javaVersion: number | null;
  javaVersionFromEnvFile: number | null;
  keytoolPath: string | null;
  androidSdk: string | null;
  sdkPackages: SdkPackages | null;
  gradleWrapperVersion: string | null;
  ready: boolean;
}

interface VpsData {
  vps: {
    hostname: string;
    platform: string;
    osRelease: string;
    cpu: { model: string; cores: number; usagePct: number | null; loadAvg: number[] };
    memory: { totalMb: number; usedMb: number; availableMb: number; usagePct: number };
    disk: { totalGb: number; freeGb: number; usedGb: number; usagePct: number } | null;
    uptimeSec: number;
    processUptimeSec: number;
    runtime: string;
    apiVersion: string;
    nodeEnv: string | null;
    repo: VpsRepo | null;
    // 0.6.137 — richer overview (older API servers omit these entirely)
    osInfo?: { distro: string | null; arch: string; timezone: string | null; serverTime: string };
    tools?: ToolInfo[];
    buildEnv?: BuildToolchain;
    now: string;
  };
}

interface NewCommit {
  sha: string;
  short: string;
  subject: string;
  date: string;
}

interface CheckResult {
  repo: { url: string; slug: string | null; branch: string };
  local: { sha: string; short: string; subject: string; commitTime: string };
  remote: { sha: string; short: string };
  upToDate: boolean;
  behind: number;
  ahead: number;
  newCommits: NewCommit[];
  checkedAt: string;
}

// ─── Formatting helpers ────────────────────────────────────────────

function formatUptime(sec: number, lang: 'ar' | 'fr' | 'en'): string {
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return lang === 'ar' ? `${d}ي ${h}س` : lang === 'fr' ? `${d}j ${h}h` : `${d}d ${h}h`;
  if (h > 0) return lang === 'ar' ? `${h}س ${m}د` : lang === 'fr' ? `${h}h ${m}min` : `${h}h ${m}m`;
  return lang === 'ar' ? `${m}دقيقة` : lang === 'fr' ? `${m}min` : `${m}m`;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

// ─── Component ─────────────────────────────────────────────────────

export function AdminVpsStatus() {
  const { lang } = useLanguage();

  // ── Poll state ──
  const [data, setData] = useState<VpsData | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const [refreshing, setRefreshing] = useState(false);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  // ── GitHub check state ──
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);

  // ── Rebuild state ──
  const [rebuildConfirmOpen, setRebuildConfirmOpen] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);

  const fetchStatus = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    try {
      const res = await apiFetch('/api/system/vps-status');
      if (res.ok) {
        const json = await res.json();
        if (json?.success) {
          setData(json as VpsData);
          setLoadState('ready');
          return;
        }
      }
      setLoadState((s) => (s !== 'ready' ? 'unavailable' : s));
    } catch {
      setLoadState((s) => (s !== 'ready' ? 'unavailable' : s));
    } finally {
      setRefreshing(false);
    }
  }, []);

  const currentView = useAppStore((s) => s.currentView);
  useEffect(() => {
    if (currentView !== 'admin-settings-vps') return;
    fetchStatus();
    pollTimer.current = setInterval(() => fetchStatus(true), 15_000);
    return () => {
      if (pollTimer.current) {
        clearInterval(pollTimer.current);
        pollTimer.current = null;
      }
    };
  }, [fetchStatus, currentView]);

  // ── Manual GitHub check (fetches the remote — button only) ──
  const runGithubCheck = useCallback(async () => {
    setChecking(true);
    setCheckError(null);
    try {
      const res = await apiFetch('/api/system/github-check');
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.success) {
        setCheck(json.check as CheckResult);
      } else {
        setCheck(null);
        setCheckError(apiErrorText(json?.error, lang, ['تعذر إتمام فحص GitHub', 'Impossible d’effectuer la vérification GitHub', 'Could not complete the GitHub check']));
      }
    } catch {
      setCheck(null);
      setCheckError(lang === 'ar' ? 'فشل الاتصال بالخادم' : lang === 'fr' ? 'Impossible de contacter le serveur' : 'Connection to the server failed');
    } finally {
      setChecking(false);
    }
  }, [lang]);

  // ── Manual rebuild (same pipeline as the watcher) ──
  const runRebuild = useCallback(async () => {
    setRebuildConfirmOpen(false);
    setRebuilding(true);
    try {
      const force = check ? check.upToDate : false;
      const res = await apiFetch('/api/system/rebuild', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.success) {
        toast.success(
          lang === 'ar'
            ? 'بدأت إعادة البناء — server-update يسحب آخر إصدار ويعيد بناء الخدمات، ثم يُرفق تقرير server-doctor. تابع التقدم في نشاط النشر التلقائي.'
            : lang === 'fr'
              ? 'Reconstruction lancée — server-update récupère le dernier commit et reconstruit les services, puis un rapport server-doctor est ajouté. Suivez l’avancement dans l’activité Auto-Deploy.'
              : 'Rebuild started — server-update pulls the latest commit and rebuilds the services, then a server-doctor report is appended. Track progress in the Auto-Deploy activity.'
        );
        // the served commit changes once the deploy finishes
        setTimeout(() => fetchStatus(true), 60_000);
        setTimeout(() => setRebuilding(false), 180_000);
      } else {
        toast.error(apiErrorText(json?.error, lang, ['فشل بدء إعادة البناء', 'Impossible de démarrer la reconstruction', 'Failed to start the rebuild']));
        setRebuilding(false);
      }
    } catch {
      toast.error(lang === 'ar' ? 'خطأ في الاتصال' : lang === 'fr' ? 'Erreur de connexion' : 'Connection error');
      setRebuilding(false);
    }
  }, [check, lang, fetchStatus]);

  // ─── Loading / unavailable states ───
  if (loadState === 'loading') {
    return <Skeleton className="h-64 w-full rounded-2xl" />;
  }

  if (loadState === 'unavailable' || !data) {
    return (
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 rounded-xl">
        <CardContent className="p-4 flex items-center gap-3 text-muted-foreground">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <p className="text-xs">
            {lang === 'ar'
              ? 'حالة الخادم (VPS) غير متاحة — يلزم تحديث blasti-api إلى أحدث إصدار.'
              : lang === 'fr'
                ? 'L’état du serveur (VPS) est indisponible — blasti-api doit être mis à jour vers la dernière version.'
                : 'VPS status is not available — blasti-api needs an update to the latest version.'}
          </p>
        </CardContent>
      </Card>
    );
  }

  const v = data.vps;
  const repo = v.repo;

  return (
    <motion.div initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35 }}>
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 rounded-xl">
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="text-base flex items-center gap-2">
              <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-emerald-200 to-teal-300 dark:from-emerald-900/40 dark:to-teal-800/40 flex items-center justify-center shadow-sm">
                <Server className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
              </div>
              {lang === 'ar' ? 'خادم الاستضافة (VPS)' : lang === 'fr' ? 'Serveur d’hébergement (VPS)' : 'VPS Server'}
            </CardTitle>
            <div className="flex items-center gap-2">
              <Badge variant="outline" className="text-[10px] px-2 py-0 text-muted-foreground hidden sm:flex">
                {v.hostname}
              </Badge>
              <Button
                variant="ghost"
                size="icon"
                className="h-8 w-8 text-muted-foreground"
                onClick={() => fetchStatus(true)}
                disabled={refreshing}
                title={lang === 'ar' ? 'تحديث' : lang === 'fr' ? 'Actualiser' : 'Refresh'}
              >
                <RefreshCw className={`h-3.5 w-3.5 ${refreshing ? 'animate-spin' : ''}`} />
              </Button>
            </div>
          </div>
        </CardHeader>
        <CardContent className="pt-0 space-y-4">
          {/* ── Resource tiles ── */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            {/* CPU */}
            <div className="rounded-xl border border-emerald-200/60 dark:border-emerald-800/40 bg-emerald-50/40 dark:bg-emerald-900/10 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium flex items-center gap-1.5">
                  <Cpu className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  {lang === 'ar' ? 'المعالج' : lang === 'fr' ? 'Processeur' : 'CPU'}
                </span>
                <span className="text-xs font-semibold font-mono">
                  {v.cpu.usagePct !== null ? `${v.cpu.usagePct}%` : '—'}
                </span>
              </div>
              <Progress value={v.cpu.usagePct ?? 0} className="h-1.5" />
              <p className="text-[10px] text-muted-foreground truncate" title={v.cpu.model}>
                {v.cpu.cores} {lang === 'ar' ? 'نواة' : lang === 'fr' ? 'cœurs' : 'cores'}
                {v.cpu.loadAvg?.[0] !== undefined ? ` · load ${v.cpu.loadAvg[0]}` : ''}
              </p>
            </div>
            {/* RAM */}
            <div className="rounded-xl border border-emerald-200/60 dark:border-emerald-800/40 bg-emerald-50/40 dark:bg-emerald-900/10 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium flex items-center gap-1.5">
                  <MemoryStick className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  {lang === 'ar' ? 'الذاكرة' : lang === 'fr' ? 'Mémoire' : 'RAM'}
                </span>
                <span className="text-xs font-semibold font-mono">{v.memory.usagePct}%</span>
              </div>
              <Progress value={v.memory.usagePct} className="h-1.5" />
              <p className="text-[10px] text-muted-foreground">
                {v.memory.usedMb} / {v.memory.totalMb} MB
              </p>
            </div>
            {/* Storage */}
            <div className="rounded-xl border border-emerald-200/60 dark:border-emerald-800/40 bg-emerald-50/40 dark:bg-emerald-900/10 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium flex items-center gap-1.5">
                  <HardDrive className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  {lang === 'ar' ? 'التخزين' : lang === 'fr' ? 'Stockage' : 'Storage'}
                </span>
                <span className="text-xs font-semibold font-mono">
                  {v.disk ? `${v.disk.usagePct}%` : '—'}
                </span>
              </div>
              <Progress value={v.disk?.usagePct ?? 0} className="h-1.5" />
              <p className="text-[10px] text-muted-foreground">
                {v.disk ? `${v.disk.usedGb} / ${v.disk.totalGb} GB` : lang === 'ar' ? 'غير متاح' : lang === 'fr' ? 'indisponible' : 'unavailable'}
              </p>
            </div>
            {/* Uptime */}
            <div className="rounded-xl border border-emerald-200/60 dark:border-emerald-800/40 bg-emerald-50/40 dark:bg-emerald-900/10 p-3 space-y-2">
              <div className="flex items-center justify-between">
                <span className="text-xs font-medium flex items-center gap-1.5">
                  <Clock className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  {lang === 'ar' ? 'مدة التشغيل' : lang === 'fr' ? 'Disponibilité' : 'Uptime'}
                </span>
              </div>
              <p className="text-sm font-semibold">{formatUptime(v.uptimeSec, lang)}</p>
              <p className="text-[10px] text-muted-foreground">
                {lang === 'ar' ? 'الـ API:' : 'API:'} {formatUptime(v.processUptimeSec, lang)}
              </p>
            </div>
          </div>

          {/* ── 0.6.137 — System details (OS / kernel / arch / timezone) ── */}
          {v.osInfo && (
            <div className="rounded-xl border border-border/60 bg-muted/30 p-3 space-y-2">
              <span className="text-xs font-medium flex items-center gap-1.5">
                <Info className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                {lang === 'ar' ? 'تفاصيل النظام' : lang === 'fr' ? 'Détails du système' : 'System details'}
              </span>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-x-4 gap-y-1.5 text-[11px]">
                {([
                  [lang === 'ar' ? 'التوزيعة' : lang === 'fr' ? 'Distribution' : 'Distro', v.osInfo.distro ?? '—'],
                  [lang === 'ar' ? 'النواة' : lang === 'fr' ? 'Noyau' : 'Kernel', v.osRelease],
                  [lang === 'ar' ? 'المعمارية' : lang === 'fr' ? 'Architecture' : 'Arch', v.osInfo.arch],
                  [lang === 'ar' ? 'المنطقة الزمنية' : lang === 'fr' ? 'Fuseau horaire' : 'Timezone', v.osInfo.timezone ?? '—'],
                  [lang === 'ar' ? 'بيئة التشغيل' : lang === 'fr' ? 'Environnement d’exécution' : 'Runtime', v.runtime],
                  ['API', `v${v.apiVersion}${v.nodeEnv ? ` · ${v.nodeEnv}` : ''}`],
                ] as Array<[string, string]>).map(([label, value]) => (
                  <div key={label} className="min-w-0">
                    <p className="text-muted-foreground">{label}</p>
                    <p className="font-medium truncate" title={value}>{value}</p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ── 0.6.137 — Android build toolchain (JDK / keytool / SDK) ── */}
          {v.buildEnv && (
            <div className="rounded-xl border border-border/60 bg-muted/30 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-xs font-medium flex items-center gap-1.5">
                  <Layers className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                  {lang === 'ar' ? 'بيئة بناء Android (AAB/APK)' : lang === 'fr' ? 'Chaîne de build Android (AAB/APK)' : 'Android build toolchain (AAB/APK)'}
                </span>
                {v.buildEnv.ready ? (
                  <Badge className="bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400 text-[10px] px-1.5 py-0">
                    {lang === 'ar' ? 'جاهز' : lang === 'fr' ? 'prêt' : 'ready'}
                  </Badge>
                ) : (
                  <Badge className="bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400 text-[10px] px-1.5 py-0">
                    {lang === 'ar' ? 'غير مكتمل' : lang === 'fr' ? 'incomplet' : 'incomplete'}
                  </Badge>
                )}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-4 gap-y-1.5 text-[11px]">
                <div className="min-w-0">
                  <p className="text-muted-foreground">{lang === 'ar' ? 'جافا (JDK)' : 'Java (JDK)'}</p>
                  <p className="font-medium truncate" title={v.buildEnv.javaHome ?? undefined}>
                    {v.buildEnv.javaHome
                      ? `JDK ${v.buildEnv.javaVersion ?? v.buildEnv.javaVersionFromEnvFile ?? '?'}${v.buildEnv.gradleWrapperVersion ? ` · Gradle ${v.buildEnv.gradleWrapperVersion}` : ''}`
                      : lang === 'ar' ? 'غير مثبت' : lang === 'fr' ? 'non installé' : 'not installed'}
                  </p>
                  {v.buildEnv.javaHome && <p className="text-[10px] text-muted-foreground truncate" dir="ltr">{v.buildEnv.javaHome}</p>}
                </div>
                <div className="min-w-0">
                  <p className="text-muted-foreground">keytool</p>
                  <p className="font-medium truncate" title={v.buildEnv.keytoolPath ?? undefined}>
                    {v.buildEnv.keytoolPath ? (lang === 'ar' ? 'متوفر' : lang === 'fr' ? 'disponible' : 'available') : lang === 'ar' ? 'غير متوفر' : lang === 'fr' ? 'absent' : 'missing'}
                  </p>
                </div>
                <div className="min-w-0">
                  <p className="text-muted-foreground">Android SDK</p>
                  <p className="font-medium truncate" title={v.buildEnv.androidSdk ?? undefined}>
                    {v.buildEnv.androidSdk ?? (lang === 'ar' ? 'غير مثبت' : lang === 'fr' ? 'non installé' : 'not installed')}
                  </p>
                </div>
                <div className="min-w-0">
                  <p className="text-muted-foreground">{lang === 'ar' ? 'حزم SDK' : lang === 'fr' ? 'Paquets SDK' : 'SDK packages'}</p>
                  {v.buildEnv.sdkPackages ? (
                    <p className="font-medium truncate" dir="ltr" title={v.buildEnv.sdkPackages.platforms.concat(v.buildEnv.sdkPackages.buildTools).join(', ')}>
                      {[
                        ...v.buildEnv.sdkPackages.platforms,
                        ...v.buildEnv.sdkPackages.buildTools.map((bt) => `build-tools ${bt}`),
                        v.buildEnv.sdkPackages.platformTools ? 'platform-tools' : '',
                        v.buildEnv.sdkPackages.cmdlineTools ? 'cmdline-tools' : '',
                      ].filter(Boolean).join(' · ') || '—'}
                    </p>
                  ) : (
                    <p className="font-medium">—</p>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* ── 0.6.137 — Installed packages, kits & tools ── */}
          {v.tools && v.tools.length > 0 && (
            <div className="rounded-xl border border-border/60 bg-muted/30 p-3 space-y-2">
              <span className="text-xs font-medium flex items-center gap-1.5">
                <Wrench className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                {lang === 'ar' ? 'الحزم والأدوات المثبتة' : lang === 'fr' ? 'Paquets, kits et outils installés' : 'Installed packages, kits & tools'}
              </span>
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-4 gap-1.5 max-h-56 overflow-y-auto custom-scrollbar pe-1">
                {v.tools.map((tool) => (
                  <div
                    key={tool.name}
                    className={`rounded-lg border p-2 space-y-0.5 ${
                      tool.installed
                        ? 'border-green-200/60 dark:border-green-800/40 bg-green-50/40 dark:bg-green-900/10'
                        : 'border-border/60 bg-background/40'
                    }`}
                    title={tool.path ?? undefined}
                  >
                    <div className="flex items-center gap-1.5 min-w-0">
                      {tool.installed ? (
                        <CheckCircle2 className="h-3 w-3 text-green-600 shrink-0" />
                      ) : (
                        <span className="h-3 w-3 rounded-full border border-muted-foreground/40 shrink-0" />
                      )}
                      <span className="text-[11px] font-medium truncate" dir="ltr">{tool.name}</span>
                    </div>
                    <p className="text-[10px] text-muted-foreground truncate" dir="ltr">
                      {tool.installed ? (tool.version ?? (lang === 'ar' ? 'مثبت' : lang === 'fr' ? 'installé' : 'installed')) : (lang === 'ar' ? 'غير مثبت' : lang === 'fr' ? 'non installé' : 'not installed')}
                    </p>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ── Currently served build ── */}
          <div className="rounded-xl border border-border/60 bg-muted/30 p-3 space-y-2">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <span className="text-xs font-medium flex items-center gap-1.5">
                <GitBranch className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                {lang === 'ar' ? 'الإصدار المشغّل حالياً (git)' : lang === 'fr' ? 'Build actuellement servi (git)' : 'Currently served build (git)'}
              </span>
              {repo?.dirtyFiles ? (
                <Badge className="bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400 text-[10px] px-1.5 py-0">
                  {lang === 'ar' ? `${repo.dirtyFiles} ملف غير مُرحّل` : lang === 'fr' ? `${repo.dirtyFiles} fichier(s) non commité(s)` : `${repo.dirtyFiles} uncommitted`}
                </Badge>
              ) : (
                <Badge className="bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400 text-[10px] px-1.5 py-0">
                  {lang === 'ar' ? 'نظيف' : lang === 'fr' ? 'propre' : 'clean'}
                </Badge>
              )}
            </div>
            {repo?.sha ? (
              <div className="text-[11px] text-muted-foreground space-y-1">
                <p className="flex items-center gap-1 flex-wrap">
                  <span className="font-mono font-semibold text-foreground">
                    {repo.branch} @ {repo.short}
                  </span>
                  <span className="opacity-70">· {formatDateTime(repo.commitTime)}</span>
                </p>
                <p className="truncate" title={repo.subject}>
                  {repo.subject}
                </p>
                <p className="opacity-70 truncate">
                  {repo.slug ?? repo.remoteUrl} · {v.platform} · {v.runtime} · API v{v.apiVersion}
                </p>
              </div>
            ) : (
              <p className="text-[11px] text-muted-foreground">
                {repo?.error
                  ? apiErrorText(repo.error, lang, ['لا توجد معلومات git على هذا الخادم', 'Aucune information git sur ce serveur', 'No git information on this server'])
                  : lang === 'ar'
                    ? 'لا توجد معلومات git على هذا الخادم'
                    : lang === 'fr'
                      ? 'Aucune information git sur ce serveur'
                      : 'No git information on this server'}
              </p>
            )}
          </div>

          {/* ── Actions: manual GitHub check + rebuild ── */}
          <div className="space-y-3">
            <div className="flex items-center gap-2 flex-wrap">
              <Button
                size="sm"
                variant="outline"
                className="h-8 text-xs border-emerald-300 dark:border-emerald-700 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-50 dark:hover:bg-emerald-900/20"
                onClick={runGithubCheck}
                disabled={checking}
              >
                {checking ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin me-1.5" />
                ) : (
                  <GitPullRequest className="h-3.5 w-3.5 me-1.5" />
                )}
                {lang === 'ar' ? 'فحص GitHub يدوياً' : lang === 'fr' ? 'Vérifier GitHub maintenant' : 'Check GitHub now'}
              </Button>
              <Button
                size="sm"
                className="h-8 text-xs bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-600 hover:to-teal-600 text-white shadow-sm"
                onClick={() => setRebuildConfirmOpen(true)}
                disabled={rebuilding}
              >
                {rebuilding ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin me-1.5" />
                ) : (
                  <Rocket className="h-3.5 w-3.5 me-1.5" />
                )}
                {rebuilding
                  ? lang === 'ar'
                    ? 'إعادة البناء جارية…'
                    : lang === 'fr'
                      ? 'Reconstruction en cours…'
                      : 'Rebuilding…'
                  : lang === 'ar'
                    ? 'إعادة بناء من إصدار جديد'
                    : lang === 'fr'
                      ? 'Reconstruire depuis un nouveau commit'
                      : 'Rebuild from new commit'}
              </Button>
              {check && (
                <span className="text-[10px] text-muted-foreground">
                  {lang === 'ar' ? 'فُحص:' : lang === 'fr' ? 'vérifié :' : 'checked:'} {formatDateTime(check.checkedAt)}
                </span>
              )}
            </div>

            {/* Check error */}
            {checkError && (
              <div className="rounded-lg border border-red-200/70 dark:border-red-800/40 bg-red-50/60 dark:bg-red-900/10 p-3 flex items-start gap-2">
                <AlertTriangle className="h-4 w-4 text-red-500 shrink-0 mt-0.5" />
                <p className="text-[11px] text-red-700 dark:text-red-400 break-words">{checkError}</p>
              </div>
            )}

            {/* Check result */}
            {check && (
              <div
                className={`rounded-xl border p-3 space-y-2 ${
                  check.upToDate
                    ? 'border-green-200/60 dark:border-green-800/40 bg-green-50/50 dark:bg-green-900/10'
                    : 'border-amber-200/60 dark:border-amber-800/40 bg-amber-50/50 dark:bg-amber-900/10'
                }`}
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-xs font-medium flex items-center gap-1.5">
                    {check.upToDate ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-green-600" />
                    ) : (
                      <AlertTriangle className="h-3.5 w-3.5 text-amber-600" />
                    )}
                    {check.upToDate
                      ? lang === 'ar'
                        ? 'الخادم محدَّث — نفس إصدار GitHub'
                        : lang === 'fr'
                          ? 'Le serveur est à jour — même commit que GitHub'
                          : 'Server is up to date — same commit as GitHub'
                      : lang === 'ar'
                        ? `يوجد ${check.behind} إصدار جديد على GitHub — اضغط "إعادة بناء" للتحديث`
                        : lang === 'fr'
                          ? `${check.behind} nouveau(x) commit(s) sur GitHub — appuyez sur « Reconstruire » pour déployer`
                          : `${check.behind} new commit(s) on GitHub — press "Rebuild" to deploy`}
                  </span>
                  <span className="text-[10px] font-mono text-muted-foreground">
                    {check.repo.slug ?? ''} · {check.repo.branch} @ {check.remote.short}
                  </span>
                </div>
                {check.newCommits.length > 0 && (
                  <div className="max-h-36 overflow-y-auto custom-scrollbar space-y-1 pe-1">
                    {check.newCommits.map((nc) => (
                      <div key={nc.sha} className="flex items-center gap-2 text-[11px] text-muted-foreground">
                        <Activity className="h-3 w-3 shrink-0 text-amber-500" />
                        <span className="font-mono shrink-0">{nc.short}</span>
                        <span className="truncate">{nc.subject}</span>
                        <span className="shrink-0 opacity-60">{formatDateTime(nc.date)}</span>
                      </div>
                    ))}
                  </div>
                )}
                {check.ahead > 0 && (
                  <p className="text-[10px] text-muted-foreground">
                    {lang === 'ar'
                      ? `ملاحظة: هذا الخادم يتقدّم بـ ${check.ahead} إصدار لم يُرفع بعد`
                      : lang === 'fr'
                        ? `Remarque : ce serveur compte ${check.ahead} commit(s) d’avance sur GitHub (non poussés)`
                        : `Note: this server is ${check.ahead} commit(s) ahead of GitHub (not pushed yet)`}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* ── Hint ── */}
          <div className="rounded-lg bg-muted/50 p-3 flex items-start gap-2">
            <Terminal className="h-3.5 w-3.5 text-muted-foreground shrink-0 mt-0.5" />
            <p className="text-[11px] text-muted-foreground">
              {lang === 'ar'
                ? '«إعادة البناء» تشغّل server-update + server-doctor في وحدة systemd مستقلة (blasti-rebuild) — نفس ما يُشغّل عبر SSH يدوياً — مع قفل تحديث مشترك حتى لا يتعارض مع المراقب التلقائي. وعند نشر مثبّتات جديدة من CI يُشعَل نفس المسار تلقائياً (deploy-trigger).'
                : lang === 'fr'
                  ? '« Reconstruire » lance server-update + server-doctor dans une unité systemd dédiée (blasti-rebuild) — les mêmes commandes qu’un admin lance via SSH — et détient le verrou de mise à jour partagé, sans jamais entrer en conflit avec l’auto-mise à jour. Lorsque la CI publie de nouveaux installateurs, le même pipeline est déclenché automatiquement (deploy-trigger).'
                  : '"Rebuild" runs server-update + server-doctor in a dedicated blasti-rebuild systemd unit — the same commands an admin runs over ssh — and holds the shared update lock, so it never races the auto-updater. When CI publishes new installers, the same pipeline is triggered automatically (deploy-trigger).'}
            </p>
          </div>
        </CardContent>
      </Card>

      {/* ── Rebuild confirm ── */}
      <AlertDialog open={rebuildConfirmOpen} onOpenChange={setRebuildConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {lang === 'ar' ? 'بدء إعادة البناء الآن؟' : lang === 'fr' ? 'Lancer la reconstruction maintenant ?' : 'Start the rebuild now?'}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {lang === 'ar'
                ? 'يشغّل نفس ما يشغّله المشرف عبر SSH: ‏deploy-oracle-vps.sh server-update (سحب الإصدار الجديد ← bun install ← db push ← بناء الويب ← إعادة تشغيل blasti-api و blasti-web و caddy) ثم تقرير server-doctor. يعمل في وحدة systemd مستقلة (blasti-rebuild) فلا تُوقفه إعادة تشغيل الـ API أثناء النشر.'
                : lang === 'fr'
                  ? 'Exécute exactement ce qu’un admin lance via SSH : deploy-oracle-vps.sh server-update (récupération du nouveau commit → bun install → db push → build web → redémarrage de blasti-api, blasti-web et caddy) puis un rapport server-doctor. Il s’exécute dans sa propre unité systemd (blasti-rebuild), donc le redémarrage de l’API en cours de déploiement ne peut pas l’interrompre.'
                  : 'Runs exactly what an admin runs over ssh: deploy-oracle-vps.sh server-update (git pull → bun install → db push → web build → restart blasti-api + blasti-web + caddy) followed by a server-doctor health report. It runs in its own systemd unit (blasti-rebuild), so the mid-deploy API restart cannot kill it.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{lang === 'ar' ? 'إلغاء' : lang === 'fr' ? 'Annuler' : 'Cancel'}</AlertDialogCancel>
            <AlertDialogAction
              className="bg-emerald-600 hover:bg-emerald-700 text-white"
              onClick={runRebuild}
            >
              <Rocket className="h-4 w-4 me-1" />
              {lang === 'ar' ? 'إعادة البناء' : lang === 'fr' ? 'Reconstruire' : 'Rebuild'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </motion.div>
  );
}
