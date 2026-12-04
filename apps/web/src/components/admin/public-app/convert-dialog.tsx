'use client';

/**
 * convert-dialog (0.6.147) — AAB → UNIVERSAL SIDELOAD APK conversion dialog.
 *
 * The Play-upload bundle (.aab) is NOT installable outside Google Play. This
 * dialog drives the server-side conversion job (Google's bundletool,
 * lib/aab-convert.ts) that merges the bundle into ONE signed universal APK:
 *
 *   1. POST /api/app-versions/convert-bundle { storageKey }  → starts the job
 *   2. GET  /api/app-versions/convert-jobs/:id               → polled every 2s
 *   3. POST /api/app-versions/convert-jobs/:id/cancel        → admin abort
 *
 * The RESULT lands in mobile/release/apk/ as
 * android-<version>-<ts>-universal-sideload.apk — deliberately NOT linked to
 * an AppVersion row (it is a TEST artifact; activating it over the real
 * release APK stays an explicit action). From here the admin can DOWNLOAD it
 * (sideload + check whether the payment module survived the Play edition) or
 * ACTIVATE it directly (activate-file flow).
 *
 * Shared by the Installers tab (per-row action on .aab files) and the
 * Versions tab (Play Bundle rows with a binary attached).
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api-fetch';
import { downloadAdminStorageFile } from '@/lib/admin-download';
import { useLanguage } from '@/hooks/use-language';
import { toast } from 'sonner';
import {
  RefreshCw,
  Download,
  Loader2,
  CheckCircle2,
  XCircle,
  Ban,
  FileArchive,
  Info,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { formatFileSize } from './shared';

/** Poll cadence for the job status endpoint. */
const POLL_MS = 2_000;

interface ConvertJobView {
  id: string;
  status: 'running' | 'success' | 'failed' | 'cancelled';
  step: 'queued' | 'resolve' | 'bundletool' | 'extract' | 'register' | 'done';
  sourceKey: string;
  sourceName: string;
  version: string | null;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  logTail: string[];
  result: {
    storageKey: string;
    fileName: string;
    sizeBytes: number;
    sha256: string;
    appVersionId: string | null;
    signature: { ok: boolean; status: string; reason?: string; tool?: string } | null;
  } | null;
}

export interface ConvertSource {
  /** Bucket-relative key of the .aab file (what the server resolves). */
  storageKey: string;
  /** Original display name (dialog header). */
  name: string;
  /** Known bundle version (from the linked row or the name parse). */
  version?: string | null;
}

interface ConvertDialogProps {
  source: ConvertSource | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Called after a successful conversion (refresh lists). */
  onConverted?: () => void | Promise<void>;
}

