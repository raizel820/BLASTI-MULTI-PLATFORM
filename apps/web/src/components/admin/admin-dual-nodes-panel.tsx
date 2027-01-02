'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useAppStore } from '@/store/use-app-store';
import { apiFetch } from '@/lib/api-fetch';
import { apiErrorText } from '@/lib/api-error-i18n';
import { useLanguage } from '@/hooks/use-language';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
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
import { toast } from 'sonner';
import {
  Server,
  Cloud,
  Cpu,
  MemoryStick,
  HardDrive,
  Clock,
  RefreshCw,
  Search,
  Package,
  ArrowUpCircle,
  Trash2,
  Shield,
  CheckCircle2,
  XCircle,
  Loader2,
  AlertTriangle,
  GitBranch,
  GitPullRequest,
  Rocket,
  Activity,
  Layers,
} from 'lucide-react';

type NodeKey = 'national' | 'oracle';

interface NodeService {
  name: string;
  status: string;
}

interface NodeRuntime {
  name: string;
  installed: boolean;
  version: string | null;
}

interface NodeSnapshot {
  role: NodeKey;
  online: boolean;
  hostname?: string;
  distro?: string | null;
  kernel?: string;
  arch?: string;
  uptimeSec?: number;
  cpu?: { model: string; cores: number; loadAvg: number[]; usagePct?: number | null };
  memory?: { totalMb: number; usedMb: number; availableMb: number; usagePct: number };
  disk?: { totalGb: number; usedGb: number; freeGb: number; usagePct: number } | null;
  services?: NodeService[];
  runtimes?: NodeRuntime[];
  packageStats?: { total: number; upgradable: number };
  checkedAt?: string;
  error?: string;
}

interface InstalledPackage {
  name: string;
  version: string;
  availableVersion: string | null;
  upgradable: boolean;
  description: string;
  protected: boolean;
}

interface VpsMeta {
  apiVersion: string;
  processUptimeSec: number;
  nodeEnv: string | null;
  cpuUsagePct: number | null;
  timezone: string | null;
  repo: {
    branch?: string;
    short?: string;
    subject?: string;
    commitTime?: string;
    dirtyFiles?: number;
    slug?: string | null;
    remoteUrl?: string;
    error?: string;
  } | null;
  buildEnv?: {
    javaHome: string | null;
    javaVersion: number | null;
    keytoolPath: string | null;
    androidSdk: string | null;
    gradleWrapperVersion: string | null;
    ready: boolean;
  };
}

interface CheckResult {
  repo: { slug: string | null; branch: string };
  remote: { short: string };
  upToDate: boolean;
  behind: number;
  ahead: number;
  newCommits: Array<{ sha: string; short: string; subject: string; date: string }>;
  checkedAt: string;
}

interface PendingAction {
  node: NodeKey;
  pkg: InstalledPackage;
  action: 'update' | 'uninstall';
}

function formatUptime(sec: number | undefined, lang: 'ar' | 'fr' | 'en'): string {
  if (!sec || sec <= 0) return '—';
  const d = Math.floor(sec / 86400);
  const h = Math.floor((sec % 86400) / 3600);
  const m = Math.floor((sec % 3600) / 60);
  if (d > 0) return lang === 'ar' ? `${d}ي ${h}س` : lang === 'fr' ? `${d}j ${h}h` : `${d}d ${h}h`;
  if (h > 0) return lang === 'ar' ? `${h}س ${m}د` : lang === 'fr' ? `${h}h ${m}min` : `${h}h ${m}m`;
  return lang === 'ar' ? `${m}د` : lang === 'fr' ? `${m}min` : `${m}m`;
}

function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Date(iso).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch {
    return iso;
  }
}

