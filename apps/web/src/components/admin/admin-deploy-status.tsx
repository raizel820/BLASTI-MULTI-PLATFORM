'use client';
import { apiFetch } from '@/lib/api-fetch';

import { useCallback, useEffect, useRef, useState } from 'react';
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Skeleton } from '@/components/ui/skeleton';
import { motion } from 'framer-motion';
import {
  GitBranch,
  RefreshCw,
  Radio,
  Rocket,
  CheckCircle2,
  XCircle,
  Server,
  Terminal,
  AlertTriangle,
} from 'lucide-react';

// ─── Types ─────────────────────────────────────────────────────────

interface DeployEvent {
  at: string;
  kind: string;
  status: string;
  commit: string | null;
  message?: string;
  sinceSec?: number | null;
}

interface DeployStatusData {
  watcher: {
    active: boolean;
    lastCheckAt: string | null;
    sinceCheckSec: number | null;
    staleAfterSec: number;
    lastCommit: string | null;
    branch: string | null;
    repo: string | null;
    lastResult: string | null;
    lastMessage: string | null;
    /** false = the server has no DEPLOY_TOKEN configured, so every
     *  watcher/CI heartbeat is rejected (401) and the panel stays empty. */
    heartbeatAuth?: boolean;
  };
  lastDeploy: {
    at: string | null;
    sinceSec: number | null;
    commit: string | null;
    branch: string | null;
    status: string | null;
    kind: string | null;
    durationSec: number | null;
    message: string | null;
  } | null;
  events: DeployEvent[];
  api: {
    version: string;
    uptimeSec: number;
    nodeEnv: string | null;
    now: string;
  };
}

// ─── Formatting helpers ────────────────────────────────────────────

function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 7) : '—';
}

