'use client';

// ─── Performance Monitoring Engine (SUPER_ADMIN console) ─────────────────────
//
// Front-end for the /api/admin/monitoring contract (apps/api/src/routes/
// admin-monitoring.ts). Five tabs, Arabic-first RTL:
//   1. نظرة عامة        — live 60s KPIs + 24h saturation + timeseries charts
//                         + slowest routes table
//   2. الأحداث اللحظية  — per-kind E2E event latency (broadcast → device ACK)
//   3. الاتصالات        — socket census, minute counters, recent disconnects
//                         + maintenance window (POST /maintenance)
//   4. اختبارات الضغط   — STRESS/LOAD/SPIKE/SOAK scenarios, progress, results,
//                         history, cleanup verification, danger zone
//   5. التتبع والسجلات  — slow/failed request ring + API log tail
//
// Polling (useMonitoringData): overview 10s; events/connections 10s while
// their tab is active; loadtest list 4s while a run is active else 30s while
// the tab is active; timeseries 60s on the overview tab; traces/logs 15s while
// the tab is active + manual refresh. Every GET passes cacheTtl: 0 — the
// apiFetch default 30s fresh window would serve STALE bytes to these fast
// polls (see api-fetch.ts 0.6.126 note).
//
// Every metric carries a MetricHint with an Arabic explanation of what the
// metric means and why it matters. Numeric zones stay dir="ltr" inside the
// RTL layout. Palette: emerald/teal/cyan + amber/rose warnings — no
// indigo/blue. Defensive rendering: optional chaining + defaults everywhere;
// a failed poll keeps the last good data (error panel only when nothing has
// ever loaded).

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { apiFetch } from '@/lib/api-fetch';
import { useLanguage } from '@/hooks/use-language';
import { getLocale } from '@/components/agency/dashboard/helpers';
import type { TranslationKeys } from '@/i18n';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Skeleton } from '@/components/ui/skeleton';
import { Progress } from '@/components/ui/progress';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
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
import { Tabs, TabsList, TabsTrigger, TabsContent } from '@/components/ui/tabs';
import { toast } from 'sonner';
import { motion } from 'framer-motion';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  Clock3,
  Cpu,
  Database,
  FlaskConical,
  Gauge,
  HeartPulse,
  HelpCircle,
  Inbox,
  Loader2,
  MemoryStick,
  MonitorSmartphone,
  Play,
  RefreshCw,
  Radio,
  ScrollText,
  ShieldCheck,
  Square,
  Timer,
  Trash2,
  TrendingUp,
  User,
  UserCheck,
  UserX,
  Wifi,
  Wrench,
  XCircle,
  Zap,
  Crown,
  type LucideIcon,
} from 'lucide-react';
import {
  Area,
  AreaChart,
  CartesianGrid,
  ComposedChart,
  Line,
  ResponsiveContainer,
  Tooltip as RechartsTooltip,
  XAxis,
  YAxis,
} from 'recharts';

// ─── API contract (local interfaces — mirrors admin-monitoring.ts) ───────────

const BASE = '/api/admin/monitoring';

interface OverviewWindow {
  windowSec?: number;
  requests?: number;
  errors4xx?: number;
  errors5xx?: number;
  errorRatePct?: number;
  avgMs?: number;
  p50Ms?: number;
  p95Ms?: number;
  p99Ms?: number;
  rps?: number;
}

interface RouteRow {
  key?: string;
  count?: number;
  errors?: number;
  sumMs?: number;
  maxMs?: number;
}

interface EventRecentSample {
  at?: string;
  ms?: number;
}

interface EventKindStats {
  count?: number;
  delivered?: number;
  undelivered?: number;
  avgMs?: number;
  p50Ms?: number;
  p95Ms?: number;
  p99Ms?: number;
  lastMs?: number;
  lastAt?: string;
  recent?: EventRecentSample[];
}

interface EventsSnapshot {
  ackTimeoutSec?: number;
  socketsActive?: number;
  pendingNow?: number;
  kinds?: Record<string, EventKindStats>;
}

interface DisconnectRow {
  at?: string;
  kind?: string;
  reason?: string;
  durationSec?: number;
  unexpected?: boolean;
}

interface MaintenanceState {
  enabled?: boolean;
  note?: string;
  updatedAt?: string;
}

interface MinuteCounters {
  connects?: number;
  disconnects?: number;
  unexpected?: number;
  byKind?: Record<string, number>;
}

interface ConnectionsSnapshot {
  activeTotal?: number;
  activeByKind?: Record<string, number>;
  minute?: MinuteCounters;
  recentDisconnects?: DisconnectRow[];
  maintenance?: MaintenanceState;
}

interface Day24h {
  requests?: number;
  errors4xx?: number;
  errors5xx?: number;
  avgMs?: number;
  p95Ms?: number;
  p99Ms?: number;
  rps?: number;
  cpuPct?: number;
  ramUsedMb?: number;
  eventLoopLagMs?: number;
  dbLatencyMs?: number;
}

interface OverviewResponse {
  success?: boolean;
  window?: OverviewWindow;
  routes?: RouteRow[];
  events?: EventsSnapshot;
  connections?: ConnectionsSnapshot;
  day24h?: Day24h;
  serverAt?: string;
}

interface TimeseriesPoint {
  at?: string;
  requests?: number;
  errors4xx?: number;
  errors5xx?: number;
  avgMs?: number;
  p50Ms?: number;
  p95Ms?: number;
  p99Ms?: number;
  rps?: number;
  errorRatePct?: number;
  cpuPct?: number;
  ramUsedMb?: number;
  eventLoopLagMs?: number;
  dbLatencyMs?: number;
  inflight?: number;
  socketsActive?: number;
  connConnects?: number;
  connDisconnects?: number;
  connUnexpected?: number;
}

interface TimeseriesResponse {
  success?: boolean;
  minutes?: number;
  count?: number;
  points?: TimeseriesPoint[];
}

interface TraceRow {
  id?: string;
  at?: string;
  method?: string;
  path?: string;
  status?: number;
  ms?: number;
  slow?: boolean;
  failed?: boolean;
}

interface TracesResponse {
  success?: boolean;
  traces?: TraceRow[];
}

interface LogRow {
  at?: string;
  level?: string;
  line?: string;
}

interface LogsResponse {
  success?: boolean;
  logs?: LogRow[];
}

interface EventsResponse extends EventsSnapshot {
  success?: boolean;
}

interface ConnectionsResponse extends ConnectionsSnapshot {
  success?: boolean;
}

interface MaintenanceResponse {
  success?: boolean;
  maintenance?: MaintenanceState;
}

type LoadTestType = 'STRESS' | 'LOAD' | 'SPIKE' | 'SOAK';

interface LoadTestStage {
  duration?: string | number;
  target?: number;
}

interface LoadTestSummary {
  engine?: string;
  requests?: number;
  failures?: number;
  failureRatePct?: number;
  avgMs?: number;
  p50Ms?: number;
  p95Ms?: number;
  p99Ms?: number;
  maxMs?: number;
  rpsAvg?: number;
  durationSec?: number;
  stages?: LoadTestStage[];
  statusBreakdown?: Record<string, number>;
  checksPassed?: number;
  checksFailed?: number;
}

interface CleanupDetails {
  ok?: boolean;
  deleted?: Record<string, number>;
  remaining?: Record<string, number>;
  notes?: string[];
}

interface LoadTestRun {
  id?: string;
  type?: string;
  engine?: string;
  status?: string;
  config?: { vus?: number; durationSec?: number; rpsTarget?: number };
  startedAt?: string;
  finishedAt?: string;
  durationSec?: number;
  summary?: LoadTestSummary | null;
  cleanupStatus?: string;
  cleanupDetails?: CleanupDetails | null;
  error?: string | null;
  triggeredBy?: string;
}

interface LoadTestListResponse {
  success?: boolean;
  activeRunId?: string | null;
  fixtures?: { exists?: boolean; reservations?: number };
  runs?: LoadTestRun[];
}

type LogLevel = 'all' | 'info' | 'warn' | 'error';
type PerfTab = 'overview' | 'events' | 'connections' | 'loadtest' | 'traces-logs';
type SliceState = 'loading' | 'ready' | 'error';
type Translate = (key: TranslationKeys, params?: Record<string, string>) => string;

interface Slice<T> {
  data: T | null;
  state: SliceState;
  refresh: () => void;
}

// ─── Formatting helpers ──────────────────────────────────────────────────────

const safe = (v: unknown): number => (Number.isFinite(v as number) ? (v as number) : 0);

const fmtInt = (v: unknown): string => safe(v).toLocaleString(undefined, { maximumFractionDigits: 0 });

const fmtNum = (v: unknown, maxFrac = 1): string =>
  safe(v).toLocaleString(undefined, { maximumFractionDigits: maxFrac });

const fmtMs = (v: unknown): string => `${fmtNum(v, 1)} ms`;

/** Seconds → "2h 05m 10s" | "45m 20s" | "30s" (always rendered dir="ltr"). */
function fmtDuration(sec: unknown): string {
  const s = Math.max(0, Math.round(safe(sec)));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad2 = (n: number) => String(n).padStart(2, '0');
  if (h > 0) return `${h}h ${pad2(m)}m ${pad2(s % 60)}s`;
  if (m > 0) return `${m}m ${pad2(s % 60)}s`;
  return `${s}s`;
}

/** HH:MM:SS clock from an ISO stamp (charts/traces/logs, dir="ltr"). */
function fmtClock(iso: string | undefined): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('en-GB', {
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
}

/** Localized day+time for history/maintenance rows. */
function fmtDateTime(iso: string | undefined, locale: string): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat(locale, {
      day: 'numeric',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(iso));
  } catch {
    return String(iso);
  }
}

/** Compact axis ticks (k/M — keeps mixed-scale series readable). */
function compactAxis(v: number): string {
  const abs = Math.abs(v);
  if (abs >= 1e6) return `${(v / 1e6).toFixed(abs >= 1e7 ? 0 : 1)}M`;
  if (abs >= 1e3) return `${(v / 1e3).toFixed(abs >= 1e4 ? 0 : 1)}k`;
  return abs >= 10 || Number.isInteger(v) ? String(Math.round(v)) : v.toFixed(2);
}

/** HTTP status → badge tone. */
function statusTone(status: number): string {
  if (status >= 500) return 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300';
  if (status >= 400) return 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300';
  if (status >= 300) return 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300';
  return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300';
}

/** HTTP method → badge tone (emerald/teal/cyan/amber/rose — no indigo/blue). */
function methodTone(method: string): string {
  switch (method.toUpperCase()) {
    case 'GET': return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300';
    case 'POST': return 'bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-300';
    case 'PUT': return 'bg-cyan-100 text-cyan-800 dark:bg-cyan-900/40 dark:text-cyan-300';
    case 'PATCH': return 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300';
    case 'DELETE': return 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300';
    default: return 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300';
  }
}

function runStatusTone(status: string): string {
  switch (status) {
    case 'RUNNING': return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300';
    case 'COMPLETED': return 'bg-teal-100 text-teal-800 dark:bg-teal-900/40 dark:text-teal-300';
    case 'CANCELLED': return 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300';
    case 'FAILED': return 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300';
    default: return 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300';
  }
}

function cleanupTone(status: string | undefined): string {
  switch (status) {
    case 'DONE': return 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300';
    case 'FAILED': return 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300';
    default: return 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300';
  }
}

// ─── MetricHint — the required tooltip on EVERY metric ───────────────────────

