'use client';

/**
 * TAB 2 — App Signing (0.6.133).
 *
 * The admin uploads the ANDROID SIGNING KEYSTORE (+ its passwords) used to
 * sign every generated release artifact — the Android App Bundle (AAB) and
 * the release APK. The key is stored on the server next to the Android
 * project (uploaded-signing/release-key.<ext> + blasti-release-signing.json)
 * where `bun run mobile:aab:release` / `mobile:apk:release` pick it up via
 * app/build.gradle — priority: uploaded key > CI env > stable keystore.
 *
 * Server contract (apps/api/src/routes/app-signing.ts):
 *   GET    /api/app-signing  → status (metadata only — secrets NEVER return)
 *   POST   /api/app-signing  → multipart: file + storePassword + keyAlias
 *                            + keyPassword? + storeType?  (verified via keytool)
 *   DELETE /api/app-signing  → remove key + config (release falls back to stable)
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@/lib/api-fetch';
import { useLanguage } from '@/hooks/use-language';
import { toast } from 'sonner';
import { motion } from 'framer-motion';
import {
  KeyRound,
  ShieldCheck,
  ShieldAlert,
  Upload,
  Trash2,
  RefreshCw,
  Loader2,
  FileArchive,
  AlertTriangle,
  Info,
  Terminal,
  CheckCircle2,
  Inbox,
  XCircle,
  Hammer,
  Cpu,
  Coffee,
  Layers,
  ScrollText,
  X,
  PackageCheck,
  MonitorSmartphone,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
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
  formatFileSize,
  formatDateTime,
} from './shared';

interface SigningStatus {
  configured: boolean;
  signing: {
    fileName: string;
    storedAs: string;
    fileSize: number | null;
    storeType: string;
    keyAlias: string;
    storePasswordSet: boolean;
    keyPasswordSet: boolean;
    sha256: string | null;
    verified: boolean | null;
    updatedAt: string | null;
  } | null;
  buildSource: 'uploaded' | 'env' | 'stable' | 'none';
  stableKeyPresent: boolean;
  keytoolAvailable: boolean;
  /** 0.6.136 — exact one-command fix when keytool (i.e. the JDK) is missing. */
  setupHint: string;
  /** 0.6.137 — security audit block (hardened key storage state). */
  security?: {
    encryptedAtRest: boolean;
    keystoreOutsideRepo: boolean;
    keystoreDir: string;
    masterKeySource: 'env' | 'file' | 'none';
    masterKeyPath: string;
    permissions: { keystore: string | null; config: string | null; masterKey: string | null };
    warnings: string[];
  };
  /** 0.6.137 — non-fatal migration notes (e.g. plaintext → encrypted). */
  migrationWarnings?: string[];
}

/** 0.6.134 — GET /api/app-builds payload (server-side release builder). */
interface BuildArtifactInfo {
  platform: 'android-bundle' | 'android';
  fileName: string;
  storageKey: string;
  sizeBytes: number;
  sha256: string;
  appVersionId: string | null;
  created: boolean;
}

interface BuildJobInfo {
  id: string;
  status: 'running' | 'success' | 'failed' | 'cancelled';
  step: 'queued' | 'precheck' | 'web-export' | 'cap-sync' | 'gradle' | 'register' | 'done';
  version: string;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  logTail: string[];
  artifacts: BuildArtifactInfo[];
  signingSource: 'uploaded' | 'stable' | 'none';
}

interface BuildStatusPayload {
  job: BuildJobInfo | null;
  building: boolean;
  prechecks: {
    signingSource: 'uploaded' | 'stable' | 'none';
    signingVerified: boolean | null;
    javaAvailable: boolean;
    sdkAvailable: boolean;
    keytoolAvailable: boolean;
    gradleWrapperAvailable: boolean;
    repoRoot: string;
    mobileVersion: string | null;
    /** Exact one-command fix when java/sdk/keytool are missing (0.6.136). */
    setupHint: string;
  };
}