function formatAgo(sec: number | null | undefined, lang: 'ar' | 'fr' | 'en'): string {
  if (sec === null || sec === undefined) return '—';
  if (sec < 60) return lang === 'ar' ? `منذ ${sec} ثانية` : lang === 'fr' ? `il y a ${sec} s` : `${sec}s ago`;
  const min = Math.floor(sec / 60);
  if (min < 60) return lang === 'ar' ? `منذ ${min} دقيقة` : lang === 'fr' ? `il y a ${min} min` : `${min}m ago`;
  const hrs = Math.floor(min / 60);
  if (hrs < 48) return lang === 'ar' ? `منذ ${hrs} ساعة` : lang === 'fr' ? `il y a ${hrs} h` : `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  return lang === 'ar' ? `منذ ${days} يوم` : lang === 'fr' ? `il y a ${days} j` : `${days}d ago`;
}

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

export function AdminDeployStatus() {
  const { lang } = useLanguage();

  const [data, setData] = useState<DeployStatusData | null>(null);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'unavailable'>('loading');
  const loadStateRef = useRef<'loading' | 'ready' | 'unavailable'>('loading');
  loadStateRef.current = loadState;
  const [refreshing, setRefreshing] = useState(false);

  const fetchStatus = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    try {
      const res = await apiFetch('/api/system/deploy-status');
      if (res.ok) {
        const json = await res.json();
        if (json?.success) {
          setData(json as DeployStatusData);
          setLoadState('ready');
          return;
        }
      }
      // 401/403/404 → the endpoint exists but is not reachable/authorized here
      if (loadStateRef.current !== 'ready') setLoadState('unavailable');
    } catch {
      if (loadStateRef.current !== 'ready') setLoadState('unavailable');
    } finally {
      setRefreshing(false);
    }
  }, []);

  const currentView = useAppStore((s) => s.currentView);
  useEffect(() => {
    if (currentView !== 'admin-settings-vps' && currentView !== 'admin-app-settings') return;
    fetchStatus();
    const interval = setInterval(() => fetchStatus(true), 60_000);
    return () => clearInterval(interval);
  }, [fetchStatus, currentView]);

  if (loadState === 'loading') {
    return <Skeleton className="h-40 w-full rounded-2xl" />;
  }

  if (loadState === 'unavailable' || !data) {
    return (
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 rounded-xl">
        <CardContent className="p-4 flex items-center gap-3 text-muted-foreground">
          <AlertTriangle className="h-4 w-4 shrink-0" />
          <p className="text-xs">
            {lang === 'ar'
              ? 'حالة النشر التلقائي غير متاحة على هذا الخادم (يحتاج تحديثاً إلى أحدث إصدار من الـ API).'
              : lang === 'fr'
                ? 'L’état du déploiement automatique est indisponible sur ce serveur (mise à jour vers la dernière version de l’API requise).'
                : 'Deploy status is not available on this server (needs an update to the latest API version).'}
          </p>
        </CardContent>
      </Card>
    );
  }

  const w = data.watcher;
  const d = data.lastDeploy;

  return (
    <motion.div initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.35 }}>
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 rounded-xl">
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-2">
            <CardTitle className="text-base flex items-center gap-2">
              <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-amber-200 to-orange-300 dark:from-amber-900/40 dark:to-orange-800/40 flex items-center justify-center shadow-sm">
                <GitBranch className="h-4 w-4 text-amber-700 dark:text-amber-400" />
              </div>
              {lang === 'ar' ? 'النشر التلقائي ومراقب جيت هب' : lang === 'fr' ? 'Déploiement automatique et surveillant GitHub' : 'Auto-Deploy & GitHub Watcher'}
            </CardTitle>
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
        </CardHeader>
        <CardContent className="pt-0 space-y-4">
          {/* ── Heartbeat auth diagnosis: explains a permanent "no data" ── */}
          {w.heartbeatAuth === false && (
            <div className="rounded-lg border border-red-200/70 dark:border-red-800/40 bg-red-50/60 dark:bg-red-900/10 p-3 flex items-start gap-2">
              <AlertTriangle className="h-4 w-4 text-red-500 shrink-0 mt-0.5" />
              <div className="text-[11px] space-y-1">
                <p className="font-medium text-red-700 dark:text-red-400">
                  {lang === 'ar'
                    ? 'لا يمكن قبول نبضات المراقب: لم يتم ضبط DEPLOY_TOKEN على الخادم'
                    : lang === 'fr'
                      ? 'Impossible d’accepter les battements du surveillant : DEPLOY_TOKEN n’est pas configuré sur le serveur'
                      : 'Watcher heartbeats cannot be accepted: DEPLOY_TOKEN is not configured on the server' }
                </p>
                <p className="text-muted-foreground">
                  {lang === 'ar'
                    ? 'كل نبضة تُرفض بخطأ 401 لذا تبقى الحالة "لا بيانات". أضف DEPLOY_TOKEN إلى /etc/blasti/blasti.env ثم أعد تشغيل blasti-api.'
                    : lang === 'fr'
                      ? 'Chaque battement est rejeté avec une erreur 401, le panneau reste donc « sans données ». Ajoutez DEPLOY_TOKEN à /etc/blasti/blasti.env puis redémarrez blasti-api.'
                      : 'Every heartbeat is rejected with 401, so the panel stays "no data". Add DEPLOY_TOKEN to /etc/blasti/blasti.env (same secret in GitHub Actions BLASTI_DEPLOY_TOKEN) and restart blasti-api.'}
                </p>
              </div>
            </div>
          )}

          {/* ── Status blocks ── */}
          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {/* Watcher liveness */}
            <div className="rounded-xl border border-amber-200/60 dark:border-amber-800/40 bg-amber-50/40 dark:bg-amber-900/10 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium flex items-center gap-1.5">
                  <Radio className="h-3.5 w-3.5" />
                  {lang === 'ar' ? 'مراقب جيت هب' : lang === 'fr' ? 'Surveillant GitHub' : 'GitHub Watcher'}
                </span>
                {w.sinceCheckSec === null ? (
                  <Badge variant="outline" className="text-[10px] px-1.5 py-0 text-muted-foreground">
                    {lang === 'ar' ? 'لا بيانات' : lang === 'fr' ? 'sans données' : 'no data'}
                  </Badge>
                ) : w.active ? (
                  <Badge className="bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400 text-[10px] px-1.5 py-0">
                    <span className="inline-block h-1.5 w-1.5 rounded-full bg-green-500 me-1 animate-pulse" />
                    {lang === 'ar' ? 'نشط' : lang === 'fr' ? 'Actif' : 'Active'}
                  </Badge>
                ) : (
                  <Badge className="bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400 text-[10px] px-1.5 py-0">
                    <XCircle className="h-3 w-3 me-0.5" />
                    {lang === 'ar' ? 'غير نشط' : lang === 'fr' ? 'Inactif' : 'Inactive'}
                  </Badge>
                )}
              </div>
              <div className="text-[11px] text-muted-foreground space-y-1">
                <p>
                  {lang === 'ar' ? 'آخر فحص:' : lang === 'fr' ? 'Dernière vérification :' : 'Last check:'}{' '}
                  <span className="font-medium text-foreground">
                    {formatAgo(w.sinceCheckSec, lang)}
                  </span>
                  {w.lastCheckAt ? (
                    <span className="ms-1 opacity-70">({formatDateTime(w.lastCheckAt)})</span>
                  ) : null}
                </p>
                <p className="flex items-center gap-1">
                  <GitBranch className="h-3 w-3 shrink-0" />
                  {w.branch ?? 'master'} @ {shortSha(w.lastCommit)}
                </p>
                {w.sinceCheckSec !== null && !w.active && (
                  <p className="text-red-600 dark:text-red-400 font-medium">
                    {lang === 'ar'
                      ? 'لا نبضات لأكثر من 15 دقيقة — راجع systemctl status blasti-watcher.timer'
                      : lang === 'fr'
                        ? 'Aucun battement depuis plus de 15 minutes — vérifiez systemctl status blasti-watcher.timer'
                        : 'No heartbeat for 15+ minutes — check systemctl status blasti-watcher.timer'}
                  </p>
                )}
              </div>
            </div>

            {/* Last deploy */}
            <div className="rounded-xl border border-amber-200/60 dark:border-amber-800/40 bg-amber-50/40 dark:bg-amber-900/10 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium flex items-center gap-1.5">
                  <Rocket className="h-3.5 w-3.5" />
                  {lang === 'ar' ? 'آخر نشر للخادم' : lang === 'fr' ? 'Dernier déploiement VPS' : 'Last VPS Deploy'}
                </span>
                {d ? (
                  d.status === 'success' ? (
                    <Badge className="bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400 text-[10px] px-1.5 py-0">
                      <CheckCircle2 className="h-3 w-3 me-0.5" />
                      {lang === 'ar' ? 'نجح' : lang === 'fr' ? 'Réussi' : 'Success'}
                    </Badge>
                  ) : d.status === 'failure' ? (
                    <Badge className="bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400 text-[10px] px-1.5 py-0">
                      <XCircle className="h-3 w-3 me-0.5" />
                      {lang === 'ar' ? 'فشل' : lang === 'fr' ? 'Échec' : 'Failed'}
                    </Badge>
                  ) : (
                    <Badge className="bg-amber-100 text-amber-700 dark:bg-amber-900/30 dark:text-amber-400 text-[10px] px-1.5 py-0">
                      {lang === 'ar' ? 'جارٍ النشر…' : lang === 'fr' ? 'Déploiement en cours…' : 'Deploying…'}
                    </Badge>
                  )
                ) : (
                  <Badge variant="outline" className="text-[10px] px-1.5 py-0 text-muted-foreground">
                    {lang === 'ar' ? 'لا بيانات' : lang === 'fr' ? 'sans données' : 'no data'}
                  </Badge>
                )}
              </div>
              <div className="text-[11px] text-muted-foreground space-y-1">
                {d ? (
                  <>
                    <p>
                      {lang === 'ar' ? 'قبل:' : lang === 'fr' ? 'Il y a :' : ''}{' '}
                      <span className="font-medium text-foreground">{formatAgo(d.sinceSec, lang)}</span>
                      {d.durationSec ? (
                        <span className="ms-1 opacity-70">
                          ({lang === 'ar' ? 'استغرق' : lang === 'fr' ? 'a duré' : 'took'} {formatUptime(d.durationSec, lang)})
                        </span>
                      ) : null}
                    </p>
                    <p className="flex items-center gap-1">
                      <GitBranch className="h-3 w-3 shrink-0" />
                      {shortSha(d.commit)}
                      {d.message ? <span className="opacity-70 truncate"> — {d.message}</span> : null}
                    </p>
                  </>
                ) : (
                  <p>
                    {lang === 'ar'
                      ? 'لم يُسجّل أي نشر بعد. يُسجَّل تلقائياً بعد أول تحديث من المراقب.'
                      : lang === 'fr'
                        ? 'Aucun déploiement enregistré pour l’instant — enregistré automatiquement après la première mise à jour du surveillant.'
                        : 'No deploy recorded yet — recorded automatically after the first watcher update.'}
                  </p>
                )}
              </div>
            </div>

            {/* API runtime */}
            <div className="rounded-xl border border-amber-200/60 dark:border-amber-800/40 bg-amber-50/40 dark:bg-amber-900/10 p-3 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium flex items-center gap-1.5">
                  <Server className="h-3.5 w-3.5" />
                  {lang === 'ar' ? 'خادم الـ API' : lang === 'fr' ? 'Serveur API' : 'API Server'}
                </span>
                <Badge className="bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-400 text-[10px] px-1.5 py-0">
                  {lang === 'ar' ? 'يعمل' : lang === 'fr' ? 'En marche' : 'Running'}
                </Badge>
              </div>
              <div className="text-[11px] text-muted-foreground space-y-1">
                <p>
                  {lang === 'ar' ? 'الإصدار:' : lang === 'fr' ? 'Version :' : 'Version:'}{' '}
                  <span className="font-medium text-foreground font-mono">v{data.api.version}</span>
                </p>
                <p>
                  {lang === 'ar' ? 'مدة التشغيل:' : lang === 'fr' ? 'Disponibilité :' : 'Uptime:'}{' '}
                  <span className="font-medium text-foreground">
                    {formatUptime(data.api.uptimeSec, lang)}
                  </span>
                </p>
                <p className="opacity-70">{formatDateTime(data.api.now)}</p>
              </div>
            </div>
          </div>

          {/* ── Recent events ── */}
          {data.events.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-[11px] font-medium text-muted-foreground">
                {lang === 'ar' ? 'آخر الأحداث' : lang === 'fr' ? 'Activité récente' : 'Recent activity'}
              </p>
              <div className="max-h-32 overflow-y-auto custom-scrollbar space-y-1 pe-1">
                {data.events.slice(0, 8).map((e, i) => (
                  <div
                    key={`${e.at}-${i}`}
                    className="flex items-center gap-2 text-[11px] text-muted-foreground"
                  >
                    {e.kind === 'deploy-result' && e.status === 'failure' ? (
                      <XCircle className="h-3 w-3 text-red-500 shrink-0" />
                    ) : e.kind === 'deploy-result' ? (
                      <CheckCircle2 className="h-3 w-3 text-green-500 shrink-0" />
                    ) : e.kind === 'deploy-start' ? (
                      <Rocket className="h-3 w-3 text-amber-500 shrink-0" />
                    ) : (
                      <Radio className="h-3 w-3 text-muted-foreground/60 shrink-0" />
                    )}
                    <span className="w-20 shrink-0 opacity-70">{formatAgo(e.sinceSec ?? null, lang)}</span>
                    <span className="font-mono opacity-70">{shortSha(e.commit)}</span>
                    <span className="truncate">{e.message || e.kind}</span>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* ── Hints ── */}
          <div className="rounded-lg bg-muted/50 p-3 space-y-1.5">
            <p className="text-[11px] font-medium flex items-center gap-1.5 text-muted-foreground">
              <Terminal className="h-3.5 w-3.5" />
              {lang === 'ar' ? 'أوامر مفيدة (على الـ VPS)' : lang === 'fr' ? 'Commandes utiles (sur le VPS)' : 'Useful commands (on the VPS)'}
            </p>
            <div className="text-[11px] text-muted-foreground space-y-1">
              <p>
                <code className="bg-muted px-1.5 py-0.5 rounded font-mono text-[10px]">
                  bash scripts/deploy-oracle-vps.sh watch-status
                </code>{' '}
                — {lang === 'ar' ? 'تقرير كامل عن المراقب والنشر' : lang === 'fr' ? 'rapport complet du surveillant et du déploiement' : 'full watcher + deploy report'}
              </p>
              <p>
                <code className="bg-muted px-1.5 py-0.5 rounded font-mono text-[10px]">
                  systemctl status blasti-watcher.timer
                </code>{' '}
                —{' '}
                {lang === 'ar'
                  ? 'حالة مؤقّت الفحص كل دقيقتين'
                  : lang === 'fr'
                    ? 'état du minuteur de vérification toutes les deux minutes'
                    : 'state of the 2-minute check timer'}
              </p>
              <p>
                <code className="bg-muted px-1.5 py-0.5 rounded font-mono text-[10px]">
                  bash scripts/deploy-oracle-vps.sh watch-disable
                </code>{' '}
                — {lang === 'ar' ? 'إيقاف النشر التلقائي' : lang === 'fr' ? 'désactiver le déploiement automatique' : 'turn auto-deploy off'}
              </p>
            </div>
          </div>
        </CardContent>
      </Card>
    </motion.div>
  );
}
