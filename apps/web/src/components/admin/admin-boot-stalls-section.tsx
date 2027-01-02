'use client';

/**
 * AdminBootStallsSection — the Logs Manager "Boot Stalls" tab (0.6.151).
 *
 * WHY: the recurring "stuck at loading" investigation used to start from
 * ZERO server-side data — the 0.6.148 client pipeline POSTs every stuck boot
 * to /api/diagnostics/boot-stall and the API wrote it to the vault, but no
 * surface ever READ it back (the export had no boot-stalls type either).
 * This tab closes the loop: KPI verdict split (client-side chunk/hydration vs
 * server unreachable), the dead-chunk 404 deploy fingerprint, and the full
 * report list with a detail view. The export button reuses the unified
 * composer with the dedicated 'boot-stalls' scope.
 *
 * Data: GET /api/logs/boot-stalls (SUPER_ADMIN, vault ndjson read).
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAppStore } from '@/store/use-app-store';
import { Check, Copy, Hourglass, Loader2, RefreshCw } from 'lucide-react';
import { apiFetch } from '@/lib/api-fetch';
import { useLanguage } from '@/hooks/use-language';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { cn } from '@/lib/utils';

/** Local wall-clock rendering of a UTC ISO ts (mirrors the manager helper). */
function dualTsClient(iso: string | Date | null | undefined): string {
  if (!iso) return '—';
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return String(iso);
  return d.toLocaleString(undefined, { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

interface BootStallEntry {
  ts: string;
  reason?: string;
  appVersion?: string;
  bootReloads?: number;
  online?: boolean;
  viewState?: string;
  sessionState?: string;
  pageMs?: number;
  ua?: string;
  href?: string;
  apiHealth?: { ok?: boolean; status?: number | null; ms?: number | null; error?: string; verdict?: string };
  chunkFail?: { url?: string; message?: string; status?: number | null; at?: string } | null;
  events?: Array<{ ev?: string; ms?: number; d?: unknown }>;
}

interface BootStallSummary {
  total: number;
  last24h: number;
  healthOk: number;
  healthDown: number;
  chunk404: number;
  byReason: Record<string, number>;
  byVersion: Record<string, number>;
}

function unwrapData<T>(body: unknown): T | null {
  if (body && typeof body === 'object' && 'data' in (body as Record<string, unknown>)) {
    return ((body as Record<string, unknown>).data as T) ?? null;
  }
  return (body as T) ?? null;
}

const REASONS = ['boot-timeout', 'boot-gate:max-wait-elapsed', 'boot-gate:db-not-ready'] as const;

export function AdminBootStallsSection() {
  const { lang } = useLanguage();
  const [payload, setPayload] = useState<{ entries: BootStallEntry[]; summary: BootStallSummary | null; truncated: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [reason, setReason] = useState('all');
  const [health, setHealth] = useState('all');
  const [q, setQ] = useState('');
  const [qLive, setQLive] = useState('');
  const [detail, setDetail] = useState<BootStallEntry | null>(null);
  const [detailData, setDetailData] = useState('');
  const [copied, setCopied] = useState(false);

  const fetchData = useCallback(async () => {
    setLoading(true);
    try {
      const p = new URLSearchParams();
      p.set('limit', '400');
      if (reason !== 'all') p.set('reason', reason);
      if (health !== 'all') p.set('health', health);
      if (q.trim()) p.set('q', q.trim());
      const res = await apiFetch(`/api/logs/boot-stalls?${p.toString()}`);
      const body = await res.json().catch(() => null);
      const data = res.ok ? unwrapData<{ entries?: BootStallEntry[]; summary?: BootStallSummary; truncated?: boolean }>(body) : null;
      if (data) setPayload({ entries: data.entries ?? [], summary: data.summary ?? null, truncated: !!data.truncated });
    } catch {
      /* keep the last payload */
    } finally {
      setLoading(false);
    }
  }, [reason, health, q]);

  // Debounced search.
  useEffect(() => {
    const id = setTimeout(() => setQ(qLive), 350);
    return () => clearTimeout(id);
  }, [qLive]);

  useEffect(() => {
    fetchData();
  }, [fetchData]);

  // Light auto-refresh while visible (60s — paused while hidden in Keep-Alive LRU).
  const currentView = useAppStore((s) => s.currentView);
  useEffect(() => {
    if (currentView !== 'admin-logs-manager') return;
    const id = setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      fetchData();
    }, 60_000);
    return () => clearInterval(id);
  }, [fetchData, currentView]);

  const openDetail = (e: BootStallEntry) => {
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
  const topReasons = useMemo(
    () => Object.entries(summary?.byReason ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 4),
    [summary],
  );
  const topVersions = useMemo(
    () => Object.entries(summary?.byVersion ?? {}).sort((a, b) => b[1] - a[1]).slice(0, 5),
    [summary],
  );

  return (
    <div className="space-y-4">
      {/* KPI tiles — the verdict split IS the diagnosis. */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <Card>
          <CardContent className="pt-4 pb-3 px-4">
            <p className="text-[11px] text-muted-foreground">Stall reports</p>
            <p className="text-2xl font-bold" dir="ltr">{summary?.total ?? 0}</p>
            <p className="text-[10px] text-muted-foreground mt-0.5" dir="ltr">24h: {summary?.last24h ?? 0}</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4 pb-3 px-4">
            <p className="text-[11px] text-muted-foreground">Client-side (health OK)</p>
            <p className={cn('text-2xl font-bold', (summary?.healthOk ?? 0) > 0 ? 'text-amber-600 dark:text-amber-400' : 'text-muted-foreground/40')} dir="ltr">{summary?.healthOk ?? 0}</p>
            <p className="text-[10px] text-muted-foreground mt-0.5">chunk / hydration / render</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4 pb-3 px-4">
            <p className="text-[11px] text-muted-foreground">Server-side (health DOWN)</p>
            <p className={cn('text-2xl font-bold', (summary?.healthDown ?? 0) > 0 ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400')} dir="ltr">{summary?.healthDown ?? 0}</p>
            <p className="text-[10px] text-muted-foreground mt-0.5">unreachable / degraded</p>
          </CardContent>
        </Card>
        <Card>
          <CardContent className="pt-4 pb-3 px-4">
            <p className="text-[11px] text-muted-foreground">Dead-chunk 404 (deploy fingerprint)</p>
            <p className={cn('text-2xl font-bold', (summary?.chunk404 ?? 0) > 0 ? 'text-red-600 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400')} dir="ltr">{summary?.chunk404 ?? 0}</p>
            <p className="text-[10px] text-muted-foreground mt-0.5">build swapped mid-session</p>
          </CardContent>
        </Card>
      </div>

      {/* Header + filters */}
      <Card>
        <CardHeader className="pb-2">
          <div className="flex items-center gap-2 flex-wrap">
            <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-rose-100 to-amber-100 dark:from-rose-900/40 dark:to-amber-900/30 flex items-center justify-center shrink-0">
              <Hourglass className="h-4 w-4 text-rose-600 dark:text-rose-400" />
            </div>
            <div className="flex-1 min-w-0">
              <CardTitle className="text-sm">Boot-stall reports (stuck loading)</CardTitle>
              <CardDescription className="text-xs">
                Every boot that never finished within ~12s reports itself — reason, health verdict and the dead chunk that caused it
              </CardDescription>
            </div>
            <Button variant="outline" size="sm" onClick={fetchData} disabled={loading} className="shrink-0">
              {loading ? <Loader2 className="h-4 w-4 animate-spin me-1" /> : <RefreshCw className="h-4 w-4 me-1" />}
              Refresh
            </Button>
          </div>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex items-center gap-2 flex-wrap">
            <Select value={reason} onValueChange={setReason}>
              <SelectTrigger className="w-[190px] h-8 text-xs"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">{lang === 'ar' ? 'كل الأسباب' : lang === 'fr' ? 'Toutes les causes' : 'All reasons'}</SelectItem>
                {REASONS.map((r) => (
                  <SelectItem key={r} value={r}>{r}</SelectItem>
                ))}
                {topReasons.filter(([r]) => !(REASONS as readonly string[]).includes(r)).map(([r]) => (
                  <SelectItem key={r} value={r}>{r}</SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select value={health} onValueChange={setHealth}>
              <SelectTrigger className="w-[150px] h-8 text-xs"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="all">Health: all</SelectItem>
                <SelectItem value="ok">Health OK</SelectItem>
                <SelectItem value="down">Health DOWN</SelectItem>
              </SelectContent>
            </Select>
            <Input
              value={qLive}
              onChange={(e) => setQLive(e.target.value)}
              placeholder="Search version, uid, chunk URL…"
              className="h-8 flex-1 min-w-[160px] text-xs"
              dir="ltr"
            />
            {topVersions.length > 0 && (
              <div className="flex items-center gap-1 flex-wrap">
                {topVersions.map(([v, n]) => (
                  <Badge key={v} variant="outline" className="text-[10px]" dir="ltr">v{v}: {n}</Badge>
                ))}
              </div>
            )}
          </div>

          {/* Report list */}
          <div className="rounded-lg border overflow-hidden">
            <div className="max-h-96 overflow-y-auto">
              {entries.length === 0 ? (
                <p className="text-xs text-muted-foreground text-center py-8">
                  {loading ? 'Loading…' : 'No stall reports in this window — boots are finishing.'}
                </p>
              ) : (
                <div className="divide-y">
                  {entries.map((e, i) => {
                    const h = e.apiHealth ?? {};
                    const cf = e.chunkFail;
                    return (
                      <button
                        key={`${e.ts}-${i}`}
                        type="button"
                        onClick={() => openDetail(e)}
                        className="w-full text-start px-3 py-2 hover:bg-muted/60 transition-colors"
                      >
                        <div className="flex items-center gap-2 flex-wrap text-[11px]">
                          <span className="font-mono text-muted-foreground shrink-0" dir="ltr">{dualTsClient(e.ts)}</span>
                          <Badge variant="outline" className={cn('text-[10px] shrink-0', h.ok === false ? 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-900' : h.ok === true ? 'bg-amber-50 text-amber-700 border-amber-200 dark:bg-amber-950/40 dark:text-amber-300 dark:border-amber-900' : 'bg-muted text-muted-foreground')}>
                            {h.ok === true ? 'client-side' : h.ok === false ? 'server-down' : 'unprobed'}
                          </Badge>
                          <Badge variant="outline" className="text-[10px] shrink-0" dir="ltr">{e.reason ?? '?'}</Badge>
                          {cf?.url && (
                            <Badge variant="outline" className={cn('text-[10px] shrink-0 font-mono', cf.status === 404 ? 'bg-red-50 text-red-700 border-red-200 dark:bg-red-950/40 dark:text-red-300 dark:border-red-900' : '')} dir="ltr">
                              chunk{cf.status ? ` · ${cf.status}` : ''}
                            </Badge>
                          )}
                          <span className="text-muted-foreground ms-auto shrink-0" dir="ltr">v{e.appVersion ?? '?'} · reloads {e.bootReloads ?? 0} · {e.viewState ?? '?'}</span>
                        </div>
                        {cf?.url && (
                          <p className="font-mono text-[10px] text-muted-foreground mt-1 truncate" dir="ltr">{cf.url}</p>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
          {payload?.truncated && (
            <p className="text-[10px] text-muted-foreground" dir="ltr">Window truncated — raise the limit or narrow the filters to see older reports.</p>
          )}
        </CardContent>
      </Card>

      {/* Detail dialog */}
      <Dialog open={detail !== null} onOpenChange={(open) => { if (!open) setDetail(null); }}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm">
              <Hourglass className="h-4 w-4" />
              {detail?.reason ?? 'boot stall'}
            </DialogTitle>
            <DialogDescription className="font-mono text-[10px]" dir="ltr">
              {detail ? dualTsClient(detail.ts) : ''}{detail?.appVersion ? ` · v${detail.appVersion}` : ''}
            </DialogDescription>
          </DialogHeader>
          {detail && (
            <div className="space-y-3">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
                <div className="rounded-lg border p-2">
                  <span className="text-muted-foreground">health</span>
                  <p className="font-medium" dir="ltr">{detail.apiHealth?.ok === true ? `OK (${detail.apiHealth.status ?? 200})` : detail.apiHealth?.ok === false ? 'DOWN' : 'unprobed'}{detail.apiHealth?.ms != null ? ` · ${detail.apiHealth.ms}ms` : ''}</p>
                </div>
                <div className="rounded-lg border p-2">
                  <span className="text-muted-foreground">reloads</span>
                  <p className="font-medium" dir="ltr">{detail.bootReloads ?? 0}</p>
                </div>
                <div className="rounded-lg border p-2">
                  <span className="text-muted-foreground">{lang === 'ar' ? 'الحالة / الجلسة' : lang === 'fr' ? 'Vue / Session' : 'View / session'}</span>
                  <p className="font-medium truncate" dir="ltr">{detail.viewState ?? '?'} / {detail.sessionState ?? '?'}</p>
                </div>
                <div className="rounded-lg border p-2">
                  <span className="text-muted-foreground">{lang === 'ar' ? 'عمر الصفحة' : lang === 'fr' ? 'Âge de la page' : 'Page age'}</span>
                  <p className="font-medium" dir="ltr">{detail.pageMs != null ? `${Math.round(detail.pageMs / 1000)}s` : '?'}</p>
                </div>
              </div>
              {detail.chunkFail?.url && (
                <div className="rounded-lg border border-red-200 dark:border-red-900 bg-red-50/50 dark:bg-red-950/20 p-2">
                  <span className="text-[11px] font-medium text-red-700 dark:text-red-300">
                    {lang === 'ar' ? 'ملف Chunk مفقود' : lang === 'fr' ? 'Chunk manquant' : 'Dead chunk'}
                    {detail.chunkFail.status ? ` — HTTP ${detail.chunkFail.status}` : ''}
                  </span>
                  <p className="font-mono text-[10px] text-red-700 dark:text-red-300 mt-1 break-all" dir="ltr">{detail.chunkFail.url}</p>
                  <p className="font-mono text-[10px] text-red-600/80 dark:text-red-400/80 mt-0.5 break-all" dir="ltr">{detail.chunkFail.message}</p>
                </div>
              )}
              <div>
                <p className="text-[11px] font-semibold mb-1">{lang === 'ar' ? 'الخط الزمني لأحداث الإقلاع' : lang === 'fr' ? 'Chronologie du démarrage' : 'Boot event timeline'}</p>
                <pre className="text-[11px] leading-4 font-mono whitespace-pre-wrap break-all bg-muted/50 rounded-lg p-3 max-h-44 overflow-y-auto border" dir="ltr">
                  {(detail.events ?? []).map((ev) => `+${ev.ms ?? 0}ms ${ev.ev}${ev.d ? ` ${JSON.stringify(ev.d).slice(0, 160)}` : ''}`).join('\n') || '(no events captured)'}
                </pre>
              </div>
              <div>
                <p className="text-[11px] font-semibold mb-1">{lang === 'ar' ? 'التقرير الكامل' : lang === 'fr' ? 'Rapport complet' : 'Full report'}</p>
                <pre className="text-[10px] leading-4 font-mono whitespace-pre-wrap break-all bg-muted/50 rounded-lg p-3 max-h-56 overflow-y-auto border" dir="ltr">{detailData}</pre>
              </div>
              <div className="flex justify-end">
                <Button variant="outline" size="sm" onClick={() => void doCopy(detailData)}>
                  {copied ? <Check className="h-3.5 w-3.5 me-1" /> : <Copy className="h-3.5 w-3.5 me-1" />}
                  {lang === 'ar' ? 'نسخ التقرير' : lang === 'fr' ? 'Copier le rapport' : 'Copy report'}
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