function MetricHint({ tip }: { tip: string }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <button
          type="button"
          aria-label={tip}
          className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full text-muted-foreground/60 transition-colors hover:text-teal-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-teal-500/40 dark:hover:text-teal-400"
          onClick={(e) => e.stopPropagation()}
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

// ─── Presentational primitives ───────────────────────────────────────────────

/** Icon+value+label KPI card — always carries a MetricHint. */
function MetricCard({
  icon: Icon,
  iconClass,
  label,
  tip,
  value,
  suffix,
  sub,
}: {
  icon: LucideIcon;
  iconClass: string;
  label: string;
  tip: string;
  value: string | number;
  suffix?: string;
  sub?: string;
}) {
  const rendered =
    typeof value === 'number'
      ? Number.isFinite(value)
        ? value.toLocaleString(undefined, { maximumFractionDigits: 2 })
        : '—'
      : value;
  return (
    <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 overflow-hidden h-full">
      <CardContent className="p-4">
        <div className="flex items-center justify-between gap-1.5">
          <div className="flex items-center gap-1.5 min-w-0">
            <div className={`h-7 w-7 rounded-lg bg-gradient-to-br flex items-center justify-center shrink-0 ${iconClass}`}>
              <Icon className="h-3.5 w-3.5 text-white" aria-hidden="true" />
            </div>
            <span className="text-[11px] font-semibold text-muted-foreground truncate" title={label}>
              {label}
            </span>
          </div>
          <MetricHint tip={tip} />
        </div>
        <p className="mt-2 text-xl sm:text-2xl font-black text-foreground leading-none" dir="ltr">
          {rendered}
          {suffix && <span className="text-xs font-bold text-muted-foreground ms-1">{suffix}</span>}
        </p>
        {sub && <p className="mt-1.5 text-[10px] font-medium text-muted-foreground/80 truncate">{sub}</p>}
      </CardContent>
    </Card>
  );
}

/** Panel header shared by every card (icon chip + title + optional action). */
function PanelHeader({
  icon: Icon,
  iconClass,
  title,
  subtitle,
  tip,
  action,
}: {
  icon: LucideIcon;
  iconClass: string;
  title: string;
  subtitle?: string;
  tip?: string;
  action?: ReactNode;
}) {
  return (
    <CardHeader className="pb-3">
      <div className="flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 min-w-0">
          <div className={`h-8 w-8 rounded-lg bg-gradient-to-br flex items-center justify-center shrink-0 ${iconClass}`}>
            <Icon className="h-4 w-4 text-white" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <CardTitle className="text-sm font-semibold flex items-center gap-1">
              <span className="truncate">{title}</span>
              {tip && <MetricHint tip={tip} />}
            </CardTitle>
            {subtitle && <p className="text-[11px] text-muted-foreground truncate">{subtitle}</p>}
          </div>
        </div>
        {action && <div className="shrink-0">{action}</div>}
      </div>
    </CardHeader>
  );
}

/** Inline mini stat (latency strips / minute counters) with its own hint. */
function MiniStat({
  label,
  value,
  tip,
  tone = 'text-foreground',
}: {
  label: string;
  value: string;
  tip?: string;
  tone?: string;
}) {
  return (
    <div className="rounded-lg bg-muted/50 dark:bg-gray-800/50 px-2 py-1.5 min-w-0">
      <div className="flex items-center gap-1">
        <span className="text-[10px] font-medium text-muted-foreground truncate" title={label}>
          {label}
        </span>
        {tip && <MetricHint tip={tip} />}
      </div>
      <p className={`text-xs font-bold leading-tight mt-0.5 break-all ${tone}`} dir="ltr">
        {value}
      </p>
    </div>
  );
}

/** Empty-state panel (localized title + body — no dead-ends). */
function EmptyPanel({
  icon: Icon = Inbox,
  iconClass = 'bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400',
  title,
  body,
}: {
  icon?: LucideIcon;
  iconClass?: string;
  title: string;
  body?: string;
}) {
  return (
    <div className="flex flex-col items-center justify-center py-10 px-4 text-center">
      <div className={`h-11 w-11 rounded-2xl flex items-center justify-center mb-2.5 ${iconClass}`}>
        <Icon className="h-5 w-5" aria-hidden="true" />
      </div>
      <p className="text-sm font-bold text-foreground">{title}</p>
      {body && <p className="mt-1 text-xs text-muted-foreground max-w-md leading-relaxed">{body}</p>}
    </div>
  );
}

/** Loading skeleton for a tab body. */
function TabSkeleton() {
  return (
    <div className="space-y-4" aria-busy="true">
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} className="h-[84px] rounded-2xl" />
        ))}
      </div>
      <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
        {Array.from({ length: 4 }, (_, i) => (
          <Skeleton key={i} className="h-[84px] rounded-2xl" />
        ))}
      </div>
      <Skeleton className="h-72 rounded-2xl" />
    </div>
  );
}

/** Error panel with a retry button (shown only when nothing ever loaded). */
function ErrorPanel({
  onRetry,
  t,
}: {
  onRetry: () => void;
  t: Translate;
}) {
  return (
    <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80">
      <CardContent className="py-12 px-6 flex flex-col items-center justify-center text-center">
        <div className="h-12 w-12 rounded-2xl flex items-center justify-center mb-3 bg-rose-100 text-rose-700 dark:bg-rose-900/30 dark:text-rose-400">
          <AlertTriangle className="h-6 w-6" aria-hidden="true" />
        </div>
        <p className="text-sm font-bold text-foreground">{t('perfMon.error.title')}</p>
        <p className="mt-1.5 text-xs text-muted-foreground max-w-sm leading-relaxed">{t('perfMon.error.body')}</p>
        <Button variant="outline" size="sm" className="h-8 text-xs mt-4" onClick={onRetry}>
          <RefreshCw className="h-3.5 w-3.5 me-1.5" aria-hidden="true" />
          {t('perfMon.retry')}
        </Button>
      </CardContent>
    </Card>
  );
}

// ─── usePolledSlice — apiFetch + optional interval + retry ───────────────────

/**
 * One monitoring dataset: fetches `path` immediately whenever it (or `tick`)
 * changes, then re-fetches every `intervalMs` while it is non-null.
 * `path === null` parks the slice (tab inactive). A failed poll keeps the
 * last good data; `state` becomes 'error' only when nothing has ever loaded.
 * Always passes cacheTtl: 0 — the apiFetch default 30s GET cache would serve
 * stale bytes to these fast polls.
 */
function usePolledSlice<T>(path: string | null, intervalMs: number | null): Slice<T> {
  const [data, setData] = useState<T | null>(null);
  const [state, setState] = useState<SliceState>('loading');
  const [tick, setTick] = useState(0);
  const refresh = useCallback(() => setTick((v) => v + 1), []);

  useEffect(() => {
    if (!path) return;
    let alive = true;
    let timer: ReturnType<typeof setInterval> | null = null;

    const run = async () => {
      try {
        const res = await apiFetch(path, { cacheTtl: 0 });
        let json: unknown = null;
        if (res.ok) {
          try {
            json = await res.json();
          } catch {
            json = null;
          }
        }
        const ok = !!json && typeof json === 'object' && (json as { success?: unknown }).success !== false;
        if (!alive) return;
        if (ok) {
          setData(json as T);
          setState('ready');
        } else {
          setState((s) => (s === 'ready' ? 'ready' : 'error'));
        }
      } catch {
        if (alive) setState((s) => (s === 'ready' ? 'ready' : 'error'));
      }
    };

    void run();
    if (intervalMs && intervalMs > 0) {
      timer = setInterval(() => {
        void run();
      }, intervalMs);
    }
    return () => {
      alive = false;
      if (timer) clearInterval(timer);
    };
  }, [path, intervalMs, tick]);

  return { data, state, refresh };
}

// ─── useMonitoringData — polling orchestration for every tab ─────────────────

/**
 * Owns every monitoring slice + the active-run bookkeeping for load testing:
 *   - overview    → always polled every 10s (default tab)
 *   - timeseries  → refetched on range change; 60s while the overview tab is open
 *   - events      → 10s while the events tab is active
 *   - connections → 10s while the connections tab is active
 *   - loadtest    → 4s ONLY while a run is active, else 30s while its tab is open
 *   - traces/logs → 15s while the traces-logs tab is active (+ manual refresh)
 */
function useMonitoringData(activeTab: PerfTab, rangeMinutes: number, logsLevel: LogLevel) {
  const overview = usePolledSlice<OverviewResponse>(`${BASE}/overview`, 10_000);
  const timeseries = usePolledSlice<TimeseriesResponse>(
    `${BASE}/timeseries?minutes=${rangeMinutes}`,
    activeTab === 'overview' ? 60_000 : null,
  );
  const events = usePolledSlice<EventsResponse>(activeTab === 'events' ? `${BASE}/events` : null, 10_000);
  const connections = usePolledSlice<ConnectionsResponse>(
    activeTab === 'connections' ? `${BASE}/connections` : null,
    10_000,
  );

  const [startedRunId, setStartedRunId] = useState<string | null>(null);
  const [localStartMs, setLocalStartMs] = useState<number | null>(null);
  const loadtest = usePolledSlice<LoadTestListResponse>(
    activeTab === 'loadtest' || startedRunId ? `${BASE}/loadtest` : null,
    startedRunId ? 4_000 : 30_000,
  );

  const serverActiveRunId = loadtest.data?.activeRunId ?? null;
  const activeRunId = startedRunId ?? serverActiveRunId ?? null;

  // The run is over (server reports nothing active anymore) → drop the local
  // override so the 4s poll falls back to the idle 30s cadence.
  useEffect(() => {
    if (startedRunId && serverActiveRunId === null && loadtest.state === 'ready') {
      setStartedRunId(null);
      setLocalStartMs(null);
    }
  }, [startedRunId, serverActiveRunId, loadtest.state]);

  const notifyRunStarted = useCallback(
    (runId: string) => {
      setStartedRunId(runId);
      setLocalStartMs(Date.now());
      loadtest.refresh();
    },
    [loadtest],
  );

  const traces = usePolledSlice<TracesResponse>(
    activeTab === 'traces-logs' ? `${BASE}/traces?limit=80` : null,
    15_000,
  );
  const logs = usePolledSlice<LogsResponse>(
    activeTab === 'traces-logs' ? `${BASE}/logs?level=${logsLevel}&limit=150` : null,
    15_000,
  );

  return {
    overview,
    timeseries,
    events,
    connections,
    loadtest,
    traces,
    logs,
    activeRunId,
    localStartMs,
    notifyRunStarted,
  };
}

// ─── Chart constants ─────────────────────────────────────────────────────────

type LatencyMetric = 'p95' | 'p99' | 'avg' | 'rps';

const LATENCY_METRICS: Array<{ id: LatencyMetric; color: string; dataKey: string; labelKey: TranslationKeys }> = [
  { id: 'p95', color: '#14b8a6', dataKey: 'p95', labelKey: 'perfMon.chart.metric.p95' }, // teal-500
  { id: 'p99', color: '#06b6d4', dataKey: 'p99', labelKey: 'perfMon.chart.metric.p99' }, // cyan-500
  { id: 'avg', color: '#10b981', dataKey: 'avg', labelKey: 'perfMon.chart.metric.avg' }, // emerald-500
  { id: 'rps', color: '#f59e0b', dataKey: 'rps', labelKey: 'perfMon.chart.metric.rps' }, // amber-500
];

const RANGE_OPTIONS: Array<{ minutes: number; labelKey: TranslationKeys }> = [
  { minutes: 60, labelKey: 'perfMon.range.1h' },
  { minutes: 360, labelKey: 'perfMon.range.6h' },
  { minutes: 1440, labelKey: 'perfMon.range.24h' },
];

const AXIS_TICK = { fontSize: 10, fill: '#94a3b8' };

// ─── Overview tab ────────────────────────────────────────────────────────────

