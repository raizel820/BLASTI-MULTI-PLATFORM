'use client';

/**
 * AdminLogsManager — Logs Manager (logs-2 / 0.6.19)
 *
 * The dedicated SUPER_ADMIN page under "Database & Storage" that owns
 * everything logs. It MOVED OUT of the Storage Manager (user request: "move
 * the logs from storage manager to new page called logs manager under
 * database and storage section") and upgraded from a raw-file browser into a
 * realtime analysis console:
 *
 *   ┌ Overview ── KPI tiles + severity/platform distributions (auto-refresh)
 *   ├ Errors ──── the realtime fingerprint index: isolate bugs by ANY shared
 *   │             attribute (UID, platform, role, app version, device, date),
 *   │             severity-ranked, with a full detail dialog per bug
 *   ├ Daily ───── the auto-generated per-day per-platform JSON (ALL accounts)
 *   └ Raw logs ── the 0.6.16 vault browser (platform-separated folders)
 *
 * Reports are generated on demand ("all errors" button or per-bug) as
 * copyable/downloadable markdown. The analysis itself happens server-side in
 * realtime on every ingested batch (apps/api/src/lib/logs-analyzer.ts) — this
 * page only renders its index.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  Bug,
  CalendarDays,
  Check,
  Copy,
  CreditCard,
  Download,
  Eraser,
  FileJson,
  FlaskConical,
  Hourglass,
  ListOrdered,
  Loader2,
  LockKeyhole,
  RefreshCw,
  ScrollText,
  Search,
  Siren,
  Server,
  Bot,
  MonitorSmartphone,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api-fetch';
import { useLanguage } from '@/hooks/use-language';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { AdminAccountLogsVault } from '@/components/admin/admin-account-logs-vault';
import { AdminServerLogsSection } from '@/components/admin/admin-server-logs-section';
import { AdminAgentLogsSection } from '@/components/admin/admin-agent-logs-section';
import { AdminTxLogsSection } from '@/components/admin/admin-tx-logs-section';
// 0.6.91 — DEVICE EVENT STREAM (scanning / pairing / connections / kiosk).
import { AdminDeviceLogsSection } from '@/components/admin/admin-device-logs-section';
// 0.6.94 — QUEUE EVENT STREAM (engine / tickets / counters / LAN sync / full-screen).
import { AdminQueueLogsSection } from '@/components/admin/admin-queue-logs-section';
// 0.6.151 — BOOT-STALL STREAM (the stuck-loading ingest, finally readable).
import { AdminBootStallsSection } from '@/components/admin/admin-boot-stalls-section';
// 0.7.25 — durable monitoring stream (maintenance windows, unexpected
// disconnects, k6 lifecycle + cleanup verdicts, backup/restore/push outcomes)
import { AdminMonitoringLogsSection } from '@/components/admin/admin-monitoring-logs-section';
import { AdminLogsExportDialog, type LogsExportScope } from '@/components/admin/admin-logs-export-dialog';
import { LOG_TRIGGERS } from '@/lib/remote-logger';
import { Label } from '@/components/ui/label';
import { useAppStore } from '@/store/use-app-store';
import { APP_VERSION } from '@/lib/version';
import { type TranslationKeys } from '@/i18n';

// ─── Types (mirror apps/api/src/lib/logs-analyzer.ts payloads) ───────────────

type BugStatus = 'open' | 'investigating' | 'resolved' | 'ignored';

interface ErrorRec {
  fp: string;
  tag: string;
  level: 'warn' | 'error';
  message: string;
  count: number;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  severityScore: number;
  firstSeen: string;
  lastSeen: string;
  status?: BugStatus;
  note?: string;
  resolvedAt?: string;
  resolvedVersion?: string;
  regressed?: boolean;
  samples: Array<{ ts: string; message: string; data?: unknown }>;
  affected: {
    uids: string[];
    platforms: string[];
    appVersions: string[];
    devices: string[];
    roles: string[];
    dates: string[];
    /** 0.6.55 — error-trigger reasons (update / profile-image / …). */
    triggers?: string[];
  };
}

interface AnalysisSummary {
  totalErrors: number;
  bySeverity: Record<string, number>;
  byPlatform: Record<string, number>;
  /** 0.6.55 — fingerprints per error-trigger reason. */
  byTrigger?: Record<string, number>;
  byStatus?: Record<string, number>;
  byVersion?: Record<string, number>;
  regressedCount?: number;
  last24h: number;
  updatedAt: string;
}

