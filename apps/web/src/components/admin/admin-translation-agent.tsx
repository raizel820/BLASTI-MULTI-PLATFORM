'use client';

/**
 * AdminTranslationAgent (0.6.61) — "Agency Category Translations" console.
 *
 * The admin surface of the AI Translation Agent (lib/translation-agent.ts on
 * the API). TWO tabs (0.6.153: the legacy "API Keys" tab was MOVED to the
 * unified AI Services Manager → Platform Keys, which also owns the import of
 * the old TranslationApiKey rows):
 *
 *   1. Agent & Queue  — enable/disable, batching interval (minutes), batch
 *      size, GLM model, last-window outcome, force "process now", recent
 *      jobs monitor (pending/processing/done/failed).
 *   2. Local Dictionary — the wide translation library built over time
 *      (words AND sentences, keyed by normalized source hash). Search,
 *      filter by language pair / domain, manual corrections (origin flips to
 *      'manual'), delete rows. Dictionary hits NEVER cost an agent call.
 *
 * Registered as view 'admin-translation-agent' → /admin/translation-agent
 * (Agencies Management group, SUPER_ADMIN-only via the admin- prefix guard).
 */

import { useState, useEffect, useCallback } from 'react';
import { apiFetch } from '@/lib/api-fetch';
import { useLanguage } from '@/hooks/use-language';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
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
  Languages,
  Loader2,
  RefreshCw,
  BookA,
  KeyRound,
  Play,
  Trash2,
  Pencil,
  Bot,
  Clock,
  CheckCircle2,
  XCircle,
  Database,
  RotateCcw,
} from 'lucide-react';
import { toast } from 'sonner';
import { AdminAgenciesManagementSectionPage } from '@/components/admin/admin-agencies-management-section-page';
import type { TranslationKeys } from '@/i18n';

// ─── Types ───────────────────────────────────────────────────────────────────

interface AgentConfig {
  id: string;
  enabled: boolean;
  intervalMinutes: number;
  batchSize: number;
  model: string;
  lastRunAt: string | null;
  lastRunOk: boolean | null;
  lastRunMessage: string | null;
}

interface SettingsPayload {
  config: AgentConfig;
  queue: { pending: number; processing: number; done: number; failed: number };
  dictionarySize: number;
  activeKeys: number;
}

interface JobRow {
  id: string;
  type: string;
  status: string;
  sourceLang: string | null;
  targetLang: string | null;
  sourceText: string | null;
  domain: string | null;
  attempts: number;
  error: string | null;
  createdAt: string;
  processedAt: string | null;
  /** 0.6.98 — waiting-queue cooldown timestamp (failed jobs retry after 3 min). */
  nextRetryAt?: string | null;
}

interface DictionaryEntry {
  id: string;
  sourceLang: string;
  sourceText: string;
  targetLang: string;
  targetText: string;
  domain: string;
  key: string | null;
  origin: string;
  usageCount: number;
  updatedAt: string;
}

const DOMAIN_OPTIONS = ['agency', 'service', 'category', 'term', 'manual', 'general'];

// 0.6.153 — moved-pointer banner (trilingual, local to this file — the
// global i18n dictionaries are untouched). The legacy agent AI keys
// (TranslationApiKey CRUD) are managed in AI Services Manager → Platform
// Keys now, which also imports the existing rows.
const KEY_MOVED_BANNER: Record<'ar' | 'fr' | 'en', { title: string; desc: string; cta: string }> = {
  ar: {
    title: 'مفاتيح API أصبحت في مدير خدمات الذكاء الاصطناعي',
    desc: 'مفاتيح وكيل الترجمة (مفاتيح GLM / OpenAI-compatible القديمة) — مثل كل مفاتيح المنصة: SMS، البريد، واتساب، الخرائط، Chargily — تُدار من مكان واحد: مدير خدمات الذكاء الاصطناعي ← مفاتيح المنصة، مع استيراد المفاتيح المحفوظة تلقائياً.',
    cta: 'فتح مدير خدمات الذكاء الاصطناعي',
  },
  fr: {
    title: 'Les clés API vivent désormais dans le Gestionnaire des services IA',
    desc: 'Les clés de l\'agent de traduction (GLM / OpenAI-compatible) — comme toutes les clés de la plateforme : SMS, e-mail, WhatsApp, Maps, Chargily — sont gérées au même endroit : Gestionnaire des services IA → Clés de la plateforme, avec import automatique des clés existantes.',
    cta: 'Ouvrir le Gestionnaire des services IA',
  },
  en: {
    title: 'API keys now live in AI Services Manager',
    desc: 'The translation-agent keys (legacy GLM / OpenAI-compatible keys) — like all platform keys: SMS, Email, WhatsApp, Maps, Chargily — are managed in one place: AI Services Manager → Platform Keys, which imports the existing rows automatically.',
    cta: 'Open AI Services Manager',
  },
};