function OverviewTab({
  t,
  overview,
  timeseries,
}: {
  t: Translate;
  overview: Slice<OverviewResponse>;
  timeseries: Slice<TimeseriesResponse>;
}) {
  const [latencyMetric, setLatencyMetric] = useState<LatencyMetric>('p95');

  const data = overview.data;
  const win = data?.window;
  const day = data?.day24h;
  const routes = data?.routes ?? [];
  const points = timeseries.data?.points ?? [];

  // Chart data — one sample per minute, timestamps as HH:mm (dir="ltr" zone).
  const chartData = useMemo(
    () =>
      points.map((p) => ({
        t: fmtClock(p.at),
        p95: safe(p.p95Ms),
        p99: safe(p.p99Ms),
        avg: safe(p.avgMs),
        rps: safe(p.rps),
        cpu: safe(p.cpuPct),
        ram: safe(p.ramUsedMb),
        lag: safe(p.eventLoopLagMs),
        err: safe(p.errorRatePct),
      })),
    [points],
  );
  const latestPoint = points.length > 0 ? points[points.length - 1] : null;

  const metricDef = LATENCY_METRICS.find((m) => m.id === latencyMetric) ?? LATENCY_METRICS[0];

  const LatencyTooltip = (props: {
    active?: boolean;
    label?: string | number;
    payload?: Array<{ value?: number | string; dataKey?: string; color?: string }>;
  }) => {
    if (!props.active || !props.payload || props.payload.length === 0) return null;
    const point = props.payload[0];
    const unit = point.dataKey === 'rps' ? ' req/s' : ' ms';
    return (
      <div className="rounded-xl border border-border/60 bg-white/95 dark:bg-gray-900/95 px-3 py-2 shadow-lg backdrop-blur-sm text-xs" dir="ltr">
        <p className="font-bold text-foreground mb-0.5">{String(props.label ?? '')}</p>
        <p className="font-semibold" style={{ color: point.color }}>
          {fmtNum(point.value, 1)}
          {unit}
        </p>
      </div>
    );
  };

  const SaturationTooltip = (props: {
    active?: boolean;
    label?: string | number;
    payload?: Array<{ value?: number | string; dataKey?: string; color?: string }>;
  }) => {
    if (!props.active || !props.payload || props.payload.length === 0) return null;
    return (
      <div className="rounded-xl border border-border/60 bg-white/95 dark:bg-gray-900/95 px-3 py-2 shadow-lg backdrop-blur-sm text-xs" dir="ltr">
        <p className="font-bold text-foreground mb-1">{String(props.label ?? '')}</p>
        {props.payload.map((entry, i) => {
          const key = String(entry.dataKey ?? '');
          const unit = key === 'err' ? '%' : key === 'ram' ? ' MB' : key === 'lag' ? ' ms' : '%';
          return (
            <p key={i} className="font-semibold" style={{ color: entry.color }}>
              {fmtNum(entry.value, 1)}
              {unit}
            </p>
          );
        })}
      </div>
    );
  };

  // ── KPI rows (live 60s window) ──
  const kpiSection =
    overview.state === 'loading' ? (
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3" aria-busy="true">
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} className="h-[84px] rounded-2xl" />
        ))}
      </div>
    ) : overview.state === 'error' || !data ? (
      <ErrorPanel onRetry={overview.refresh} t={t} />
    ) : (
      <>
        {/* Row 1 — latency KPIs */}
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <MetricCard
            icon={TrendingUp}
            iconClass="from-emerald-500 to-teal-600"
            label={t('perfMon.kpi.requests')}
            tip={t('perfMon.hint.requests')}
            value={safe(win?.requests)}
            sub={`${t('perfMon.dayAvgNote')}: ${fmtInt(day?.requests)}`}
          />
          <MetricCard
            icon={Clock3}
            iconClass="from-teal-500 to-emerald-600"
            label={t('perfMon.kpi.avgMs')}
            tip={t('perfMon.hint.avgMs')}
            value={fmtNum(win?.avgMs, 1)}
            suffix="ms"
            sub={`${t('perfMon.dayAvgNote')}: ${fmtMs(day?.avgMs)}`}
          />
          <MetricCard
            icon={Gauge}
            iconClass="from-emerald-500 to-teal-600"
            label="P50"
            tip={t('perfMon.hint.p50')}
            value={fmtNum(win?.p50Ms, 1)}
            suffix="ms"
          />
          <MetricCard
            icon={Gauge}
            iconClass="from-teal-500 to-cyan-600"
            label="P95"
            tip={t('perfMon.hint.p95')}
            value={fmtNum(win?.p95Ms, 1)}
            suffix="ms"
            sub={`${t('perfMon.dayAvgNote')}: ${fmtMs(day?.p95Ms)}`}
          />
          <MetricCard
            icon={Gauge}
            iconClass="from-cyan-500 to-teal-600"
            label="P99"
            tip={t('perfMon.hint.p99')}
            value={fmtNum(win?.p99Ms, 1)}
            suffix="ms"
            sub={`${t('perfMon.dayAvgNote')}: ${fmtMs(day?.p99Ms)}`}
          />
        </div>

        {/* Row 2 — throughput + errors */}
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3">
          <MetricCard
            icon={Activity}
            iconClass="from-teal-500 to-emerald-600"
            label={t('perfMon.kpi.rps')}
            tip={t('perfMon.hint.rps')}
            value={fmtNum(win?.rps, 2)}
            suffix="req/s"
            sub={`${t('perfMon.dayAvgNote')}: ${fmtNum(day?.rps, 2)}`}
          />
          <MetricCard
            icon={HeartPulse}
            iconClass={
              safe(win?.errorRatePct) > 5
                ? 'from-rose-500 to-red-600'
                : safe(win?.errorRatePct) > 1
                  ? 'from-amber-500 to-orange-500'
                  : 'from-emerald-500 to-teal-600'
            }
            label={t('perfMon.kpi.errorRate')}
            tip={t('perfMon.hint.errorRate')}
            value={fmtNum(win?.errorRatePct, 2)}
            suffix="%"
          />
          <MetricCard
            icon={AlertTriangle}
            iconClass="from-amber-500 to-orange-500"
            label={t('perfMon.kpi.errors4xx')}
            tip={t('perfMon.hint.errors4xx')}
            value={safe(win?.errors4xx)}
            sub={`${t('perfMon.dayAvgNote')}: ${fmtInt(day?.errors4xx)}`}
          />
          <MetricCard
            icon={XCircle}
            iconClass="from-rose-500 to-red-600"
            label={t('perfMon.kpi.errors5xx')}
            tip={t('perfMon.hint.errors5xx')}
            value={safe(win?.errors5xx)}
            sub={`${t('perfMon.dayAvgNote')}: ${fmtInt(day?.errors5xx)}`}
          />
        </div>
      </>
    );

  // ── Saturation row (24h averages from PerfSample + live in-flight) ──
  const saturationSection =
    overview.state === 'loading' ? (
      <div className="grid grid-cols-2 md:grid-cols-5 gap-3" aria-busy="true">
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} className="h-[84px] rounded-2xl" />
        ))}
      </div>
    ) : !data ? null : (
      <div className="space-y-2">
        <div className="flex items-center gap-2">
          <h3 className="text-sm font-bold text-foreground flex items-center gap-1.5">
            <Zap className="h-4 w-4 text-amber-500" aria-hidden="true" />
            {t('perfMon.saturationTitle')}
          </h3>
          <MetricHint tip={t('perfMon.hint.dayAvg')} />
          <Badge variant="outline" className="text-[10px] text-muted-foreground">
            {t('perfMon.dayAvgNote')}
          </Badge>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
          <MetricCard
            icon={Cpu}
            iconClass="from-emerald-500 to-teal-600"
            label={t('perfMon.kpi.cpu')}
            tip={t('perfMon.hint.cpu')}
            value={fmtNum(day?.cpuPct, 1)}
            suffix="%"
          />
          <MetricCard
            icon={MemoryStick}
            iconClass="from-teal-500 to-cyan-600"
            label={t('perfMon.kpi.ram')}
            tip={t('perfMon.hint.ram')}
            value={fmtNum(day?.ramUsedMb, 0)}
            suffix="MB"
          />
          <MetricCard
            icon={Timer}
            iconClass="from-cyan-500 to-teal-600"
            label={t('perfMon.kpi.eventLoop')}
            tip={t('perfMon.hint.eventLoop')}
            value={fmtNum(day?.eventLoopLagMs, 1)}
            suffix="ms"
          />
          <MetricCard
            icon={Database}
            iconClass="from-teal-500 to-emerald-600"
            label={t('perfMon.kpi.dbLatency')}
            tip={t('perfMon.hint.dbLatency')}
            value={fmtNum(day?.dbLatencyMs, 1)}
            suffix="ms"
          />
          <MetricCard
            icon={Activity}
            iconClass="from-emerald-500 to-teal-600"
            label={t('perfMon.kpi.inflight')}
            tip={t('perfMon.hint.inflight')}
            value={safe(latestPoint?.inflight)}
            sub={`${t('perfMon.kpi.sockets')}: ${fmtInt(latestPoint?.socketsActive)}`}
          />
        </div>
      </div>
    );

  return (
    <div className="space-y-4">
      {kpiSection}
      <p className="text-[11px] text-muted-foreground flex items-center gap-1.5">
        <Clock3 className="h-3 w-3 shrink-0" aria-hidden="true" />
        {t('perfMon.windowNote')}
      </p>

      {saturationSection}

      {/* ── Timeseries: latency / throughput ── */}
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 overflow-hidden">
        <PanelHeader
          icon={TrendingUp}
          iconClass="from-emerald-500 to-teal-600"
          title={t('perfMon.chart.latencyTitle')}
          tip={t('perfMon.hint.p99')}
        />
        <CardContent className="pt-0">
          <div className="flex flex-wrap items-center gap-1.5 pb-3">
            {LATENCY_METRICS.map((m) => (
              <button
                key={m.id}
                type="button"
                onClick={() => setLatencyMetric(m.id)}
                aria-pressed={latencyMetric === m.id}
                className={`h-7 px-2.5 rounded-lg text-[11px] font-bold transition-colors border ${
                  latencyMetric === m.id
                    ? 'text-white border-transparent shadow-sm'
                    : 'bg-white dark:bg-gray-900/80 text-muted-foreground hover:text-foreground border-border'
                }`}
                style={latencyMetric === m.id ? { backgroundColor: m.color } : undefined}
              >
                {t(m.labelKey)}
              </button>
            ))}
          </div>
          {timeseries.state === 'error' && chartData.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-10 text-center">
              <AlertTriangle className="h-8 w-8 text-rose-500 mb-2 opacity-80" aria-hidden="true" />
              <p className="text-sm font-bold text-foreground">{t('perfMon.error.title')}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t('perfMon.error.body')}</p>
              <Button variant="outline" size="sm" className="h-8 text-xs mt-3" onClick={timeseries.refresh}>
                <RefreshCw className="h-3.5 w-3.5 me-1.5" aria-hidden="true" />
                {t('perfMon.retry')}
              </Button>
            </div>
          ) : timeseries.data && (timeseries.data.points ?? []).length === 0 ? (
            <EmptyPanel
              icon={Clock3}
              iconClass="bg-teal-100 text-teal-700 dark:bg-teal-900/30 dark:text-teal-400"
              title={t('perfMon.chart.empty')}
            />
          ) : chartData.length === 0 ? (
            <Skeleton className="h-56 w-full rounded-xl" />
          ) : (
            <div className="h-56 sm:h-64" dir="ltr">
              <ResponsiveContainer width="100%" height="100%">
                <AreaChart data={chartData} margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
                  <defs>
                    <linearGradient id="perfMonLatencyFill" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor={metricDef.color} stopOpacity={0.28} />
                      <stop offset="100%" stopColor={metricDef.color} stopOpacity={0.02} />
                    </linearGradient>
                  </defs>
                  <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.25} vertical={false} />
                  <XAxis dataKey="t" tick={AXIS_TICK} tickLine={false} axisLine={false} minTickGap={48} />
                  <YAxis width={46} tick={AXIS_TICK} tickLine={false} axisLine={false} tickFormatter={compactAxis} />
                  <RechartsTooltip content={<LatencyTooltip />} />
                  <Area
                    type="monotone"
                    dataKey={metricDef.dataKey}
                    name={t(metricDef.labelKey)}
                    stroke={metricDef.color}
                    strokeWidth={2}
                    fill="url(#perfMonLatencyFill)"
                    dot={false}
                    isAnimationActive={false}
                  />
                </AreaChart>
              </ResponsiveContainer>
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── Timeseries: saturation + error rate ── */}
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 overflow-hidden">
        <PanelHeader
          icon={Cpu}
          iconClass="from-teal-500 to-cyan-600"
          title={t('perfMon.chart.saturationTitle')}
          tip={t('perfMon.hint.eventLoop')}
        />
        <CardContent className="pt-0">
          {timeseries.state === 'error' && chartData.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-10 text-center">
              <AlertTriangle className="h-8 w-8 text-rose-500 mb-2 opacity-80" aria-hidden="true" />
              <p className="text-sm font-bold text-foreground">{t('perfMon.error.title')}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t('perfMon.error.body')}</p>
              <Button variant="outline" size="sm" className="h-8 text-xs mt-3" onClick={timeseries.refresh}>
                <RefreshCw className="h-3.5 w-3.5 me-1.5" aria-hidden="true" />
                {t('perfMon.retry')}
              </Button>
            </div>
          ) : chartData.length === 0 ? (
            <Skeleton className="h-56 w-full rounded-xl" />
          ) : (
            <div className="h-56 sm:h-64" dir="ltr">
              <ResponsiveContainer width="100%" height="100%">
                <ComposedChart data={chartData} margin={{ top: 6, right: 8, left: 0, bottom: 0 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#94a3b8" strokeOpacity={0.25} vertical={false} />
                  <XAxis dataKey="t" tick={AXIS_TICK} tickLine={false} axisLine={false} minTickGap={48} />
                  <YAxis yAxisId="left" width={46} tick={AXIS_TICK} tickLine={false} axisLine={false} tickFormatter={compactAxis} />
                  <YAxis
                    yAxisId="right"
                    orientation="right"
                    width={40}
                    tick={AXIS_TICK}
                    tickLine={false}
                    axisLine={false}
                    tickFormatter={(v: number) => `${Math.round(v)}%`}
                  />
                  <RechartsTooltip content={<SaturationTooltip />} />
                  <Line yAxisId="left" type="monotone" dataKey="cpu" name={t('perfMon.series.cpu')} stroke="#10b981" strokeWidth={2} dot={false} isAnimationActive={false} />
                  <Line yAxisId="left" type="monotone" dataKey="ram" name={t('perfMon.series.ram')} stroke="#14b8a6" strokeWidth={2} dot={false} isAnimationActive={false} />
                  <Line yAxisId="left" type="monotone" dataKey="lag" name={t('perfMon.series.lag')} stroke="#06b6d4" strokeWidth={2} dot={false} isAnimationActive={false} />
                  <Line yAxisId="right" type="monotone" dataKey="err" name={t('perfMon.series.err')} stroke="#f43f5e" strokeWidth={2} strokeDasharray="5 3" dot={false} isAnimationActive={false} />
                </ComposedChart>
              </ResponsiveContainer>
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── Slowest routes ── */}
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 overflow-hidden">
        <PanelHeader
          icon={Timer}
          iconClass="from-amber-500 to-orange-500"
          title={t('perfMon.slowestRoutes')}
          tip={t('perfMon.hint.routeAvg')}
        />
        <CardContent className="pt-0">
          {routes.length === 0 ? (
            <EmptyPanel title={t('perfMon.routes.empty')} />
          ) : (
            <>
              <div className="flex items-center gap-2 px-0.5 pb-1.5 text-[10px] font-semibold text-muted-foreground uppercase tracking-wide">
                <span className="flex-1 min-w-0">{t('perfMon.route.path')}</span>
                <span className="w-16 text-end shrink-0">{t('perfMon.route.count')}</span>
                <span className="w-14 text-end shrink-0">{t('perfMon.route.errors')}</span>
                <span className="w-20 text-end shrink-0">{t('perfMon.route.avgMs')}</span>
                <span className="w-20 text-end shrink-0">{t('perfMon.route.maxMs')}</span>
              </div>
              <ScrollArea className="max-h-72 custom-scrollbar">
                <div className="divide-y divide-border/60 pe-2">
                  {routes.map((r, i) => {
                    const count = safe(r.count);
                    const avg = count > 0 ? safe(r.sumMs) / count : 0;
                    return (
                      <div key={`${r.key ?? 'route'}-${i}`} className="py-2 flex items-center gap-2">
                        <span className="flex-1 min-w-0 font-mono text-[11px] text-foreground truncate" dir="ltr" title={r.key}>
                          {r.key ?? '—'}
                        </span>
                        <span className="w-16 text-end text-xs font-semibold text-foreground shrink-0" dir="ltr">
                          {fmtInt(count)}
                        </span>
                        <span
                          className={`w-14 text-end text-xs font-semibold shrink-0 ${
                            safe(r.errors) > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-muted-foreground'
                          }`}
                          dir="ltr"
                        >
                          {fmtInt(r.errors)}
                        </span>
                        <span className="w-20 text-end text-xs text-foreground shrink-0" dir="ltr">
                          {fmtNum(avg, 0)}
                        </span>
                        <span className="w-20 text-end text-xs font-semibold text-amber-600 dark:text-amber-400 shrink-0" dir="ltr">
                          {fmtNum(r.maxMs, 0)}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </ScrollArea>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

// ─── Realtime events tab ─────────────────────────────────────────────────────

const EVENT_KIND_LABEL_KEYS: Record<string, TranslationKeys> = {
  'queue-called': 'perfMon.events.kind.queue-called',
  'notification-your-turn': 'perfMon.events.kind.notification-your-turn',
  'notification-turn-approaching': 'perfMon.events.kind.notification-turn-approaching',
  'reservation-created': 'perfMon.events.kind.reservation-created',
};

function EventsTab({
  t,
  events,
}: {
  t: Translate;
  events: Slice<EventsResponse>;
}) {
  const data = events.data;
  const kinds = data?.kinds ?? {};
  const kindEntries = Object.entries(kinds);

  if (events.state === 'loading') return <TabSkeleton />;

  if (events.state === 'error' || !data) {
    return <ErrorPanel onRetry={events.refresh} t={t} />;
  }

  return (
    <div className="space-y-4">
      {/* Snapshot strip */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
        <MetricCard
          icon={Radio}
          iconClass="from-teal-500 to-emerald-600"
          label={t('perfMon.events.pendingTitle')}
          tip={t('perfMon.hint.pendingNow')}
          value={safe(data.pendingNow)}
        />
        <MetricCard
          icon={Timer}
          iconClass="from-cyan-500 to-teal-600"
          label={t('perfMon.events.ackTitle')}
          tip={t('perfMon.hint.ackTimeout')}
          value={fmtNum(data.ackTimeoutSec, 0)}
          suffix="s"
        />
        <MetricCard
          icon={Wifi}
          iconClass="from-emerald-500 to-teal-600"
          label={t('perfMon.events.socketsTitle')}
          tip={t('perfMon.hint.sockets')}
          value={safe(data.socketsActive)}
        />
      </div>

      {kindEntries.length === 0 ? (
        <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80">
          <CardContent className="pt-0">
            <EmptyPanel
              icon={Radio}
              iconClass="bg-teal-100 text-teal-700 dark:bg-teal-900/30 dark:text-teal-400"
              title={t('perfMon.events.empty.title')}
              body={t('perfMon.events.empty.body')}
            />
          </CardContent>
        </Card>
      ) : (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          {kindEntries.map(([kind, stats]) => {
            const labelKey = EVENT_KIND_LABEL_KEYS[kind];
            const label = labelKey ? t(labelKey) : kind;
            const undelivered = safe(stats?.undelivered);
            const recent = (stats?.recent ?? []).slice(-10).reverse();
            return (
              <motion.div
                key={kind}
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.25, ease: 'easeOut' }}
              >
                <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 overflow-hidden h-full">
                  <CardHeader className="pb-2">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-teal-500 to-emerald-600 flex items-center justify-center shrink-0">
                          <Radio className="h-4 w-4 text-white" aria-hidden="true" />
                        </div>
                        <div className="min-w-0">
                          <CardTitle className="text-sm font-semibold truncate">{label}</CardTitle>
                          <p className="text-[10px] font-mono text-muted-foreground truncate" dir="ltr">
                            {kind}
                          </p>
                        </div>
                      </div>
                      <MetricHint tip={t('perfMon.hint.eventLatency')} />
                    </div>
                  </CardHeader>
                  <CardContent className="pt-0 space-y-2.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Badge className="bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300 border-0 text-[10px]">
                        <CheckCircle2 className="h-3 w-3 me-1" aria-hidden="true" />
                        {t('perfMon.events.delivered')}: <span dir="ltr">{fmtInt(stats?.delivered)}</span>
                      </Badge>
                      <MetricHint tip={t('perfMon.hint.delivered')} />
                      <Badge
                        className={`border-0 text-[10px] ${
                          undelivered > 0
                            ? 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300'
                            : 'bg-gray-100 text-gray-600 dark:bg-gray-800 dark:text-gray-300'
                        }`}
                      >
                        <XCircle className="h-3 w-3 me-1" aria-hidden="true" />
                        {t('perfMon.events.undelivered')}: <span dir="ltr">{fmtInt(undelivered)}</span>
                      </Badge>
                      <MetricHint tip={t('perfMon.hint.undelivered')} />
                      <Badge variant="outline" className="text-[10px] text-muted-foreground">
                        {t('perfMon.events.count')}: <span dir="ltr">{fmtInt(stats?.count)}</span>
                      </Badge>
                    </div>
                    <div className="grid grid-cols-5 gap-1.5">
                      <MiniStat label={t('perfMon.events.avgMs')} value={fmtNum(stats?.avgMs, 0)} tip={t('perfMon.hint.eventLatency')} />
                      <MiniStat label="P50" value={fmtNum(stats?.p50Ms, 0)} tip={t('perfMon.hint.p50')} />
                      <MiniStat label="P95" value={fmtNum(stats?.p95Ms, 0)} tip={t('perfMon.hint.p95')} />
                      <MiniStat label="P99" value={fmtNum(stats?.p99Ms, 0)} tip={t('perfMon.hint.p99')} />
                      <MiniStat label={t('perfMon.events.lastMs')} value={fmtNum(stats?.lastMs, 0)} tip={t('perfMon.hint.lastMs')} />
                    </div>
                    {recent.length > 0 && (
                      <div>
                        <p className="text-[10px] font-semibold text-muted-foreground mb-1">
                          {t('perfMon.events.recent')}
                        </p>
                        <div className="flex flex-wrap gap-1" dir="ltr">
                          {recent.map((s, i) => (
                            <span
                              key={`${s?.at ?? 'r'}-${i}`}
                              className="inline-flex items-center rounded-md bg-muted/60 dark:bg-gray-800/60 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground"
                              title={s?.at}
                            >
                              {fmtNum(s?.ms, 0)} ms
                            </span>
                          ))}
                        </div>
                      </div>
                    )}
                  </CardContent>
                </Card>
              </motion.div>
            );
          })}
        </div>
      )}
    </div>
  );
}

// ─── Connections tab ─────────────────────────────────────────────────────────

const CONNECTION_KINDS: Array<{ id: string; labelKey: TranslationKeys; icon: LucideIcon; iconClass: string }> = [
  { id: 'device', labelKey: 'perfMon.conn.kind.device', icon: MonitorSmartphone, iconClass: 'from-emerald-500 to-teal-600' },
  { id: 'admin', labelKey: 'perfMon.conn.kind.admin', icon: ShieldCheck, iconClass: 'from-teal-500 to-emerald-600' },
  { id: 'owner', labelKey: 'perfMon.conn.kind.owner', icon: Crown, iconClass: 'from-cyan-500 to-teal-600' },
  { id: 'staff', labelKey: 'perfMon.conn.kind.staff', icon: UserCheck, iconClass: 'from-teal-500 to-cyan-600' },
  { id: 'customer', labelKey: 'perfMon.conn.kind.customer', icon: User, iconClass: 'from-emerald-500 to-cyan-600' },
  { id: 'anon', labelKey: 'perfMon.conn.kind.anon', icon: UserX, iconClass: 'from-gray-500 to-gray-600' },
];

function connectionKindLabel(kind: string | undefined, t: Translate): string {
  if (!kind) return '—';
  const known = CONNECTION_KINDS.find((k) => k.id === kind);
  return known ? t(known.labelKey) : kind;
}

function ConnectionsTab({
  t,
  lang,
  connections,
}: {
  t: Translate;
  lang: string;
  connections: Slice<ConnectionsResponse>;
}) {
  const data = connections.data;
  const maintenance = data?.maintenance;
  const [enabledDraft, setEnabledDraft] = useState(false);
  const [noteDraft, setNoteDraft] = useState('');
  const [saving, setSaving] = useState(false);
  const syncedRef = useRef<string>('');

  // Sync the draft form from the server snapshot — the stamp (updatedAt or
  // fallback) keeps a 10s poll from clobbering unsaved local edits.
  useEffect(() => {
    if (!data) return;
    const stamp = maintenance?.updatedAt ?? (maintenance?.enabled ? 'on' : 'off');
    if (syncedRef.current === stamp) return;
    syncedRef.current = stamp;
    setEnabledDraft(maintenance?.enabled === true);
    setNoteDraft(typeof maintenance?.note === 'string' ? maintenance.note : '');
  }, [data, maintenance?.enabled, maintenance?.note, maintenance?.updatedAt]);

  if (connections.state === 'loading') return <TabSkeleton />;

  if (connections.state === 'error' || !data) {
    return <ErrorPanel onRetry={connections.refresh} t={t} />;
  }

  const activeByKind = data.activeByKind ?? {};
  const minute = data.minute ?? {};
  const disconnects = data.recentDisconnects ?? [];

  // Known kinds first (stable order), then any unexpected kind the backend
  // reports — never dropped, labeled with its raw key.
  const knownIds = new Set(CONNECTION_KINDS.map((k) => k.id));
  const extraKinds = Object.keys(activeByKind)
    .filter((k) => !knownIds.has(k))
    .map((id) => ({ id, labelKey: '' as TranslationKeys, icon: User as LucideIcon, iconClass: 'from-gray-500 to-gray-600' }));
  const kindTiles = [...CONNECTION_KINDS, ...extraKinds];

  const saveMaintenance = async (enabled: boolean, note: string) => {
    setSaving(true);
    try {
      const res = await apiFetch(`${BASE}/maintenance`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, note }),
      });
      const json = (await res.json().catch(() => null)) as MaintenanceResponse | null;
      if (res.ok && json?.success && json.maintenance) {
        toast.success(t('perfMon.maintenance.saved'));
        connections.refresh();
      } else {
        toast.error(t('perfMon.error.saveFailed'));
      }
    } catch {
      toast.error(t('perfMon.error.saveFailed'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4">
      {maintenance?.enabled === true && (
        <div className="rounded-xl border border-amber-300 dark:border-amber-800 bg-amber-50 dark:bg-amber-900/20 px-4 py-3 flex items-center gap-2">
          <Wrench className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0" aria-hidden="true" />
          <p className="text-xs font-bold text-amber-800 dark:text-amber-300">
            {t('perfMon.maintenance.banner')}
          </p>
        </div>
      )}

      {/* Active sockets by kind */}
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 overflow-hidden">
        <PanelHeader
          icon={Wifi}
          iconClass="from-emerald-500 to-teal-600"
          title={t('perfMon.conn.activeTitle')}
          subtitle={`${t('perfMon.conn.total')}: ${fmtInt(data.activeTotal)}`}
          tip={t('perfMon.hint.activeSockets')}
        />
        <CardContent className="pt-0">
          <div className="grid grid-cols-3 md:grid-cols-6 gap-2">
            {kindTiles.map((k) => {
              const Icon = k.icon;
              return (
                <div key={k.id} className="rounded-xl bg-muted/50 dark:bg-gray-800/50 p-2.5 text-center">
                  <div className={`h-7 w-7 mx-auto rounded-lg bg-gradient-to-br ${k.iconClass} flex items-center justify-center`}>
                    <Icon className="h-3.5 w-3.5 text-white" aria-hidden="true" />
                  </div>
                  <p className="mt-1.5 text-sm font-black text-foreground" dir="ltr">
                    {fmtInt(activeByKind[k.id])}
                  </p>
                  <p className="text-[10px] font-medium text-muted-foreground truncate">
                    {k.labelKey ? t(k.labelKey) : k.id}
                  </p>
                </div>
              );
            })}
          </div>
        </CardContent>
      </Card>

      {/* Last minute counters */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
        <MetricCard
          icon={TrendingUp}
          iconClass="from-emerald-500 to-teal-600"
          label={t('perfMon.conn.connects')}
          tip={t('perfMon.hint.connects')}
          value={safe(minute?.connects)}
        />
        <MetricCard
          icon={Wifi}
          iconClass="from-cyan-500 to-teal-600"
          label={t('perfMon.conn.disconnects')}
          tip={t('perfMon.hint.disconnects')}
          value={safe(minute?.disconnects)}
        />
        <MetricCard
          icon={AlertTriangle}
          iconClass={safe(minute?.unexpected) > 0 ? 'from-rose-500 to-red-600' : 'from-emerald-500 to-teal-600'}
          label={t('perfMon.conn.unexpected')}
          tip={t('perfMon.hint.unexpected')}
          value={safe(minute?.unexpected)}
        />
      </div>

      {/* Recent disconnects */}
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 overflow-hidden">
        <PanelHeader
          icon={Wifi}
          iconClass="from-rose-500 to-red-500"
          title={t('perfMon.conn.recentTitle')}
          tip={t('perfMon.hint.unexpected')}
        />
        <CardContent className="pt-0">
          {disconnects.length === 0 ? (
            <EmptyPanel
              icon={CheckCircle2}
              iconClass="bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400"
              title={t('perfMon.conn.empty')}
            />
          ) : (
            <ScrollArea className="max-h-72 custom-scrollbar">
              <div className="divide-y divide-border/60 pe-2">
                {disconnects.map((d, i) => {
                  const unexpected = d?.unexpected === true;
                  return (
                    <div key={`${d?.at ?? 'd'}-${i}`} className="py-2 flex items-center gap-2">
                      <span className="text-xs font-semibold text-foreground truncate min-w-0">
                        {connectionKindLabel(d?.kind, t)}
                      </span>
                      <span className="font-mono text-[10px] text-muted-foreground truncate flex-1 min-w-0" dir="ltr" title={d?.reason}>
                        {d?.reason ?? '—'}
                      </span>
                      <span
                        className="text-[10px] text-muted-foreground shrink-0"
                        dir="ltr"
                        title={t('perfMon.hint.durationSec')}
                      >
                        {fmtDuration(d?.durationSec)}
                      </span>
                      <Badge
                        className={`border-0 text-[10px] shrink-0 ${
                          unexpected
                            ? 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300'
                            : 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300'
                        }`}
                      >
                        {unexpected ? t('perfMon.conn.unexpectedBadge') : t('perfMon.conn.expected')}
                      </Badge>
                      <span className="text-[10px] text-muted-foreground shrink-0" dir="ltr">
                        {fmtDateTime(d?.at, getLocale(lang))}
                      </span>
                    </div>
                  );
                })}
              </div>
            </ScrollArea>
          )}
        </CardContent>
      </Card>

      {/* Maintenance window */}
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 overflow-hidden">
        <PanelHeader
          icon={Wrench}
          iconClass="from-amber-500 to-orange-500"
          title={t('perfMon.maintenance.title')}
          subtitle={t('perfMon.maintenance.desc')}
          tip={t('perfMon.hint.unexpected')}
        />
        <CardContent className="pt-0 space-y-3">
          <div className="flex items-center justify-between rounded-xl bg-muted/50 dark:bg-gray-800/50 px-3 py-2.5">
            <Label htmlFor="perfmon-maintenance-switch" className="text-xs font-semibold text-foreground cursor-pointer">
              {t('perfMon.maintenance.enable')}
            </Label>
            <Switch
              id="perfmon-maintenance-switch"
              checked={enabledDraft}
              onCheckedChange={(v) => setEnabledDraft(v === true)}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="perfmon-maintenance-note" className="text-xs font-semibold text-foreground">
              {t('perfMon.maintenance.note')}
            </Label>
            <Textarea
              id="perfmon-maintenance-note"
              value={noteDraft}
              onChange={(e) => setNoteDraft(e.target.value)}
              placeholder={t('perfMon.maintenance.notePlaceholder')}
              rows={2}
              className="text-xs resize-none"
            />
          </div>
          <div className="flex items-center justify-between gap-2">
            {maintenance?.updatedAt ? (
              <p className="text-[10px] text-muted-foreground">
                {t('perfMon.maintenance.updatedAt')}:{' '}
                <span dir="ltr">{fmtDateTime(maintenance.updatedAt, getLocale(lang))}</span>
              </p>
            ) : (
              <span />
            )}
            <Button
              size="sm"
              className="h-8 text-xs bg-gradient-to-br from-amber-500 to-orange-500 text-white hover:from-amber-600 hover:to-orange-600"
              disabled={saving}
              onClick={() => void saveMaintenance(enabledDraft, noteDraft)}
            >
              {saving ? (
                <Loader2 className="h-3.5 w-3.5 me-1.5 animate-spin" aria-hidden="true" />
              ) : (
                <Wrench className="h-3.5 w-3.5 me-1.5" aria-hidden="true" />
              )}
              {t('perfMon.maintenance.save')}
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

// ─── Load testing tab ────────────────────────────────────────────────────────

const SCENARIOS: Array<{ id: LoadTestType; titleKey: TranslationKeys; descKey: TranslationKeys; icon: LucideIcon; gradient: string }> = [
  { id: 'STRESS', titleKey: 'perfMon.loadtest.type.STRESS', descKey: 'perfMon.loadtest.desc.STRESS', icon: FlaskConical, gradient: 'from-rose-500 to-red-600' },
  { id: 'LOAD', titleKey: 'perfMon.loadtest.type.LOAD', descKey: 'perfMon.loadtest.desc.LOAD', icon: Gauge, gradient: 'from-emerald-500 to-teal-600' },
  { id: 'SPIKE', titleKey: 'perfMon.loadtest.type.SPIKE', descKey: 'perfMon.loadtest.desc.SPIKE', icon: TrendingUp, gradient: 'from-amber-500 to-orange-500' },
  { id: 'SOAK', titleKey: 'perfMon.loadtest.type.SOAK', descKey: 'perfMon.loadtest.desc.SOAK', icon: Timer, gradient: 'from-teal-500 to-cyan-600' },
];

function LoadTestTab({
  t,
  lang,
  loadtest,
  activeRunId,
  localStartMs,
  onRunStarted,
  nowTick,
}: {
  t: Translate;
  lang: string;
  loadtest: Slice<LoadTestListResponse>;
  activeRunId: string | null;
  localStartMs: number | null;
  onRunStarted: (runId: string) => void;
  nowTick: number;
}) {
  const data = loadtest.data;
  const [scenario, setScenario] = useState<LoadTestType>('LOAD');
  const [vus, setVus] = useState('20');
  const [durationSec, setDurationSec] = useState('120');
  const [rpsTarget, setRpsTarget] = useState('50');
  const [starting, setStarting] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [expandedRunId, setExpandedRunId] = useState<string | null>(null);

  const runs = data?.runs ?? [];
  const fixtures = data?.fixtures;
  const activeRun = activeRunId ? runs.find((r) => r && r.id === activeRunId) ?? null : null;
  const latestFinished = runs.find((r) => r?.status !== 'RUNNING' && r?.summary) ?? null;

  // ── Progress math (elapsed vs configured duration, 1s ticker) ──
  const cfgDuration = safe(activeRun?.config?.durationSec) || safe(Number(durationSec)) || 120;
  const runStartedMs = activeRun?.startedAt ? new Date(activeRun.startedAt).getTime() : NaN;
  const fallbackStartMs = localStartMs ?? nowTick;
  const startedMs = Number.isFinite(runStartedMs) ? runStartedMs : fallbackStartMs;
  const elapsedSec = Math.max(0, (nowTick - startedMs) / 1000);
  const progressPct = Math.min(100, (elapsedSec / Math.max(1, cfgDuration)) * 100);

  const startRun = async () => {
    const vusNum = Math.min(500, Math.max(1, Math.round(safe(Number(vus)) || 20)));
    const durNum = Math.min(3600, Math.max(20, Math.round(safe(Number(durationSec)) || 120)));
    const rpsNum = Math.max(1, Math.round(safe(Number(rpsTarget)) || 50));
    setStarting(true);
    try {
      const res = await apiFetch(`${BASE}/loadtest/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: scenario, vus: vusNum, durationSec: durNum, rpsTarget: rpsNum }),
      });
      const json = (await res.json().catch(() => null)) as { success?: boolean; runId?: string; error?: string } | null;
      if (res.ok && json?.success && json.runId) {
        toast.success(`${t('perfMon.loadtest.started')} — ${json.runId}`);
        onRunStarted(json.runId);
      } else if (res.status === 409) {
        toast.error(t('perfMon.loadtest.alreadyRunning'));
      } else {
        toast.error(json?.error ? String(json.error) : t('perfMon.loadtest.startFailed'));
      }
    } catch {
      toast.error(t('perfMon.loadtest.startFailed'));
    } finally {
      setStarting(false);
    }
  };

  const cancelRun = async () => {
    if (!activeRunId) return;
    setCancelling(true);
    try {
      const res = await apiFetch(`${BASE}/loadtest/runs/${encodeURIComponent(activeRunId)}/cancel`, { method: 'POST' });
      if (res.ok) {
        toast.success(t('perfMon.loadtest.cancelled'));
        loadtest.refresh();
      } else {
        toast.error(t('perfMon.loadtest.cancelFailed'));
      }
    } catch {
      toast.error(t('perfMon.loadtest.cancelFailed'));
    } finally {
      setCancelling(false);
    }
  };

  const runCleanup = async () => {
    setCleaning(true);
    try {
      const res = await apiFetch(`${BASE}/loadtest/cleanup`, { method: 'POST' });
      const json = (await res.json().catch(() => null)) as { success?: boolean; error?: string } | null;
      if (res.ok && json?.success) {
        toast.success(t('perfMon.loadtest.danger.done'));
        setCleanupOpen(false);
        loadtest.refresh();
      } else {
        toast.error(json?.error ? String(json.error) : t('perfMon.loadtest.danger.failed'));
      }
    } catch {
      toast.error(t('perfMon.loadtest.danger.failed'));
    } finally {
      setCleaning(false);
    }
  };

  if (loadtest.state === 'loading') return <TabSkeleton />;

  if (loadtest.state === 'error' || !data) {
    return <ErrorPanel onRetry={loadtest.refresh} t={t} />;
  }

  const cleanupLabel = (status: string | undefined): string => {
    if (status === 'DONE') return t('perfMon.loadtest.cleanup.DONE');
    if (status === 'FAILED') return t('perfMon.loadtest.cleanup.FAILED');
    return t('perfMon.loadtest.cleanup.PENDING');
  };

  const summary = latestFinished?.summary ?? null;
  const breakdown = summary?.statusBreakdown ?? {};
  const breakdownChips: Array<{ key: string; cls: string }> = [
    { key: '2xx', cls: 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300' },
    { key: '4xx', cls: 'bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300' },
    { key: '5xx', cls: 'bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300' },
    { key: 'error', cls: 'bg-gray-100 text-gray-700 dark:bg-gray-800 dark:text-gray-300' },
  ];

  return (
    <div className="space-y-4">
      {/* ── Active run progress ── */}
      {activeRunId && (
        <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25 }}>
          <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 overflow-hidden">
            <PanelHeader
              icon={FlaskConical}
              iconClass="from-emerald-500 to-teal-600"
              title={t('perfMon.loadtest.progress.title')}
              subtitle={activeRun?.type ?? undefined}
              tip={t('perfMon.hint.vus')}
              action={
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 text-xs border-rose-200 text-rose-700 hover:bg-rose-50 dark:border-rose-900/50 dark:text-rose-400 dark:hover:bg-rose-900/20"
                  disabled={cancelling}
                  onClick={() => void cancelRun()}
                >
                  {cancelling ? (
                    <Loader2 className="h-3.5 w-3.5 me-1.5 animate-spin" aria-hidden="true" />
                  ) : (
                    <Square className="h-3.5 w-3.5 me-1.5" aria-hidden="true" />
                  )}
                  {t('perfMon.loadtest.cancel')}
                </Button>
              }
            />
            <CardContent className="pt-0 space-y-3">
              <Progress
                value={progressPct}
                className="h-2.5 bg-emerald-100 dark:bg-emerald-900/30 [&>div]:bg-gradient-to-r [&>div]:from-emerald-500 [&>div]:to-teal-500"
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  {activeRun?.type && <Badge variant="outline" className="text-[10px]">{activeRun.type}</Badge>}
                  {activeRun?.engine && (
                    <Badge variant="outline" className="text-[10px] font-mono" dir="ltr">
                      {activeRun.engine}
                    </Badge>
                  )}
                  {activeRun?.config?.vus !== undefined && (
                    <Badge variant="outline" className="text-[10px]">
                      vus: <span dir="ltr">{fmtInt(activeRun.config.vus)}</span>
                    </Badge>
                  )}
                  {activeRun?.config?.rpsTarget !== undefined && (
                    <Badge variant="outline" className="text-[10px]">
                      rps: <span dir="ltr">{fmtInt(activeRun.config.rpsTarget)}</span>
                    </Badge>
                  )}
                </div>
                <p className="text-xs font-bold text-foreground" dir="ltr">
                  {fmtDuration(elapsedSec)} / {fmtDuration(cfgDuration)}
                </p>
              </div>
              <p className="text-[10px] text-muted-foreground truncate" dir="ltr">
                {activeRunId}
              </p>
            </CardContent>
          </Card>
        </motion.div>
      )}

      {/* ── Scenario selector + inputs ── */}
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 overflow-hidden">
        <PanelHeader
          icon={FlaskConical}
          iconClass="from-teal-500 to-cyan-600"
          title={t('perfMon.loadtest.title')}
          subtitle={t('perfMon.loadtest.desc')}
          tip={t('perfMon.hint.vus')}
        />
        <CardContent className="pt-0 space-y-4">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
            {SCENARIOS.map((s) => {
              const Icon = s.icon;
              const selected = scenario === s.id;
              return (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setScenario(s.id)}
                  aria-pressed={selected}
                  className={`text-start rounded-xl border p-3 transition-all ${
                    selected
                      ? 'border-teal-500 bg-teal-50 dark:bg-teal-900/20 ring-1 ring-teal-500/40'
                      : 'border-border bg-white dark:bg-gray-900/60 hover:border-teal-300 dark:hover:border-teal-800'
                  }`}
                >
                  <div className={`h-7 w-7 rounded-lg bg-gradient-to-br ${s.gradient} flex items-center justify-center`}>
                    <Icon className="h-3.5 w-3.5 text-white" aria-hidden="true" />
                  </div>
                  <p className="mt-1.5 text-xs font-bold text-foreground">{t(s.titleKey)}</p>
                  <p className="mt-0.5 text-[10px] leading-snug text-muted-foreground">{t(s.descKey)}</p>
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="perfmon-vus" className="text-xs font-semibold text-foreground flex items-center gap-1">
                {t('perfMon.loadtest.vus')}
                <MetricHint tip={t('perfMon.hint.vus')} />
              </Label>
              <Input
                id="perfmon-vus"
                type="number"
                min={1}
                max={500}
                value={vus}
                onChange={(e) => setVus(e.target.value)}
                className="text-xs"
                dir="ltr"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="perfmon-duration" className="text-xs font-semibold text-foreground flex items-center gap-1">
                {t('perfMon.loadtest.duration')}
                <MetricHint tip={t('perfMon.hint.duration')} />
              </Label>
              <Input
                id="perfmon-duration"
                type="number"
                min={20}
                max={3600}
                value={durationSec}
                onChange={(e) => setDurationSec(e.target.value)}
                className="text-xs"
                dir="ltr"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="perfmon-rps" className="text-xs font-semibold text-foreground flex items-center gap-1">
                {t('perfMon.loadtest.rpsTarget')}
                <MetricHint tip={t('perfMon.hint.rpsTarget')} />
              </Label>
              <Input
                id="perfmon-rps"
                type="number"
                min={1}
                value={rpsTarget}
                onChange={(e) => setRpsTarget(e.target.value)}
                className="text-xs"
                dir="ltr"
              />
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <p className="text-[11px] text-muted-foreground flex items-center gap-1.5 max-w-md">
              <ShieldCheck className="h-3.5 w-3.5 text-emerald-600 shrink-0" aria-hidden="true" />
              {t('perfMon.loadtest.islandNote')}
            </p>
            <Button
              size="sm"
              className="h-9 bg-gradient-to-br from-emerald-500 to-teal-600 text-white hover:from-emerald-600 hover:to-teal-700"
              disabled={starting || !!activeRunId}
              onClick={() => void startRun()}
            >
              {starting ? (
                <Loader2 className="h-4 w-4 me-1.5 animate-spin" aria-hidden="true" />
              ) : (
                <Play className="h-4 w-4 me-1.5" aria-hidden="true" />
              )}
              {t('perfMon.loadtest.start')}
            </Button>
          </div>

          {fixtures && (
            <div className="flex items-center gap-2 text-[11px] text-muted-foreground">
              <Badge variant="outline" className="text-[10px]">
                {t('perfMon.loadtest.fixtures')}: <span dir="ltr">{fmtInt(fixtures?.reservations)}</span>
              </Badge>
              <MetricHint tip={t('perfMon.hint.fixtures')} />
            </div>
          )}
        </CardContent>
      </Card>

      {/* ── Latest finished results ── */}
      {latestFinished && summary && (
        <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 overflow-hidden">
          <PanelHeader
            icon={Gauge}
            iconClass="from-cyan-500 to-teal-600"
            title={t('perfMon.loadtest.results.title')}
            subtitle={`${latestFinished.type ?? ''} · ${latestFinished.engine ?? ''}`}
            tip={t('perfMon.hint.loadtestRps')}
            action={
              <Badge className={`${cleanupTone(latestFinished.cleanupStatus)} border-0 text-[10px]`}>
                {latestFinished.cleanupStatus === 'DONE' && <CheckCircle2 className="h-3 w-3 me-1" aria-hidden="true" />}
                {latestFinished.cleanupStatus === 'FAILED' && <AlertTriangle className="h-3 w-3 me-1" aria-hidden="true" />}
                {cleanupLabel(latestFinished.cleanupStatus)}
              </Badge>
            }
          />
          <CardContent className="pt-0 space-y-3">
            <div className="grid grid-cols-2 md:grid-cols-4 lg:grid-cols-7 gap-2">
              <MiniStat label={t('perfMon.loadtest.kpi.requests')} value={fmtInt(summary?.requests)} tip={t('perfMon.hint.loadtestRequests')} />
              <MiniStat label={t('perfMon.loadtest.kpi.rpsAvg')} value={fmtNum(summary?.rpsAvg, 1)} tip={t('perfMon.hint.loadtestRps')} />
              <MiniStat label={t('perfMon.kpi.avgMs')} value={fmtNum(summary?.avgMs, 0)} tip={t('perfMon.hint.avgMs')} />
              <MiniStat label="P50" value={fmtNum(summary?.p50Ms, 0)} tip={t('perfMon.hint.p50')} />
              <MiniStat label="P95" value={fmtNum(summary?.p95Ms, 0)} tip={t('perfMon.hint.p95')} />
              <MiniStat label="P99" value={fmtNum(summary?.p99Ms, 0)} tip={t('perfMon.hint.p99')} />
              <MiniStat
                label={t('perfMon.loadtest.kpi.failures')}
                value={`${fmtInt(summary?.failures)} (${fmtNum(summary?.failureRatePct, 1)}%)`}
                tip={t('perfMon.hint.failures')}
                tone={safe(summary?.failures) > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-foreground'}
              />
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {breakdownChips.map((chip) => (
                <Badge key={chip.key} className={`${chip.cls} border-0 text-[10px] font-mono`}>
                  <span dir="ltr">
                    {chip.key}: {fmtInt(breakdown[chip.key])}
                  </span>
                </Badge>
              ))}
              <MetricHint tip={t('perfMon.hint.failures')} />
            </div>
            {latestFinished.cleanupStatus === 'FAILED' && (latestFinished.cleanupDetails?.notes ?? []).length > 0 && (
              <ul className="text-[11px] text-rose-700 dark:text-rose-400 space-y-0.5 list-disc ps-4">
                {(latestFinished.cleanupDetails?.notes ?? []).map((n, i) => (
                  <li key={i} dir="ltr">
                    {n}
                  </li>
                ))}
              </ul>
            )}
          </CardContent>
        </Card>
      )}

      {/* ── History ── */}
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 overflow-hidden">
        <PanelHeader
          icon={ScrollText}
          iconClass="from-teal-500 to-emerald-600"
          title={t('perfMon.loadtest.history')}
          tip={t('perfMon.hint.loadtestRequests')}
        />
        <CardContent className="pt-0">
          {runs.length === 0 ? (
            <EmptyPanel
              icon={FlaskConical}
              iconClass="bg-teal-100 text-teal-700 dark:bg-teal-900/30 dark:text-teal-400"
              title={t('perfMon.loadtest.empty')}
            />
          ) : (
            <>
              <div className="flex items-center gap-2 px-0.5 pb-1.5 text-[10px] font-semibold text-muted-foreground uppercase tracking-wide">
                <span className="w-16 shrink-0">{t('perfMon.loadtest.col.type')}</span>
                <span className="w-16 shrink-0">{t('perfMon.loadtest.col.engine')}</span>
                <span className="w-24 shrink-0">{t('perfMon.loadtest.col.status')}</span>
                <span className="w-16 text-end shrink-0">{t('perfMon.loadtest.col.requests')}</span>
                <span className="w-16 text-end shrink-0">{t('perfMon.loadtest.col.p95')}</span>
                <span className="w-14 text-end shrink-0">{t('perfMon.loadtest.col.failPct')}</span>
                <span className="w-20 text-end shrink-0">{t('perfMon.loadtest.col.duration')}</span>
                <span className="w-16 shrink-0">{t('perfMon.loadtest.col.cleanup')}</span>
                <span className="flex-1 min-w-0 text-end">{t('perfMon.loadtest.col.startedAt')}</span>
              </div>
              <ScrollArea className="max-h-96 custom-scrollbar">
                <div className="divide-y divide-border/60 pe-2">
                  {runs.map((run) => {
                    const id = run?.id ?? `run-${runs.indexOf(run)}`;
                    const expanded = expandedRunId === id;
                    const s = run?.summary ?? null;
                    return (
                      <div key={id}>
                        <button
                          type="button"
                          className="w-full py-2.5 flex items-center gap-2 text-start hover:bg-muted/40 dark:hover:bg-gray-800/40 rounded-lg px-1 -mx-1 transition-colors"
                          onClick={() => setExpandedRunId((prev) => (prev === id ? null : id))}
                          aria-expanded={expanded}
                        >
                          <span className="w-16 shrink-0 text-xs font-bold text-foreground truncate">{run?.type ?? '—'}</span>
                          <span className="w-16 shrink-0 text-[10px] font-mono text-muted-foreground truncate" dir="ltr">
                            {run?.engine ?? '—'}
                          </span>
                          <span className="w-24 shrink-0">
                            <Badge className={`${runStatusTone(String(run?.status ?? ''))} border-0 text-[10px]`}>
                              {run?.status === 'RUNNING' && <Loader2 className="h-3 w-3 me-1 animate-spin" aria-hidden="true" />}
                              {String(run?.status ?? '—')}
                            </Badge>
                          </span>
                          <span className="w-16 text-end text-xs text-foreground shrink-0" dir="ltr">
                            {s ? fmtInt(s?.requests) : '—'}
                          </span>
                          <span className="w-16 text-end text-xs text-foreground shrink-0" dir="ltr">
                            {s ? fmtNum(s?.p95Ms, 0) : '—'}
                          </span>
                          <span
                            className={`w-14 text-end text-xs shrink-0 ${
                              safe(s?.failures) > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-muted-foreground'
                            }`}
                            dir="ltr"
                          >
                            {s ? `${fmtNum(s?.failureRatePct, 1)}%` : '—'}
                          </span>
                          <span className="w-20 text-end text-xs text-muted-foreground shrink-0" dir="ltr">
                            {fmtDuration(safe(run?.durationSec) || safe(s?.durationSec))}
                          </span>
                          <span className="w-16 shrink-0">
                            <span className={`inline-block rounded-md px-1.5 py-0.5 text-[9px] font-bold ${cleanupTone(run?.cleanupStatus)}`}>
                              {String(run?.cleanupStatus ?? '—')}
                            </span>
                          </span>
                          <span className="flex-1 min-w-0 text-end text-[10px] text-muted-foreground truncate" dir="ltr">
                            {fmtDateTime(run?.startedAt, getLocale(lang))}
                          </span>
                          <ChevronDown
                            className={`h-3.5 w-3.5 shrink-0 text-muted-foreground transition-transform ${expanded ? 'rotate-180' : ''}`}
                            aria-hidden="true"
                          />
                        </button>
                        {expanded && (
                          <div className="mb-3 rounded-lg bg-muted/30 dark:bg-gray-800/30 px-3 py-3 space-y-2.5">
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                              <MiniStat label="vus" value={fmtInt(run?.config?.vus)} tip={t('perfMon.hint.vus')} />
                              <MiniStat label={t('perfMon.loadtest.duration')} value={fmtInt(run?.config?.durationSec)} tip={t('perfMon.hint.duration')} />
                              <MiniStat label={t('perfMon.loadtest.rpsTarget')} value={fmtInt(run?.config?.rpsTarget)} tip={t('perfMon.hint.rpsTarget')} />
                              <MiniStat label={t('perfMon.loadtest.detail.triggeredBy')} value={String(run?.triggeredBy ?? '—')} />
                            </div>
                            {s && (
                              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                                <MiniStat label="avg" value={fmtNum(s?.avgMs, 0)} tip={t('perfMon.hint.avgMs')} />
                                <MiniStat label="P50" value={fmtNum(s?.p50Ms, 0)} tip={t('perfMon.hint.p50')} />
                                <MiniStat label="P95" value={fmtNum(s?.p95Ms, 0)} tip={t('perfMon.hint.p95')} />
                                <MiniStat label="P99" value={fmtNum(s?.p99Ms, 0)} tip={t('perfMon.hint.p99')} />
                                <MiniStat label="max" value={fmtNum(s?.maxMs, 0)} tip={t('perfMon.hint.p99')} />
                              </div>
                            )}
                            {(s?.checksPassed !== undefined || s?.checksFailed !== undefined) && (
                              <p className="text-[11px] text-muted-foreground" dir="ltr">
                                {t('perfMon.loadtest.detail.checks')}: ✓ {fmtInt(s?.checksPassed)} / ✗ {fmtInt(s?.checksFailed)}
                              </p>
                            )}
                            {run?.error && (
                              <p className="text-[11px] font-semibold text-rose-700 dark:text-rose-400" dir="ltr">
                                {t('perfMon.loadtest.detail.error')}: {String(run.error)}
                              </p>
                            )}
                            {run?.cleanupDetails && (
                              <div className="text-[11px] text-muted-foreground space-y-1">
                                <p className="font-semibold text-foreground">{t('perfMon.loadtest.detail.cleanup')}</p>
                                <p dir="ltr">
                                  {t('perfMon.loadtest.detail.deleted')}: {JSON.stringify(run.cleanupDetails.deleted ?? {})}
                                </p>
                                <p dir="ltr">
                                  {t('perfMon.loadtest.detail.remaining')}: {JSON.stringify(run.cleanupDetails.remaining ?? {})}
                                </p>
                                {(run.cleanupDetails.notes ?? []).map((n, i) => (
                                  <p key={i} dir="ltr">
                                    • {n}
                                  </p>
                                ))}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </ScrollArea>
            </>
          )}
        </CardContent>
      </Card>

      {/* ── Danger zone ── */}
      <Card className="border border-rose-200 dark:border-rose-900/50 shadow-sm bg-rose-50/40 dark:bg-rose-900/10 overflow-hidden">
        <CardHeader className="pb-2">
          <CardTitle className="text-sm font-bold text-rose-700 dark:text-rose-400 flex items-center gap-1.5">
            <AlertTriangle className="h-4 w-4" aria-hidden="true" />
            {t('perfMon.loadtest.danger.title')}
          </CardTitle>
          <p className="text-[11px] text-muted-foreground leading-relaxed">
            {t('perfMon.loadtest.danger.desc')}
          </p>
        </CardHeader>
        <CardContent className="pt-0">
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-xs border-rose-300 text-rose-700 hover:bg-rose-100 dark:border-rose-800 dark:text-rose-400 dark:hover:bg-rose-900/30"
            onClick={() => setCleanupOpen(true)}
          >
            <Trash2 className="h-3.5 w-3.5 me-1.5" aria-hidden="true" />
            {t('perfMon.loadtest.danger.button')}
          </Button>
        </CardContent>
      </Card>

      <AlertDialog open={cleanupOpen} onOpenChange={setCleanupOpen}>
        <AlertDialogContent dir="rtl">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-sm font-bold">{t('perfMon.loadtest.danger.confirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription className="text-xs leading-relaxed">
              {t('perfMon.loadtest.danger.confirmBody')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel className="text-xs">{t('cancel')}</AlertDialogCancel>
            <AlertDialogAction
              className="text-xs bg-rose-600 text-white hover:bg-rose-700"
              disabled={cleaning}
              onClick={(e) => {
                e.preventDefault();
                void runCleanup();
              }}
            >
              {cleaning && <Loader2 className="h-3.5 w-3.5 me-1.5 animate-spin" aria-hidden="true" />}
              {t('perfMon.loadtest.danger.confirmAction')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

// ─── Traces & logs tab ───────────────────────────────────────────────────────

const LOG_LEVELS: Array<{ id: LogLevel; labelKey: TranslationKeys; activeCls: string }> = [
  { id: 'all', labelKey: 'perfMon.logs.level.all', activeCls: 'bg-teal-600 text-white border-transparent' },
  { id: 'info', labelKey: 'perfMon.logs.level.info', activeCls: 'bg-emerald-600 text-white border-transparent' },
  { id: 'warn', labelKey: 'perfMon.logs.level.warn', activeCls: 'bg-amber-500 text-white border-transparent' },
  { id: 'error', labelKey: 'perfMon.logs.level.error', activeCls: 'bg-rose-600 text-white border-transparent' },
];

function logLineTone(level: string): string {
  switch (level) {
    case 'warn': return 'text-amber-700 dark:text-amber-400';
    case 'error': return 'text-rose-700 dark:text-rose-400';
    default: return 'text-gray-200';
  }
}

function TracesLogsTab({
  t,
  traces,
  logs,
  logsLevel,
  onLogsLevelChange,
}: {
  t: Translate;
  traces: Slice<TracesResponse>;
  logs: Slice<LogsResponse>;
  logsLevel: LogLevel;
  onLogsLevelChange: (level: LogLevel) => void;
}) {
  const traceRows = traces.data?.traces ?? [];
  const logRows = logs.data?.logs ?? [];

  const refreshBoth = () => {
    traces.refresh();
    logs.refresh();
  };

  return (
    <div className="space-y-4">
      {/* ── Traces (slow / failed requests) ── */}
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 overflow-hidden">
        <PanelHeader
          icon={Timer}
          iconClass="from-amber-500 to-orange-500"
          title={t('perfMon.traces.title')}
          subtitle={t('perfMon.traces.desc')}
          tip={t('perfMon.hint.p99')}
          action={
            <Button variant="outline" size="sm" className="h-8 text-xs" onClick={refreshBoth}>
              <RefreshCw className="h-3.5 w-3.5 me-1.5" aria-hidden="true" />
              {t('refresh')}
            </Button>
          }
        />
        <CardContent className="pt-0">
          {traces.state === 'loading' ? (
            <Skeleton className="h-64 w-full rounded-xl" />
          ) : traces.state === 'error' || !traces.data ? (
            <ErrorPanel onRetry={traces.refresh} t={t} />
          ) : traceRows.length === 0 ? (
            <EmptyPanel title={t('perfMon.traces.empty')} />
          ) : (
            <ScrollArea className="max-h-96 custom-scrollbar">
              <div className="divide-y divide-border/60 pe-2">
                {traceRows.map((tr, i) => {
                  const slow = tr?.slow === true;
                  const failed = tr?.failed === true;
                  return (
                    <div
                      key={`${tr?.id ?? 't'}-${i}`}
                      className={`py-2 flex items-center gap-2 rounded-lg px-1 -mx-1 ${
                        failed
                          ? 'bg-rose-50/70 dark:bg-rose-900/10'
                          : slow
                            ? 'bg-amber-50/70 dark:bg-amber-900/10'
                            : ''
                      }`}
                    >
                      <Badge className={`${methodTone(String(tr?.method ?? ''))} border-0 text-[10px] font-mono shrink-0`}>
                        {String(tr?.method ?? '—')}
                      </Badge>
                      <span className="flex-1 min-w-0 font-mono text-[11px] text-foreground truncate" dir="ltr" title={tr?.path}>
                        {tr?.path ?? '—'}
                      </span>
                      {slow && !failed && (
                        <Badge className="bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300 border-0 text-[9px] shrink-0">
                          {t('perfMon.traces.slowBadge')}
                        </Badge>
                      )}
                      {failed && (
                        <Badge className="bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300 border-0 text-[9px] shrink-0">
                          {t('perfMon.traces.failedBadge')}
                        </Badge>
                      )}
                      <span className={`shrink-0 rounded-md px-1.5 py-0.5 text-[10px] font-bold font-mono ${statusTone(safe(tr?.status))}`} dir="ltr">
                        {safe(tr?.status) || '—'}
                      </span>
                      <span className="w-16 text-end text-xs font-semibold text-foreground shrink-0" dir="ltr">
                        {fmtNum(tr?.ms, 0)} ms
                      </span>
                      <span className="w-20 text-end text-[10px] text-muted-foreground shrink-0" dir="ltr">
                        {fmtClock(tr?.at)}
                      </span>
                    </div>
                  );
                })}
              </div>
            </ScrollArea>
          )}
        </CardContent>
      </Card>

      {/* ── Logs ── */}
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 overflow-hidden">
        <PanelHeader
          icon={ScrollText}
          iconClass="from-teal-500 to-cyan-600"
          title={t('perfMon.logs.title')}
          subtitle={t('perfMon.logs.desc')}
          tip={t('perfMon.hint.logs')}
          action={
            <Button variant="outline" size="sm" className="h-8 text-xs" onClick={refreshBoth}>
              <RefreshCw className="h-3.5 w-3.5 me-1.5" aria-hidden="true" />
              {t('refresh')}
            </Button>
          }
        />
        <CardContent className="pt-0 space-y-2.5">
          <div className="flex flex-wrap items-center gap-1.5">
            {LOG_LEVELS.map((lv) => (
              <button
                key={lv.id}
                type="button"
                onClick={() => onLogsLevelChange(lv.id)}
                aria-pressed={logsLevel === lv.id}
                className={`h-7 px-2.5 rounded-lg text-[11px] font-bold transition-colors border ${
                  logsLevel === lv.id
                    ? lv.activeCls
                    : 'bg-white dark:bg-gray-900/80 text-muted-foreground hover:text-foreground border-border'
                }`}
              >
                {t(lv.labelKey)}
              </button>
            ))}
          </div>
          {logs.state === 'loading' ? (
            <Skeleton className="h-64 w-full rounded-xl" />
          ) : logs.state === 'error' || !logs.data ? (
            <ErrorPanel onRetry={logs.refresh} t={t} />
          ) : logRows.length === 0 ? (
            <EmptyPanel title={t('perfMon.logs.empty')} />
          ) : (
            <div
              className="max-h-96 overflow-y-auto custom-scrollbar rounded-xl bg-gray-950 border border-gray-800 p-3"
              dir="ltr"
            >
              {logRows.map((lg, i) => (
                <p
                  key={`${lg?.at ?? 'l'}-${i}`}
                  className={`font-mono text-[11px] leading-relaxed break-all ${logLineTone(String(lg?.level ?? ''))}`}
                >
                  <span className="text-gray-500 me-2">{fmtClock(lg?.at)}</span>
                  {String(lg?.line ?? '')}
                </p>
              ))}
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

// ─── Root component ──────────────────────────────────────────────────────────

const TAB_ITEMS: Array<{ id: PerfTab; labelKey: TranslationKeys; icon: LucideIcon }> = [
  { id: 'overview', labelKey: 'perfMon.tab.overview', icon: Gauge },
  { id: 'events', labelKey: 'perfMon.tab.events', icon: Radio },
  { id: 'connections', labelKey: 'perfMon.tab.connections', icon: Wifi },
  { id: 'loadtest', labelKey: 'perfMon.tab.loadtest', icon: FlaskConical },
  { id: 'traces-logs', labelKey: 'perfMon.tab.tracesLogs', icon: ScrollText },
];

export function AdminPerformanceMonitor() {
  const { t, lang } = useLanguage();
  const [activeTab, setActiveTab] = useState<PerfTab>('overview');
  const [rangeMinutes, setRangeMinutes] = useState(60);
  const [logsLevel, setLogsLevel] = useState<LogLevel>('all');

  const monitor = useMonitoringData(activeTab, rangeMinutes, logsLevel);

  // 1s ticker for the load-test progress panel — only while a run is active.
  const [nowTick, setNowTick] = useState(() => Date.now());
  const hasActiveRun = monitor.activeRunId !== null;
  useEffect(() => {
    if (!hasActiveRun) return;
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasActiveRun]);

  // Overview "last updated" chip (server clock of the last good snapshot).
  const serverAt = monitor.overview.data?.serverAt;
  const updatedLabel = serverAt ? `${t('perfMon.updatedAt')}: ${fmtClock(serverAt)}` : null;

  return (
    <div className="p-4 sm:p-6 max-w-6xl mx-auto space-y-4">
      {/* ── Header ── */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          <div className="h-10 w-10 rounded-xl bg-gradient-to-br from-cyan-500 to-teal-600 flex items-center justify-center shrink-0 shadow-sm shadow-cyan-500/20">
            <Activity className="h-5 w-5 text-white" aria-hidden="true" />
          </div>
          <div className="min-w-0">
            <h1 className="text-base sm:text-lg font-black text-foreground leading-tight">
              {t('perfMon.title')}
            </h1>
            <p className="text-xs text-muted-foreground truncate">{t('perfMon.subtitle')}</p>
          </div>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {updatedLabel && (
            <Badge variant="outline" className="text-[10px] text-muted-foreground font-normal">
              {updatedLabel}
            </Badge>
          )}
          <Badge className="bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300 border-0 text-[10px]">
            <span className="relative flex h-2 w-2 me-1.5">
              <span className="animate-ping absolute inline-flex h-full w-full rounded-full bg-emerald-400 opacity-60" />
              <span className="relative inline-flex rounded-full h-2 w-2 bg-emerald-500" />
            </span>
            {t('perfMon.liveBadge')}
          </Badge>
        </div>
      </div>

      {/* ── Timeseries range switch — visible on the overview tab ── */}
      {activeTab === 'overview' && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[11px] font-semibold text-muted-foreground me-1">
            {t('perfMon.range.label')}:
          </span>
          {RANGE_OPTIONS.map((r) => (
            <button
              key={r.minutes}
              type="button"
              onClick={() => setRangeMinutes(r.minutes)}
              aria-pressed={rangeMinutes === r.minutes}
              className={`h-7 px-2.5 rounded-lg text-[11px] font-bold transition-colors border ${
                rangeMinutes === r.minutes
                  ? 'bg-teal-600 text-white border-transparent shadow-sm'
                  : 'bg-white dark:bg-gray-900/80 text-muted-foreground hover:text-foreground border-border'
              }`}
            >
              {t(r.labelKey)}
            </button>
          ))}
        </div>
      )}

      <Tabs value={activeTab} onValueChange={(v) => setActiveTab(v as PerfTab)}>
        <TabsList className="h-auto w-full flex-wrap justify-start gap-1">
          {TAB_ITEMS.map((tab) => {
            const Icon = tab.icon;
            return (
              <TabsTrigger key={tab.id} value={tab.id} className="gap-1.5 text-xs px-3">
                <Icon className="h-3.5 w-3.5" aria-hidden="true" />
                {t(tab.labelKey)}
              </TabsTrigger>
            );
          })}
        </TabsList>

        <TabsContent value="overview" className="mt-3">
          <OverviewTab t={t} overview={monitor.overview} timeseries={monitor.timeseries} />
        </TabsContent>
        <TabsContent value="events" className="mt-3">
          <EventsTab t={t} events={monitor.events} />
        </TabsContent>
        <TabsContent value="connections" className="mt-3">
          <ConnectionsTab t={t} lang={lang} connections={monitor.connections} />
        </TabsContent>
        <TabsContent value="loadtest" className="mt-3">
          <LoadTestTab
            t={t}
            lang={lang}
            loadtest={monitor.loadtest}
            activeRunId={monitor.activeRunId}
            localStartMs={monitor.localStartMs}
            onRunStarted={monitor.notifyRunStarted}
            nowTick={nowTick}
          />
        </TabsContent>
        <TabsContent value="traces-logs" className="mt-3">
          <TracesLogsTab t={t} traces={monitor.traces} logs={monitor.logs} logsLevel={logsLevel} onLogsLevelChange={setLogsLevel} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

export default AdminPerformanceMonitor;