const BUG_STATUS_META: Record<BugStatus, { label: { ar: string; fr: string; en: string }; cls: string }> = {
  open: { label: { ar: 'مفتوح', fr: 'Ouvert', en: 'Open' }, cls: 'bg-sky-50 text-sky-700 border-sky-200 dark:bg-sky-950/40 dark:text-sky-300 dark:border-sky-900' },
  investigating: { label: { ar: 'قيد التحقيق', fr: 'En cours', en: 'Investigating' }, cls: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900' },
  resolved: { label: { ar: 'تم الحل', fr: 'Résolu', en: 'Resolved' }, cls: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900' },
  ignored: { label: { ar: 'متجاهَل', fr: 'Ignoré', en: 'Ignored' }, cls: 'bg-slate-100 text-slate-600 border-slate-200 dark:bg-slate-900 dark:text-slate-400 dark:border-slate-700' },
};

function bugStatusLabel(st: BugStatus, lang: string): string {
  const m = BUG_STATUS_META[st] ?? BUG_STATUS_META.open;
  return lang === 'ar' ? m.label.ar : lang === 'fr' ? m.label.fr : m.label.en;
}

function formatAiBugBrief(e: ErrorRec): string {
  const samples = e.samples.slice(-5).map((s) => `- [${s.ts}] ${s.message}${s.data ? `\n  \`data:\` ${JSON.stringify(s.data).slice(0, 300)}` : ''}`).join('\n');
  return [
    `### Bug Brief — \`${e.tag}\` (${e.severity}, score ${e.severityScore})`,
    `- **Fingerprint:** \`${e.fp}\``,
    `- **Status:** \`${e.status ?? 'open'}\`${e.regressed ? ' (**REGRESSED**)' : ''}`,
    `- **Count:** ${e.count} · **Affected UIDs:** ${e.affected.uids.length}`,
    `- **Platforms:** ${e.affected.platforms.join(', ') || '—'} · **Roles:** ${e.affected.roles.join(', ') || '—'}`,
    `- **Versions:** ${e.affected.appVersions.join(', ') || '—'}`,
    `- **Triggers:** ${(e.affected.triggers ?? []).join(', ') || '—'}`,
    `- **First / Last Seen:** ${e.firstSeen} → ${e.lastSeen}`,
    e.note ? `- **Dev Note:** ${e.note}` : '',
    '',
    '**Latest Samples:**',
    samples || '- (no samples)',
  ].filter((l) => l !== '').join('\n');
}

interface DailyFileInfo {
  platform: string;
  date: string;
  file: string;
  bytes: number;
}

interface DailyRecord {
  date: string;
  platform: string;
  updatedAt: string;
  totals: { batches: number; entries: number; errors: number; warns: number; accounts: number };
  accounts: Array<{ uid: string; role: string; appVersion: string; device: string; entries: number; errors: number; warns: number; lastSeen: string }>;
  topErrors: Array<{ fp: string; count: number; severity: string; message: string; uids: number }>;
  perf: { pageLoadMsAvg: number | null; pageLoadMsSamples: number; domReadyMsAvg: number | null; heapMbAvg: number | null };
}

interface ReportPayload {
  generatedAt: string;
  scope: string;
  filters: Record<string, string | undefined>;
  summary: AnalysisSummary;
  bugs: ErrorRec[];
}

// 0.7.24 — cleanup preview (GET /api/logs/cleanup/preview) + result
interface CleanupScopeStats { files: number; bytes: number; oldestAt: string | null }
interface CleanupPreviewData {
  olderThanDays: number;
  scopes: {
    vault: { all: CleanupScopeStats; older: CleanupScopeStats };
    streams: Record<string, CleanupScopeStats>;
    streamsOlder?: Record<string, CleanupScopeStats>;
    deployLogs: CleanupScopeStats;
    deployLogsOlder?: CleanupScopeStats;
  };
  auditDb: { total: number; older: number; oldestAt: string | null };
  journalAvailable: boolean;
}
interface CleanupResultData {
  mode: 'older' | 'all';
  olderThanDays: number | null;
  vaultFiles: number;
  vaultBytes: number;
  streamFiles: number;
  streamBytes: number;
  deployLogFiles: number;
  deployLogBytes: number;
  auditRowsDeleted: number;
  journal: { ok: boolean; detail: string } | null;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

function humanSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let v = bytes;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 || i === 0 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

async function copyText(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch { /* fall through to the legacy path */ }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    ta.setSelectionRange(0, text.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function downloadText(name: string, content: string, mime = 'text/plain;charset=utf-8'): void {
  try {
    const blob = new Blob([content], { type: mime });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch { /* non-fatal */ }
}

const SEVERITY_STYLES: Record<string, string> = {
  CRITICAL: 'bg-red-100 text-red-800 border-red-200 dark:bg-red-950/50 dark:text-red-300 dark:border-red-900',
  HIGH: 'bg-orange-100 text-orange-800 border-orange-200 dark:bg-orange-950/50 dark:text-orange-300 dark:border-orange-900',
  MEDIUM: 'bg-amber-100 text-amber-800 border-amber-200 dark:bg-amber-950/50 dark:text-amber-300 dark:border-amber-900',
  LOW: 'bg-slate-100 text-slate-700 border-slate-200 dark:bg-slate-900/60 dark:text-slate-300 dark:border-slate-700',
};

const PLATFORMS = ['web', 'mobile', 'desktop'] as const;
const ROLES = ['SUPER_ADMIN', 'AGENCY_OWNER', 'STAFF', 'CUSTOMER', 'DEVICE', 'ANONYMOUS'] as const;
const SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const;
/** 0.6.55 — the error-trigger taxonomy (mirrors the analyzer's slugs).
 *  The Select merges these with whatever the live summary reports so custom
 *  slugs from future call sites are filterable too. */
const ERROR_TRIGGERS = LOG_TRIGGERS;

/** 0.6.93 — dual "local / UTC" timestamp rendering for human-facing exports.
 *  The vault stores raw UTC ISO-8601 (Z); readers compared those numbers with
 *  their wall clock and concluded payments were "logged hours early". The
 *  client-side report now shows both values side by side. */
function ymdHmsIn(d: Date, zone?: string): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '';
  return `${get('year')}-${get('month')}-${get('day')} ${get('hour')}:${get('minute')}:${get('second')}`;
}

function dualTsClient(iso: string | Date | null | undefined): string {
  if (iso === null || iso === undefined || iso === '') return '';
  const d = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  const raw = d.toISOString();
  let zone = 'UTC';
  let loc = raw.slice(0, 19).replace('T', ' ');
  try {
    zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    loc = ymdHmsIn(d, zone);
  } catch { /* keep UTC fallback */ }
  const utcShort = raw.slice(0, 10) === loc.slice(0, 10) ? raw.slice(11, 19) : raw;
  return `${loc} (${zone}) / ${utcShort} UTC`;
}

/** Client-side markdown render of a report payload (copy/download). */
function reportToMarkdown(r: ReportPayload, lang: { t: (k: never) => string }): string {
  const L = [
    `# BLASTI Logs Analysis Report`,
    '',
    `- Generated: ${dualTsClient(r.generatedAt)}`,
    `- Scope: ${r.scope}`,
    `- Total tracked bugs: ${r.summary.totalErrors} (last 24h: ${r.summary.last24h})`,
    `- By severity: ${Object.entries(r.summary.bySeverity).map(([k, v]) => `${k}=${v}`).join(', ')}`,
    `- By platform: ${Object.entries(r.summary.byPlatform).map(([k, v]) => `${k}=${v}`).join(', ')}`,
    `- By trigger: ${Object.entries(r.summary.byTrigger ?? {}).map(([k, v]) => `${k}=${v}`).join(', ') || 'n/a'}`,
    `- Filters: ${JSON.stringify(r.filters)}`,
    '',
    `---`,
    '',
  ];
  if (r.bugs.length === 0) {
    L.push('No bugs matched the requested scope. / لا أخطاء مطابقة.');
  }
  for (const b of r.bugs) {
    L.push(
      `## [${b.severity}] ${b.tag} — ${b.count} hit(s)`,
      '',
      `- Fingerprint: \`${b.fp}\``,
      `- Level: ${b.level} · Severity score: ${b.severityScore}`,
      `- First seen: ${dualTsClient(b.firstSeen)} · Last seen: ${dualTsClient(b.lastSeen)}`,
      `- UIDs (${b.affected.uids.length}): ${b.affected.uids.slice(0, 10).join(', ')}${b.affected.uids.length > 10 ? ' …' : ''}`,
      `- Platforms: ${b.affected.platforms.join(', ')} · Roles: ${b.affected.roles.join(', ')}`,
      `- Triggers: ${(b.affected.triggers ?? []).join(', ') || 'n/a'}`,
      `- App versions: ${b.affected.appVersions.join(', ') || 'unknown'}`,
      `- Devices: ${b.affected.devices.slice(0, 5).join(' | ')}${b.affected.devices.length > 5 ? ' …' : ''}`,
      `- Dates: ${b.affected.dates.join(', ')}`,
      '',
      `Latest sample:`,
      '```',
      b.message,
      '```',
      '',
    );
    for (const s of b.samples.slice(0, 3)) {
      L.push(`- sample @ ${dualTsClient(s.ts)}: ${s.message.slice(0, 300)}`);
    }
    L.push('');
  }
  void lang;
  return L.join('\n');
}

// ─── Component ───────────────────────────────────────────────────────────────

interface Filters {
  q: string;
  uid: string;
  platform: string;
  role: string;
  appVersion: string;
  device: string;
  severity: string;
  trigger: string;
  status: string;
  sortBy: string;
  minCount: string;
  from: string;
  to: string;
}

const EMPTY_FILTERS: Filters = { q: '', uid: '', platform: '', role: '', appVersion: '', device: '', severity: '', trigger: '', status: '', sortBy: 'severity', minCount: '', from: '', to: '' };

export function AdminLogsManager() {
  const { t, lang } = useLanguage();
  const isViewActive = useAppStore((s) => s.currentView === 'admin-logs-manager');
  // parametrized t() — several 0.7.24 cleanup strings embed {days}/{files}/…
  const tr = (k: TranslationKeys, params?: Record<string, string | number>) => {
    let s: string = t(k) as string;
    if (params) {
      for (const [key, val] of Object.entries(params)) {
        s = s.replaceAll(`{${key}}`, String(val));
      }
    }
    return s;
  };

  const [tab, setTab] = useState('overview');
  const [summary, setSummary] = useState<AnalysisSummary | null>(null);
  const [errors, setErrors] = useState<ErrorRec[] | null>(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState<Filters>(EMPTY_FILTERS);
  const [autoRefresh, setAutoRefresh] = useState(true);

  // Error detail dialog
  const [detail, setDetail] = useState<ErrorRec | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);

  // Daily tab
  const [dailyFiles, setDailyFiles] = useState<DailyFileInfo[] | null>(null);
  const [dailyView, setDailyView] = useState<{ platform: string; date: string; content: string } | null>(null);
  const [dailyLoading, setDailyLoading] = useState(false);

  // Report dialog
  const [report, setReport] = useState<{ title: string; md: string } | null>(null);
  const [reportLoading, setReportLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  // 0.6.66 — unified export dialog (per-tab scopes + the Overview advanced one)
  const [exportScope, setExportScope] = useState<LogsExportScope | null>(null);
  const [exportDefaults, setExportDefaults] = useState<Partial<Record<string, string | string[]>>>({});

  // ── 0.7.24 — LOGS CLEANUP (retention + launch-day full wipe) ──
  const [cleanupOpen, setCleanupOpen] = useState(false);
  const [cleanupMode, setCleanupMode] = useState<'retention' | 'all'>('retention');
  const [cleanupDays, setCleanupDays] = useState(30);
  const [cleanupDaysInput, setCleanupDaysInput] = useState('30');
  const [cleanupPreview, setCleanupPreview] = useState<CleanupPreviewData | null>(null);
  const [cleanupPreviewLoading, setCleanupPreviewLoading] = useState(false);
  const [cleanupPassword, setCleanupPassword] = useState('');
  const [cleanupConfirmText, setCleanupConfirmText] = useState('');
  const [cleanupBusy, setCleanupBusy] = useState(false);
  const [cleanupResult, setCleanupResult] = useState<CleanupResultData | null>(null);
  const cleanupPreviewSeqRef = useRef(0);
  const cleanupDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const openExport = (scope: LogsExportScope, defaults: Partial<Record<string, string | string[]>> = {}) => {
    setExportDefaults(defaults);
    setExportScope(scope);
  };

  // ── 0.7.24 — cleanup handlers ────────────────────────────────────────────

  const fetchCleanupPreview = useCallback(async (days: number) => {
    const seq = ++cleanupPreviewSeqRef.current;
    setCleanupPreviewLoading(true);
    try {
      const res = await apiFetch(`/api/logs/cleanup/preview?olderThanDays=${encodeURIComponent(String(days))}`);
      const body = await res.json().catch(() => null);
      if (seq !== cleanupPreviewSeqRef.current) return;
      if (res.ok && body?.data) setCleanupPreview(body.data as CleanupPreviewData);
      else setCleanupPreview(null);
    } catch {
      if (seq === cleanupPreviewSeqRef.current) setCleanupPreview(null);
    } finally {
      if (seq === cleanupPreviewSeqRef.current) setCleanupPreviewLoading(false);
    }
  }, []);

  const scheduleCleanupPreview = useCallback((days: number) => {
    if (cleanupDebounceRef.current) clearTimeout(cleanupDebounceRef.current);
    cleanupDebounceRef.current = setTimeout(() => { void fetchCleanupPreview(days); }, 250);
  }, [fetchCleanupPreview]);

  useEffect(() => () => {
    if (cleanupDebounceRef.current) clearTimeout(cleanupDebounceRef.current);
  }, []);

  const openCleanupDialog = (mode: 'retention' | 'all') => {
    setCleanupMode(mode);
    setCleanupDaysInput(String(cleanupDays));
    setCleanupPassword('');
    setCleanupConfirmText('');
    setCleanupResult(null);
    setCleanupOpen(true);
    void fetchCleanupPreview(cleanupDays);
  };

  const runCleanup = async () => {
    if (cleanupMode === 'all' && cleanupConfirmText !== 'WIPE-LOGS') return;
    if (!cleanupPassword) {
      toast.error(tr('logsCleanupPasswordLabel'));
      return;
    }
    setCleanupBusy(true);
    try {
      const res = await apiFetch('/api/logs/cleanup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: cleanupMode === 'all' ? 'all' : 'older',
          olderThanDays: cleanupMode === 'older' ? cleanupDays : undefined,
          password: cleanupPassword,
          confirm: cleanupMode === 'all' ? 'WIPE-LOGS' : undefined,
        }),
      });
      const body = await res.json().catch(() => null);
      if (!res.ok || body?.success === false) {
        const msg = String(body?.error || '');
        toast.error(/password/i.test(msg) ? tr('logsCleanupInvalidPassword') : `${tr('logsCleanupFailed')}${msg ? ` — ${msg}` : ''}`);
        return;
      }
      const data = body?.data as CleanupResultData | undefined;
      const files = data ? data.vaultFiles + data.streamFiles + data.deployLogFiles : 0;
      const bytes = data ? data.vaultBytes + data.streamBytes + data.deployLogBytes : 0;
      toast.success(
        tr('logsCleanupDoneDetail', {
          files,
          bytes: humanSize(bytes),
          rows: data?.auditRowsDeleted ?? 0,
          journal: data?.journal?.ok ? tr('logsCleanupJournalOk') : '',
        }),
        { description: tr('logsCleanupDone') },
      );
      setCleanupResult(data ?? null);
      setCleanupPassword('');
      setCleanupConfirmText('');
      // every visible count just changed — refresh the console
      void fetchSummary();
      void fetchErrors();
      if (tab === 'daily') void fetchDaily();
    } catch {
      toast.error(tr('logsCleanupFailed'));
    } finally {
      setCleanupBusy(false);
    }
  };


  const filtersRef = useRef(filters);
  useEffect(() => {
    filtersRef.current = filters;
  }, [filters]);

  const queryString = useCallback((f: Filters, extra?: Record<string, string>) => {
    const p = new URLSearchParams();
    if (f.uid) p.set('uid', f.uid);
    if (f.platform) p.set('platform', f.platform);
    if (f.role) p.set('role', f.role);
    if (f.appVersion) p.set('appVersion', f.appVersion);
    if (f.device) p.set('device', f.device);
    if (f.severity) p.set('severity', f.severity);
    if (f.trigger) p.set('trigger', f.trigger);
    if (f.status === 'regressed') p.set('regressed', '1');
    else if (f.status) p.set('status', f.status);
    if (f.sortBy && f.sortBy !== 'severity') p.set('sortBy', f.sortBy);
    if (f.minCount) p.set('minCount', f.minCount);
    if (f.from) p.set('from', f.from);
    if (f.to) p.set('to', f.to);
    if (f.q) p.set('q', f.q);
    for (const [k, v] of Object.entries(extra ?? {})) if (v) p.set(k, v);
    return p.toString();
  }, []);

  const fetchSummary = useCallback(async () => {
    try {
      const res = await apiFetch('/api/logs/analysis/summary');
      const body = await res.json().catch(() => null);
      if (res.ok && body?.summary) setSummary(body.summary as AnalysisSummary);
    } catch { /* keep last summary */ }
  }, []);

  const fetchErrors = useCallback(async () => {
    setLoading(true);
    try {
      const qs = queryString(filtersRef.current);
      const res = await apiFetch(`/api/logs/analysis${qs ? `?${qs}` : ''}`);
      const body = await res.json().catch(() => null);
      if (res.ok && body) {
        setErrors(Array.isArray(body.errors) ? (body.errors as ErrorRec[]) : []);
        setTotal(typeof body.total === 'number' ? body.total : 0);
        if (body.summary) setSummary(body.summary as AnalysisSummary);
      } else {
        setErrors([]);
      }
    } catch {
      setErrors([]);
    } finally {
      setLoading(false);
    }
  }, [queryString]);

  const fetchDaily = useCallback(async () => {
    setDailyLoading(true);
    try {
      const res = await apiFetch('/api/logs/analysis/daily');
      const body = await res.json().catch(() => null);
      setDailyFiles(res.ok && body && Array.isArray(body.files) ? (body.files as DailyFileInfo[]) : []);
    } catch {
      setDailyFiles([]);
    } finally {
      setDailyLoading(false);
    }
  }, []);

  // Initial load
  useEffect(() => {
    fetchSummary();
  }, [fetchSummary]);

  // Filter-driven fetch (debounced so typing never spams the API, yet clicking
  // Clear / Select / Trigger bar in Overview ALWAYS updates the Errors table!)
  const errorDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const didMountErrorsRef = useRef(false);
  useEffect(() => {
    if (!didMountErrorsRef.current) {
      didMountErrorsRef.current = true;
      void fetchErrors();
      return;
    }
    if (errorDebounceRef.current) clearTimeout(errorDebounceRef.current);
    errorDebounceRef.current = setTimeout(() => {
      void fetchErrors();
    }, 220);
    return () => {
      if (errorDebounceRef.current) clearTimeout(errorDebounceRef.current);
    };
  }, [filters, fetchErrors]);

  // Tab-driven fetch (daily loads lazily)
  useEffect(() => {
    if (tab === 'daily' && dailyFiles === null) fetchDaily();
  }, [tab, dailyFiles, fetchDaily]);

  // Realtime feel: light auto-refresh while the manager is open & active (60s).
  useEffect(() => {
    if (!autoRefresh || !isViewActive) return;
    const id = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      fetchSummary();
      if (tab === 'errors') fetchErrors();
      if (tab === 'daily') fetchDaily();
    }, 60_000);
    return () => clearInterval(id);
  }, [autoRefresh, isViewActive, tab, fetchSummary, fetchErrors, fetchDaily]);

  const openDetail = async (fp: string) => {
    setDetailLoading(true);
    setDetail(null);
    try {
      const res = await apiFetch(`/api/logs/analysis/errors/${encodeURIComponent(fp)}`);
      const body = await res.json().catch(() => null);
      if (res.ok && body?.error) setDetail(body.error as ErrorRec);
      else toast.error(body?.error || `HTTP ${res.status}`);
    } catch {
      toast.error(t('logsManagerNoErrors'));
    } finally {
      setDetailLoading(false);
    }
  };

  const openDaily = async (platform: string, date: string) => {
    setDailyLoading(true);
    setDailyView(null);
    try {
      const res = await apiFetch(`/api/logs/analysis/daily/${encodeURIComponent(platform)}/${encodeURIComponent(date)}`);
      const body = await res.json().catch(() => null);
      if (res.ok && body?.daily) {
        setDailyView({ platform, date, content: JSON.stringify(body.daily, null, 2) });
      } else {
        toast.error(body?.error || `HTTP ${res.status}`);
      }
    } catch {
      toast.error(t('logsManagerDailyEmpty'));
    } finally {
      setDailyLoading(false);
    }
  };

  const generateReport = async (fp?: string) => {
    setReportLoading(true);
    setReport(null);
    try {
      const qs = queryString(filtersRef.current, fp ? { fp } : { limit: '500' });
      const res = await apiFetch(`/api/logs/analysis/report${qs ? `?${qs}` : ''}`);
      const body = await res.json().catch(() => null);
      if (res.ok && body?.report) {
        const md = reportToMarkdown(body.report as ReportPayload, { t: t as never });
        setReport({ title: fp ? `${t('logsManagerReportTitle')} · ${fp}` : t('logsManagerReportAll'), md });
      } else {
        toast.error(body?.error || `HTTP ${res.status}`);
      }
    } catch {
      toast.error(t('logsManagerReportTitle'));
    } finally {
      setReportLoading(false);
    }
  };

  const [triageNote, setTriageNote] = useState('');
  const [triageSavingFp, setTriageSavingFp] = useState<string | null>(null);

  const saveErrorTriage = async (
    fp: string,
    status?: BugStatus,
    opts?: { fromDetail?: boolean },
  ) => {
    const fromDetail = opts?.fromDetail ?? false;
    setTriageSavingFp(fp);
    try {
      const payload: { status?: BugStatus; note?: string; resolvedVersion?: string } = {};
      if (status) payload.status = status;
      if (status === 'resolved') payload.resolvedVersion = APP_VERSION;
      // Only send `triageNote` when editing inside the Detail modal for this exact fingerprint!
      if (fromDetail && detail?.fp === fp) {
        payload.note = triageNote;
      }
      const res = await apiFetch(`/api/logs/analysis/errors/${encodeURIComponent(fp)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const body = await res.json().catch(() => null);
      if (res.ok && body?.error) {
        const updated = body.error as ErrorRec;
        // Only update/keep Detail modal open if it is ALREADY showing this fingerprint!
        setDetail((prev) => (prev && prev.fp === fp ? updated : prev));
        setErrors((prev) => (prev ? prev.map((x) => (x.fp === fp ? updated : x)) : prev));
        if (body.summary) setSummary(body.summary as AnalysisSummary);
        toast.success(
          status
            ? (lang === 'ar' ? `تم التحديث إلى ${bugStatusLabel(status, lang)}` : lang === 'fr' ? `Statut → ${bugStatusLabel(status, lang)}` : `Status → ${bugStatusLabel(status, lang)}`)
            : (lang === 'ar' ? 'تم حفظ الملاحظة' : lang === 'fr' ? 'Note enregistrée' : 'Note saved'),
        );
      } else {
        toast.error(t('error'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setTriageSavingFp((prev) => (prev === fp ? null : prev));
    }
  };

  useEffect(() => {
    setTriageNote(detail?.note ?? '');
  }, [detail?.fp, detail?.note]);

  const doCopy = async (text: string) => {
    const ok = await copyText(text);
    setCopied(ok);
    setTimeout(() => setCopied(false), 2000);
  };

  const severityChip = (s: string) => (
    <Badge variant="outline" className={`text-[10px] font-semibold ${SEVERITY_STYLES[s] ?? ''}`}>{s}</Badge>
  );

  const activeFilterCount = useMemo(
    () => Object.values(filters).filter((v) => v.trim() !== '').length,
    [filters],
  );

  return (
    <div className="space-y-4">
      {/* Header */}
      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="h-9 w-9 rounded-lg bg-gradient-to-br from-violet-100 to-fuchsia-100 dark:from-violet-900/40 dark:to-fuchsia-900/30 flex items-center justify-center shrink-0">
              <Activity className="h-5 w-5 text-violet-600 dark:text-violet-400" />
            </div>
            <div className="flex-1 min-w-0">
              <CardTitle className="text-base">{t('logsManagerTitle')}</CardTitle>
              <CardDescription className="truncate">{t('logsManagerDesc')}</CardDescription>
            </div>
            <Button
              variant={autoRefresh ? 'default' : 'outline'}
              size="sm"
              onClick={() => setAutoRefresh((v) => !v)}
              className="shrink-0 gap-1.5"
              title={t('logsManagerAutoRefresh')}
              aria-pressed={autoRefresh}
            >
              <span className={`h-2 w-2 rounded-full ${autoRefresh ? 'bg-emerald-300 animate-pulse' : 'bg-muted-foreground/50'}`} />
              {t('logsManagerAutoRefresh')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => { fetchSummary(); fetchErrors(); }} disabled={loading} className="shrink-0">
              {loading ? <Loader2 className="h-4 w-4 animate-spin me-1" /> : <RefreshCw className="h-4 w-4 me-1" />}
              {t('storageRefresh')}
            </Button>
            <Button variant="outline" size="sm" onClick={() => void generateReport()} disabled={reportLoading} className="shrink-0">
              {reportLoading ? <Loader2 className="h-4 w-4 animate-spin me-1" /> : <FlaskConical className="h-4 w-4 me-1" />}
              {t('logsManagerReportAll')}
            </Button>
          </div>
          {summary && (
            <CardDescription className="text-[11px]" dir="ltr">
              analyzer updated {new Date(summary.updatedAt).toLocaleString()}
            </CardDescription>
          )}
        </CardHeader>
      </Card>

      <Tabs value={tab} onValueChange={setTab} className="space-y-4">
        {/* Scrollable horizontal strip — fixes the 11-tabs-inside-grid-cols-10
            wrapping bug and keeps labels legible on mobile & desktop alike. */}
        <div className="overflow-x-auto pb-1 -mx-1 px-1 custom-scrollbar">
          <TabsList className="inline-flex h-auto min-w-max gap-1 p-1">
            <TabsTrigger value="overview" className="gap-1.5 px-3 py-1.5 text-xs whitespace-nowrap"><Siren className="h-3.5 w-3.5 shrink-0" />{t('logsManagerTabOverview')}</TabsTrigger>
            <TabsTrigger value="errors" className="gap-1.5 px-3 py-1.5 text-xs whitespace-nowrap">
              <Bug className="h-3.5 w-3.5 shrink-0" />{t('logsManagerTabErrors')}
              {(summary?.totalErrors ?? 0) > 0 && <Badge variant="secondary" className="h-4 px-1 text-[10px] ms-0.5" dir="ltr">{summary!.totalErrors}</Badge>}
            </TabsTrigger>
            <TabsTrigger value="daily" className="gap-1.5 px-3 py-1.5 text-xs whitespace-nowrap"><CalendarDays className="h-3.5 w-3.5 shrink-0" />{t('logsManagerTabDaily')}</TabsTrigger>
            <TabsTrigger value="server" className="gap-1.5 px-3 py-1.5 text-xs whitespace-nowrap"><Server className="h-3.5 w-3.5 shrink-0" />{t('logsManagerTabServer')}</TabsTrigger>
            <TabsTrigger value="agent" className="gap-1.5 px-3 py-1.5 text-xs whitespace-nowrap"><Bot className="h-3.5 w-3.5 shrink-0" />{t('logsManagerTabAgent')}</TabsTrigger>
            <TabsTrigger value="transactions" className="gap-1.5 px-3 py-1.5 text-xs whitespace-nowrap"><CreditCard className="h-3.5 w-3.5 shrink-0" />{t('logsManagerTabTransactions')}</TabsTrigger>
            <TabsTrigger value="devices" className="gap-1.5 px-3 py-1.5 text-xs whitespace-nowrap"><MonitorSmartphone className="h-3.5 w-3.5 shrink-0" />{t('logsManagerTabDevices')}</TabsTrigger>
            <TabsTrigger value="queue" className="gap-1.5 px-3 py-1.5 text-xs whitespace-nowrap"><ListOrdered className="h-3.5 w-3.5 shrink-0" />{t('logsManagerTabQueue')}</TabsTrigger>
            <TabsTrigger value="boot-stalls" className="gap-1.5 px-3 py-1.5 text-xs whitespace-nowrap"><Hourglass className="h-3.5 w-3.5 shrink-0" />{t('logsManagerTabBootStalls')}</TabsTrigger>
            <TabsTrigger value="monitoring" className="gap-1.5 px-3 py-1.5 text-xs whitespace-nowrap"><Activity className="h-3.5 w-3.5 shrink-0" />{t('logsManagerTabMonitoring')}</TabsTrigger>
            <TabsTrigger value="raw" className="gap-1.5 px-3 py-1.5 text-xs whitespace-nowrap"><ScrollText className="h-3.5 w-3.5 shrink-0" />{t('logsManagerTabRaw')}</TabsTrigger>
          </TabsList>
        </div>

        {/* ── Overview ─────────────────────────────────────────────────── */}
        <TabsContent value="overview" className="space-y-4">
          {/* 0.6.66 — the ADVANCED EXPORT button (bordered, prominent): log
              types multi-select + analyze type + every filter in one dialog. */}
          <div className="flex flex-wrap justify-end gap-2">
            {/* 0.7.24 — LOGS CLEANUP: retention sweep + launch-day full wipe */}
            <Button
              variant="outline"
              className="border-2 border-amber-400 dark:border-amber-600 hover:bg-amber-50 dark:hover:bg-amber-950/40 text-amber-700 dark:text-amber-300"
              onClick={() => openCleanupDialog('retention')}
            >
              <Eraser className="h-4 w-4 me-1.5" />
              {t('logsCleanupRetentionBtn')}
            </Button>
            <Button
              variant="outline"
              className="border-2 border-red-400 dark:border-red-600 hover:bg-red-50 dark:hover:bg-red-950/40 text-red-700 dark:text-red-300"
              onClick={() => openCleanupDialog('all')}
            >
              <AlertTriangle className="h-4 w-4 me-1.5" />
              {t('logsCleanupWipeAllBtn')}
            </Button>
            <Button
              variant="outline"
              className="border-2 border-violet-400 dark:border-violet-600 hover:bg-violet-50 dark:hover:bg-violet-950/40 text-violet-700 dark:text-violet-300"
              onClick={() => openExport('advanced')}
            >
              <Download className="h-4 w-4 me-1.5" />
              {t('logsExportAdvancedBtn')}
            </Button>
          </div>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <button
              type="button"
              onClick={() => { setFilters(EMPTY_FILTERS); setTab('errors'); }}
              className="text-start rounded-xl border bg-card p-4 hover:border-violet-400/60 transition-colors cursor-pointer"
            >
              <p className="text-[11px] text-muted-foreground">{t('logsManagerKpiBugs')}</p>
              <p className="text-2xl font-bold tabular-nums" dir="ltr">{summary ? summary.totalErrors : '—'}</p>
            </button>
            <Card>
              <CardContent className="pt-4 pb-3 px-4">
                <p className="text-[11px] text-muted-foreground">{t('logsManagerKpiLast24h')}</p>
                <p className="text-2xl font-bold tabular-nums" dir="ltr">{summary ? summary.last24h : '—'}</p>
              </CardContent>
            </Card>
            <button
              type="button"
              onClick={() => { setFilters((f) => ({ ...f, severity: 'CRITICAL' })); setTab('errors'); }}
              className="text-start rounded-xl border bg-card p-4 hover:border-red-400/70 transition-colors cursor-pointer"
            >
              <p className="text-[11px] text-muted-foreground">{t('logsManagerKpiCritical')}</p>
              <p className="text-2xl font-bold tabular-nums text-red-600 dark:text-red-400" dir="ltr">{summary ? (summary.bySeverity.CRITICAL ?? 0) : '—'}</p>
            </button>
            <button
              type="button"
              onClick={() => { setFilters((f) => ({ ...f, severity: 'HIGH' })); setTab('errors'); }}
              className="text-start rounded-xl border bg-card p-4 hover:border-orange-400/70 transition-colors cursor-pointer"
            >
              <p className="text-[11px] text-muted-foreground">{t('logsManagerKpiHigh')}</p>
              <p className="text-2xl font-bold tabular-nums text-orange-600 dark:text-orange-400" dir="ltr">{summary ? (summary.bySeverity.HIGH ?? 0) : '—'}</p>
            </button>
          </div>

          <div className="grid md:grid-cols-2 xl:grid-cols-3 gap-3">
            <Card>
              <CardHeader className="pb-2"><CardTitle className="text-sm">{t('logsManagerBySeverity')}</CardTitle></CardHeader>
              <CardContent className="space-y-2">
                {SEVERITIES.map((s) => {
                  const v = summary?.bySeverity?.[s] ?? 0;
                  const max = Math.max(1, ...SEVERITIES.map((x) => summary?.bySeverity?.[x] ?? 0));
                  return (
                    <div key={s} className="flex items-center gap-2">
                      <span className="w-20 shrink-0">{severityChip(s)}</span>
                      <div className="flex-1 h-2 rounded-full bg-muted overflow-hidden">
                        <div
                          className={`h-full rounded-full ${s === 'CRITICAL' ? 'bg-red-500' : s === 'HIGH' ? 'bg-orange-500' : s === 'MEDIUM' ? 'bg-amber-500' : 'bg-slate-400'}`}
                          style={{ width: `${(v / max) * 100}%` }}
                        />
                      </div>
                      <span className="text-xs font-medium w-8 text-end" dir="ltr">{v}</span>
                    </div>
                  );
                })}
              </CardContent>
            </Card>
            <Card>
              <CardHeader className="pb-2"><CardTitle className="text-sm">{t('logsManagerByPlatform')}</CardTitle></CardHeader>
              <CardContent className="space-y-2">
                {PLATFORMS.map((p) => {
                  const v = summary?.byPlatform?.[p] ?? 0;
                  const max = Math.max(1, ...PLATFORMS.map((x) => summary?.byPlatform?.[x] ?? 0));
                  return (
                    <div key={p} className="flex items-center gap-2">
                      <Badge variant="outline" className="w-20 justify-center shrink-0 uppercase text-[10px]" dir="ltr">{p}</Badge>
                      <div className="flex-1 h-2 rounded-full bg-muted overflow-hidden">
                        <div className="h-full rounded-full bg-violet-500" style={{ width: `${(v / max) * 100}%` }} />
                      </div>
                      <span className="text-xs font-medium w-8 text-end" dir="ltr">{v}</span>
                    </div>
                  );
                })}
              </CardContent>
            </Card>
            {/* 0.6.55 — BY TRIGGER: which error causes dominate (updates,
                profile-image, rate-limit, …) — the first triage lens. */}
            <Card className="md:col-span-2 xl:col-span-1">
              <CardHeader className="pb-2"><CardTitle className="text-sm">{t('logsManagerByTrigger')}</CardTitle></CardHeader>
              <CardContent className="space-y-2">
                {(() => {
                  const entries = Object.entries(summary?.byTrigger ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 8);
                  const max = Math.max(1, ...entries.map(([, v]) => v));
                  if (entries.length === 0) {
                    return <p className="text-xs text-muted-foreground py-2 text-center">{t('logsManagerNoErrors')}</p>;
                  }
                  return entries.map(([trig, v]) => (
                    <button
                      key={trig}
                      type="button"
                      onClick={() => { setFilters((f) => ({ ...f, trigger: trig })); setTab('errors'); }}
                      className="w-full flex items-center gap-2 group"
                      title={t('logsManagerFilterTrigger')}
                    >
                      <Badge variant="outline" className="w-24 justify-center shrink-0 text-[9px] bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950/40 dark:text-violet-300 dark:border-violet-900 group-hover:bg-violet-100 dark:group-hover:bg-violet-900/60" dir="ltr">{trig}</Badge>
                      <div className="flex-1 h-2 rounded-full bg-muted overflow-hidden">
                        <div className="h-full rounded-full bg-violet-500" style={{ width: `${(v / max) * 100}%` }} />
                      </div>
                      <span className="text-xs font-medium w-8 text-end" dir="ltr">{v}</span>
                    </button>
                  ));
                })()}
              </CardContent>
            </Card>
          </div>

          {/* Top bugs quick list (severity-sorted, same as errors tab head) */}
          <Card>
            <CardHeader className="pb-2">
              <CardTitle className="text-sm">{t('logsManagerTopBugs')}</CardTitle>
              <CardDescription className="text-[11px]">{t('logsManagerTopBugsDesc')}</CardDescription>
            </CardHeader>
            <CardContent>
              {loading ? (
                <div className="flex items-center justify-center py-6 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin me-2" />{t('loading')}
                </div>
              ) : (errors?.length ?? 0) === 0 ? (
                <p className="text-sm text-muted-foreground py-6 text-center">{t('logsManagerNoErrors')}</p>
              ) : (
                <div className="space-y-1.5">
                  {errors!.slice(0, 8).map((e) => (
                    <button
                      key={e.fp}
                      type="button"
                      onClick={() => void openDetail(e.fp)}
                      className="w-full text-start flex items-center gap-2 rounded-lg border p-2 hover:bg-muted/50 transition-colors"
                    >
                      {severityChip(e.severity)}
                      <Badge variant="secondary" className="text-[10px] shrink-0" dir="ltr">{e.tag}</Badge>
                      <span className="text-xs truncate flex-1 min-w-0" dir="ltr">{e.message}</span>
                      <span className="text-[10px] text-muted-foreground shrink-0" dir="ltr">×{e.count}</span>
                    </button>
                  ))}
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ── Errors ───────────────────────────────────────────────────── */}
        <TabsContent value="errors" className="space-y-3">
          {/* Filters */}
          <Card>
            <CardContent className="pt-4 space-y-2">
              <div className="flex items-center gap-2 flex-wrap">
                <div className="relative flex-1 min-w-[180px]">
                  <Search className="absolute start-3 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
                  <Input value={filters.q} onChange={(e) => setFilters((f) => ({ ...f, q: e.target.value }))} placeholder={t('logsManagerFilterQuery')} className="ps-9 h-9" />
                </div>
                <Input value={filters.uid} onChange={(e) => setFilters((f) => ({ ...f, uid: e.target.value }))} placeholder={t('logsManagerFilterUid')} className="w-36 h-9" dir="ltr" />
                <Input value={filters.appVersion} onChange={(e) => setFilters((f) => ({ ...f, appVersion: e.target.value }))} placeholder={t('logsManagerFilterVersion')} className="w-28 h-9" dir="ltr" />
                <Input value={filters.device} onChange={(e) => setFilters((f) => ({ ...f, device: e.target.value }))} placeholder={t('logsManagerFilterDevice')} className="w-32 h-9" dir="ltr" />
                <Input value={filters.minCount} onChange={(e) => setFilters((f) => ({ ...f, minCount: e.target.value.replace(/\D/g, '') }))} placeholder={t('logsManagerFilterMinCount')} className="w-20 h-9" dir="ltr" />
              </div>
              <div className="flex items-center gap-2 flex-wrap">
                <Select value={filters.platform || 'all'} onValueChange={(v) => setFilters((f) => ({ ...f, platform: v === 'all' ? '' : v }))}>
                  <SelectTrigger className="w-32 h-9"><SelectValue placeholder={t('logsManagerFilterPlatform')} /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('logsManagerFilterPlatform')}: {t('logsManagerAll')}</SelectItem>
                    {PLATFORMS.map((p) => <SelectItem key={p} value={p} dir="ltr">{p}</SelectItem>)}
                  </SelectContent>
                </Select>
                <Select value={filters.role || 'all'} onValueChange={(v) => setFilters((f) => ({ ...f, role: v === 'all' ? '' : v }))}>
                  <SelectTrigger className="w-44 h-9"><SelectValue placeholder={t('logsManagerFilterRole')} /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('logsManagerFilterRole')}: {t('logsManagerAll')}</SelectItem>
                    {ROLES.map((r) => <SelectItem key={r} value={r} dir="ltr">{r}</SelectItem>)}
                  </SelectContent>
                </Select>
                <Select value={filters.severity || 'all'} onValueChange={(v) => setFilters((f) => ({ ...f, severity: v === 'all' ? '' : v }))}>
                  <SelectTrigger className="w-36 h-9"><SelectValue placeholder={t('logsManagerSeverity')} /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('logsManagerSeverity')}: {t('logsManagerAll')}</SelectItem>
                    {SEVERITIES.map((s) => <SelectItem key={s} value={s}>{s}</SelectItem>)}
                  </SelectContent>
                </Select>
                {/* 0.6.55 — ERROR TRIGGER filter: why the log fired (update /
                    profile-image / reservation-rejection / rate-limit / …). */}
                <Select value={filters.trigger || 'all'} onValueChange={(v) => setFilters((f) => ({ ...f, trigger: v === 'all' ? '' : v }))}>
                  <SelectTrigger className="w-44 h-9"><SelectValue placeholder={t('logsManagerFilterTrigger')} /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('logsManagerFilterTrigger')}: {t('logsManagerAll')}</SelectItem>
                    {(() => {
                      const live = Object.keys(summary?.byTrigger ?? {}).filter((s) => !ERROR_TRIGGERS.includes(s as never));
                      return [...ERROR_TRIGGERS, ...live].map((s) => <SelectItem key={s} value={s} dir="ltr">{s}</SelectItem>);
                    })()}
                  </SelectContent>
                </Select>
                <Select value={filters.status || 'all'} onValueChange={(v) => setFilters((f) => ({ ...f, status: v === 'all' ? '' : v }))}>
                  <SelectTrigger className="w-40 h-9"><SelectValue placeholder={lang === 'ar' ? 'الحالة' : lang === 'fr' ? 'Statut' : 'Status'} /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{lang === 'ar' ? 'الحالة: الكل' : lang === 'fr' ? 'Statut : Tous' : 'Status: All'}</SelectItem>
                    <SelectItem value="open">{bugStatusLabel('open', lang)} ({summary?.byStatus?.open ?? 0})</SelectItem>
                    <SelectItem value="investigating">{bugStatusLabel('investigating', lang)} ({summary?.byStatus?.investigating ?? 0})</SelectItem>
                    <SelectItem value="resolved">{bugStatusLabel('resolved', lang)} ({summary?.byStatus?.resolved ?? 0})</SelectItem>
                    <SelectItem value="ignored">{bugStatusLabel('ignored', lang)} ({summary?.byStatus?.ignored ?? 0})</SelectItem>
                    <SelectItem value="regressed">{lang === 'ar' ? 'عائد للظهور' : lang === 'fr' ? 'Régressé' : 'Regressed'} ({summary?.regressedCount ?? 0})</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={filters.sortBy || 'severity'} onValueChange={(v) => setFilters((f) => ({ ...f, sortBy: v }))}>
                  <SelectTrigger className="w-40 h-9"><SelectValue placeholder={lang === 'ar' ? 'الترتيب' : lang === 'fr' ? 'Tri' : 'Sort'} /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="severity">{lang === 'ar' ? 'الترتيب: الخطورة' : lang === 'fr' ? 'Tri : Sévérité' : 'Sort: Severity'}</SelectItem>
                    <SelectItem value="count">{lang === 'ar' ? 'الترتيب: التكرار' : lang === 'fr' ? 'Tri : Occurrences' : 'Sort: Count'}</SelectItem>
                    <SelectItem value="uids">{lang === 'ar' ? 'الترتيب: المستخدمون' : lang === 'fr' ? 'Tri : Utilisateurs' : 'Sort: Users'}</SelectItem>
                    <SelectItem value="lastSeen">{lang === 'ar' ? 'الترتيب: الأحدث' : lang === 'fr' ? 'Tri : Plus récent' : 'Sort: Newest'}</SelectItem>
                    <SelectItem value="firstSeen">{lang === 'ar' ? 'الترتيب: الأقدم' : lang === 'fr' ? 'Tri : Première vue' : 'Sort: First Seen'}</SelectItem>
                  </SelectContent>
                </Select>
                <Input type="date" value={filters.from} onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))} className="w-36 h-9" dir="ltr" title={t('logsManagerFilterFrom')} />
                <Input type="date" value={filters.to} onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))} className="w-36 h-9" dir="ltr" title={t('logsManagerFilterTo')} />
                <Button size="sm" className="h-9" onClick={() => fetchErrors()}>{t('logsManagerApply')}</Button>
                {/* 0.6.66 — per-tab EXPORT button: opens the download composer
                    pre-filled with the CURRENT tab filters. */}
                <Button
                  size="sm"
                  variant="outline"
                  className="h-9"
                  onClick={() => openExport('errors', {
                    uid: filters.uid, platform: filters.platform, role: filters.role,
                    appVersion: filters.appVersion, device: filters.device, severity: filters.severity,
                    trigger: filters.trigger, minCount: filters.minCount, q: filters.q,
                    from: filters.from, to: filters.to,
                  })}
                >
                  <Download className="h-4 w-4 me-1" />
                  {t('logsExportBtn')}
                </Button>
                {activeFilterCount > 0 && (
                  <Button size="sm" variant="ghost" className="h-9" onClick={() => { setFilters(EMPTY_FILTERS); }}>
                    <X className="h-3.5 w-3.5 me-1" />{t('logsManagerFiltersClear')} ({activeFilterCount})
                  </Button>
                )}
              </div>
            </CardContent>
          </Card>

          {/* Errors table */}
          <Card>
            <CardHeader className="pb-2">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div>
                  <CardTitle className="text-sm">{t('logsManagerErrorsIndex')}</CardTitle>
                  <CardDescription className="text-[11px]">{t('logsManagerErrorsDesc')}</CardDescription>
                </div>
                {(summary?.regressedCount ?? 0) > 0 && (
                  <button
                    type="button"
                    onClick={() => setFilters((f) => ({ ...f, status: f.status === 'regressed' ? '' : 'regressed' }))}
                    className="inline-flex items-center gap-1 rounded-full border border-red-300 bg-red-50 px-2.5 py-0.5 text-[11px] font-semibold text-red-700 hover:bg-red-100 dark:border-red-900 dark:bg-red-950/50 dark:text-red-300"
                  >
                    <AlertTriangle className="h-3 w-3" />
                    {summary?.regressedCount} REGRESSED
                  </button>
                )}
              </div>
              {summary?.byVersion && Object.keys(summary.byVersion).length > 0 && (
                <div className="flex items-center gap-1.5 flex-wrap pt-1.5">
                  <span className="text-[10px] text-muted-foreground">Versions:</span>
                  {Object.entries(summary.byVersion)
                    .sort((a, b) => b[0].localeCompare(a[0]))
                    .slice(0, 8)
                    .map(([ver, cnt]) => {
                      const active = filters.appVersion === ver;
                      return (
                        <button
                          key={ver}
                          type="button"
                          onClick={() => setFilters((f) => ({ ...f, appVersion: active ? '' : ver }))}
                          className={`rounded-full border px-2 py-0.5 text-[10px] font-mono transition-colors ${active ? 'border-emerald-600 bg-emerald-600 text-white' : 'bg-muted/50 hover:bg-muted text-foreground'}`}
                          dir="ltr"
                        >
                          v{ver}: {cnt}
                        </button>
                      );
                    })}
                </div>
              )}
            </CardHeader>
            <CardContent>
              {loading ? (
                <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin me-2" />{t('loading')}
                </div>
              ) : (errors?.length ?? 0) === 0 ? (
                <p className="text-sm text-muted-foreground py-8 text-center">{t('logsManagerNoErrors')}</p>
              ) : (
                <>
                  <p className="text-[11px] text-muted-foreground mb-2" dir="ltr">
                    showing {errors!.length} / {total} bug fingerprint(s)
                  </p>
                  <div className="rounded-xl border overflow-hidden">
                    <div className="max-h-[60vh] overflow-y-auto">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="w-24">{t('logsManagerSeverity')}</TableHead>
                            <TableHead className="w-28">{t('logsManagerColTag')}</TableHead>
                            <TableHead className="w-32">{t('logsManagerFilterTrigger')}</TableHead>
                            <TableHead>{t('logsManagerColMessage')}</TableHead>
                            <TableHead className="w-16 text-center">{t('logsManagerColCount')}</TableHead>
                            <TableHead className="w-16 text-center">{t('logsManagerColUids')}</TableHead>
                            <TableHead className="w-28">{t('logsManagerColPlatforms')}</TableHead>
                            <TableHead className="w-40">{t('logsManagerColLastSeen')}</TableHead>
                            <TableHead className="w-24 text-center">Triage</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {errors!.map((e) => (
                            <TableRow key={e.fp} className="cursor-pointer" onClick={() => void openDetail(e.fp)}>
                              <TableCell>{severityChip(e.severity)}</TableCell>
                              <TableCell><Badge variant="secondary" className="text-[10px]" dir="ltr">{e.tag}</Badge></TableCell>
                              <TableCell>
                                {(e.affected.triggers ?? []).length > 0 ? (
                                  <div className="flex flex-wrap gap-0.5">
                                    {(e.affected.triggers ?? []).slice(0, 2).map((tr) => (
                                      <Badge key={tr} variant="outline" className="text-[9px] px-1 py-0 bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950/40 dark:text-violet-300 dark:border-violet-900" dir="ltr">{tr}</Badge>
                                    ))}
                                  </div>
                                ) : (
                                  <span className="text-[10px] text-muted-foreground">—</span>
                                )}
                              </TableCell>
                              <TableCell>
                                <div className="space-y-1">
                                  <div className="flex items-center gap-1 flex-wrap">
                                    {(() => {
                                      const st = (e.status ?? 'open') as BugStatus;
                                      const meta = BUG_STATUS_META[st] ?? BUG_STATUS_META.open;
                                      return <Badge variant="outline" className={`text-[10px] px-1.5 py-0 ${meta.cls}`}>{bugStatusLabel(st, lang)}</Badge>;
                                    })()}
                                    {e.regressed && (
                                      <Badge variant="outline" className="text-[10px] px-1.5 py-0 bg-red-50 text-red-700 border-red-300 dark:bg-red-950/50 dark:text-red-300">
                                        {lang === 'ar' ? 'عائد' : lang === 'fr' ? 'RÉGRESSÉ' : 'REGRESSED'}
                                      </Badge>
                                    )}
                                  </div>
                                  <span className="text-xs line-clamp-2" dir="ltr">{e.message}</span>
                                </div>
                              </TableCell>
                              <TableCell className="text-center text-xs font-semibold" dir="ltr">{e.count}</TableCell>
                              <TableCell className="text-center text-xs" dir="ltr">{e.affected.uids.length}</TableCell>
                              <TableCell><span className="text-[10px]" dir="ltr">{e.affected.platforms.join(', ')}</span></TableCell>
                              <TableCell><span className="text-[10px] text-muted-foreground" dir="ltr">{new Date(e.lastSeen).toLocaleString()}</span></TableCell>
                              <TableCell onClick={(ev) => ev.stopPropagation()}>
                                <div className="flex items-center justify-center gap-1">
                                  {(e.status ?? 'open') !== 'resolved' && (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      className="h-7 w-7 p-0 text-emerald-600 hover:bg-emerald-50 dark:hover:bg-emerald-950/40"
                                      title={lang === 'ar' ? 'تحديد كمحلول' : lang === 'fr' ? 'Marquer comme résolu' : 'Mark Resolved'}
                                      disabled={triageSavingFp === e.fp}
                                      onClick={() => void saveErrorTriage(e.fp, 'resolved', { fromDetail: false })}
                                    >
                                      <Check className="h-3.5 w-3.5" />
                                    </Button>
                                  )}
                                  {(e.status ?? 'open') !== 'ignored' && (
                                    <Button
                                      size="sm"
                                      variant="ghost"
                                      className="h-7 w-7 p-0 text-muted-foreground hover:bg-muted"
                                      title={lang === 'ar' ? 'تجاهل' : lang === 'fr' ? 'Ignorer' : 'Ignore'}
                                      disabled={triageSavingFp === e.fp}
                                      onClick={() => void saveErrorTriage(e.fp, 'ignored', { fromDetail: false })}
                                    >
                                      <X className="h-3.5 w-3.5" />
                                    </Button>
                                  )}
                                </div>
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </div>
                </>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ── Daily JSON ───────────────────────────────────────────────── */}
        <TabsContent value="daily" className="space-y-3">
          <Card>
            <CardHeader className="pb-2">
              <div className="flex items-start justify-between gap-2 flex-wrap">
                <div className="min-w-0">
                  <CardTitle className="text-sm">{t('logsManagerDailyTitle')}</CardTitle>
                  <CardDescription className="text-[11px]">{t('logsManagerDailyDesc')}</CardDescription>
                </div>
                {/* 0.6.66 — per-tab EXPORT button (time range / platform). */}
                <Button variant="outline" size="sm" className="h-8 shrink-0" onClick={() => openExport('daily')}>
                  <Download className="h-4 w-4 me-1" />
                  {t('logsExportBtn')}
                </Button>
              </div>
            </CardHeader>
            <CardContent>
              {dailyLoading && !dailyFiles ? (
                <div className="flex items-center justify-center py-8 text-sm text-muted-foreground">
                  <Loader2 className="h-4 w-4 animate-spin me-2" />{t('loading')}
                </div>
              ) : (dailyFiles?.length ?? 0) === 0 ? (
                <p className="text-sm text-muted-foreground py-8 text-center">{t('logsManagerDailyEmpty')}</p>
              ) : (
                <div className="rounded-xl border overflow-hidden">
                  <div className="max-h-[60vh] overflow-y-auto divide-y">
                    {dailyFiles!.map((f) => (
                      <div key={f.file} className="flex items-center gap-2 p-3">
                        <FileJson className="h-4 w-4 text-violet-500 shrink-0" />
                        <Badge variant="secondary" className="text-[10px] uppercase shrink-0" dir="ltr">{f.platform}</Badge>
                        <span className="font-mono text-sm" dir="ltr">{f.date}</span>
                        <span className="flex-1" />
                        <span className="text-[10px] text-muted-foreground shrink-0">{humanSize(f.bytes)}</span>
                        <Button variant="outline" size="sm" className="h-7 text-[11px] shrink-0" onClick={() => void openDaily(f.platform, f.date)}>
                          {t('logsManagerView')}
                        </Button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ── Server logs (0.6.59 — VPS journal + deploy files + cross-analysis) ── */}
        <TabsContent value="server" className="space-y-4">
          <AdminServerLogsSection />
        </TabsContent>

        {/* ── Monitoring stream (0.7.25) ───────────────────────────── */}
        <TabsContent value="monitoring" className="space-y-4">
          <AdminMonitoringLogsSection />
        </TabsContent>

        {/* ── Translation agent action trail (0.6.62) ─────────────────── */}
        <TabsContent value="agent" className="space-y-4">
          <AdminAgentLogsSection />
        </TabsContent>

        {/* ── Transaction event stream (0.6.81) ───────────────────── */}
        <TabsContent value="transactions" className="space-y-4">
          <AdminTxLogsSection />
        </TabsContent>

        {/* ── Device event stream (0.6.91) ────────────────────────── */}
        <TabsContent value="devices" className="space-y-4">
          <AdminDeviceLogsSection />
        </TabsContent>
        <TabsContent value="queue" className="space-y-4">
          <AdminQueueLogsSection />
        </TabsContent>

        {/* ── Boot-stall stream (0.6.151) — stuck-loading reports ───── */}
        <TabsContent value="boot-stalls" className="space-y-4">
          <AdminBootStallsSection />
        </TabsContent>

        {/* ── Raw logs (the moved vault) ──────────────────────────── */}
        <TabsContent value="raw">
          <AdminAccountLogsVault />
        </TabsContent>
      </Tabs>

      {/* ── Error detail dialog ─────────────────────────────────────────── */}
      <Dialog open={detailLoading || detail !== null} onOpenChange={(open) => { if (!open) setDetail(null); }}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm">
              {detail ? severityChip(detail.severity) : <Loader2 className="h-4 w-4 animate-spin" />}
              <Badge variant="secondary" className="text-[10px]" dir="ltr">{detail?.tag ?? '…'}</Badge>
              {detail && <span className="text-xs text-muted-foreground" dir="ltr">×{detail.count}</span>}
            </DialogTitle>
            <DialogDescription className="font-mono text-[10px] truncate" dir="ltr">
              {detail ? `fp: ${detail.fp}` : t('loading')}
            </DialogDescription>
          </DialogHeader>
          {detail && (
            <div className="space-y-3">
              <div className="flex items-center gap-2 flex-wrap text-[11px] text-muted-foreground" dir="ltr">
                <span>first: {new Date(detail.firstSeen).toLocaleString()}</span>
                <span>· last: {new Date(detail.lastSeen).toLocaleString()}</span>
                <span>· score: {detail.severityScore}</span>
              </div>
              <div>
                <p className="text-[11px] font-semibold mb-1">{t('logsManagerAffected')}</p>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
                  <div className="rounded-lg border p-2">
                    <span className="font-medium" dir="ltr">UIDs ({detail.affected.uids.length})</span>
                    <p className="font-mono mt-1 break-all" dir="ltr">{detail.affected.uids.join(', ') || '—'}</p>
                  </div>
                  <div className="rounded-lg border p-2">
                    <span className="font-medium" dir="ltr">{t('logsManagerColPlatforms')} / roles / versions</span>
                    <p className="font-mono mt-1" dir="ltr">{detail.affected.platforms.join(', ')} · {detail.affected.roles.join(', ')} · {detail.affected.appVersions.join(', ') || '?'}</p>
                  </div>
                  <div className="rounded-lg border p-2 sm:col-span-2">
                    <span className="font-medium" dir="ltr">{t('logsManagerFilterTrigger')}</span>
                    <p className="font-mono mt-1" dir="ltr">{(detail.affected.triggers ?? []).join(', ') || '—'}</p>
                  </div>
                  <div className="rounded-lg border p-2 sm:col-span-2">
                    <span className="font-medium" dir="ltr">{t('logsManagerColDevices')} ({detail.affected.devices.length})</span>
                    <p className="font-mono mt-1 break-all" dir="ltr">{detail.affected.devices.slice(0, 6).join(' | ') || '—'}</p>
                  </div>
                </div>
              </div>
              <div>
                <p className="text-[11px] font-semibold mb-1">{t('logsManagerSamples')}</p>
                <pre className="text-[11px] leading-4 font-mono whitespace-pre-wrap break-all bg-muted/50 rounded-lg p-3 max-h-56 overflow-y-auto border" dir="ltr">
                  {detail.samples.map((s) => `[${dualTsClient(s.ts)}] ${s.message}${s.data ? `\n  data: ${JSON.stringify(s.data).slice(0, 400)}` : ''}`).join('\n\n')}
                </pre>
              </div>
              <div className="rounded-lg border p-3 space-y-2 bg-muted/20">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="text-xs font-semibold">{lang === 'ar' ? 'تصنيف الخطأ' : lang === 'fr' ? 'Triage du bug' : 'Bug Triage'}</span>
                  <div className="flex items-center gap-1.5 flex-wrap">
                    {(['open', 'investigating', 'resolved', 'ignored'] as BugStatus[]).map((st) => {
                      const active = (detail.status ?? 'open') === st;
                      return (
                        <Button
                          key={st}
                          size="sm"
                          variant={active ? 'default' : 'outline'}
                          className="h-7 px-2 text-xs"
                          disabled={triageSavingFp === detail.fp}
                          onClick={() => void saveErrorTriage(detail.fp, st, { fromDetail: true })}
                        >
                          {bugStatusLabel(st, lang)}
                        </Button>
                      );
                    })}
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <Input
                    value={triageNote}
                    onChange={(e) => setTriageNote(e.target.value)}
                    placeholder={lang === 'ar' ? 'ملاحظة المطور (السبب الجذري، رقم الإصدار...)' : lang === 'fr' ? 'Note développeur (cause racine, version corrigée...)' : 'Developer note (root cause, PR, version fixed…)'}
                    className="h-8 text-xs"
                  />
                  <Button
                    size="sm"
                    variant="outline"
                    className="h-8 text-xs shrink-0"
                    disabled={triageSavingFp === detail.fp}
                    onClick={() => void saveErrorTriage(detail.fp, undefined, { fromDetail: true })}
                  >
                    {triageSavingFp === detail.fp ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : t('save')}
                  </Button>
                </div>
              </div>
              <div className="flex justify-end gap-2 flex-wrap">
                <Button variant="default" size="sm" onClick={() => void doCopy(formatAiBugBrief(detail))}>
                  {copied ? <Check className="h-3.5 w-3.5 me-1" /> : <Copy className="h-3.5 w-3.5 me-1" />}
                  {lang === 'ar' ? 'نسخ ملخص الإصلاح للذكاء الاصطناعي' : lang === 'fr' ? 'Copier le résumé IA' : 'Copy AI Fix Brief'}
                </Button>
                <Button variant="outline" size="sm" onClick={() => void doCopy(detail.fp)}>
                  {copied ? <Check className="h-3.5 w-3.5 me-1" /> : <Copy className="h-3.5 w-3.5 me-1" />}
                  {copied ? t('logsManagerCopied') : t('logsManagerCopyFp')}
                </Button>
                <Button variant="outline" size="sm" onClick={() => { setDetail(null); void generateReport(detail.fp); }}>
                  <FlaskConical className="h-3.5 w-3.5 me-1" />
                  {t('logsManagerReportThis')}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* ── Daily JSON viewer ───────────────────────────────────────────── */}
      <Dialog open={dailyLoading || dailyView !== null} onOpenChange={(open) => { if (!open) setDailyView(null); }}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle className="font-mono text-sm" dir="ltr">
              {dailyView ? `${dailyView.platform} · ${dailyView.date}` : t('loading')}
            </DialogTitle>
            <DialogDescription className="text-[11px]">{t('logsManagerDailyDesc')}</DialogDescription>
          </DialogHeader>
          {dailyView && (
            <div className="space-y-2">
              <pre className="text-[11px] leading-4 font-mono whitespace-pre-wrap break-all bg-muted/50 rounded-lg p-3 max-h-[55vh] overflow-y-auto border" dir="ltr">
                {dailyView.content}
              </pre>
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="sm" onClick={() => void doCopy(dailyView.content)}>
                  {copied ? <Check className="h-3.5 w-3.5 me-1" /> : <Copy className="h-3.5 w-3.5 me-1" />}
                  {copied ? t('logsManagerCopied') : t('logsManagerCopy')}
                </Button>
                <Button variant="outline" size="sm" onClick={() => downloadText(`blasti-daily-${dailyView.platform}-${dailyView.date}.json`, dailyView.content, 'application/json;charset=utf-8')}>
                  <Download className="h-3.5 w-3.5 me-1" />
                  {t('storageDownload')}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* ── Report dialog ───────────────────────────────────────────────── */}
      <Dialog open={reportLoading || report !== null} onOpenChange={(open) => { if (!open) setReport(null); }}>
        <DialogContent className="max-w-3xl">
          <DialogHeader>
            <DialogTitle className="text-sm">{report ? report.title : t('logsManagerReportTitle')}</DialogTitle>
            <DialogDescription className="text-[11px]">{t('logsManagerReportDesc')}</DialogDescription>
          </DialogHeader>
          {report && (
            <div className="space-y-2">
              <pre className="text-[11px] leading-4 font-mono whitespace-pre-wrap break-all bg-muted/50 rounded-lg p-3 max-h-[55vh] overflow-y-auto border" dir="ltr">
                {report.md}
              </pre>
              <div className="flex justify-end gap-2">
                <Button variant="outline" size="sm" onClick={() => void doCopy(report.md)}>
                  {copied ? <Check className="h-3.5 w-3.5 me-1" /> : <Copy className="h-3.5 w-3.5 me-1" />}
                  {copied ? t('logsManagerCopied') : t('logsManagerCopy')}
                </Button>
                <Button variant="outline" size="sm" onClick={() => downloadText(`blasti-logs-report-${new Date().toLocaleDateString('en-CA')}.md`, report.md, 'text/markdown;charset=utf-8')}>
                  <Download className="h-3.5 w-3.5 me-1" />
                  {t('storageDownload')}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      {/* ── Unified export dialog (0.6.66 — per-tab scopes + advanced) ──── */}
      <AdminLogsExportDialog
        open={exportScope !== null}
        onOpenChange={(v) => { if (!v) setExportScope(null); }}
        scope={exportScope ?? 'advanced'}
        triggerOptions={[...ERROR_TRIGGERS, ...Object.keys(summary?.byTrigger ?? {})]}
        defaults={exportDefaults}
      />

      {/* ── 0.7.24 — LOGS CLEANUP dialog (retention + full wipe) ────────── */}
      <Dialog open={cleanupOpen} onOpenChange={(open) => { if (!open) { setCleanupOpen(false); setCleanupPassword(''); setCleanupConfirmText(''); } }}>
        <DialogContent className="sm:max-w-2xl max-h-[85vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base font-semibold">
              <Eraser className="h-5 w-5 text-amber-600" />
              {t('logsCleanupTitle')}
            </DialogTitle>
            <DialogDescription className="text-sm leading-relaxed">{t('logsCleanupDesc')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-4">
            {/* mode switch */}
            <div className="grid grid-cols-2 gap-2 rounded-xl border bg-muted/30 p-1.5">
              <button
                type="button"
                onClick={() => { setCleanupMode('retention'); setCleanupResult(null); void fetchCleanupPreview(cleanupDays); }}
                className={`h-9 rounded-lg text-sm font-semibold transition-all ${cleanupMode === 'retention' ? 'bg-amber-600 text-white shadow-sm' : 'text-amber-700 dark:text-amber-300 hover:bg-amber-100 dark:hover:bg-amber-900/40'}`}
              >
                {t('logsCleanupRetentionBtn')}
              </button>
              <button
                type="button"
                onClick={() => { setCleanupMode('all'); setCleanupResult(null); }}
                className={`h-9 rounded-lg text-sm font-semibold transition-all ${cleanupMode === 'all' ? 'bg-red-600 text-white shadow-sm' : 'text-red-700 dark:text-red-300 hover:bg-red-100 dark:hover:bg-red-900/40'}`}
              >
                {t('logsCleanupWipeAllBtn')}
              </button>
            </div>

            {/* retention: days picker */}
            {cleanupMode === 'retention' && (
              <div className="grid grid-cols-1 sm:grid-cols-[1fr_auto] gap-3 items-end">
                <div className="space-y-1.5">
                  <Label>{t('logsCleanupOlderThan')}</Label>
                  <div className="flex items-center gap-2">
                    <Input
                      type="number"
                      min={1}
                      max={3650}
                      value={cleanupDaysInput}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setCleanupDaysInput(raw);
                        const n = parseInt(raw, 10);
                        if (Number.isFinite(n) && n >= 1) {
                          const clamped = Math.min(3650, n);
                          setCleanupDays(clamped);
                          scheduleCleanupPreview(clamped);
                        }
                      }}
                      onBlur={() => setCleanupDaysInput(String(cleanupDays))}
                      className="w-28"
                    />
                    <span className="text-sm text-muted-foreground">{t('logsCleanupDaysUnit')}</span>
                  </div>
                </div>
                <Select
                  value={String(cleanupDays)}
                  onValueChange={(v) => { const n = Number(v); setCleanupDays(n); setCleanupDaysInput(v); void fetchCleanupPreview(n); }}
                >
                  <SelectTrigger className="w-36"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="7">7 {t('logsCleanupDaysUnit')}</SelectItem>
                    <SelectItem value="14">14 {t('logsCleanupDaysUnit')}</SelectItem>
                    <SelectItem value="30">30 {t('logsCleanupDaysUnit')}</SelectItem>
                    <SelectItem value="60">60 {t('logsCleanupDaysUnit')}</SelectItem>
                    <SelectItem value="90">90 {t('logsCleanupDaysUnit')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            )}

            {/* preview table */}
            <div className="rounded-lg border overflow-hidden">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>{t('logsCleanupPreviewTitle')}</TableHead>
                    <TableHead className="text-end">
                      {cleanupMode === 'retention'
                        ? tr('logsCleanupPreviewOlder', { days: cleanupDays })
                        : t('logsCleanupPreviewAll')}
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {cleanupPreviewLoading || !cleanupPreview ? (
                    <TableRow><TableCell colSpan={2} className="py-6 text-center"><Loader2 className="h-4 w-4 animate-spin mx-auto" /></TableCell></TableRow>
                  ) : (
                    <>
                      {(
                        (() => {
                          const empty: CleanupScopeStats = { files: 0, bytes: 0, oldestAt: null };
                          const streamMap = (cleanupMode === 'retention' && cleanupPreview.scopes.streamsOlder)
                            ? cleanupPreview.scopes.streamsOlder
                            : cleanupPreview.scopes.streams;
                          const deployStats = (cleanupMode === 'retention' && cleanupPreview.scopes.deployLogsOlder)
                            ? cleanupPreview.scopes.deployLogsOlder
                            : cleanupPreview.scopes.deployLogs;
                          return [
                            [t('logsCleanupScopeVault'), cleanupMode === 'retention' ? cleanupPreview.scopes.vault.older : cleanupPreview.scopes.vault.all],
                            [t('logsCleanupScopeAnalysis'), streamMap['_analysis'] ?? empty],
                            [t('logsCleanupScopeDaily'), streamMap['_daily'] ?? empty],
                            [t('logsCleanupScopeTransactions'), streamMap['_transactions'] ?? empty],
                            [t('logsCleanupScopeDevices'), streamMap['_devices'] ?? empty],
                            [t('logsCleanupScopeQueue'), streamMap['_queue'] ?? empty],
                            [t('logsManagerTabMonitoring'), streamMap['_monitoring'] ?? empty],
                            [t('logsManagerTabBootStalls'), streamMap['boot-stalls'] ?? empty],
                            [t('logsCleanupScopeDeployLogs'), deployStats],
                          ] as Array<[string, CleanupScopeStats]>;
                        })()
                      ).map(([label, st]) => (
                        <TableRow key={label}>
                          <TableCell className="text-sm">{label}</TableCell>
                          <TableCell className="text-end text-sm whitespace-nowrap" dir="ltr">
                            {st.files > 0 ? `${st.files} ${t('logsCleanupFilesUnit')} · ${humanSize(st.bytes)}` : '—'}
                          </TableCell>
                        </TableRow>
                      ))}
                      <TableRow>
                        <TableCell className="text-sm">{t('logsCleanupScopeAudit')}</TableCell>
                        <TableCell className="text-end text-sm whitespace-nowrap" dir="ltr">
                          {cleanupMode === 'retention'
                            ? `${cleanupPreview.auditDb.older} ${t('logsCleanupRowsUnit')}`
                            : `${cleanupPreview.auditDb.total} ${t('logsCleanupRowsUnit')}`}
                        </TableCell>
                      </TableRow>
                      {cleanupPreview.journalAvailable && (
                        <TableRow>
                          <TableCell className="text-sm">{t('logsCleanupScopeJournal')}</TableCell>
                          <TableCell className="text-end text-sm" dir="ltr">{cleanupMode === 'retention' ? `≤ ${cleanupDays}d` : 'ALL'}</TableCell>
                        </TableRow>
                      )}
                    </>
                  )}
                </TableBody>
              </Table>
            </div>

            <p className="text-xs text-muted-foreground flex items-start gap-1.5">
              <LockKeyhole className="h-3.5 w-3.5 mt-0.5 shrink-0" />
              {t('logsCleanupProtected')}
            </p>

            {/* full-wipe warning */}
            {cleanupMode === 'all' && (
              <div className="rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-900/20 px-4 py-3 space-y-2">
                <p className="text-sm font-medium text-red-700 dark:text-red-300 flex items-start gap-2">
                  <AlertTriangle className="h-4 w-4 mt-0.5 shrink-0" />
                  {t('logsCleanupAllWarning')}
                </p>
              </div>
            )}

            {/* password */}
            <div className="space-y-1.5">
              <Label htmlFor="logs-cleanup-password">{t('logsCleanupPasswordLabel')}</Label>
              <Input
                id="logs-cleanup-password"
                type="password"
                value={cleanupPassword}
                onChange={(e) => setCleanupPassword(e.target.value)}
                autoComplete="current-password"
                dir="ltr"
              />
              <p className="text-[11px] text-muted-foreground">{t('logsCleanupPasswordHint')}</p>
            </div>

            {/* full-wipe typed confirm */}
            {cleanupMode === 'all' && (
              <div className="space-y-2">
                <p className="text-sm text-muted-foreground">{t('logsCleanupTypeToConfirm')}</p>
                <Input
                  value={cleanupConfirmText}
                  onChange={(e) => setCleanupConfirmText(e.target.value)}
                  placeholder="WIPE-LOGS"
                  className="h-10 font-mono"
                  dir="ltr"
                />
              </div>
            )}

            {/* result summary */}
            {cleanupResult && (
              <div className="rounded-lg border border-emerald-300 dark:border-emerald-800 bg-emerald-50 dark:bg-emerald-950/30 px-4 py-3 text-sm space-y-1">
                <p className="font-medium text-emerald-700 dark:text-emerald-300 flex items-center gap-1.5">
                  <Check className="h-4 w-4" />
                  {t('logsCleanupDone')}
                </p>
                <p className="text-xs text-emerald-700/80 dark:text-emerald-300/80" dir="ltr">
                  {cleanupResult.vaultFiles + cleanupResult.streamFiles + cleanupResult.deployLogFiles} {t('logsCleanupFilesUnit')} ·
                  {` ${humanSize(cleanupResult.vaultBytes + cleanupResult.streamBytes + cleanupResult.deployLogBytes)} `}·
                  {` ${cleanupResult.auditRowsDeleted} ${t('logsCleanupRowsUnit')}`}
                </p>
              </div>
            )}

            <div className="flex justify-end gap-2 pt-1">
              <Button variant="outline" onClick={() => { setCleanupOpen(false); setCleanupPassword(''); setCleanupConfirmText(''); }} disabled={cleanupBusy}>
                {t('cancel' as TranslationKeys)}
              </Button>
              <Button
                className={cleanupMode === 'all' ? 'bg-red-600 hover:bg-red-700 text-white' : 'bg-amber-600 hover:bg-amber-700 text-white'}
                onClick={runCleanup}
                disabled={
                  cleanupBusy ||
                  !cleanupPassword ||
                  (cleanupMode === 'all' && cleanupConfirmText !== 'WIPE-LOGS')
                }
              >
                {cleanupBusy ? <Loader2 className="h-4 w-4 animate-spin me-2" /> : <Eraser className="h-4 w-4 me-2" />}
                {cleanupMode === 'all' ? t('logsCleanupRunAll') : t('logsCleanupRunRetention')}
              </Button>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  );
}