export function ConvertDialog({ source, open, onOpenChange, onConverted }: ConvertDialogProps) {
  const { t } = useLanguage();

  const [job, setJob] = useState<ConvertJobView | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [downloading, setDownloading] = useState(false);
  const [activating, setActivating] = useState(false);
  const pollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const stopPolling = useCallback(() => {
    if (pollRef.current) {
      clearInterval(pollRef.current);
      pollRef.current = null;
    }
  }, []);

  const pollOnce = useCallback(async (jobId: string) => {
    try {
      const res = await apiFetch(`/api/app-versions/convert-jobs/${jobId}`);
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success && data.job) {
        setJob(data.job as ConvertJobView);
        if (data.job.status !== 'running') {
          stopPolling();
          if (data.job.status === 'success') {
            toast.success(t('publicAppConvertSuccess'));
            void onConverted?.();
          }
        }
      } else {
        // 404 = the server process restarted and the job is gone.
        stopPolling();
        setStartError(data?.error || `HTTP ${res.status}`);
      }
    } catch {
      /* transient network error — keep polling */
    }
  }, [stopPolling, t, onConverted]);

  const startConversion = useCallback(async (storageKey: string) => {
    setStarting(true);
    setStartError(null);
    setJob(null);
    try {
      const res = await apiFetch('/api/app-versions/convert-bundle', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ storageKey }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success && data.jobId) {
        setJob(data.job as ConvertJobView);
        stopPolling();
        pollRef.current = setInterval(() => void pollOnce(data.jobId as string), POLL_MS);
      } else {
        setStartError(data?.error || `HTTP ${res.status}`);
      }
    } catch (err) {
      setStartError(err instanceof Error ? err.message : 'Network error');
    } finally {
      setStarting(false);
    }
  }, [pollOnce, stopPolling]);

  // (Re)start the job every time the dialog opens with a source.
  useEffect(() => {
    if (open && source?.storageKey) {
      void startConversion(source.storageKey);
    }
    if (!open) {
      stopPolling();
    }
    return stopPolling;
  }, [open, source?.storageKey, startConversion, stopPolling]);

  const cancelJob = useCallback(async () => {
    if (!job) return;
    try {
      const res = await apiFetch(`/api/app-versions/convert-jobs/${job.id}/cancel`, { method: 'POST' });
      if (!res.ok) {
        const data = await res.json().catch(() => null);
        toast.error(t('publicAppConvertFailed'), { description: data?.error || `HTTP ${res.status}` });
      }
      await pollOnce(job.id);
    } catch (err) {
      toast.error(t('publicAppConvertFailed'), { description: err instanceof Error ? err.message : undefined });
    }
  }, [job, pollOnce, t]);

  const downloadResult = useCallback(async () => {
    if (!job?.result) return;
    setDownloading(true);
    const res = await downloadAdminStorageFile(`app-versions/${job.result.storageKey}`, job.result.fileName);
    setDownloading(false);
    if (!res.ok) toast.error(t('publicAppDownloadFailed'), { description: res.error });
  }, [job, t]);

  const activateResult = useCallback(async () => {
    if (!job?.result) return;
    setActivating(true);
    try {
      const res = await apiFetch('/api/app-versions/activate-file', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ storagePath: job.result.storageKey }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        toast.success(t('publicAppActivateDone'));
        void onConverted?.();
      } else {
        toast.error(t('publicAppActivateFailed'), { description: data?.error || `HTTP ${res.status}` });
      }
    } catch (err) {
      toast.error(t('publicAppActivateFailed'), { description: err instanceof Error ? err.message : undefined });
    } finally {
      setActivating(false);
    }
  }, [job, onConverted, t]);

  const running = !!job && job.status === 'running';
  const succeeded = job?.status === 'success' && !!job.result;
  const failed = job?.status === 'failed' || job?.status === 'cancelled';
  const lastLog = job?.logTail.slice(-8) ?? [];

  return (
    <Dialog open={open} onOpenChange={(o) => { if (!starting && !running) onOpenChange(o); }}>
      <DialogContent className="max-w-xl max-h-[90vh] overflow-y-auto custom-scrollbar">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-base">
            <FileArchive className="h-4 w-4 text-primary" />
            {t('publicAppConvertTitle')}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {source ? (
              <span className="font-mono" dir="ltr">{source.name}</span>
            ) : (
              t('publicAppConvertDesc')
            )}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-3">
          {/* Info banner */}
          <div className="flex items-start gap-2 rounded-lg border bg-muted/40 p-3">
            <Info className="h-3.5 w-3.5 mt-0.5 shrink-0 text-muted-foreground" />
            <p className="text-xs text-muted-foreground">{t('publicAppConvertNote')}</p>
          </div>

          {/* Starting / starting error */}
          {starting && (
            <div className="flex items-center gap-2 text-sm text-muted-foreground py-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              {t('publicAppConvertRunning')}
            </div>
          )}
          {startError && !job && (
            <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3">
              <XCircle className="h-4 w-4 mt-0.5 shrink-0 text-destructive" />
              <div className="min-w-0">
                <p className="text-sm font-medium text-destructive">{t('publicAppConvertFailed')}</p>
                <p className="text-xs text-muted-foreground break-words" dir="ltr">{startError}</p>
              </div>
            </div>
          )}

          {/* Live job progress */}
          {job && (
            <div className="space-y-2 rounded-lg border p-3">
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  {running ? (
                    <Loader2 className="h-4 w-4 animate-spin text-primary shrink-0" />
                  ) : succeeded ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                  ) : (
                    <XCircle className="h-4 w-4 text-destructive shrink-0" />
                  )}
                  <span className="text-sm font-medium truncate">
                    {running
                      ? t(`publicAppConvertStep_${job.step === 'done' ? 'register' : job.step}` as Parameters<typeof t>[0])
                      : succeeded
                        ? t('publicAppConvertSuccess')
                        : failed
                          ? t('publicAppConvertFailed')
                          : job.status}
                  </span>
                </div>
                {running && (
                  <Button variant="outline" size="sm" className="h-8 text-xs shrink-0" onClick={() => void cancelJob()}>
                    <Ban className="h-3.5 w-3.5" />
                    {t('publicAppConvertCancel')}
                  </Button>
                )}
              </div>
              {failed && job.error && (
                <p className="text-xs text-destructive break-words" dir="ltr">{job.error}</p>
              )}
              {/* Log tail (bounded scroll) */}
              {lastLog.length > 0 && (
                <div className="max-h-36 overflow-y-auto custom-scrollbar rounded-md bg-muted/60 p-2" dir="ltr">
                  {lastLog.map((line, i) => (
                    <p key={`${i}-${line.slice(0, 12)}`} className="text-[11px] font-mono whitespace-pre-wrap break-all text-muted-foreground">
                      {line}
                    </p>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* Success result card */}
          {succeeded && job?.result && (
            <div className="space-y-2 rounded-lg border border-emerald-600/30 bg-emerald-500/5 p-3">
              <div className="flex items-center gap-2 min-w-0">
                <CheckCircle2 className="h-4 w-4 text-emerald-600 shrink-0" />
                <span className="text-xs font-mono truncate" dir="ltr" title={job.result.fileName}>
                  {job.result.fileName}
                </span>
                <Badge variant="secondary" className="text-[10px] h-4 px-1.5 rounded-full shrink-0">
                  {formatFileSize(job.result.sizeBytes)}
                </Badge>
              </div>
              <p className="text-[11px] text-muted-foreground font-mono break-all" dir="ltr">
                {job.result.storageKey}
              </p>
              {job.result.signature && (
                <p className={`text-[11px] ${job.result.signature.ok ? 'text-muted-foreground' : 'text-destructive'}`}>
                  {t('publicAppConvertSignature')}: {job.result.signature.status}
                  {job.result.signature.reason ? ` — ${job.result.signature.reason}` : ''}
                </p>
              )}
            </div>
          )}
        </div>

        <DialogFooter className="flex flex-col-reverse sm:flex-row gap-2">
          <Button
            variant="outline"
            className="h-10"
            disabled={starting || running || downloading || activating}
            onClick={() => onOpenChange(false)}
          >
            {t('publicAppCancel')}
          </Button>
          {succeeded && job?.result && (
            <>
              <Button
                variant="outline"
                className="h-10"
                disabled={downloading || activating}
                onClick={() => void activateResult()}
              >
                {activating ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                {t('publicAppConvertActivate')}
              </Button>
              <Button className="h-10" disabled={downloading || activating} onClick={() => void downloadResult()}>
                {downloading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                {t('publicAppConvertDownload')}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
