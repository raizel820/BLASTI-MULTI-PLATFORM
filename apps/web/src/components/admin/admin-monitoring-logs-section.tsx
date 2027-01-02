'use client';

/**
 * AdminMonitoringLogsSection — the Logs Manager "Monitoring" tab (0.7.25).
 *
 * Reads the Performance Monitoring Engine's durable stream
 * (logs/_monitoring/<day>.ndjson via GET /api/logs/monitoring):
 *   • maintenance windows declared/cleared (planned outages)
 *   • UNEXPECTED disconnects (everything during a maintenance window is
 *     excluded — that's the "outages" exception the engine applies)
 *   • k6/builtin load-test lifecycle + the AUTOMATIC cleanup verdict
 *     (deleted vs remaining — the residue-removal is provable)
 *   • backup / restore / push outcomes (manual AND scheduled auto runs)
 *
 * KPI tiles (total, 24h, errors/warnings) + kind filter + detail dialog,
 * mirroring the Boot-Stalls section's structure.
 */

import { useCallback, useEffect, useState } from 'react';
import { useAppStore } from '@/store/use-app-store';
import { Check, Copy, Gauge, Loader2, RefreshCw, Wrench } from 'lucide-react';
import { apiFetch } from '@/lib/api-fetch';
import { useLanguage } from '@/hooks/use-language';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';
import type { TranslationKeys } from '@/i18n';