/** apiClient auto-unwraps `{ success, data }` envelopes — accept both shapes. */
function unwrapPayload<T>(payload: unknown): T {
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && 'data' in (payload as Record<string, unknown>)) {
    return ((payload as { data?: unknown }).data ?? payload) as T;
  }
  return payload as T;
}

/**
 * Server error text from a non-ok apiFetch response body.
 * 0.6.65 — error bodies are NOT envelope-stripped (only small 2xx bodies
 * with a `data` key are), so `.error` is reliably present on failures.
 */
function errTextOf(body: unknown): string {
  const e = (body as { error?: unknown } | null)?.error;
  return typeof e === 'string' && e.trim() ? e.trim() : '';
}

function timeAgo(iso: string | null, lang: string): string {
  if (!iso) return '—';
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60000);
  if (mins < 1) return lang === 'ar' ? 'الآن' : lang === 'fr' ? "à l'instant" : 'just now';
  if (mins < 60) return lang === 'ar' ? `قبل ${mins} د` : `${mins} min`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return lang === 'ar' ? `قبل ${hours} س` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return lang === 'ar' ? `قبل ${days} ي` : `${days} d`;
}

// ─── Component ───────────────────────────────────────────────────────────────

export function AdminTranslationAgent() {
  const { t, lang } = useLanguage();

  // Trilingual moved-pointer banner copy (local dict — i18n dictionaries untouched)
  const banner = KEY_MOVED_BANNER[lang === 'ar' ? 'ar' : lang === 'fr' ? 'fr' : 'en'];

  // ── Settings + queue ──
  const [settings, setSettings] = useState<SettingsPayload | null>(null);
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [savingSettings, setSavingSettings] = useState(false);
  const [processingNow, setProcessingNow] = useState(false);
  const [jobs, setJobs] = useState<JobRow[] | null>(null);
  const [jobFilter, setJobFilter] = useState<string>('all');
  // 0.6.98 — retry-queue busy flags (per-row + retry-all).
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);
  const [retryingAll, setRetryingAll] = useState(false);

  // ── Dictionary ──
  const [entries, setEntries] = useState<DictionaryEntry[] | null>(null);
  const [entriesTotal, setEntriesTotal] = useState(0);
  const [entriesPage, setEntriesPage] = useState(1);
  const [entriesLoading, setEntriesLoading] = useState(false);
  const [dictSearch, setDictSearch] = useState('');
  const [dictSourceLang, setDictSourceLang] = useState('all');
  const [dictTargetLang, setDictTargetLang] = useState('all');
  const [dictDomain, setDictDomain] = useState('all');
  const [editEntry, setEditEntry] = useState<DictionaryEntry | null>(null);
  const [editText, setEditText] = useState('');
  const [savingEntry, setSavingEntry] = useState(false);
  const [deleteEntryId, setDeleteEntryId] = useState<string | null>(null);

  // ── Loaders ──
  const loadSettings = useCallback(async () => {
    setSettingsLoading(true);
    try {
      const res = await apiFetch('/api/translation-agent/settings');
      const data = unwrapPayload<SettingsPayload>(await res.json().catch(() => null));
      if (res.ok && data?.config) setSettings(data);
    } catch { /* surfaced via skeletons */ }
    setSettingsLoading(false);
  }, []);

  const loadJobs = useCallback(async (filter: string) => {
    try {
      const qs = filter && filter !== 'all' ? `?status=${filter}` : '';
      const res = await apiFetch(`/api/translation-agent/jobs${qs}`);
      const data = unwrapPayload<{ jobs: JobRow[] }>(await res.json().catch(() => null));
      if (res.ok && data?.jobs) setJobs(data.jobs);
    } catch { /* keep previous */ }
  }, []);

  const loadEntries = useCallback(async (page: number) => {
    setEntriesLoading(true);
    try {
      const params = new URLSearchParams({ page: String(page), perPage: '25' });
      if (dictSearch.trim()) params.set('search', dictSearch.trim());
      if (dictSourceLang !== 'all') params.set('sourceLang', dictSourceLang);
      if (dictTargetLang !== 'all') params.set('targetLang', dictTargetLang);
      if (dictDomain !== 'all') params.set('domain', dictDomain);
      const res = await apiFetch(`/api/translation-agent/dictionary?${params.toString()}`);
      const data = unwrapPayload<{ entries: DictionaryEntry[]; total: number }>(await res.json().catch(() => null));
      if (res.ok && data?.entries) {
        setEntries(data.entries);
        setEntriesTotal(data.total ?? 0);
      }
    } catch { /* keep previous */ }
    setEntriesLoading(false);
  }, [dictSearch, dictSourceLang, dictTargetLang, dictDomain]);

  useEffect(() => { void loadSettings(); }, [loadSettings]);
  useEffect(() => { void loadJobs(jobFilter); }, [jobFilter, loadJobs]);
  useEffect(() => {
    const timer = setTimeout(() => { void loadEntries(entriesPage); }, 250);
    return () => clearTimeout(timer);
  }, [entriesPage, loadEntries]);
  useEffect(() => { setEntriesPage(1); }, [dictSearch, dictSourceLang, dictTargetLang, dictDomain]);

  // ── Actions ──
  const patchSettings = async (patch: Partial<AgentConfig>) => {
    setSavingSettings(true);
    try {
      const res = await apiFetch('/api/translation-agent/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(patch),
      });
      const body = await res.json().catch(() => null);
      // 0.6.65 — res.ok is the ONLY success signal for this endpoint.
      if (res.ok) {
        toast.success(t('trAgentSaved') as any);
        await loadSettings();
      } else {
        toast.error(String(errTextOf(body) || t('error')));
      }
    } catch {
      toast.error(t('error'));
    }
    setSavingSettings(false);
  };

  const processNow = async () => {
    setProcessingNow(true);
    try {
      const res = await apiFetch('/api/translation-agent/process-now', { method: 'POST' });
      const body = await res.json().catch(() => null);
      // 0.6.65 — res.ok is the ONLY success signal for this endpoint.
      if (res.ok) {
        const stats = unwrapPayload<{ stats?: { ran?: boolean; textJobs?: number; categoryJobs?: number } }>(body)?.stats ?? {};
        if (stats.ran) {
          toast.success((t('trAgentWindowDone') as any as string)
            .replace('{text}', String(stats.textJobs ?? 0))
            .replace('{categories}', String(stats.categoryJobs ?? 0)));
        } else {
          toast.info(t('trAgentWindowEmpty') as any);
        }
        await Promise.all([loadSettings(), loadJobs(jobFilter)]);
      } else {
        toast.error(String(errTextOf(body) || t('error')));
      }
    } catch {
      toast.error(t('error'));
    }
    setProcessingNow(false);
  };

  /**
   * 0.6.98 — manually re-queue ONE failed (or stuck) job: fresh 5-try budget,
   * processed on the next window. The retry button sits on every failed row.
   */
  const retryJob = async (jobId: string) => {
    setRetryingJobId(jobId);
    try {
      const res = await apiFetch(`/api/translation-agent/jobs/${jobId}/retry`, { method: 'POST' });
      const body = await res.json().catch(() => null);
      if (res.ok) {
        toast.success(t('trAgentJobRetried') as any);
        await Promise.all([loadJobs(jobFilter), loadSettings()]);
      } else {
        toast.error(String(errTextOf(body) || t('error')));
      }
    } catch {
      toast.error(t('error'));
    }
    setRetryingJobId(null);
  };

  /** 0.6.98 — re-queue EVERY parked failed job at once (retry-all button). */
  const retryAllFailed = async () => {
    setRetryingAll(true);
    try {
      const res = await apiFetch('/api/translation-agent/jobs/retry-all-failed', { method: 'POST' });
      const body = await res.json().catch(() => null);
      if (res.ok) {
        const data = unwrapPayload<{ requeued?: number }>(body);
        toast.success((t('trAgentAllRetried') as any as string).replace('{count}', String(data?.requeued ?? 0)));
        await Promise.all([loadJobs(jobFilter), loadSettings()]);
      } else {
        toast.error(String(errTextOf(body) || t('error')));
      }
    } catch {
      toast.error(t('error'));
    }
    setRetryingAll(false);
  };

  const saveEntry = async () => {
    if (!editEntry || !editText.trim()) return;
    setSavingEntry(true);
    try {
      const res = await apiFetch(`/api/translation-agent/dictionary/${editEntry.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetText: editText.trim() }),
      });
      const body = await res.json().catch(() => null);
      // 0.6.65 — res.ok is the ONLY success signal for this endpoint.
      if (res.ok) {
        toast.success(t('trAgentSaved') as any);
        setEditEntry(null);
        await loadEntries(entriesPage);
      } else {
        toast.error(String(errTextOf(body) || t('error')));
      }
    } catch {
      toast.error(t('error'));
    }
    setSavingEntry(false);
  };

  const deleteEntry = async (id: string) => {
    try {
      const res = await apiFetch(`/api/translation-agent/dictionary/${id}`, { method: 'DELETE' });
      const body = await res.json().catch(() => null);
      // 0.6.65 — res.ok is the ONLY success signal for this endpoint.
      if (res.ok) {
        toast.success(t('trAgentEntryDeleted') as any);
        await loadEntries(entriesPage);
      } else {
        toast.error(String(errTextOf(body) || t('error')));
      }
    } catch {
      toast.error(t('error'));
    }
    setDeleteEntryId(null);
  };

  const statusBadge = (status: string, job?: JobRow) => {
    if (status === 'done') return <Badge className="bg-emerald-500/15 text-emerald-700 dark:text-emerald-400 border-0"><CheckCircle2 className="h-3 w-3 me-1" />{t('trAgentStatusDone')}</Badge>;
    if (status === 'failed') return (
      <Badge className="bg-red-500/15 text-red-700 dark:text-red-400 border-0">
        <XCircle className="h-3 w-3 me-1" />{t('trAgentStatusFailed')}
        {/* 0.6.98 — attempts used out of the 5-try budget. */}
        {job && job.attempts > 0 ? ` (${job.attempts}/5)` : ''}
      </Badge>
    );
    if (status === 'processing') return <Badge className="bg-amber-500/15 text-amber-700 dark:text-amber-400 border-0"><Loader2 className="h-3 w-3 me-1 animate-spin" />{t('trAgentStatusProcessing')}</Badge>;
    // 0.6.98 — a pending job in the retry cooldown shows the countdown.
    if (job?.nextRetryAt) {
      const mins = Math.max(0, Math.ceil((new Date(job.nextRetryAt).getTime() - Date.now()) / 60000));
      return (
        <Badge variant="outline" className="text-muted-foreground">
          <Clock className="h-3 w-3 me-1" />{(t('trAgentRetryIn') as any as string).replace('{min}', String(mins))}
        </Badge>
      );
    }
    return <Badge variant="outline"><Clock className="h-3 w-3 me-1" />{t('trAgentStatusPending')}</Badge>;
  };

  const totalPages = Math.max(1, Math.ceil(entriesTotal / 25));

  return (
    <AdminAgenciesManagementSectionPage
      icon={Languages}
      titleKey={'trAgentTitle' as TranslationKeys}
      descKey={'trAgentDesc' as TranslationKeys}
    >
      {/* ── Moved pointer: agent API keys now live in AI Services Manager (0.6.153) ── */}
      <Card className="border-amber-200 dark:border-amber-900/40 bg-amber-50/60 dark:bg-amber-950/20">
        <CardContent className="p-4 flex flex-col sm:flex-row sm:items-center gap-3">
          <KeyRound className="h-5 w-5 text-amber-600 shrink-0" />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold">{banner.title}</p>
            <p className="text-xs text-muted-foreground">{banner.desc}</p>
          </div>
          <Button
            size="sm"
            className="shrink-0"
            onClick={() => { window.location.hash = '#/admin/ai-services-manager'; }}
          >
            {banner.cta}
          </Button>
        </CardContent>
      </Card>

      <Tabs defaultValue="agent" className="space-y-4">
        <TabsList className="grid grid-cols-2 w-full sm:w-auto sm:inline-grid">
          <TabsTrigger value="agent" className="gap-1.5 text-xs sm:text-sm">
            <Bot className="h-4 w-4" />{t('trAgentTabAgent')}
          </TabsTrigger>
          <TabsTrigger value="dictionary" className="gap-1.5 text-xs sm:text-sm">
            <BookA className="h-4 w-4" />{t('trAgentTabDictionary')}
          </TabsTrigger>
        </TabsList>

        {/* ── Tab 1: Agent & Queue ── */}
        <TabsContent value="agent" className="space-y-4">
          <Card className="border-0 shadow-lg shadow-black/5 dark:shadow-black/20">
            <CardContent className="p-5 space-y-5">
              {settingsLoading || !settings ? (
                <div className="space-y-3">{[...Array(4)].map((_, i) => <Skeleton key={i} className="h-10 w-full" />)}</div>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-4">
                    <div className="space-y-0.5">
                      <Label className="text-sm font-medium">{t('trAgentEnabled')}</Label>
                      <p className="text-xs text-muted-foreground">{t('trAgentEnabledHint')}</p>
                    </div>
                    <Switch
                      checked={settings.config.enabled}
                      disabled={savingSettings}
                      onCheckedChange={(v) => void patchSettings({ enabled: v })}
                      aria-label={t('trAgentEnabled') as any}
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div className="space-y-1.5">
                      <Label className="text-xs">{t('trAgentInterval')}</Label>
                      <Input
                        type="number" min={1} max={120}
                        defaultValue={settings.config.intervalMinutes}
                        id="tr-agent-interval"
                        key={`interval-${settings.config.intervalMinutes}`}
                        onBlur={(e) => {
                          const v = Number((e.target as HTMLInputElement).value);
                          if (Number.isFinite(v) && v >= 1 && v <= 120 && v !== settings.config.intervalMinutes) void patchSettings({ intervalMinutes: v });
                        }}
                      />
                      <p className="text-[11px] text-muted-foreground">{t('trAgentIntervalHint')}</p>
                    </div>
                    <div className="space-y-1.5">
                      <Label className="text-xs">{t('trAgentBatch')}</Label>
                      <Input
                        type="number" min={1} max={100}
                        defaultValue={settings.config.batchSize}
                        id="tr-agent-batch"
                        key={`batch-${settings.config.batchSize}`}
                        onBlur={(e) => {
                          const v = Number((e.target as HTMLInputElement).value);
                          if (Number.isFinite(v) && v >= 1 && v <= 100 && v !== settings.config.batchSize) void patchSettings({ batchSize: v });
                        }}
                      />
                      <p className="text-[11px] text-muted-foreground">{t('trAgentBatchHint')}</p>
                    </div>
                    <div className="space-y-1.5">
                      <Label className="text-xs">{t('trAgentModel')}</Label>
                      {/* 0.6.64 — the model is PINNED server-side to the free
                          flash id in ALL cases (stored key ids / hand-typed
                          ids kept pointing at models that do not exist on
                          api.z.ai and broke key connections). Display-only —
                          there is nothing to edit anymore. */}
                      <Input value="glm-4.7-flash" readOnly dir="ltr" className="font-mono bg-muted/50 cursor-default" aria-readonly />
                      <p className="text-[11px] text-muted-foreground">{t('trAgentModelHint')}</p>
                    </div>
                  </div>

                  {/* Queue stats */}
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    {([
                      ['pending', settings.queue.pending, 'trAgentQueuePending'],
                      ['processing', settings.queue.processing, 'trAgentQueueProcessing'],
                      ['done', settings.queue.done, 'trAgentQueueDone'],
                      ['failed', settings.queue.failed, 'trAgentQueueFailed'],
                    ] as const).map(([key, value, label]) => (
                      <div key={key} className="rounded-xl border p-3 text-center">
                        <p className="text-xl font-bold text-foreground">{value}</p>
                        <p className="text-[11px] text-muted-foreground">{t(label as TranslationKeys)}</p>
                        {/* 0.6.98 — retry-all parked failed jobs right from the stat card. */}
                        {key === 'failed' && value > 0 && (
                          <Button
                            variant="outline"
                            size="sm"
                            className="h-7 mt-2 w-full gap-1 text-[11px] text-red-600 dark:text-red-400 border-red-200 dark:border-red-900/50 hover:bg-red-50 dark:hover:bg-red-950/30"
                            onClick={() => void retryAllFailed()}
                            disabled={retryingAll}
                          >
                            {retryingAll
                              ? <Loader2 className="h-3 w-3 animate-spin" />
                              : <RotateCcw className="h-3 w-3" />}
                            {t('trAgentRetryAllFailed' as TranslationKeys)}
                          </Button>
                        )}
                      </div>
                    ))}
                  </div>

                  {/* 0.6.98 — retry-queue policy hint. */}
                  <p className="text-[11px] text-muted-foreground flex items-start gap-1.5 -mt-1">
                    <RotateCcw className="h-3 w-3 mt-0.5 shrink-0 text-teal-600" />
                    <span>{t('trAgentRetryHint' as TranslationKeys)}</span>
                  </p>

                  {/* Last run + process now */}
                  <div className="flex flex-col sm:flex-row sm:items-center gap-3 rounded-xl border bg-muted/30 p-3">
                    <div className="flex-1 min-w-0">
                      <p className="text-xs font-medium flex items-center gap-1.5">
                        <Database className="h-3.5 w-3.5 text-teal-600" />
                        {t('trAgentLastRun')}: {timeAgo(settings.config.lastRunAt, lang)}
                        {settings.config.lastRunOk === true && <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />}
                        {settings.config.lastRunOk === false && <XCircle className="h-3.5 w-3.5 text-red-500" />}
                      </p>
                      {settings.config.lastRunMessage && (
                        <p className="text-[11px] text-muted-foreground truncate" dir="ltr" title={settings.config.lastRunMessage}>
                          {settings.config.lastRunMessage}
                        </p>
                      )}
                      <p className="text-[11px] text-muted-foreground">
                        {t('trAgentDictionarySize')}: <span className="font-semibold">{settings.dictionarySize}</span>
                        {' · '}{t('trAgentActiveKeys')}: <span className="font-semibold">{settings.activeKeys}</span>
                      </p>
                    </div>
                    <Button
                      size="sm"
                      onClick={processNow}
                      disabled={processingNow}
                      className="gap-2 bg-teal-600 hover:bg-teal-700 text-white shrink-0"
                    >
                      {processingNow ? <Loader2 className="h-4 w-4 animate-spin" /> : <Play className="h-4 w-4" />}
                      {t('trAgentProcessNow')}
                    </Button>
                  </div>
                </>
              )}
            </CardContent>
          </Card>

          {/* Recent jobs */}
          <Card className="border-0 shadow-lg shadow-black/5 dark:shadow-black/20">
            <CardContent className="p-5 space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">{t('trAgentJobs')}</h3>
                <div className="flex items-center gap-2">
                  <Select value={jobFilter} onValueChange={setJobFilter}>
                    <SelectTrigger className="h-8 w-36 text-xs" aria-label={t('trAgentJobs')}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">{t('trAgentFilterAll')}</SelectItem>
                      <SelectItem value="pending">{t('trAgentStatusPending')}</SelectItem>
                      <SelectItem value="processing">{t('trAgentStatusProcessing')}</SelectItem>
                      <SelectItem value="done">{t('trAgentStatusDone')}</SelectItem>
                      <SelectItem value="failed">{t('trAgentStatusFailed')}</SelectItem>
                    </SelectContent>
                  </Select>
                  <Button variant="outline" size="sm" className="h-8 gap-1.5" onClick={() => void loadJobs(jobFilter)}>
                    <RefreshCw className="h-3.5 w-3.5" />
                  </Button>
                </div>
              </div>
              <div className="rounded-xl border overflow-hidden">
                <div className="max-h-80 overflow-y-auto">
                  <Table>
                    <TableHeader className="sticky top-0 bg-background">
                      <TableRow>
                        <TableHead className="text-xs">{t('trAgentColText')}</TableHead>
                        <TableHead className="text-xs w-20">{t('trAgentColLangs')}</TableHead>
                        <TableHead className="text-xs w-24">{t('trAgentColStatus')}</TableHead>
                        <TableHead className="text-xs w-20">{t('trAgentColAge')}</TableHead>
                        <TableHead className="text-xs w-14"><span className="sr-only">{t('trAgentColActions')}</span></TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {!jobs ? (
                        [...Array(3)].map((_, i) => <TableRow key={i}><TableCell colSpan={5}><Skeleton className="h-6 w-full" /></TableCell></TableRow>)
                      ) : jobs.length === 0 ? (
                        <TableRow><TableCell colSpan={5} className="text-center text-xs text-muted-foreground py-6">{t('trAgentJobsEmpty')}</TableCell></TableRow>
                      ) : jobs.map((job) => (
                        <TableRow key={job.id}>
                          <TableCell className="max-w-[280px]">
                            <p className="text-xs truncate" title={job.sourceText ?? ''}>{job.sourceText || `— (${job.type})`}</p>
                            {job.error && <p className="text-[10px] text-red-500 truncate" title={job.error}>{job.error}</p>}
                          </TableCell>
                          <TableCell className="text-xs font-mono" dir="ltr">
                            {job.sourceLang}→{job.targetLang ?? '🏷'}
                          </TableCell>
                          <TableCell>{statusBadge(job.status, job)}</TableCell>
                          <TableCell className="text-[11px] text-muted-foreground">{timeAgo(job.createdAt, lang)}</TableCell>
                          {/* 0.6.98 — per-row Retry: re-queues the job with a fresh 5-try budget. */}
                          <TableCell>
                            {(job.status === 'failed' || (job.status === 'processing' && job.attempts > 0)) && (
                              <Button
                                variant="ghost"
                                size="sm"
                                className="h-7 w-7 p-0 text-red-600 hover:text-red-700 hover:bg-red-50 dark:hover:bg-red-950/40"
                                onClick={() => void retryJob(job.id)}
                                disabled={retryingJobId === job.id}
                                aria-label={t('trAgentRetryOne' as TranslationKeys)}
                                title={t('trAgentRetryOne' as TranslationKeys)}
                              >
                                {retryingJobId === job.id
                                  ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                                  : <RotateCcw className="h-3.5 w-3.5" />}
                              </Button>
                            )}
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>
            </CardContent>
          </Card>
        </TabsContent>

        {/* ── Tab 2: Local Dictionary ── */}
        <TabsContent value="dictionary" className="space-y-4">
          <Card className="border-0 shadow-lg shadow-black/5 dark:shadow-black/20">
            <CardContent className="p-5 space-y-4">
              <p className="text-xs text-muted-foreground leading-relaxed">{t('trAgentDictHint')}</p>
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                <Input
                  value={dictSearch}
                  onChange={(e) => setDictSearch(e.target.value)}
                  placeholder={t('trAgentDictSearch') as any}
                  className="h-9 col-span-2 sm:col-span-1"
                />
                <Select value={dictSourceLang} onValueChange={setDictSourceLang}>
                  <SelectTrigger className="h-9 text-xs"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('trAgentFilterAll')}</SelectItem>
                    <SelectItem value="ar">AR</SelectItem>
                    <SelectItem value="en">EN</SelectItem>
                    <SelectItem value="fr">FR</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={dictTargetLang} onValueChange={setDictTargetLang}>
                  <SelectTrigger className="h-9 text-xs"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('trAgentFilterAll')}</SelectItem>
                    <SelectItem value="ar">AR</SelectItem>
                    <SelectItem value="en">EN</SelectItem>
                    <SelectItem value="fr">FR</SelectItem>
                  </SelectContent>
                </Select>
                <Select value={dictDomain} onValueChange={setDictDomain}>
                  <SelectTrigger className="h-9 text-xs"><SelectValue /></SelectTrigger>
                  <SelectContent>
                    <SelectItem value="all">{t('trAgentFilterAll')}</SelectItem>
                    {DOMAIN_OPTIONS.map((d) => <SelectItem key={d} value={d}>{d}</SelectItem>)}
                  </SelectContent>
                </Select>
              </div>

              <div className="rounded-xl border overflow-hidden">
                <div className="max-h-96 overflow-y-auto">
                  <Table>
                    <TableHeader className="sticky top-0 bg-background">
                      <TableRow>
                        <TableHead className="text-xs">{t('trAgentColSource')}</TableHead>
                        <TableHead className="text-xs">{t('trAgentColTarget')}</TableHead>
                        <TableHead className="text-xs w-16">{t('trAgentColDomain')}</TableHead>
                        <TableHead className="text-xs w-16">{t('trAgentColActions')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {entriesLoading && !entries ? (
                        [...Array(5)].map((_, i) => <TableRow key={i}><TableCell colSpan={4}><Skeleton className="h-6 w-full" /></TableCell></TableRow>)
                      ) : !entries || entries.length === 0 ? (
                        <TableRow><TableCell colSpan={4} className="text-center text-xs text-muted-foreground py-6">{t('trAgentDictEmpty')}</TableCell></TableRow>
                      ) : entries.map((entry) => (
                        <TableRow key={entry.id}>
                          <TableCell className="max-w-[200px]">
                            <p className="text-xs truncate" dir="auto" title={entry.sourceText}>{entry.sourceText}</p>
                            <p className="text-[10px] text-muted-foreground font-mono" dir="ltr">{entry.sourceLang}→{entry.targetLang}{entry.origin === 'manual' ? ' · ✎' : ''}</p>
                          </TableCell>
                          <TableCell className="max-w-[200px]">
                            <p className="text-xs truncate" dir="auto" title={entry.targetText}>{entry.targetText}</p>
                          </TableCell>
                          <TableCell className="text-[11px] text-muted-foreground">{entry.domain}</TableCell>
                          <TableCell>
                            <div className="flex items-center gap-1">
                              <Button
                                variant="ghost" size="sm" className="h-7 w-7 p-0"
                                onClick={() => { setEditEntry(entry); setEditText(entry.targetText); }}
                                aria-label={t('edit') as any}
                              >
                                <Pencil className="h-3.5 w-3.5" />
                              </Button>
                              <Button
                                variant="ghost" size="sm" className="h-7 w-7 p-0 text-red-500 hover:text-red-600"
                                onClick={() => setDeleteEntryId(entry.id)}
                                aria-label={t('delete') as any}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              </div>
              {entriesTotal > 25 && (
                <div className="flex items-center justify-between text-xs text-muted-foreground">
                  <span>{entriesTotal} {t('trAgentDictTotal') as any}</span>
                  <div className="flex items-center gap-2">
                    <Button variant="outline" size="sm" className="h-7" disabled={entriesPage <= 1 || entriesLoading} onClick={() => setEntriesPage((p) => p - 1)}>{t('prev') as any}</Button>
                    <span className="font-mono">{entriesPage}/{totalPages}</span>
                    <Button variant="outline" size="sm" className="h-7" disabled={entriesPage >= totalPages || entriesLoading} onClick={() => setEntriesPage((p) => p + 1)}>{t('next') as any}</Button>
                  </div>
                </div>
              )}
            </CardContent>
          </Card>
        </TabsContent>

      </Tabs>

      {/* Edit dictionary entry dialog */}
      <Dialog open={!!editEntry} onOpenChange={(open) => { if (!open) setEditEntry(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{t('trAgentEditEntry')}</DialogTitle>
            <DialogDescription dir="auto" className="line-clamp-2">{editEntry?.sourceText}</DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            <Label className="text-xs">
              {t('trAgentColTarget')} ({editEntry?.sourceLang}→{editEntry?.targetLang})
            </Label>
            <Input value={editText} onChange={(e) => setEditText(e.target.value)} dir="auto" />
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setEditEntry(null)}>{t('cancel')}</Button>
            <Button onClick={saveEntry} disabled={savingSettings || savingEntry || !editText.trim()} className="gap-1.5">
              {savingEntry ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
              {t('save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Delete dictionary entry confirm */}
      <AlertDialog open={!!deleteEntryId} onOpenChange={(open) => { if (!open) setDeleteEntryId(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('trAgentDeleteEntryTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('trAgentDeleteEntryDesc')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t('cancel')}</AlertDialogCancel>
            <AlertDialogAction className="bg-red-600 hover:bg-red-700 text-white" onClick={() => deleteEntryId && void deleteEntry(deleteEntryId)}>
              {t('delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

    </AdminAgenciesManagementSectionPage>
  );
}

export default AdminTranslationAgent;