/** Ordered step labels — the current step lights up while running. */
const BUILD_STEPS: Array<{ key: BuildJobInfo['step']; i18nKey: Parameters<ReturnType<typeof useLanguage>['t']>[0] }> = [
  { key: 'queued', i18nKey: 'buildStepQueued' },
  { key: 'precheck', i18nKey: 'buildStepPrecheck' },
  { key: 'web-export', i18nKey: 'buildStepWebExport' },
  { key: 'cap-sync', i18nKey: 'buildStepCapSync' },
  { key: 'gradle', i18nKey: 'buildStepGradle' },
  { key: 'register', i18nKey: 'buildStepRegister' },
  { key: 'done', i18nKey: 'buildStepDone' },
];

/** Keystore file extension guard — mirrors the server's accepted list. */
const KEY_EXTENSIONS = ['.jks', '.keystore', '.p12'];

export function SigningTab() {
  const { t, lang } = useLanguage();

  // ── Status ──
  const [status, setStatus] = useState<SigningStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);

  const fetchStatus = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    try {
      const res = await apiFetch('/api/app-signing');
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        setStatus(data as SigningStatus);
      } else {
        toast.error(t('signingUploadFailed'), { description: data?.error || `HTTP ${res.status}` });
      }
    } catch (err) {
      toast.error(t('signingUploadFailed'), {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [t]);

  useEffect(() => {
    fetchStatus();
  }, [fetchStatus]);

  // ── Upload form ──
  const [keyFile, setKeyFile] = useState<File | null>(null);
  const [keyAlias, setKeyAlias] = useState('');
  const [storePassword, setStorePassword] = useState('');
  const [keyPassword, setKeyPassword] = useState('');
  const [storeType, setStoreType] = useState<'auto' | 'PKCS12' | 'JKS'>('auto');
  const [dragOver, setDragOver] = useState(false);
  const [saving, setSaving] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const acceptFile = useCallback((file: File) => {
    const lower = file.name.toLowerCase();
    const ext = lower.match(/\.[a-z0-9]+$/)?.[0] || '';
    if (!KEY_EXTENSIONS.includes(ext)) {
      toast.error(t('signingFileAccept'));
      return;
    }
    setKeyFile(file);
  }, [t]);

  const onDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setDragOver(false);
      const dropped = e.dataTransfer.files?.[0];
      if (dropped) acceptFile(dropped);
    },
    [acceptFile],
  );

  const canSave = !!keyFile && keyAlias.trim().length > 0 && storePassword.length > 0 && !saving;

  const submitKey = useCallback(async () => {
    if (!keyFile || !canSave) {
      toast.error(t('signingMissingFields'));
      return;
    }
    setSaving(true);
    try {
      const form = new FormData();
      form.append('file', keyFile);
      form.append('storePassword', storePassword);
      form.append('keyAlias', keyAlias.trim());
      if (keyPassword) form.append('keyPassword', keyPassword);
      if (storeType !== 'auto') form.append('storeType', storeType);

      // Keystore verification can take a few seconds (keytool pass) — 60s cap.
      const res = await apiFetch('/api/app-signing', { method: 'POST', body: form, timeout: 60_000 });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        toast.success(t('signingUploadDone'), { description: data.message });
        // Reset the secret fields after a successful save.
        setKeyFile(null);
        setStorePassword('');
        setKeyPassword('');
        await fetchStatus(true);
      } else {
        toast.error(t('signingUploadFailed'), { description: data?.error || `HTTP ${res.status}` });
      }
    } catch (err) {
      toast.error(t('signingUploadFailed'), {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setSaving(false);
    }
  }, [keyFile, canSave, storePassword, keyAlias, keyPassword, storeType, fetchStatus, t]);

  // ── Remove ──
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [removing, setRemoving] = useState(false);

  const doRemove = useCallback(async () => {
    setRemoving(true);
    try {
      const res = await apiFetch('/api/app-signing', { method: 'DELETE' });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        toast.success(t('signingRemoved'), { description: data.message });
        await fetchStatus(true);
      } else {
        toast.error(t('signingUploadFailed'), { description: data?.error || `HTTP ${res.status}` });
      }
    } finally {
      setRemoving(false);
      setConfirmRemove(false);
    }
  }, [fetchStatus, t]);

  // ── 0.6.136 — re-verify the STORED key (POST /api/app-signing/verify) ──
  // Covers the "key was uploaded before the server had a JDK" case: once
  // keytool exists (JDK installed via the setup script), one click checks
  // the stored credentials and captures the certificate fingerprint.
  const [verifyingKey, setVerifyingKey] = useState(false);

  const verifyStoredKey = useCallback(async () => {
    setVerifyingKey(true);
    try {
      const res = await apiFetch('/api/app-signing/verify', { method: 'POST', timeout: 60_000 });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        toast.success(t('signingVerifyOk'), { description: data.message });
      } else {
        toast.error(t('signingVerifyFailed'), { description: data?.error || `HTTP ${res.status}` });
      }
      await fetchStatus(true);
    } catch (err) {
      toast.error(t('signingVerifyFailed'), {
        description: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setVerifyingKey(false);
    }
  }, [fetchStatus, t]);

  const buildSourceLabel = (source: SigningStatus['buildSource']): string => {
    switch (source) {
      case 'uploaded': return t('signingBuildSourceUploaded');
      case 'env': return t('signingBuildSourceEnv');
      case 'stable': return t('signingBuildSourceStable');
      default: return source;
    }
  };

  // ── Server-side release build (0.6.134) ──
  const [buildStatus, setBuildStatus] = useState<BuildStatusPayload | null>(null);
  const [startingBuild, setStartingBuild] = useState(false);
  const [cancellingBuild, setCancellingBuild] = useState(false);
  const logBoxRef = useRef<HTMLPreElement>(null);

  const fetchBuildStatus = useCallback(async () => {
    try {
      const res = await apiFetch('/api/app-builds');
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) setBuildStatus(data as BuildStatusPayload);
    } catch { /* status panel is best-effort */ }
  }, []);

  useEffect(() => {
    fetchBuildStatus();
  }, [fetchBuildStatus]);

  // Poll every 3 s while a build is running; auto-scroll the log tail.
  useEffect(() => {
    if (!buildStatus?.building) return;
    const timer = setInterval(fetchBuildStatus, 3_000);
    return () => clearInterval(timer);
  }, [buildStatus?.building, fetchBuildStatus]);

  useEffect(() => {
    if (logBoxRef.current) logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
  }, [buildStatus?.job?.logTail.length]);

  const startBuild = useCallback(async () => {
    setStartingBuild(true);
    try {
      const res = await apiFetch('/api/app-builds', { method: 'POST', timeout: 30_000 });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        toast.success(t('buildStarted'));
        setBuildStatus(data as BuildStatusPayload);
      } else if (res.status === 409) {
        toast.error(t('buildConflict'));
        await fetchBuildStatus();
      } else {
        toast.error(data?.error || `HTTP ${res.status}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setStartingBuild(false);
    }
  }, [fetchBuildStatus, t]);

  const cancelBuild = useCallback(async () => {
    setCancellingBuild(true);
    try {
      const res = await apiFetch('/api/app-builds/cancel', { method: 'POST', timeout: 30_000 });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        toast.info(t('buildCancelled'));
        setBuildStatus(data as BuildStatusPayload);
      } else {
        toast.error(data?.error || `HTTP ${res.status}`);
      }
    } finally {
      setCancellingBuild(false);
    }
  }, [t]);

  const pre = buildStatus?.prechecks;
  const building = !!buildStatus?.building;
  const job = buildStatus?.job ?? null;
  // A build can only start when a signing source resolves (the server also
  // enforces this — the button just makes it obvious before the round trip).
  const canBuild = !!pre && pre.signingSource !== 'none' && pre.gradleWrapperAvailable && !building && !startingBuild;

  const precheckRow = (label: string, ok: boolean | null, icon: React.ReactNode) => (
    <div className="flex items-center justify-between gap-2 text-xs">
      <span className="flex items-center gap-1.5 text-muted-foreground min-w-0">
        {icon}
        <span className="truncate">{label}</span>
      </span>
      {ok === null ? (
        <span className="text-muted-foreground">—</span>
      ) : ok ? (
        <Badge variant="secondary" className="gap-1 text-[10px] shrink-0">
          <CheckCircle2 className="h-3 w-3" />
          {t('buildPrecheckOk')}
        </Badge>
      ) : (
        <Badge variant="outline" className="gap-1 text-[10px] shrink-0 border-amber-500/50 text-amber-600">
          <XCircle className="h-3 w-3" />
          {t('buildPrecheckMissing')}
        </Badge>
      )}
    </div>
  );

  // ── Render ──
  return (
    <div className="space-y-4">
      {/* ─── Status card ─── */}
      <Card>
        <CardHeader className="flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1.5">
            <CardTitle className="flex items-center gap-2 text-base">
              <KeyRound className="h-4 w-4 text-primary" />
              {t('signingTitle')}
            </CardTitle>
            <CardDescription className="text-xs">{t('signingDesc')}</CardDescription>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-9 flex-1 sm:flex-none"
            onClick={() => fetchStatus(true)}
            disabled={refreshing || loading}
            aria-label={t('signingStatusTitle')}
          >
            <RefreshCw className={`h-4 w-4 ${refreshing ? 'animate-spin' : ''}`} />
            <span className="sr-only sm:not-sr-only sm:ms-1">{t('signingStatusTitle')}</span>
          </Button>
        </CardHeader>
        <CardContent className="space-y-4">
          {loading ? (
            <div className="flex items-center justify-center py-10" role="status" aria-live="polite">
              <Loader2 className="h-6 w-6 animate-spin text-muted-foreground" />
            </div>
          ) : (
            <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} className="space-y-4">
              {status?.configured && status.signing ? (
                <div className="rounded-xl border p-4 space-y-3 bg-muted/30">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-600" aria-hidden="true" />
                      <span className="text-sm font-medium">{t('signingConfigured')}</span>
                    </div>
                    <div className="flex items-center gap-2">
                      {status.signing.verified === true && (
                        <Badge variant="secondary" className="gap-1 text-[10px]">
                          <ShieldCheck className="h-3 w-3" />
                          {t('signingVerified')}
                        </Badge>
                      )}
                      {status.signing.verified === false && (
                        <Badge variant="outline" className="gap-1 text-[10px]">
                          <ShieldAlert className="h-3 w-3" />
                          <span className="max-w-[220px] truncate">{t('signingNotVerified')}</span>
                        </Badge>
                      )}
                    </div>
                  </div>

                  <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-xs sm:grid-cols-2" dir="ltr">
                    <div className="flex items-start justify-between gap-3 sm:justify-start">
                      <dt className="text-muted-foreground shrink-0">{t('signingFileLabel')}:</dt>
                      <dd className="font-mono truncate" title={status.signing.fileName}>{status.signing.fileName}</dd>
                    </div>
                    <div className="flex items-start justify-between gap-3 sm:justify-start">
                      <dt className="text-muted-foreground shrink-0">{t('signingAliasLabel')}:</dt>
                      <dd className="font-mono truncate">{status.signing.keyAlias}</dd>
                    </div>
                    <div className="flex items-start justify-between gap-3 sm:justify-start">
                      <dt className="text-muted-foreground shrink-0">{t('signingStoreTypeLabel')}:</dt>
                      <dd className="font-mono">{status.signing.storeType}</dd>
                    </div>
                    <div className="flex items-start justify-between gap-3 sm:justify-start">
                      <dt className="text-muted-foreground shrink-0">{t('signingFileAccept')}:</dt>
                      <dd className="font-mono">{formatFileSize(status.signing.fileSize)}</dd>
                    </div>
                    {status.signing.updatedAt && (
                      <div className="flex items-start justify-between gap-3 sm:justify-start">
                        <dt className="text-muted-foreground shrink-0">{t('signingUpdated')}:</dt>
                        <dd className="font-mono" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
                          {formatDateTime(status.signing.updatedAt, lang)}
                        </dd>
                      </div>
                    )}
                    {status.signing.sha256 && (
                      <div className="flex items-start justify-between gap-3 sm:col-span-2">
                        <dt className="text-muted-foreground shrink-0">{t('signingFingerprint')}:</dt>
                        <dd className="font-mono break-all text-[10px]" title={status.signing.sha256}>
                          {status.signing.sha256}
                        </dd>
                      </div>
                    )}
                  </dl>

                  <div className="flex items-center gap-2 rounded-lg bg-emerald-500/10 p-2.5 text-xs">
                    <Info className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                    <span>{t('signingNextBuildNote')}</span>
                  </div>

                  {/* 0.6.137 — SECURITY AUDIT PANEL: honest state of the hardened
                      store — encryption at rest, keystore location, master key,
                      permissions. Rendered when the API provides the block. */}
                  {status.security && (
                    <div className="rounded-xl border p-3 space-y-2">
                      <p className="text-xs font-semibold flex items-center gap-1.5">
                        <ShieldCheck className="h-3.5 w-3.5 text-emerald-600" />
                        {t('signingSecTitle')}
                      </p>
                      <ul className="space-y-1.5 text-xs">
                        <li className="flex items-start gap-2">
                          {status.security.encryptedAtRest ? (
                            <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 mt-0.5" />
                          ) : (
                            <ShieldAlert className="h-3.5 w-3.5 shrink-0 text-amber-600 mt-0.5" />
                          )}
                          <span className={status.security.encryptedAtRest ? 'text-muted-foreground' : 'text-amber-700 dark:text-amber-400'}>
                            {status.security.encryptedAtRest ? t('signingSecEncrypted') : t('signingSecNotEncrypted')}
                          </span>
                        </li>
                        <li className="flex items-start gap-2">
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 mt-0.5" />
                          <span className="text-muted-foreground">
                            {t('signingSecOutsideRepo')}
                            {status.security.keystoreOutsideRepo && status.security.keystoreDir && (
                              <span className="font-mono text-[10px] ms-1" dir="ltr">({status.security.keystoreDir})</span>
                            )}
                          </span>
                        </li>
                        <li className="flex items-start gap-2">
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 mt-0.5" />
                          <span className="text-muted-foreground">
                            {t('signingSecMasterKey')}:{' '}
                            {status.security.masterKeySource === 'env'
                              ? t('signingSecMasterKeyEnv')
                              : status.security.masterKeySource === 'file'
                                ? t('signingSecMasterKeyFile')
                                : <span className="text-amber-700 dark:text-amber-400">{t('signingSecMasterKeyMissing')}</span>}
                          </span>
                        </li>
                        <li className="flex items-start gap-2">
                          <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 mt-0.5" />
                          <span className="text-muted-foreground">
                            {t('signingSecPermissions')}
                            {(status.security.permissions.keystore || status.security.permissions.config) && (
                              <span className="font-mono text-[10px] ms-1" dir="ltr">
                                (key {status.security.permissions.keystore ?? '—'} · cfg {status.security.permissions.config ?? '—'})
                              </span>
                            )}
                          </span>
                        </li>
                      </ul>
                      {(status.migrationWarnings?.length ?? 0) > 0 && (
                        <div className="rounded-lg bg-amber-500/10 p-2 space-y-1">
                          {status.migrationWarnings!.map((w, i) => (
                            <p key={i} className="text-[11px] text-amber-700 dark:text-amber-400 break-words" dir="ltr">{w}</p>
                          ))}
                        </div>
                      )}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-2">
                    <Button
                      size="sm"
                      variant="outline"
                      className="h-9 text-xs"
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <Upload className="h-3.5 w-3.5" />
                      {t('signingReplaceBtn')}
                    </Button>
                    {/* 0.6.136 — the key may have been saved while the server
                        had no JDK (keytool), i.e. saved unverified. Once the
                        JDK exists, one click verifies the stored credentials. */}
                    {status.signing.verified !== true && status.keytoolAvailable && (
                      <Button
                        size="sm"
                        variant="outline"
                        className="h-9 text-xs"
                        onClick={verifyStoredKey}
                        disabled={verifyingKey}
                      >
                        {verifyingKey ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <ShieldCheck className="h-3.5 w-3.5" />
                        )}
                        {t('signingVerifyNowBtn')}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="destructive"
                      className="h-9 text-xs"
                      onClick={() => setConfirmRemove(true)}
                      disabled={removing}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      {t('signingRemoveBtn')}
                    </Button>
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-dashed p-4 space-y-2">
                  <div className="flex items-center gap-2">
                    <Info className="h-4 w-4 shrink-0 text-muted-foreground" />
                    <span className="text-sm font-medium">{t('signingNotConfigured')}</span>
                  </div>
                  <p className="text-xs text-muted-foreground">{t('signingNotConfiguredDesc')}</p>
                </div>
              )}

              {/* Active signing source — what the NEXT build resolves to */}
              {status && (
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="text-muted-foreground">{t('signingBuildSource')}:</span>
                  <Badge variant="secondary" className="gap-1 text-[10px]">
                    <KeyRound className="h-3 w-3" />
                    {buildSourceLabel(status.buildSource)}
                  </Badge>
                </div>
              )}
            </motion.div>
          )}
        </CardContent>
      </Card>

      {/* ─── Upload / replace card ─── */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Upload className="h-4 w-4 text-primary" />
            {t('signingReplaceBtn')}
          </CardTitle>
          <CardDescription className="text-xs">{t('signingKeytoolHint')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Drag & drop zone */}
          <div
            role="button"
            tabIndex={0}
            aria-label={t('signingFileLabel')}
            className={`flex flex-col items-center justify-center gap-2 rounded-xl border-2 border-dashed p-6 text-center transition-colors cursor-pointer min-h-[44px] ${
              dragOver
                ? 'border-primary bg-primary/5'
                : 'border-border hover:border-primary/50 hover:bg-muted/40'
            }`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={onDrop}
            onClick={() => fileInputRef.current?.click()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
          >
            <Inbox className={`h-7 w-7 ${dragOver ? 'text-primary' : 'text-muted-foreground'}`} />
            {keyFile ? (
              <div className="flex items-center gap-2 text-xs" dir="ltr">
                <FileArchive className="h-4 w-4 text-primary" />
                <span className="font-mono max-w-[280px] truncate">{keyFile.name}</span>
                <span className="text-muted-foreground">({formatFileSize(keyFile.size)})</span>
                <XCircle
                  className="h-4 w-4 text-muted-foreground hover:text-destructive cursor-pointer"
                  aria-hidden="true"
                  onClick={(e) => {
                    e.stopPropagation();
                    setKeyFile(null);
                  }}
                />
              </div>
            ) : (
              <>
                <p className="text-sm font-medium">{t('signingFileLabel')}</p>
                <p className="text-xs text-muted-foreground">{t('signingFileAccept')}</p>
              </>
            )}
          </div>
          <input
            ref={fileInputRef}
            type="file"
            className="sr-only"
            accept=".jks,.keystore,.p12,application/x-java-keystore,application/x-pkcs12"
            aria-label={t('signingFileLabel')}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) acceptFile(f);
              e.target.value = '';
            }}
          />

          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div className="space-y-1.5">
              <Label htmlFor="signing-alias" className="text-xs">{t('signingAliasLabel')}</Label>
              <Input
                id="signing-alias"
                value={keyAlias}
                onChange={(e) => setKeyAlias(e.target.value)}
                placeholder="key0 / blasti / upload"
                dir="ltr"
                autoComplete="off"
                className="h-9 font-mono text-xs"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="signing-store-type" className="text-xs">{t('signingStoreTypeLabel')}</Label>
              <Select value={storeType} onValueChange={(v) => setStoreType(v as 'auto' | 'PKCS12' | 'JKS')}>
                <SelectTrigger id="signing-store-type" className="h-9 text-xs">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto" className="text-xs">{t('signingStoreTypeAuto')}</SelectItem>
                  <SelectItem value="PKCS12" className="text-xs font-mono">PKCS12</SelectItem>
                  <SelectItem value="JKS" className="text-xs font-mono">JKS</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="signing-store-pass" className="text-xs">{t('signingStorePassLabel')}</Label>
              <Input
                id="signing-store-pass"
                type="password"
                value={storePassword}
                onChange={(e) => setStorePassword(e.target.value)}
                autoComplete="new-password"
                dir="ltr"
                className="h-9 text-xs"
              />
            </div>
            <div className="space-y-1.5">
              <Label htmlFor="signing-key-pass" className="text-xs">{t('signingKeyPassLabel')}</Label>
              <Input
                id="signing-key-pass"
                type="password"
                value={keyPassword}
                onChange={(e) => setKeyPassword(e.target.value)}
                placeholder={t('signingKeyPassHint')}
                autoComplete="new-password"
                dir="ltr"
                className="h-9 text-xs"
              />
            </div>
          </div>

          <div className="flex justify-end">
            <Button size="sm" className="h-9 min-h-[44px] text-xs" onClick={submitKey} disabled={!canSave}>
              {saving ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {t('signingVerifying')}
                </>
              ) : (
                <>
                  <ShieldCheck className="h-4 w-4" />
                  {t('signingUploadBtn')}
                </>
              )}
            </Button>
          </div>
        </CardContent>
      </Card>

      {/* ─── Server-side release build (0.6.134) ─── */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Hammer className="h-4 w-4 text-primary" />
            {t('buildTitle')}
          </CardTitle>
          <CardDescription className="text-xs leading-relaxed">{t('buildDesc')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {/* Server readiness */}
          {pre && (
            <div className="rounded-xl border p-3 space-y-2 bg-muted/30">
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <Cpu className="h-3.5 w-3.5 text-muted-foreground" />
                {t('buildPrecheckTitle')}
              </div>
              {precheckRow(t('buildPrecheckSigning'), pre.signingSource !== 'none', <KeyRound className="h-3 w-3" />)}
              {precheckRow(t('buildPrecheckJava'), pre.javaAvailable, <Coffee className="h-3 w-3" />)}
              {precheckRow(t('buildPrecheckSdk'), pre.sdkAvailable, <Layers className="h-3 w-3" />)}
              {precheckRow(t('buildPrecheckKeytool'), pre.keytoolAvailable, <ShieldCheck className="h-3 w-3" />)}
              {precheckRow(t('buildPrecheckGradle'), pre.gradleWrapperAvailable, <Terminal className="h-3 w-3" />)}
              {pre.mobileVersion && (
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="flex items-center gap-1.5 text-muted-foreground">
                    <PackageCheck className="h-3 w-3" />
                    {t('buildPrecheckBuildVersion')}
                  </span>
                  <span className="font-mono" dir="ltr">v{pre.mobileVersion}</span>
                </div>
              )}
            </div>
          )}

          {/* 0.6.136 — environment-fix hint: names the ONE command that turns
              a bare VPS into a build machine (JDK 17 → java + keytool, Android
              SDK, .android-env.json wiring). Shown whenever any toolchain
              precheck is red so the admin never has to guess from a failed
              Gradle log again. */}
          {pre && (!pre.javaAvailable || !pre.sdkAvailable || !pre.keytoolAvailable) && (
            <div className="flex gap-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3">
              <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 mt-0.5" />
              <div className="min-w-0 space-y-2">
                <p className="text-xs font-medium text-amber-700 dark:text-amber-500">{t('buildEnvFixTitle')}</p>
                <p className="text-xs leading-relaxed text-muted-foreground">{t('buildEnvFixDesc')}</p>
                <pre
                  className="overflow-x-auto rounded-lg bg-muted px-2.5 py-1.5 font-mono text-[11px] text-foreground"
                  dir="ltr"
                >
                  {pre.setupHint}
                </pre>
                <p className="text-[11px] leading-relaxed text-muted-foreground">{t('buildEnvFixRefresh')}</p>
              </div>
            </div>
          )}

          {/* Action row */}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              size="sm"
              className="h-10 min-h-[44px] text-xs"
              onClick={startBuild}
              disabled={!canBuild}
            >
              {building || startingBuild ? (
                <>
                  <Loader2 className="h-4 w-4 animate-spin" />
                  {t('buildBtnRunning')}
                </>
              ) : (
                <>
                  <Hammer className="h-4 w-4" />
                  {t('buildBtn')}
                </>
              )}
            </Button>
            {building && (
              <Button
                size="sm"
                variant="outline"
                className="h-10 min-h-[44px] text-xs"
                onClick={cancelBuild}
                disabled={cancellingBuild}
              >
                {cancellingBuild ? <Loader2 className="h-4 w-4 animate-spin" /> : <X className="h-4 w-4" />}
                {t('buildCancelBtn')}
              </Button>
            )}
          </div>

          {/* Step tracker */}
          {job && (
            <div className="flex flex-wrap items-center gap-1.5" aria-live="polite">
              {BUILD_STEPS.map((step, idx) => {
                const order = BUILD_STEPS.findIndex((s) => s.key === job.step);
                const done = idx < order || job.status === 'success';
                const active = job.status === 'running' && step.key === job.step;
                return (
                  <Badge
                    key={step.key}
                    variant={done ? 'secondary' : active ? 'default' : 'outline'}
                    className={`gap-1 text-[10px] ${active ? 'animate-pulse' : ''}`}
                  >
                    {done ? <CheckCircle2 className="h-3 w-3" /> : active ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
                    {t(step.i18nKey)}
                  </Badge>
                );
              })}
            </div>
          )}

          {/* Log tail */}
          {job && job.logTail.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                <ScrollText className="h-3.5 w-3.5" />
                {t('buildLogTitle')}
              </div>
              <pre
                ref={logBoxRef}
                className="max-h-48 overflow-y-auto rounded-lg bg-muted/60 p-3 font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-all"
                dir="ltr"
                aria-label={t('buildLogTitle')}
              >
                {job.logTail.join('\n')}
              </pre>
            </div>
          )}

          {/* Failure / cancellation notice */}
          {job && (job.status === 'failed' || job.status === 'cancelled') && job.error && (
            <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs">
              <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" />
              <span className="break-words">{job.error}</span>
            </div>
          )}

          {/* Registered artifacts */}
          {job && job.artifacts.length > 0 && (
            <div className="space-y-2">
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <MonitorSmartphone className="h-3.5 w-3.5 text-muted-foreground" />
                {t('buildArtifactsTitle')}
              </div>
              {job.artifacts.map((a) => (
                <div key={a.platform} className="rounded-xl border p-3 space-y-1.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <Badge variant="secondary" className="gap-1 font-mono text-[10px]" dir="ltr">
                      {a.platform === 'android-bundle' ? '.aab' : '.apk'} · {a.platform}
                    </Badge>
                    <span className="font-mono text-xs" dir="ltr">{formatFileSize(a.sizeBytes)}</span>
                  </div>
                  <p className="font-mono text-[10px] text-muted-foreground truncate" dir="ltr" title={a.fileName}>
                    {a.fileName}
                  </p>
                  <p className="text-xs text-muted-foreground flex items-start gap-1.5">
                    <Info className="h-3 w-3 shrink-0 mt-0.5" />
                    {a.platform === 'android-bundle' ? t('buildAabNote') : t('buildApkNote')}
                  </p>
                </div>
              ))}
              <div className="flex items-center gap-2 rounded-lg bg-emerald-500/10 p-2.5 text-xs">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                <span>{t('buildSameKeyNote')}</span>
              </div>
              <div className="flex items-center gap-2 rounded-lg bg-muted/50 p-2.5 text-xs">
                <Info className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                <span>{t('buildDraftNote')}</span>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* ─── How-to + warning ─── */}
      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base">
              <Terminal className="h-4 w-4 text-primary" />
              {t('signingHowToTitle')}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            <pre
              className="overflow-x-auto rounded-lg bg-muted/60 p-3 font-mono text-xs"
              dir="ltr"
              aria-label={t('signingHowToCmd')}
            >
              {t('signingHowToCmd')}
            </pre>
            <p className="text-xs text-muted-foreground">{t('signingHowToDesc')}</p>
            <p className="text-xs text-muted-foreground">{t('signingHowToPublishDesc')}</p>
          </CardContent>
        </Card>

        <Card className="border-amber-500/40">
          <CardHeader>
            <CardTitle className="flex items-center gap-2 text-base text-amber-600">
              <AlertTriangle className="h-4 w-4" />
              {t('signingWarnTitle')}
            </CardTitle>
          </CardHeader>
          <CardContent>
            <p className="text-xs text-muted-foreground">{t('signingWarnDesc')}</p>
          </CardContent>
        </Card>
      </div>

      {/* ─── Remove confirmation ─── */}
      <AlertDialog open={confirmRemove} onOpenChange={setConfirmRemove}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('signingRemoveConfirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>{t('signingRemoveConfirmDesc')}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={removing}>{t('cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => {
                e.preventDefault();
                void doRemove();
              }}
              disabled={removing}
              className="bg-destructive text-destructive-foreground hover:bg-destructive/90"
            >
              {removing ? <Loader2 className="h-4 w-4 animate-spin" /> : t('signingRemoveConfirmAction')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