function dualTsClient(iso: string | Date | null | undefined): string {
  if (!iso) return '—';
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

interface MonEntry {
  ts: string;
  level: string;
  tag: string;
  channel: string;
  kind: string;
  stage: string;
  message: string;
  data?: Record<string, unknown>;
}

interface MonSummary {
  total: number;
  last24h: number;
  byKind: Record<string, number>;
  byLevel: Record<string, number>;
  errors24h: number;
  warnings24h: number;
  lastEventTs: string | null;
}

function unwrapData<T>(body: unknown): T | null {
  if (body && typeof body === 'object' && 'data' in (body as Record<string, unknown>)) {
    return ((body as Record<string, unknown>).data as T) ?? null;
  }
  return (body as T) ?? null;
}

const KINDS = ['maintenance', 'connection', 'loadtest', 'backup', 'restore', 'push', 'e2e'] as const;

const KIND_BADGE: Record<string, string> = {
  maintenance: 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900',
  connection: 'bg-rose-50 text-rose-700 border-rose-200 dark:bg-rose-950/40 dark:text-rose-300 dark:border-rose-900',
  loadtest: 'bg-cyan-50 text-cyan-700 border-cyan-200 dark:bg-cyan-950/40 dark:text-cyan-300 dark:border-cyan-900',
  backup: 'bg-emerald-50 text-emerald-700 border-emerald-200 dark:bg-emerald-950/40 dark:text-emerald-300 dark:border-emerald-900',
  restore: 'bg-teal-50 text-teal-700 border-teal-200 dark:bg-teal-950/40 dark:text-teal-300 dark:border-teal-900',
  push: 'bg-teal-50 text-teal-700 border-teal-200 dark:bg-teal-950/40 dark:text-teal-300 dark:border-teal-900',
  e2e: 'bg-violet-50 text-violet-700 border-violet-200 dark:bg-violet-950/40 dark:text-violet-300 dark:border-violet-900',
};

export function AdminMonitoringLogsSection() {
  const { t } = useLanguage();
  const [payload, setPayload] = useState<{ entries: MonEntry[]; summary: MonSummary | null; truncated: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [kind, setKind] = useState('all');
  const [detail, setDetail] = useState<MonEntry | null>(null);
  const [detailData, setDetailData] = useState('');
  const [copied, setCopied] = useState(false);

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const p = new URLSearchParams();
      p.set('limit', '400');
      if (kind !== 'all') p.set('kind', kind);
      const res = await apiFetch(`/api/logs/monitoring?${p.toString()}`);
      const body = await res.json().catch(() => null);
      const data = res.ok ? unwrapData<{ entries?: MonEntry[]; summary?: MonSummary; truncated?: boolean }>(body) : null;
      if (data) setPayload({ entries: data.entries ?? [], summary: data.summary ?? null, truncated: !!data.truncated });
    } catch {
      /* keep the last payload */
    } finally {
      setLoading(false);
    }
  }, [kind]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Light auto-refresh while visible (45s — paused while hidden in Keep-Alive LRU).
  const currentView = useAppStore((s) => s.currentView);
  useEffect(() => {
    if (currentView !== 'admin-logs-manager') return;
    const id = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      fetchData();
    }, 45_000);
    return () => clearInterval(id);
  }, [fetchData, currentView]);

  const openDetail = (e: MonEntry) => {
    setDetail(e);
    setDetailData(JSON.stringify(e, null, 2));
  };

  const doCopy = async (text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch { /* non-fatal */ }
  };

  const summary = payload?.summary;
  const entries = payload?.entries ?? [];
  const kindLabel = (k: string) => {
    const key = `monKind.${k}` as TranslationKeys;
    const label = t(key);
    return label === key ? k : label;
  };

  return (
    <div className="space-y-4">
      {/* KPI tiles */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card>
          <CardContent className="pt-4 pb-3 px-4">
            <p className="text-[11px] text-muted-foreground">{t('monLogsTitle' as TranslationKeys)}</p>
            <p className="text-2xl font-bold" dir="ltr">{summary?.total ?? 0}</p>
            <p className="text-[10px] text-muted-foreground mt-0.5" dir="ltr">24h: {summary?.last24h ?? 0}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4 pb-3 px-4">
            <p className="text-[11px] text-muted-foreground">{t('monKind.connection' as TranslationKeys)}</p>
            <p className={cn('text-2xl font-bold', (summary?.byKind?.connection ?? 0) > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-muted-foreground/40')} dir="ltr">{summary?.byKind?.connection ?? 0}</p>
            <p className="text-[10px] text-muted-foreground mt-0.5">{t('perfMon.conn.unexpected' as TranslationKeys)}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4 pb-3 px-4">
            <p className="text-[11px] text-muted-foreground">{t('monKind.backup' as TranslationKeys)}</p>
            <p className="text-2xl font-bold text-emerald-600 dark:text-emerald-400" dir="ltr">{summary?.byKind?.backup ?? 0}</p>
            <p className="text-[10px] text-muted-foreground mt-0.5" dir="ltr">{t('monKind.loadtest' as TranslationKeys)}: {summary?.byKind?.loadtest ?? 0}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4 pb-3 px-4">
            <p className="text-[11px] text-muted-foreground">{t('perfMon.kpi.errors5xx' as TranslationKeys)} / warn · 24h</p>
            <p className={cn('text-2xl font-bold', (summary?.errors24h ?? 0) > 0 ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400')} dir="ltr">{summary?.errors24h ?? 0} / {summary?.warnings24h ?? 0}</p>
            <p className="text-[10px] text-muted-foreground mt-0.5" dir="ltr">{summary?.lastEventTs ? dualTsClient(summary.lastEventTs) : '—'}</p>
          </CardContent>
        </Card>
      </div>

      {/* Header + filter */}
      <Card>
        <CardHeader className="pb-2">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-teal-100 to-emerald-100 dark:from-teal-900/40 dark:to-emerald-900/30 flex items-center justify-center shrink-0">
              <Gauge className="h-4 w-4 text-teal-600 dark:text-teal-400" />
            </div>
            <div className="flex-1 min-w-0">
              <CardTitle className="text-sm">{t('monLogsTitle' as TranslationKeys)}</CardTitle>
              <CardDescription className="text-xs">{t('monLogsDesc' as TranslationKeys)}</CardDescription>
            </div>
            <Button variant="outline" size="sm" onClick={fetchData} disabled={loading} className="shrink-0">
              {loading ? <Loader2 className="h-4 w-4 animate-spin me-1" /> : <RefreshCw className="h-4 w-4 me-1" />}
              {t('homeStatsRefresh' as TranslationKeys)}
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex items-center gap-2 flex-wrap">
            <Select value={kind} onValueChange={setKind}>
              <SelectTrigger className="w-[200px] h-8 text-xs"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{t('monLogsFilterAll' as TranslationKeys)}</SelectItem>
                {KINDS.map((k) => (
                  <SelectItem key={k} value={k}>{kindLabel(k)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>

          {/* Event list */}
          <div className="rounded-lg border overflow-hidden">
            <div className="max-h-96 overflow-y-auto">
              {entries.length === 0 ? (
                <p className="text-xs text-muted-foreground text-center py-8">
                  {loading ? '…' : t('monLogsEmpty' as TranslationKeys)}
                </p>
              ) : (
                <div className="divide-y">
                  {entries.map((e, i) => (
                    <button
                      key={`${e.ts}-${i}`}
                      type="button"
                      onClick={() => openDetail(e)}
                      className="w-full text-start px-3 py-2 hover:bg-muted/60 transition-colors"
                    >
                      <div className="flex items-center gap-2 flex-wrap text-[11px]">
                        <span className="font-mono text-muted-foreground shrink-0" dir="ltr">{dualTsClient(e.ts)}</span>
                        <Badge variant="outline" className={cn('text-[10px] shrink-0', KIND_BADGE[e.kind] ?? '')} dir="ltr">
                          {kindLabel(e.kind)}
                        </Badge>
                        {e.level === 'error' && (
                          <Badge variant="outline" className="text-[10px] shrink-0 bg-red-50 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-900">error</Badge>
                        )}
                        <span className="text-muted-foreground ms-auto shrink-0 font-mono" dir="ltr">{e.stage}</span>
                      </div>
                      <p className="text-[11px] text-foreground/80 mt-0.5 leading-relaxed">{e.message}</p>
                    </button>
                  ))}
                </div>
              )}
            </div>
          </div>
          {payload?.truncated && (
            <p className="text-[10px] text-muted-foreground" dir="ltr">Window truncated — raise the limit or narrow the filter.</p>
          )}
        </CardContent>
      </Card>

      {/* Detail dialog */}
      <Dialog open={detail !== null} onOpenChange={(open) => { if (!open) setDetail(null); }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm">
              <Wrench className="h-4 w-4" />
              {detail ? kindLabel(detail.kind) : ''}
            </DialogTitle>
            <DialogDescription className="font-mono text-[10px]" dir="ltr">
              {detail ? `${dualTsClient(detail.ts)} · ${detail.stage} · ${detail.level}` : ''}
            </DialogDescription>
          </DialogHeader>
          {detail && (
            <div className="space-y-3">
              <p className="text-[12px] leading-relaxed text-foreground/90">{detail.message}</p>
              {detail.data && Object.keys(detail.data).length > 0 && (
                <div>
                  <p className="text-[11px] font-semibold mb-1">data</p>
                  <pre className="text-[11px] leading-4 font-mono whitespace-pre-wrap break-all bg-muted/50 rounded-lg p-3 max-h-44 overflow-y-auto border" dir="ltr">
                    {JSON.stringify(detail.data, null, 2)}
                  </pre>
                </div>
              )}
              <div className="flex justify-end">
                <Button variant="outline" size="sm" onClick={() => void doCopy(detailData)}>
                  {copied ? <Check className="h-3.5 w-3.5 me-1" /> : <Copy className="h-3.5 w-3.5 me-1" />}
                  {t('logsManagerCopyFp' as TranslationKeys)}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