export function AdminDualNodesPanel() {
  const { lang } = useLanguage();
  const [nodes, setNodes] = useState<{ national: NodeSnapshot; oracle: NodeSnapshot } | null>(null);
  const [vpsMeta, setVpsMeta] = useState<VpsMeta | null>(null);
  const [loadingNodes, setLoadingNodes] = useState(true);
  const [activeNode, setActiveNode] = useState<NodeKey>('national');
  const [packages, setPackages] = useState<Record<NodeKey, InstalledPackage[]>>({ national: [], oracle: [] });
  const [loadingPkg, setLoadingPkg] = useState<Record<NodeKey, boolean>>({ national: false, oracle: false });
  const [pkgError, setPkgError] = useState<Record<NodeKey, string | null>>({ national: null, oracle: null });
  const [search, setSearch] = useState('');
  const [onlyUpgradable, setOnlyUpgradable] = useState(false);
  const [pendingAction, setPendingAction] = useState<PendingAction | null>(null);
  const [runningPkgKey, setRunningPkgKey] = useState<string | null>(null);
  const pollTimer = useRef<ReturnType<typeof setInterval> | null>(null);

  // Git & Rebuild controls (consolidated from AdminVpsStatus — zero duplication)
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<CheckResult | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const [rebuildConfirmOpen, setRebuildConfirmOpen] = useState(false);
  const [rebuilding, setRebuilding] = useState(false);

  const fetchNodes = useCallback(async (quiet = false) => {
    if (!quiet) setLoadingNodes(true);
    try {
      const [dualRes, vpsRes] = await Promise.all([
        apiFetch('/api/system/dual-nodes'),
        apiFetch('/api/system/vps-status'),
      ]);
      if (dualRes.ok) {
        const json = await dualRes.json().catch(() => ({}));
        if (json?.success && json?.nodes) setNodes(json.nodes);
      }
      if (vpsRes.ok) {
        const vj = await vpsRes.json().catch(() => ({}));
        if (vj?.success && vj?.vps) {
          setVpsMeta({
            apiVersion: vj.vps.apiVersion,
            processUptimeSec: vj.vps.processUptimeSec,
            nodeEnv: vj.vps.nodeEnv ?? null,
            cpuUsagePct: vj.vps.cpu?.usagePct ?? null,
            timezone: vj.vps.osInfo?.timezone ?? null,
            repo: vj.vps.repo ?? null,
            buildEnv: vj.vps.buildEnv,
          });
        }
      }
    } catch {
      // keep existing state cleanly
    } finally {
      if (!quiet) setLoadingNodes(false);
    }
  }, []);

  const fetchPackages = useCallback(async (node: NodeKey) => {
    setLoadingPkg((prev) => ({ ...prev, [node]: true }));
    setPkgError((prev) => ({ ...prev, [node]: null }));
    try {
      const res = await apiFetch(`/api/system/node-packages?node=${node}`);
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.success && Array.isArray(json.packages)) {
        setPackages((prev) => ({ ...prev, [node]: json.packages }));
      } else {
        setPkgError((prev) => ({
          ...prev,
          [node]: json?.error || (lang === 'ar' ? 'تعذر جلب الحزم' : lang === 'fr' ? 'Impossible de charger les paquets' : 'Failed to load packages'),
        }));
      }
    } catch {
      setPkgError((prev) => ({
        ...prev,
        [node]: lang === 'ar' ? 'فشل الاتصال بالعقدة' : lang === 'fr' ? 'Connexion au nœud échouée' : 'Failed to reach node',
      }));
    } finally {
      setLoadingPkg((prev) => ({ ...prev, [node]: false }));
    }
  }, [lang]);

  const currentView = useAppStore((s) => s.currentView);
  useEffect(() => {
    if (currentView !== 'admin-settings-vps') return;
    fetchNodes(false);
    fetchPackages('national');
    pollTimer.current = setInterval(() => fetchNodes(true), 30_000);
    return () => {
      if (pollTimer.current) {
        clearInterval(pollTimer.current);
        pollTimer.current = null;
      }
    };
  }, [fetchNodes, fetchPackages, currentView]);

  useEffect(() => {
    if (activeNode === 'oracle' && packages.oracle.length === 0 && !loadingPkg.oracle && !pkgError.oracle) {
      fetchPackages('oracle');
    }
  }, [activeNode, packages.oracle.length, loadingPkg.oracle, pkgError.oracle, fetchPackages]);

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
        setCheckError(apiErrorText(json?.error, lang, ['تعذر فحص GitHub', 'Vérification GitHub impossible', 'GitHub check failed']));
      }
    } catch {
      setCheck(null);
      setCheckError(lang === 'ar' ? 'فشل الاتصال بالخادم' : lang === 'fr' ? 'Connexion échouée' : 'Connection failed');
    } finally {
      setChecking(false);
    }
  }, [lang]);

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
            ? 'بدأت إعادة البناء في وحدة blasti-rebuild.'
            : lang === 'fr'
              ? 'Reconstruction lancée (blasti-rebuild).'
              : 'Rebuild started (blasti-rebuild).'
        );
        setTimeout(() => fetchNodes(true), 60_000);
        setTimeout(() => setRebuilding(false), 180_000);
      } else {
        toast.error(apiErrorText(json?.error, lang, ['فشل بدء إعادة البناء', 'Échec de la reconstruction', 'Rebuild failed']));
        setRebuilding(false);
      }
    } catch {
      toast.error(lang === 'ar' ? 'خطأ في الاتصال' : 'Connection error');
      setRebuilding(false);
    }
  }, [check, lang, fetchNodes]);

  const filteredPackages = useMemo(() => {
    const q = search.trim().toLowerCase();
    return packages[activeNode].filter((p) => {
      if (onlyUpgradable && !p.upgradable) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.version.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q)
      );
    });
  }, [packages, activeNode, search, onlyUpgradable]);

  const executePackageAction = useCallback(async () => {
    if (!pendingAction) return;
    const { node, pkg, action } = pendingAction;
    setPendingAction(null);
    const busyKey = `${node}:${pkg.name}`;
    setRunningPkgKey(busyKey);
    try {
      const endpoint = action === 'update' ? '/api/system/node-packages/update' : '/api/system/node-packages/uninstall';
      const res = await apiFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ node, packageName: pkg.name }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.success) {
        toast.success(
          action === 'update'
            ? (lang === 'ar' ? `تم تحديث الحزمة ${pkg.name}` : lang === 'fr' ? `Paquet ${pkg.name} mis à jour` : `Updated ${pkg.name}`)
            : (lang === 'ar' ? `تم إلغاء تثبيت ${pkg.name}` : lang === 'fr' ? `Paquet ${pkg.name} désinstallé` : `Uninstalled ${pkg.name}`)
        );
        await Promise.all([fetchPackages(node), fetchNodes(true)]);
      } else {
        toast.error(json?.error || (lang === 'ar' ? 'فشلت العملية' : lang === 'fr' ? 'Opération échouée' : 'Operation failed'));
      }
    } catch {
      toast.error(lang === 'ar' ? 'خطأ في الاتصال بالخادم' : 'Connection error');
    } finally {
      setRunningPkgKey(null);
    }
  }, [pendingAction, lang, fetchPackages, fetchNodes]);

  const renderNodeCard = (key: NodeKey, snapshot: NodeSnapshot | undefined) => {
    const isNational = key === 'national';
    const title = isNational
      ? (lang === 'ar' ? 'العقدة الوطنية (الجزائر — البيانات الشخصية)' : lang === 'fr' ? 'Nœud National (Algérie — Données personnelles)' : 'National Node (Algeria — Personal Data)')
      : (lang === 'ar' ? 'عقدة أوراكل (العمومية — دون بيانات شخصية)' : lang === 'fr' ? 'Nœud Oracle (Public — Sans données personnelles)' : 'Oracle Node (Public — Zero PII)');

    return (
      <Card
        key={key}
        className={`border shadow-sm rounded-xl cursor-pointer transition-colors ${
          activeNode === key
            ? isNational
              ? 'border-emerald-400 dark:border-emerald-600 bg-emerald-50/30 dark:bg-emerald-950/20'
              : 'border-sky-400 dark:border-sky-600 bg-sky-50/30 dark:bg-sky-950/20'
            : 'border-border/60 bg-white dark:bg-gray-900/80'
        }`}
        onClick={() => setActiveNode(key)}
      >
        <CardHeader className="pb-2.5">
          <div className="flex items-center justify-between gap-2 flex-wrap">
            <CardTitle className="text-sm flex items-center gap-2">
              <div
                className={`h-8 w-8 rounded-lg flex items-center justify-center ${
                  isNational
                    ? 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-400'
                    : 'bg-sky-100 text-sky-700 dark:bg-sky-900/40 dark:text-sky-400'
                }`}
              >
                {isNational ? <Server className="h-4 w-4" /> : <Cloud className="h-4 w-4" />}
              </div>
              <span>{title}</span>
            </CardTitle>
            {snapshot?.online ? (
              <Badge className="bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400 text-[10px] gap-1">
                <CheckCircle2 className="h-3 w-3" />
                {lang === 'ar' ? 'متصلة' : lang === 'fr' ? 'En ligne' : 'Online'}
              </Badge>
            ) : (
              <Badge className="bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400 text-[10px] gap-1">
                <XCircle className="h-3 w-3" />
                {lang === 'ar' ? 'غير متصلة' : lang === 'fr' ? 'Hors ligne' : 'Offline'}
              </Badge>
            )}
          </div>
        </CardHeader>
        <CardContent className="space-y-3 text-xs">
          {!snapshot?.online ? (
            <div className="flex items-start gap-2 text-red-600 dark:text-red-400 text-[11px]">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>{snapshot?.error || (lang === 'ar' ? 'تعذر الاتصال بهذه العقدة' : 'Unable to reach node')}</span>
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-x-3 gap-y-1 text-[11px] text-muted-foreground">
                <div className="truncate"><span className="text-foreground font-medium">{snapshot.hostname}</span> ({snapshot.arch})</div>
                <div className="truncate" title={snapshot.distro ?? ''}>{snapshot.distro ?? '—'}</div>
                <div className="flex items-center gap-1 flex-wrap">
                  <Clock className="h-3 w-3 shrink-0" />
                  <span>{formatUptime(snapshot.uptimeSec, lang)}</span>
                  {isNational && vpsMeta && (
                    <span className="opacity-75">· API v{vpsMeta.apiVersion} ({formatUptime(vpsMeta.processUptimeSec, lang)})</span>
                  )}
                </div>
                <div className="truncate">
                  Kernel {snapshot.kernel}
                  {isNational && vpsMeta?.timezone ? ` · ${vpsMeta.timezone}` : ''}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-2">
                <div className="rounded-lg border border-border/50 p-2 space-y-1">
                  {(() => {
                    const cpuPct =
                      isNational && vpsMeta?.cpuUsagePct !== null && vpsMeta?.cpuUsagePct !== undefined
                        ? vpsMeta.cpuUsagePct
                        : snapshot.cpu?.usagePct ?? null;
                    return (
                      <>
                        <div className="flex items-center justify-between text-[10px]">
                          <span className="flex items-center gap-1"><Cpu className="h-3 w-3" /> CPU</span>
                          <span className="font-mono font-semibold">
                            {cpuPct !== null ? `${cpuPct}%` : `${snapshot.cpu?.cores ?? '—'}c`}
                          </span>
                        </div>
                        {cpuPct !== null && <Progress value={cpuPct} className="h-1" />}
                      </>
                    );
                  })()}
                  <p className="text-[10px] text-muted-foreground font-mono">
                    {snapshot.cpu?.cores ?? '—'}c · load {snapshot.cpu?.loadAvg?.[0] ?? '—'}
                  </p>
                </div>
                <div className="rounded-lg border border-border/50 p-2 space-y-1">
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="flex items-center gap-1"><MemoryStick className="h-3 w-3" /> RAM</span>
                    <span className="font-mono font-semibold">{snapshot.memory?.usagePct ?? 0}%</span>
                  </div>
                  <Progress value={snapshot.memory?.usagePct ?? 0} className="h-1" />
                  <p className="text-[10px] text-muted-foreground">{snapshot.memory?.usedMb}/{snapshot.memory?.totalMb}M</p>
                </div>
                <div className="rounded-lg border border-border/50 p-2 space-y-1">
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="flex items-center gap-1"><HardDrive className="h-3 w-3" /> Disk</span>
                    <span className="font-mono font-semibold">{snapshot.disk?.usagePct ?? 0}%</span>
                  </div>
                  <Progress value={snapshot.disk?.usagePct ?? 0} className="h-1" />
                  <p className="text-[10px] text-muted-foreground">{snapshot.disk?.usedGb}/{snapshot.disk?.totalGb}G</p>
                </div>
              </div>

              {snapshot.services && snapshot.services.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {snapshot.services.map((svc) => (
                    <Badge
                      key={svc.name}
                      variant="outline"
                      className={`text-[10px] px-1.5 py-0 font-mono ${
                        svc.status === 'active'
                          ? 'border-green-300 text-green-700 dark:border-green-800 dark:text-green-400'
                          : 'border-amber-300 text-amber-700 dark:border-amber-800 dark:text-amber-400'
                      }`}
                    >
                      {svc.name}: {svc.status}
                    </Badge>
                  ))}
                </div>
              )}

              {snapshot.runtimes && snapshot.runtimes.length > 0 && (
                <div className="flex flex-wrap gap-1.5 text-[10px] text-muted-foreground">
                  {snapshot.runtimes.map((rt) => (
                    <span key={rt.name} className="rounded bg-muted px-1.5 py-0.5 font-mono" dir="ltr">
                      {rt.name}: {rt.version}
                    </span>
                  ))}
                </div>
              )}

              {snapshot.packageStats && (
                <div className="flex items-center justify-between text-[11px] pt-1 border-t border-border/50">
                  <span className="flex items-center gap-1.5 text-muted-foreground">
                    <Package className="h-3.5 w-3.5" />
                    {lang === 'ar'
                      ? `${snapshot.packageStats.total} حزمة مثبتة`
                      : lang === 'fr'
                        ? `${snapshot.packageStats.total} paquets installés`
                        : `${snapshot.packageStats.total} installed packages`}
                  </span>
                  {snapshot.packageStats.upgradable > 0 && (
                    <Badge className="bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300 text-[10px]">
                      {snapshot.packageStats.upgradable}{' '}
                      {lang === 'ar' ? 'قابلة للتحديث' : lang === 'fr' ? 'mise(s) à jour' : 'upgradable'}
                    </Badge>
                  )}
                </div>
              )}
            </>
          )}
        </CardContent>
      </Card>
    );
  };

  if (loadingNodes && !nodes) {
    return <Skeleton className="h-56 w-full rounded-2xl" />;
  }

  const repo = vpsMeta?.repo;

  return (
    <div className="space-y-4">
      {/* ── Header ── */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <h3 className="text-sm font-semibold flex items-center gap-2">
          <Server className="h-4 w-4 text-emerald-600" />
          {lang === 'ar'
            ? 'البنية ثنائية العقدة (الوطنية + أوراكل)'
            : lang === 'fr'
              ? 'Architecture bi-nœuds (National + Oracle)'
              : 'Dual-Node Infrastructure (National + Oracle)'}
        </h3>
        <Button
          size="sm"
          variant="outline"
          className="h-8 text-xs gap-1.5"
          onClick={() => {
            fetchNodes(false);
            fetchPackages(activeNode);
          }}
        >
          <RefreshCw className={`h-3.5 w-3.5 ${(loadingNodes || loadingPkg[activeNode]) ? 'animate-spin' : ''}`} />
          {lang === 'ar' ? 'تحديث الكل' : lang === 'fr' ? 'Actualiser' : 'Refresh all'}
        </Button>
      </div>

      {/* ── Unified Dual-Node Status Cards ── */}
      <div className="grid grid-cols-1 xl:grid-cols-2 gap-3">
        {renderNodeCard('national', nodes?.national)}
        {renderNodeCard('oracle', nodes?.oracle)}
      </div>

      {/* ── Compact Git / Deploy Controls (no duplicated resource tiles) ── */}
      {vpsMeta && (
        <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 rounded-xl">
          <CardContent className="p-3.5 space-y-2.5">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2.5">
              <div className="flex items-center gap-2 flex-wrap text-xs">
                <GitBranch className="h-4 w-4 text-emerald-600 shrink-0" />
                <span className="font-medium">
                  {lang === 'ar' ? 'الإصدار المشغّل:' : lang === 'fr' ? 'Build actif :' : 'Active build:'}
                </span>
                <Badge variant="outline" className="font-mono text-[11px]">
                  v{vpsMeta.apiVersion}{vpsMeta.nodeEnv ? ` · ${vpsMeta.nodeEnv}` : ''}
                </Badge>
                {repo?.short && (
                  <span className="font-mono text-[11px] text-muted-foreground">
                    {repo.branch} @ {repo.short}
                  </span>
                )}
                {repo?.dirtyFiles ? (
                  <Badge className="bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400 text-[10px]">
                    {repo.dirtyFiles} {lang === 'ar' ? 'غير مُرحّل' : 'uncommitted'}
                  </Badge>
                ) : null}
                {vpsMeta.buildEnv && (
                  <Badge variant="outline" className="text-[10px] gap-1">
                    <Layers className="h-3 w-3" />
                    Android SDK: {vpsMeta.buildEnv.ready ? (lang === 'ar' ? 'جاهز' : 'ready') : (lang === 'ar' ? 'غير مثبت على الوطنية' : 'not on national')}
                  </Badge>
                )}
              </div>

              <div className="flex items-center gap-2 shrink-0 flex-wrap">
                <Button
                  size="sm"
                  variant="outline"
                  className="h-7 text-xs gap-1.5"
                  onClick={runGithubCheck}
                  disabled={checking}
                >
                  {checking ? <Loader2 className="h-3 w-3 animate-spin" /> : <GitPullRequest className="h-3 w-3" />}
                  {lang === 'ar' ? 'فحص GitHub' : lang === 'fr' ? 'Vérifier GitHub' : 'Check GitHub'}
                </Button>
                <Button
                  size="sm"
                  className="h-7 text-xs gap-1.5 bg-gradient-to-r from-emerald-500 to-teal-500 hover:from-emerald-600 hover:to-teal-600 text-white"
                  onClick={() => setRebuildConfirmOpen(true)}
                  disabled={rebuilding}
                >
                  {rebuilding ? <Loader2 className="h-3 w-3 animate-spin" /> : <Rocket className="h-3 w-3" />}
                  {lang === 'ar' ? 'إعادة بناء' : lang === 'fr' ? 'Reconstruire' : 'Rebuild'}
                </Button>
              </div>
            </div>

            {checkError && (
              <div className="rounded-lg border border-red-200 bg-red-50/60 dark:border-red-900/40 dark:bg-red-950/20 p-2 text-[11px] text-red-700 dark:text-red-400">
                {checkError}
              </div>
            )}

            {check && (
              <div
                className={`rounded-lg border p-2.5 text-[11px] space-y-1.5 ${
                  check.upToDate
                    ? 'border-green-200/60 bg-green-50/50 dark:border-green-900/40 dark:bg-green-950/20'
                    : 'border-amber-200/60 bg-amber-50/50 dark:border-amber-900/40 dark:bg-amber-950/20'
                }`}
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="font-medium flex items-center gap-1.5">
                    {check.upToDate ? <CheckCircle2 className="h-3.5 w-3.5 text-green-600" /> : <AlertTriangle className="h-3.5 w-3.5 text-amber-600" />}
                    {check.upToDate
                      ? (lang === 'ar' ? 'محدّث مع GitHub' : 'Up to date with GitHub')
                      : (lang === 'ar' ? `${check.behind} تحديث جديد على GitHub` : `${check.behind} new commit(s) on GitHub`)}
                  </span>
                  <span className="font-mono text-[10px] text-muted-foreground">
                    {check.repo.branch} @ {check.remote.short} · {formatDateTime(check.checkedAt)}
                  </span>
                </div>
                {check.newCommits.length > 0 && (
                  <div className="max-h-24 overflow-y-auto space-y-0.5">
                    {check.newCommits.map((nc) => (
                      <div key={nc.sha} className="flex items-center gap-2 text-muted-foreground">
                        <Activity className="h-3 w-3 shrink-0 text-amber-500" />
                        <span className="font-mono shrink-0">{nc.short}</span>
                        <span className="truncate">{nc.subject}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            )}
          </CardContent>
        </Card>
      )}

      {/* ── Installed Packages Manager ── */}
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 rounded-xl">
        <CardHeader className="pb-3">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <CardTitle className="text-sm flex items-center gap-2">
              <Package className="h-4 w-4 text-emerald-600" />
              {lang === 'ar'
                ? 'الحزم المثبتة وإصداراتها'
                : lang === 'fr'
                  ? 'Paquets installés et versions exactes'
                  : 'Installed Packages & Exact Versions'}
            </CardTitle>
            <div className="flex items-center gap-1.5 flex-wrap">
              <Button
                size="sm"
                variant={activeNode === 'national' ? 'default' : 'outline'}
                className="h-7 text-xs"
                onClick={() => setActiveNode('national')}
              >
                {lang === 'ar' ? 'الوطنية' : 'National'}
                <span className="ms-1 opacity-75">({packages.national.length || nodes?.national.packageStats?.total || 0})</span>
              </Button>
              <Button
                size="sm"
                variant={activeNode === 'oracle' ? 'default' : 'outline'}
                className="h-7 text-xs"
                onClick={() => setActiveNode('oracle')}
              >
                {lang === 'ar' ? 'أوراكل' : 'Oracle'}
                <span className="ms-1 opacity-75">({packages.oracle.length || nodes?.oracle.packageStats?.total || 0})</span>
              </Button>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 pt-2">
            <div className="relative flex-1">
              <Search className="h-3.5 w-3.5 text-muted-foreground absolute top-1/2 -translate-y-1/2 start-2.5" />
              <Input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={lang === 'ar' ? 'ابحث باسم الحزمة أو الإصدار...' : lang === 'fr' ? 'Rechercher un paquet ou version...' : 'Search package or version...'}
                className="h-8 text-xs ps-8"
              />
            </div>
            <Button
              size="sm"
              variant={onlyUpgradable ? 'default' : 'outline'}
              className="h-8 text-xs gap-1.5 shrink-0"
              onClick={() => setOnlyUpgradable((v) => !v)}
            >
              <ArrowUpCircle className="h-3.5 w-3.5" />
              {lang === 'ar' ? 'القابلة للتحديث فقط' : lang === 'fr' ? 'Mises à jour' : 'Upgradable only'}
            </Button>
          </div>
        </CardHeader>

        <CardContent className="pt-0">
          {pkgError[activeNode] && (
            <div className="rounded-lg border border-red-200 bg-red-50/60 dark:border-red-900/40 dark:bg-red-950/20 p-3 text-xs text-red-700 dark:text-red-400 flex items-center gap-2 mb-3">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>{pkgError[activeNode]}</span>
            </div>
          )}

          {loadingPkg[activeNode] && packages[activeNode].length === 0 ? (
            <div className="space-y-2 py-4">
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
            </div>
          ) : (
            <div className="max-h-[420px] overflow-y-auto overflow-x-auto border border-border/60 rounded-lg">
              <table className="w-full text-xs">
                <thead className="bg-muted/60 sticky top-0 z-10">
                  <tr className="text-start">
                    <th className="py-2 px-3 text-start font-medium">{lang === 'ar' ? 'الحزمة' : lang === 'fr' ? 'Paquet' : 'Package'}</th>
                    <th className="py-2 px-3 text-start font-medium">{lang === 'ar' ? 'الإصدار المثبّت' : lang === 'fr' ? 'Version installée' : 'Installed'}</th>
                    <th className="py-2 px-3 text-start font-medium">{lang === 'ar' ? 'التحديث المتاح' : lang === 'fr' ? 'Disponible' : 'Available'}</th>
                    <th className="py-2 px-3 text-end font-medium">{lang === 'ar' ? 'إجراءات' : 'Actions'}</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border/50">
                  {filteredPackages.slice(0, 250).map((pkg) => {
                    const busy = runningPkgKey === `${activeNode}:${pkg.name}`;
                    return (
                      <tr key={pkg.name} className="hover:bg-muted/30">
                        <td className="py-2 px-3 max-w-[260px]">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="font-mono font-medium truncate" dir="ltr" title={pkg.name}>{pkg.name}</span>
                            {pkg.protected && (
                              <span title={lang === 'ar' ? 'حزمة نظام محمية' : 'Protected core package'} className="shrink-0 inline-flex">
                                <Shield className="h-3 w-3 text-emerald-600" />
                              </span>
                            )}
                          </div>
                          {pkg.description && (
                            <p className="text-[10px] text-muted-foreground truncate" title={pkg.description}>{pkg.description}</p>
                          )}
                        </td>
                        <td className="py-2 px-3 font-mono text-[11px]" dir="ltr">{pkg.version}</td>
                        <td className="py-2 px-3 font-mono text-[11px]" dir="ltr">
                          {pkg.upgradable && pkg.availableVersion ? (
                            <Badge className="bg-amber-100 text-amber-800 dark:bg-amber-900/30 dark:text-amber-300 text-[10px] font-mono">
                              {pkg.availableVersion}
                            </Badge>
                          ) : (
                            <span className="text-muted-foreground">—</span>
                          )}
                        </td>
                        <td className="py-2 px-3 text-end whitespace-nowrap">
                          <div className="inline-flex items-center gap-1.5">
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-[11px] gap-1"
                              disabled={busy || !pkg.upgradable}
                              onClick={() => setPendingAction({ node: activeNode, pkg, action: 'update' })}
                            >
                              {busy ? <Loader2 className="h-3 w-3 animate-spin" /> : <ArrowUpCircle className="h-3 w-3" />}
                              {lang === 'ar' ? 'تحديث' : lang === 'fr' ? 'MàJ' : 'Update'}
                            </Button>
                            <Button
                              size="sm"
                              variant="outline"
                              className="h-7 px-2 text-[11px] gap-1 text-red-600 hover:text-red-700 border-red-200 dark:border-red-900/50"
                              disabled={busy || pkg.protected}
                              title={pkg.protected ? (lang === 'ar' ? 'حزمة أساسية محمية من إلغاء التثبيت' : 'Protected core package') : undefined}
                              onClick={() => setPendingAction({ node: activeNode, pkg, action: 'uninstall' })}
                            >
                              <Trash2 className="h-3 w-3" />
                              {lang === 'ar' ? 'إلغاء التثبيت' : lang === 'fr' ? 'Désinstaller' : 'Uninstall'}
                            </Button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                  {filteredPackages.length === 0 && (
                    <tr>
                      <td colSpan={4} className="py-8 text-center text-muted-foreground text-xs">
                        {lang === 'ar' ? 'لا توجد حزم مطابقة للبحث.' : lang === 'fr' ? 'Aucun paquet trouvé.' : 'No matching packages.'}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
              {filteredPackages.length > 250 && (
                <p className="p-2 text-center text-[10px] text-muted-foreground bg-muted/30">
                  {lang === 'ar'
                    ? `يتم عرض أول 250 من أصل ${filteredPackages.length} حزمة — استخدم مربع البحث لتصفية النتائج.`
                    : `Showing first 250 of ${filteredPackages.length} packages — use search to filter.`}
                </p>
              )}
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── Package Action Confirm Dialog ── */}
      <AlertDialog open={Boolean(pendingAction)} onOpenChange={(o) => !o && setPendingAction(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {pendingAction?.action === 'update'
                ? (lang === 'ar' ? 'تأكيد تحديث الحزمة' : 'Confirm package update')
                : (lang === 'ar' ? 'تأكيد إلغاء تثبيت الحزمة' : 'Confirm package uninstall')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {pendingAction && (
                <>
                  {lang === 'ar'
                    ? `سيتم تنفيذ ${pendingAction.action === 'update' ? 'تحديث' : 'إلغاء تثبيت'} الحزمة `
                    : `${pendingAction.action === 'update' ? 'Update' : 'Uninstall'} `}
                  <strong className="font-mono">{pendingAction.pkg.name}</strong> ({pendingAction.pkg.version})
                  {lang === 'ar'
                    ? ` على ${pendingAction.node === 'national' ? 'العقدة الوطنية' : 'عقدة أوراكل'}.`
                    : ` on ${pendingAction.node} node.`}
                </>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{lang === 'ar' ? 'إلغاء' : lang === 'fr' ? 'Annuler' : 'Cancel'}</AlertDialogCancel>
            <AlertDialogAction onClick={executePackageAction}>
              {pendingAction?.action === 'update'
                ? (lang === 'ar' ? 'تحديث الآن' : lang === 'fr' ? 'Mettre à jour' : 'Update now')
                : (lang === 'ar' ? 'إلغاء التثبيت' : lang === 'fr' ? 'Désinstaller' : 'Uninstall')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* ── Rebuild Confirm Dialog ── */}
      <AlertDialog open={rebuildConfirmOpen} onOpenChange={setRebuildConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{lang === 'ar' ? 'تأكيد إعادة البناء' : 'Confirm rebuild'}</AlertDialogTitle>
            <AlertDialogDescription>
              {lang === 'ar'
                ? 'سيتم تشغيل وحدة blasti-rebuild لسحب أحدث التعديلات وإعادة تشغيل الخدمات.'
                : 'Runs blasti-rebuild to pull the latest commit and restart services.'}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{lang === 'ar' ? 'إلغاء' : 'Cancel'}</AlertDialogCancel>
            <AlertDialogAction onClick={runRebuild}>{lang === 'ar' ? 'إعادة بناء الآن' : 'Rebuild now'}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
