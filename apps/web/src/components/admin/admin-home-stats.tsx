'use client';

/**
 * admin-home-stats — Statistics & Performance Indicators card (0.7.25)
 * ─────────────────────────────────────────────────────────────────────────
 * The admin dashboard (home page) block that turns the Performance
 * Monitoring Engine into headline numbers:
 *
 *   • REQUEST QUALITY   — requests/min, avg response, P95, P99, RPS, error rate
 *   • REAL SERVICE TIME — "call next → customer phone" and
 *                         "online booking → agency desktop" delivery latency
 *                         (server-clock measured via e2e:ack)
 *   • SATURATION        — CPU, RAM, event-loop lag, live sockets
 *   • CONNECTIONS       — unexpected disconnects (planned outages excluded)
 *   • BACKUP HEALTH     — last completed snapshot + next scheduled auto run
 *
 * Data: GET /api/admin/monitoring/overview (30s poll, cacheTtl 0 — live
 * surface) with keep-last-good-data semantics. Every metric carries a
 * "?" MetricHint tooltip explaining what it means and why it matters.
 * Numeric zones are dir="ltr" inside the RTL layout (dashboard convention).
 */

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import {
  Activity,
  AlertTriangle,
  ArrowUpRight,
  Clock,
  DatabaseBackup,
  Gauge,
  HelpCircle,
  Loader2,
  RefreshCw,
  Smartphone,
  Wifi,
  Wrench,
} from 'lucide-react';
import { Card, CardContent } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
import { useLanguage } from '@/hooks/use-language';
import { useAppStore } from '@/store/use-app-store';
import { apiFetch } from '@/lib/api-fetch';
import type { TranslationKeys } from '@/i18n';

// ─── API shapes (mirrors routes/admin-monitoring.ts + backup-engine state) ──

interface OverviewWindow {
  requests: number;
  errors4xx: number;
  errors5xx: number;
  errorRatePct: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  rps: number;
}

interface OverviewEventKind {
  count: number;
  delivered: number;
  undelivered: number;
  avgMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
}

interface OverviewResponse {
  success: boolean;
  window: OverviewWindow;
  events: {
    socketsActive: number;
    pendingNow: number;
    kinds: Record<string, OverviewEventKind>;
  };
  connections: {
    activeTotal: number;
    minute: { connects: number; disconnects: number; unexpected: number };
    maintenance: { enabled: boolean; note: string };
  };
  backup: {
    lastBackup: {
      id: string;
      label: string;
      type: string;
      createdAt: string;
      durationMs: number;
      rowCount: number;
      dataBytes: number;
    } | null;
    busy: boolean;
    nextRunAt: string | null;
    autoEnabled: boolean;
    targetCount: number;
  } | null;
  day24h: {
    requests: number;
    avgMs: number;
    p95Ms: number;
    p99Ms: number;
    rps: number;
    cpuPct: number;
    ramUsedMb: number;
    eventLoopLagMs: number;
    dbLatencyMs: number;
  };
  serverAt: string;
}

// ─── The "?" help chip — same pattern as the monitoring console ─────────────

function MetricHint({ tip }: { tip: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={tip}
          onClick={(e) => e.stopPropagation()}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground/60 hover:text-teal-600 dark:hover:text-teal-400 hover:bg-muted transition-colors"
        >
          <HelpCircle className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </TooltipTrigger>
      <TooltipContent side="top" className="max-w-72 text-[11px] leading-relaxed">
        {tip}
      </TooltipContent>
    </Tooltip>
  );
}

// ─── Formatting helpers ──────────────────────────────────────────────────────

function fmtInt(v: number | undefined | null): string {
  return typeof v === 'number' && Number.isFinite(v) ? Math.round(v).toLocaleString('en-US') : '—';
}
function fmtMs(v: number | undefined | null): string {
  return typeof v === 'number' && Number.isFinite(v) ? `${Math.round(v * 10) / 10} ms` : '—';
}
function fmtNum(v: number | undefined | null, digits = 1): string {
  return typeof v === 'number' && Number.isFinite(v) ? (Math.round(v * 10 ** digits) / 10 ** digits).toFixed(digits) : '—';
}
function fmtBytes(v: number | undefined | null): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  if (v >= 1_048_576) return `${(v / 1_048_576).toFixed(1)} MB`;
  if (v >= 1_024) return `${(v / 1_024).toFixed(1)} KB`;
  return `${v} B`;
}
function fmtClock(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

const E2E_CALL_KINDS = ['queue-called', 'notification-your-turn'] as const;
const E2E_BOOKING_KIND = 'reservation-created' as const;

function firstE2EKind(kinds: Record<string, OverviewEventKind>): { kind: string; stats: OverviewEventKind } | null {
  for (const k of E2E_CALL_KINDS) {
    if (kinds[k]) return { kind: k, stats: kinds[k] };
  }
  const fallback = Object.entries(kinds).find(([, s]) => s.count > 0 || s.undelivered > 0);
  return fallback ? { kind: fallback[0], stats: fallback[1] } : null;
}

// ─── Main component ──────────────────────────────────────────────────────────

export function AdminHomeStats() {
  const { t } = useLanguage();
  const setView = useAppStore((s) => s.setView);
  const [data, setData] = useState<OverviewResponse | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [updatedAt, setUpdatedAt] = useState<Date | null>(null);
  const [tick, setTick] = useState(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const fetchOverview = useCallback(async () => {
    try {
      const res = await apiFetch('/api/admin/monitoring/overview', { cacheTtl: 0 });
      if (!res.ok) {
        if (mounted.current) setState((prev) => (prev === 'ready' ? 'ready' : 'error'));
        return;
      }
      const json = (await res.json()) as OverviewResponse;
      if (!json?.success) {
        if (mounted.current) setState((prev) => (prev === 'ready' ? 'ready' : 'error'));
        return;
      }
      if (mounted.current) {
        setData(json);
        setUpdatedAt(new Date());
        setState('ready');
      }
    } catch {
      // keep last good data; flip to error only if we never had any
      if (mounted.current) setState((prev) => (prev === 'ready' ? 'ready' : 'error'));
    }
  }, []);

  // 30s auto-refresh + manual refresh via `tick` (paused while view is hidden in Keep-Alive LRU)
  const currentView = useAppStore((s) => s.currentView);
  useEffect(() => {
    if (currentView !== 'admin-dashboard') return;
    void fetchOverview();
    const timer = setInterval(() => { void fetchOverview(); }, 30_000);
    return () => clearInterval(timer);
  }, [fetchOverview, tick, currentView]);

  const win = data?.window;
  const day = data?.day24h;
  const events = data?.events;
  const conn = data?.connections;
  const backup = data?.backup;
  const callStats = events ? firstE2EKind(events.kinds) : null;
  const bookingStats = events?.kinds[E2E_BOOKING_KIND];
  const hasAnyE2E = !!(callStats || bookingStats);

  return (
    <motion.div initial={{ opacity: 0, y: 15 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: 0.12 }}>
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-950/80 dark:border-gray-800/50 rounded-2xl overflow-hidden">
        {/* header */}
        <div className="flex flex-wrap items-center gap-2 px-4 pt-4 pb-2">
          <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center shadow-sm">
            <Gauge className="h-4 w-4 text-white" />
          </div>
          <div className="min-w-0">
            <div className="flex items-center gap-1.5">
              <p className="text-sm font-bold text-foreground truncate">{t('homeStatsTitle' as TranslationKeys)}</p>
              <MetricHint tip={t('homeStatsSubtitle' as TranslationKeys)} />
            </div>
            <p className="text-[11px] text-muted-foreground truncate">{t('homeStatsSubtitle' as TranslationKeys)}</p>
          </div>
          <div className="ms-auto flex items-center gap-2">
            {conn?.maintenance?.enabled && (
              <Badge className="bg-amber-100 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-400 dark:border-amber-800/50 gap-1 text-[10px]">
                <Wrench className="h-3 w-3" />
                {t('homeStatsMaintenanceActive' as TranslationKeys)}
              </Badge>
            )}
            <Badge variant="outline" className="text-[10px] text-muted-foreground gap-1.5">
              <span className="relative flex h-2 w-2">
                <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-75" />
                <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
              </span>
              {t('perfMon.liveBadge' as TranslationKeys)}
            </Badge>
            {updatedAt && (
              <span className="text-[10px] text-muted-foreground hidden sm:inline">
                {t('homeStatsUpdated' as TranslationKeys)}: <span dir="ltr">{fmtClock(updatedAt.toISOString())}</span>
              </span>
            )}
            <Button
              variant="outline"
              size="sm"
              onClick={() => { setTick((v) => v + 1); void fetchOverview(); }}
              className="h-7 px-2.5 rounded-lg gap-1 text-[11px]"
            >
              <RefreshCw className="h-3 w-3" />
              {t('homeStatsRefresh' as TranslationKeys)}
            </Button>
            <Button
              variant="outline"
              size="sm"
              onClick={() => setView('admin-monitoring')}
              className="h-7 px-2.5 rounded-lg gap-1 text-[11px] border-emerald-200 text-emerald-700 hover:bg-emerald-50 dark:border-emerald-800/50 dark:text-emerald-400 dark:hover:bg-emerald-950/30"
            >
              <ArrowUpRight className="h-3 w-3" />
              {t('homeStatsViewDetails' as TranslationKeys)}
            </Button>
          </div>
        </div>

        <CardContent className="px-4 pb-4 pt-1">
          {state === 'error' && (
            <div className="py-6 text-center">
              <AlertTriangle className="h-6 w-6 mx-auto text-amber-500 mb-2" />
              <p className="text-xs text-muted-foreground">{t('homeStatsUnavailable' as TranslationKeys)}</p>
            </div>
          )}

          {state !== 'error' && data && (
            <div className="space-y-3">
              {/* ── request quality row ── */}
              <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2">
                <MiniKpi
                  icon={<Activity className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />}
                  label={t('homeStatsRequests' as TranslationKeys)}
                  value={<span dir="ltr">{fmtInt(win?.requests)}</span>}
                  sub={`24h ${fmtInt(day?.requests)}`}
                  hint={t('homeStatsHintRequests' as TranslationKeys)}
                />
                <MiniKpi
                  icon={<Clock className="h-3.5 w-3.5 text-teal-600 dark:text-teal-400" />}
                  label={t('homeStatsAvgMs' as TranslationKeys)}
                  value={<span dir="ltr">{fmtMs(win?.avgMs)}</span>}
                  sub={`24h ${fmtMs(day?.avgMs)}`}
                  hint={t('perfMon.hint.avgMs' as TranslationKeys)}
                />
                <MiniKpi
                  label="P50"
                  value={<span dir="ltr">{fmtMs(win?.p50Ms)}</span>}
                  sub={`24h ${fmtMs(day?.p95Ms)}`}
                  hint={t('perfMon.hint.p50' as TranslationKeys)}
                />
                <MiniKpi
                  label="P95"
                  value={<span dir="ltr">{fmtMs(win?.p95Ms)}</span>}
                  sub={`24h ${fmtMs(day?.p95Ms)}`}
                  hint={t('perfMon.hint.p95' as TranslationKeys)}
                />
                <MiniKpi
                  label="P99"
                  value={<span dir="ltr">{fmtMs(win?.p99Ms)}</span>}
                  sub={`24h ${fmtMs(day?.p99Ms)}`}
                  hint={t('perfMon.hint.p99' as TranslationKeys)}
                />
                <MiniKpi
                  icon={<AlertTriangle className="h-3.5 w-3.5 text-amber-600 dark:text-amber-400" />}
                  label={t('homeStatsErrorRate' as TranslationKeys)}
                  value={<span dir="ltr">{fmtNum(win?.errorRatePct, 1)}%</span>}
                  sub={`${fmtInt(win?.errors4xx)} 4xx · ${fmtInt(win?.errors5xx)} 5xx`}
                  hint={t('perfMon.hint.errorRate' as TranslationKeys)}
                />
              </div>

              {/* ── real service time row (the operator's actual KPIs) ── */}
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <MiniKpi
                  icon={<Smartphone className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />}
                  label={t('homeStatsE2eCall' as TranslationKeys)}
                  value={<span dir="ltr">{callStats ? fmtMs(callStats.stats.avgMs) : '—'}</span>}
                  sub={callStats ? `${t('perfMon.events.delivered' as TranslationKeys)}: ${fmtInt(callStats.stats.delivered)}${callStats.stats.undelivered > 0 ? ` · ${t('perfMon.events.undelivered' as TranslationKeys)}: ${fmtInt(callStats.stats.undelivered)}` : ''}` : t('homeStatsNoDataYet' as TranslationKeys)}
                  hint={t('homeStatsHintE2eCall' as TranslationKeys)}
                />
                <MiniKpi
                  icon={<Smartphone className="h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400" />}
                  label={t('homeStatsE2eBooking' as TranslationKeys)}
                  value={<span dir="ltr">{bookingStats ? fmtMs(bookingStats.avgMs) : '—'}</span>}
                  sub={bookingStats ? `${t('perfMon.events.delivered' as TranslationKeys)}: ${fmtInt(bookingStats.delivered)}${bookingStats.undelivered > 0 ? ` · ${t('perfMon.events.undelivered' as TranslationKeys)}: ${fmtInt(bookingStats.undelivered)}` : ''}` : t('homeStatsNoDataYet' as TranslationKeys)}
                  hint={t('homeStatsHintE2eBooking' as TranslationKeys)}
                />
                <MiniKpi
                  icon={<Wifi className="h-3.5 w-3.5 text-teal-600 dark:text-teal-400" />}
                  label={t('perfMon.kpi.sockets' as TranslationKeys)}
                  value={<span dir="ltr">{fmtInt(events?.socketsActive)}</span>}
                  sub={`${t('perfMon.conn.unexpected' as TranslationKeys)}: ${fmtInt(conn?.minute.unexpected)}`}
                  hint={t('homeStatsHintDisconnects' as TranslationKeys)}
                />
                <MiniKpi
                  icon={<Gauge className="h-3.5 w-3.5 text-cyan-600 dark:text-cyan-400" />}
                  label={t('perfMon.kpi.eventLoop' as TranslationKeys)}
                  value={<span dir="ltr">{fmtMs(day?.eventLoopLagMs)}</span>}
                  sub={`${t('perfMon.kpi.cpu' as TranslationKeys)}: ${fmtNum(day?.cpuPct, 0)}% · ${t('perfMon.kpi.ram' as TranslationKeys)}: ${fmtInt(day?.ramUsedMb)} MB`}
                  hint={t('perfMon.hint.eventLoop' as TranslationKeys)}
                />
              </div>

              {/* ── backup health strip ── */}
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2.5 rounded-xl bg-gradient-to-r from-teal-50/80 via-emerald-50/50 to-transparent dark:from-teal-950/30 dark:via-emerald-950/20 dark:to-transparent border border-teal-200/40 dark:border-teal-800/30">
                <DatabaseBackup className="h-4 w-4 text-teal-600 dark:text-teal-400 shrink-0" />
                <div className="flex items-center gap-1.5 min-w-0">
                  <span className="text-[11px] font-semibold text-foreground">{t('homeStatsBackupTitle' as TranslationKeys)}</span>
                  <MetricHint tip={t('homeStatsHintBackup' as TranslationKeys)} />
                </div>
                {backup?.busy ? (
                  <Badge className="bg-teal-600 text-white border-transparent gap-1 text-[10px]">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    {t('homeStatsBackupRunning' as TranslationKeys)}
                  </Badge>
                ) : backup?.lastBackup ? (
                  <span className="text-[11px] text-muted-foreground truncate" dir="ltr">
                    {backup.lastBackup.type === 'auto' ? '⏱' : '☰'} {fmtClock(backup.lastBackup.createdAt)} · {fmtMs(backup.lastBackup.durationMs)} · {fmtBytes(backup.lastBackup.dataBytes)}
                  </span>
                ) : (
                  <span className="text-[11px] text-muted-foreground">{t('homeStatsBackupNone' as TranslationKeys)}</span>
                )}
                <div className="ms-auto flex items-center gap-1.5 text-[10px] text-muted-foreground">
                  {backup?.autoEnabled ? (
                    <>
                      <span>{t('homeStatsBackupNext' as TranslationKeys)}:</span>
                      <span dir="ltr">{backup.nextRunAt ? new Date(backup.nextRunAt).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }) : '—'}</span>
                    </>
                  ) : (
                    <span>{t('homeStatsBackupAutoOff' as TranslationKeys)}</span>
                  )}
                </div>
              </div>

              {!hasAnyE2E && state === 'ready' && (
                <p className="text-[10px] text-muted-foreground">{t('homeStatsNoDataYet' as TranslationKeys)}</p>
              )}
            </div>
          )}

          {state === 'loading' && !data && (
            <div className="py-8 flex items-center justify-center">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          )}
        </CardContent>
      </Card>
    </motion.div>
  );
}

// ─── Small KPI tile ──────────────────────────────────────────────────────────

function MiniKpi({
  label,
  value,
  sub,
  hint,
  icon,
}: {
  label: string;
  value: ReactNode;
  sub?: string;
  hint?: string;
  icon?: ReactNode;
}) {
  return (
    <div className="rounded-xl border border-border/60 bg-muted/30 px-3 py-2.5 flex flex-col gap-1">
      <div className="flex items-center gap-1.5 min-w-0">
        {icon}
        <span className="text-[10px] text-muted-foreground truncate flex-1">{label}</span>
        {hint && <MetricHint tip={hint} />}
      </div>
      <p className="text-base font-bold text-foreground leading-none">{value}</p>
      {sub && <p className="text-[9.5px] text-muted-foreground truncate" dir="ltr">{sub}</p>}
    </div>
  );
}

export default AdminHomeStats;
