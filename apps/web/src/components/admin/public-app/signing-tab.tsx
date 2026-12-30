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
  Cloud,
  Cpu,
  Coffee,
  ScrollText,
  X,
  PackageCheck,
  MonitorSmartphone,
  History,
  FileClock,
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
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';
import {
  formatFileSize,
  formatDateTime,
  relativeTime,
} from './shared';

interface SigningStatus {
  configured: boolean;
  executionNode?: 'oracle' | 'local';
  oracleSigning?: {
    reachable: boolean;
    javaVersion?: string | null;
    apksignerSource?: string | null;
    sdkAvailable?: boolean;
    jarsignerAvailable?: boolean;
    apksignerAvailable?: boolean;
    keytoolAvailable?: boolean;
    checkedAt?: string;
  } | null;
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

/** 0.6.154 — the CI artifact kinds the server signs (lib/release-signing.ts). */
type CiArtifactKind = 'release-apk' | 'release-aab';

interface SignedArtifactInfo {
  kind: CiArtifactKind;
  fileName: string;
  storageKey: string;
  sizeBytes: number;
  sha256: string;
  appVersionId: string;
  signature: { ok: boolean; status: string; reason?: string; tool?: string } | null;
}

interface SignJobInfo {
  id: string;
  status: 'queued' | 'running' | 'success' | 'failed' | 'cancelled';
  step: 'queued' | 'resolve' | 'sign' | 'verify' | 'register' | 'done';
  kind: CiArtifactKind;
  inboxKey: string;
  version: string;
  sourceCommit: string;
  sourceRun: string;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  logTail: string[];
  result: SignedArtifactInfo | null;
}

/** GET /api/app-builds/signing-status payload (0.6.154). */
interface SignStatusPayload {
  success: boolean;
  signing: {
    executionNode?: 'oracle' | 'local';
    oracleSigning?: SigningStatus['oracleSigning'];
    active: SignJobInfo | null;
    queue: SignJobInfo[];
    /** Most recent finished job — stays visible after the queue drains. */
    last: SignJobInfo | null;
    busy: boolean;
    prechecks: {
      signingSource: string;
      javaAvailable: boolean;
      keytoolAvailable: boolean;
      apksignerAvailable: boolean;
      jarsignerAvailable: boolean;
    };
    mobileVersion: string | null;
    /** Human-readable resource-limit summary (lib/resource-limits.ts). */
    limits: string;
    inboxCount: number;
    /** 0.6.160 — PERSISTENT signing-operations record (AppSignOperation rows). */
    history?: SignOperationRow[];
  };
}

/** 0.6.160 — one durable signing-operation row (survives API restarts). */
interface SignOperationRow {
  id: string;
  jobId: string;
  kind: CiArtifactKind;
  version: string;
  platform: string | null;
  status: 'queued' | 'running' | 'success' | 'failed' | 'cancelled';
  step: string;
  error: string | null;
  signingKeySource: string | null;
  signingKeyAlias: string | null;
  signingKeySha256: string | null;
  sourceCommit: string;
  sourceRun: string;
  artifactFileName: string | null;
  artifactSizeBytes: number | null;
  artifactSha256: string | null;
  appVersionId: string | null;
  signatureStatus: string | null;
  signatureReason: string | null;
  inboxKey: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  createdAt: string;
}

/** Ordered step labels — the current step lights up while running. */
const SIGN_STEPS: Array<{ key: SignJobInfo['step']; i18nKey: Parameters<ReturnType<typeof useLanguage>['t']>[0] }> = [
  { key: 'queued', i18nKey: 'buildStepQueued' },
  { key: 'resolve', i18nKey: 'ciSignStepResolve' },
  { key: 'sign', i18nKey: 'ciSignStepSign' },
  { key: 'verify', i18nKey: 'ciSignStepVerify' },
  { key: 'register', i18nKey: 'ciSignStepRegister' },
  { key: 'done', i18nKey: 'ciSignStepDone' },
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
  const uploadCardRef = useRef<HTMLDivElement>(null);
  const [showAllHistory, setShowAllHistory] = useState(false);
  const [signStatusError, setSignStatusError] = useState<string | null>(null);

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

  // ── 0.6.154 — CI builds + resource-limited server signing ──
  // The release APK + Play AAB + the converted Google-Play APK are built by
  // GitHub Actions (workflow "Build Installers" → job mobile-release) and
  // arrive UNSIGNED into this server's signing inbox; the panel below polls
  // the serial signing queue (apksigner/jarsigner under CPU/IO limits).
  const [signStatus, setSignStatus] = useState<SignStatusPayload | null>(null);
  const logBoxRef = useRef<HTMLPreElement>(null);

  const fetchSignStatus = useCallback(async () => {
    try {
      const res = await apiFetch('/api/app-builds/signing-status');
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        setSignStatus(data as SignStatusPayload);
        setSignStatusError(null);
      } else {
        setSignStatusError(data?.error || `HTTP ${res.status}`);
      }
    } catch (err) {
      setSignStatusError(err instanceof Error ? err.message : 'Network error');
    }
  }, []);

  useEffect(() => {
    fetchSignStatus();
  }, [fetchSignStatus]);

  // Poll every 3 s while a job is running or queued; auto-scroll the log tail.
  const signingBusy = !!signStatus?.signing?.busy || (signStatus?.signing?.queue?.length ?? 0) > 0;
  useEffect(() => {
    if (!signingBusy) return;
    const timer = setInterval(fetchSignStatus, 3_000);
    return () => clearInterval(timer);
  }, [signingBusy, fetchSignStatus]);

  useEffect(() => {
    if (logBoxRef.current) logBoxRef.current.scrollTop = logBoxRef.current.scrollHeight;
  }, [signStatus?.signing?.active?.logTail.length]);

  // ── 0.6.160 — signing-operations RECORD (persistent AppSignOperation rows) ──
  const [logOperation, setLogOperation] = useState<SignOperationRow | null>(null);
  const [logLines, setLogLines] = useState<string[]>([]);
  const [logLoading, setLogLoading] = useState(false);

  const openOperationLog = useCallback(async (op: SignOperationRow) => {
    setLogOperation(op);
    setLogLines([]);
    setLogLoading(true);
    try {
      const res = await apiFetch(`/api/app-builds/signing-operations/${op.id}`);
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success && data.operation) {
        setLogLines(Array.isArray(data.operation.logLines) ? data.operation.logLines : []);
      } else {
        setLogLines([`[error] ${data?.error ?? `HTTP ${res.status}`}`]);
      }
    } catch (err) {
      setLogLines([`[error] ${err instanceof Error ? err.message : err}`]);
    } finally {
      setLogLoading(false);
    }
  }, []);

  /** Status chip for one operation row. */
  const operationStatusChip = useCallback(
    (op: SignOperationRow) => {
      if (op.status === 'success') {
        return (
          <Badge className="gap-1 bg-emerald-600 hover:bg-emerald-600 text-[10px] h-5 px-1.5">
            <CheckCircle2 className="h-3 w-3" />
            {t('signOpsSuccess')}
          </Badge>
        );
      }
      if (op.status === 'failed') {
        return (
          <Badge variant="destructive" className="gap-1 text-[10px] h-5 px-1.5">
            <XCircle className="h-3 w-3" />
            {t('signOpsFailed')}
          </Badge>
        );
      }
      if (op.status === 'cancelled') {
        return (
          <Badge variant="outline" className="text-[10px] h-5 px-1.5">
            {t('signOpsCancelled')}
          </Badge>
        );
      }
      // queued / running
      return (
        <Badge variant="secondary" className="gap-1 text-[10px] h-5 px-1.5">
          <Loader2 className="h-3 w-3 animate-spin" />
          {op.status === 'running' ? t('signOpsRunning') : t('signOpsQueued')}
        </Badge>
      );
    },
    [t],
  );

  const signHistory = signStatus?.signing?.history ?? [];
  const visibleHistory = showAllHistory ? signHistory : signHistory.slice(0, 12);
  const isOracleNode = status?.executionNode === 'oracle' || signStatus?.signing?.executionNode === 'oracle';

  const [cancellingSign, setCancellingSign] = useState(false);
  const cancelSignJob = useCallback(async () => {
    const id = signStatus?.signing?.active?.id;
    if (!id) return;
    setCancellingSign(true);
    try {
      const res = await apiFetch('/api/app-builds/signing-cancel', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ jobId: id }),
        timeout: 30_000,
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        toast.info(t('ciJobCancelled'));
        setSignStatus(data as SignStatusPayload);
      } else {
        toast.error(data?.error || `HTTP ${res.status}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setCancellingSign(false);
    }
  }, [signStatus?.signing?.active?.id, t]);

  // Retry path: artifacts left in the inbox by an API restart (the queue is
  // in-memory) or a failed signing attempt. One click re-enqueues them.
  const [processingInbox, setProcessingInbox] = useState(false);
  const processInboxNow = useCallback(async () => {
    setProcessingInbox(true);
    try {
      const res = await apiFetch('/api/app-builds/signing-process-inbox', { method: 'POST', timeout: 30_000 });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        toast.success(data.message || t('ciInboxProcessed'));
        setSignStatus(data as SignStatusPayload);
      } else {
        toast.error(data?.error || `HTTP ${res.status}`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : String(err));
    } finally {
      setProcessingInbox(false);
    }
  }, [t]);

  const sign = signStatus?.signing ?? null;
  const activeJob = sign?.active ?? null;
  const queuedJobs = sign?.queue ?? [];
  const lastJob = sign?.last ?? null;

  const kindLabel = (kind: CiArtifactKind): string => {
    switch (kind) {
      case 'release-apk': return t('ciKindReleaseApk');
      case 'release-aab': return t('ciKindReleaseAab');
      default: return kind;
    }
  };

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
      {/* ─── Dual-Node Signing Topology Banner ─── */}
      {!loading && status && (
        <div className={`rounded-xl border p-3.5 flex flex-wrap items-start gap-3 ${
          isOracleNode
            ? 'border-sky-500/35 bg-sky-50/60 dark:bg-sky-950/20'
            : 'border-border bg-muted/30'
        }`}>
          <Cloud className={`h-4 w-4 shrink-0 mt-0.5 ${isOracleNode ? 'text-sky-600 dark:text-sky-400' : 'text-muted-foreground'}`} />
          <div className="min-w-0 flex-1 space-y-1">
            <p className="text-xs font-semibold">
              {isOracleNode
                ? (lang === 'ar' ? 'التوقيع يعمل على عقدة أوراكل (downloads.blastidz.online)' : lang === 'fr' ? 'Signature exécutée sur le nœud Oracle (downloads.blastidz.online)' : 'Signing runs on Oracle Node (downloads.blastidz.online)')
                : (lang === 'ar' ? 'التوقيع يعمل محلياً على هذه العقدة' : lang === 'fr' ? 'Signature exécutée localement sur ce nœud' : 'Signing runs locally on this node')}
            </p>
            <p className="text-[11px] text-muted-foreground leading-relaxed">
              {isOracleNode
                ? (lang === 'ar'
                  ? 'ملف التوقيع (release-key.jks)، كلمة المرور المشفرة، OpenJDK، وأدوات apksigner/jarsigner محفوظة على أوراكل ولا تغادره أبداً؛ بينما العقدة الوطنية تستقبل وتحفظ ملفات التثبيت النهائية (app-versions).'
                  : lang === 'fr'
                    ? 'La clé (release-key.jks), les mots de passe chiffrés, OpenJDK et apksigner/jarsigner restent strictement sur Oracle ; le nœud national héberge les installateurs publiés (app-versions).'
                    : 'The keystore (release-key.jks), encrypted passwords, OpenJDK, and apksigner/jarsigner stay strictly on Oracle; the National Node hosts the live installers (app-versions).')
                : (lang === 'ar'
                  ? 'الأدوات ومفتاح التوقيع تُفحص محلياً على هذا الخادم.'
                  : lang === 'fr'
                    ? 'Les outils et la clé de signature sont résolus localement sur ce serveur.'
                    : 'Toolchain and signing keystore are resolved locally on this server.')}
            </p>
            {isOracleNode && status.oracleSigning && (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {status.oracleSigning.javaVersion && (
                  <Badge variant="secondary" className="text-[10px] h-5 font-mono" dir="ltr">JDK {status.oracleSigning.javaVersion}</Badge>
                )}
                {status.oracleSigning.apksignerSource && (
                  <Badge variant="secondary" className="text-[10px] h-5 font-mono" dir="ltr">{status.oracleSigning.apksignerSource}</Badge>
                )}
                {status.oracleSigning.sdkAvailable && (
                  <Badge variant="secondary" className="text-[10px] h-5" dir="ltr">Android SDK</Badge>
                )}
              </div>
            )}
          </div>
        </div>
      )}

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
                      onClick={() => {
                        uploadCardRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                        if (!isOracleNode) fileInputRef.current?.click();
                      }}
                    >
                      <Upload className="h-3.5 w-3.5" />
                      {t('signingReplaceBtn')}
                    </Button>
                    {/* 0.6.136 — the key may have been saved while the server
                        had no JDK (keytool), i.e. saved unverified. Once the
                        JDK exists, one click verifies the stored credentials. */}
                    {status.keytoolAvailable && (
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
                      disabled={removing || isOracleNode}
                      title={isOracleNode ? (lang === 'ar' ? 'المفتاح محفوظ على أوراكل — الحذف المحلي معطل لتجنب تضارب المفاتيح' : 'Key lives on Oracle — local removal disabled') : undefined}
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
      <Card ref={uploadCardRef}>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Upload className="h-4 w-4 text-primary" />
            {status?.configured ? t('signingReplaceBtn') : t('signingUploadBtn')}
          </CardTitle>
          <CardDescription className="text-xs">{t('signingKeytoolHint')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {isOracleNode && status?.configured && (
            <div className="flex items-start gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
              <span>
                {lang === 'ar'
                  ? 'مفتاح التوقيع النشط مُدار حالياً على عقدة أوراكل (downloads.blastidz.online). الرفع المباشر من العقدة الوطنية موقوف لمنع تشتت المفاتيح — لتدوير المفتاح يجب تحديثه على أوراكل.'
                  : lang === 'fr'
                    ? 'La clé active est gérée sur Oracle (downloads.blastidz.online). Le téléversement local est bloqué pour éviter un conflit de clés — faites la rotation directement sur Oracle.'
                    : 'The active keystore is managed on Oracle (downloads.blastidz.online). Local upload is paused to prevent split-brain signing keys — rotate directly on Oracle.'}
              </span>
            </div>
          )}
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
            <Button size="sm" className="h-9 min-h-[44px] text-xs" onClick={submitKey} disabled={!canSave || (isOracleNode && !!status?.configured)}>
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

      {/* ─── 0.6.154 — Release builds (GitHub Actions) + server signing ─── */}
      <Card>
        <CardHeader>
          <CardTitle className="flex items-center gap-2 text-base">
            <Cloud className="h-4 w-4 text-primary" />
            {t('ciBuildTitle')}
          </CardTitle>
          <CardDescription className="text-xs leading-relaxed">{t('ciBuildDesc')}</CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {signStatusError && (
            <div className="flex items-center justify-between gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs text-destructive">
              <span className="truncate" dir="ltr">{signStatusError}</span>
              <Button size="sm" variant="outline" className="h-7 text-xs shrink-0" onClick={() => void fetchSignStatus()}>
                <RefreshCw className="h-3 w-3 me-1" />{t('publicAppRetry')}
              </Button>
            </div>
          )}
          {/* Signing readiness (the VPS no longer BUILDS — it signs) */}
          {sign && (
            <div className="rounded-xl border p-3 space-y-2 bg-muted/30">
              <div className="flex items-center gap-1.5 text-xs font-medium">
                <Cpu className="h-3.5 w-3.5 text-muted-foreground" />
                {t('ciSigningReadinessTitle')}
              </div>
              {precheckRow(t('buildPrecheckSigning'), sign.prechecks.signingSource !== 'none', <KeyRound className="h-3 w-3" />)}
              {precheckRow(t('buildPrecheckJava'), sign.prechecks.javaAvailable, <Coffee className="h-3 w-3" />)}
              {precheckRow(t('ciPrecheckApksigner'), sign.prechecks.apksignerAvailable, <ShieldCheck className="h-3 w-3" />)}
              {precheckRow(t('ciPrecheckJarsigner'), sign.prechecks.jarsignerAvailable, <ShieldCheck className="h-3 w-3" />)}
              {precheckRow(t('ciPrecheckKeytool'), sign.prechecks.keytoolAvailable, <ShieldCheck className="h-3 w-3" />)}
              {sign.mobileVersion && (
                <div className="flex items-center justify-between gap-2 text-xs">
                  <span className="flex items-center gap-1.5 text-muted-foreground">
                    <PackageCheck className="h-3 w-3" />
                    {t('buildPrecheckBuildVersion')}
                  </span>
                  <span className="font-mono" dir="ltr">v{sign.mobileVersion}</span>
                </div>
              )}
              <div className="flex items-start gap-2 rounded-lg bg-muted/50 p-2.5 text-xs">
                <Cpu className="h-3.5 w-3.5 shrink-0 text-muted-foreground mt-0.5" />
                <span className="text-muted-foreground">
                  {t('ciLimitsNote')}
                  {sign.limits ? ` — ${sign.limits}` : ''}
                </span>
              </div>
            </div>
          )}

          {/* How to trigger the CI build */}
          <div className="flex gap-2.5 rounded-xl border border-primary/30 bg-primary/5 p-3">
            <Cloud className="h-4 w-4 shrink-0 text-primary mt-0.5" />
            <div className="min-w-0 space-y-1.5">
              <p className="text-xs font-medium">{t('ciTriggerTitle')}</p>
              <p className="text-xs leading-relaxed text-muted-foreground">{t('ciTriggerDesc')}</p>
            </div>
          </div>

          {/* Inbox retry hint — artifacts left by an API restart or a failed job */}
          {sign && sign.inboxCount > 0 && !signingBusy && (
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 p-3">
              <div className="flex items-start gap-2.5 min-w-0">
                <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 mt-0.5" />
                <p className="text-xs text-amber-700 dark:text-amber-500">
                  {t('ciInboxPending').replace('{n}', String(sign.inboxCount))}
                </p>
              </div>
              <Button
                size="sm"
                variant="outline"
                className="h-9 min-h-[44px] text-xs"
                onClick={processInboxNow}
                disabled={processingInbox || !!activeJob}
              >
                {processingInbox ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                {t('ciProcessInboxBtn')}
              </Button>
            </div>
          )}

          {/* Signing queue */}
          <div className="space-y-2">
            <div className="flex items-center gap-1.5 text-xs font-medium">
              <Inbox className="h-3.5 w-3.5 text-muted-foreground" />
              {t('ciQueueTitle')}
            </div>
            {!sign || (!activeJob && queuedJobs.length === 0) ? (
              <p className="text-xs text-muted-foreground">{t('ciQueueEmpty')}</p>
            ) : (
              <div className="space-y-2">
                {queuedJobs.map((q) => (
                  <div
                    key={q.id}
                    className="flex flex-wrap items-center justify-between gap-2 rounded-lg border p-2.5 text-xs"
                  >
                    <span className="font-mono text-[10px] text-muted-foreground truncate min-w-0" dir="ltr" title={q.inboxKey}>
                      {q.inboxKey}
                    </span>
                    <Badge variant="outline" className="gap-1 text-[10px] shrink-0">
                      <Loader2 className="h-3 w-3 animate-spin" />
                      {t('ciQueuedBadge')}
                    </Badge>
                  </div>
                ))}
                {activeJob && (
                  <div className="rounded-xl border p-3 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Badge variant="secondary" className="gap-1 font-mono text-[10px]" dir="ltr">
                        {kindLabel(activeJob.kind)} · v{activeJob.version}
                      </Badge>
                      {activeJob.status === 'running' && (
                        <Button
                          size="sm"
                          variant="outline"
                          className="h-8 min-h-[44px] text-xs"
                          onClick={cancelSignJob}
                          disabled={cancellingSign}
                        >
                          {cancellingSign ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <X className="h-3.5 w-3.5" />}
                          {t('ciCancelJobBtn')}
                        </Button>
                      )}
                    </div>

                    {/* Step tracker */}
                    <div className="flex flex-wrap items-center gap-1.5" aria-live="polite">
                      {SIGN_STEPS.map((step, idx) => {
                        const order = SIGN_STEPS.findIndex((s) => s.key === activeJob.step);
                        const done = idx < order || activeJob.status === 'success';
                        const active = activeJob.status === 'running' && step.key === activeJob.step;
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

                    {/* Log tail */}
                    {activeJob.logTail.length > 0 && (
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
                          {activeJob.logTail.join('\n')}
                        </pre>
                      </div>
                    )}

                    {/* Failure / cancellation notice */}
                    {activeJob.error && (
                      <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs">
                        <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" />
                        <span className="break-words">{activeJob.error}</span>
                      </div>
                    )}

                    {/* Signed artifact result */}
                    {activeJob.result && (
                      <div className="space-y-2">
                        <div className="flex items-center gap-1.5 text-xs font-medium">
                          <MonitorSmartphone className="h-3.5 w-3.5 text-muted-foreground" />
                          {t('buildArtifactsTitle')}
                        </div>
                        <div className="rounded-xl border p-3 space-y-1.5">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <Badge variant="secondary" className="gap-1 font-mono text-[10px]" dir="ltr">
                              {activeJob.result.kind === 'release-aab' ? '.aab' : '.apk'} · {activeJob.result.kind}
                            </Badge>
                            <span className="font-mono text-xs" dir="ltr">{formatFileSize(activeJob.result.sizeBytes)}</span>
                          </div>
                          <p className="font-mono text-[10px] text-muted-foreground truncate" dir="ltr" title={activeJob.result.fileName}>
                            {activeJob.result.fileName}
                          </p>
                          <p className="text-xs text-muted-foreground flex items-start gap-1.5">
                            <Info className="h-3 w-3 shrink-0 mt-0.5" />
                            {activeJob.result.kind === 'release-aab'
                              ? t('buildAabNote')
                              : t('buildApkNote')}
                          </p>
                        </div>
                        <div className="flex items-center gap-2 rounded-lg bg-emerald-500/10 p-2.5 text-xs">
                          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-600" />
                          <span>{t('buildSameKeyNote')}</span>
                        </div>
                      </div>
                    )}
                  </div>
                )}
                {lastJob && !activeJob && (
                  <div className="rounded-xl border p-3 space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <Badge
                        variant={lastJob.status === 'failed' ? 'outline' : 'secondary'}
                        className={`gap-1 font-mono text-[10px] ${lastJob.status === 'failed' ? 'border-destructive/50 text-destructive' : ''}`}
                        dir="ltr"
                      >
                        {kindLabel(lastJob.kind)} · v{lastJob.version} · {lastJob.status}
                      </Badge>
                      {lastJob.finishedAt && (
                        <span className="font-mono text-[10px] text-muted-foreground" dir="ltr">
                          {formatDateTime(lastJob.finishedAt, lang)}
                        </span>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {SIGN_STEPS.map((step, idx) => {
                        const order = SIGN_STEPS.findIndex((s) => s.key === lastJob.step);
                        const done = idx < order || lastJob.status === 'success';
                        return (
                          <Badge key={step.key} variant={done ? 'secondary' : 'outline'} className="gap-1 text-[10px]">
                            {done ? <CheckCircle2 className="h-3 w-3" /> : null}
                            {t(step.i18nKey)}
                          </Badge>
                        );
                      })}
                    </div>

                    {lastJob.error && (
                      <div className="flex items-start gap-2 rounded-lg border border-destructive/40 bg-destructive/10 p-3 text-xs">
                        <AlertTriangle className="h-4 w-4 shrink-0 text-destructive" />
                        <span className="break-words">{lastJob.error}</span>
                      </div>
                    )}

                    {lastJob.logTail.length > 0 && (
                      <div className="space-y-1.5">
                        <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                          <ScrollText className="h-3.5 w-3.5" />
                          {t('buildLogTitle')}
                        </div>
                        <pre
                          className="max-h-40 overflow-y-auto rounded-lg bg-muted/60 p-3 font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-all"
                          dir="ltr"
                          aria-label={t('buildLogTitle')}
                        >
                          {lastJob.logTail.join('\n')}
                        </pre>
                      </div>
                    )}

                    {lastJob.result && (
                      <div className="rounded-xl border p-3 space-y-1.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <Badge variant="secondary" className="gap-1 font-mono text-[10px]" dir="ltr">
                            {lastJob.result.kind === 'release-aab' ? '.aab' : '.apk'} · {lastJob.result.kind}
                          </Badge>
                          <span className="font-mono text-xs" dir="ltr">{formatFileSize(lastJob.result.sizeBytes)}</span>
                        </div>
                        <p className="font-mono text-[10px] text-muted-foreground truncate" dir="ltr" title={lastJob.result.fileName}>
                          {lastJob.result.fileName}
                        </p>
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Flow note */}
          <div className="flex items-center gap-2 rounded-lg bg-muted/50 p-2.5 text-xs">
            <Info className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span>{t('ciFlowNote')}</span>
          </div>
          <div className="flex items-center gap-2 rounded-lg bg-muted/50 p-2.5 text-xs">
            <Info className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
            <span>{t('buildDraftNote')}</span>
          </div>
        </CardContent>
      </Card>

      {/* ─── 0.6.160 — Signing OPERATIONS record (persistent, DB-backed) ─── */}
      <Card>
        <CardHeader className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
          <div className="space-y-1.5">
            <CardTitle className="flex items-center gap-2 text-base">
              <History className="h-4 w-4 text-primary" />
              {t('signOpsTitle')}
              {signHistory.length > 0 && (
                <Badge variant="secondary" className="h-4 px-1.5 text-[10px] rounded-full">
                  {signHistory.length}
                </Badge>
              )}
            </CardTitle>
            <CardDescription className="text-xs leading-relaxed">{t('signOpsDesc')}</CardDescription>
          </div>
          <Button
            variant="outline"
            size="sm"
            className="h-8 shrink-0 text-xs"
            onClick={fetchSignStatus}
            aria-label={t('publicAppRefresh')}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            {t('publicAppRefresh')}
          </Button>
        </CardHeader>
        <CardContent>
          {signHistory.length === 0 ? (
            <div className="flex flex-col items-center gap-2 py-8 text-center">
              <div className="h-10 w-10 rounded-full bg-muted flex items-center justify-center">
                <FileClock className="h-5 w-5 text-muted-foreground" />
              </div>
              <p className="text-sm font-medium">{t('signOpsEmpty')}</p>
            </div>
          ) : (
            <div className="max-h-96 overflow-y-auto custom-scrollbar rounded-lg border">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead className="text-xs">{t('signOpsColArtifact')}</TableHead>
                    <TableHead className="text-xs">{t('signOpsColVersion')}</TableHead>
                    <TableHead className="text-xs">{t('signOpsColStatus')}</TableHead>
                    <TableHead className="text-xs hidden md:table-cell">{t('signOpsColKeyUsed')}</TableHead>
                    <TableHead className="text-xs hidden lg:table-cell">{t('signOpsColCiRun')}</TableHead>
                    <TableHead className="text-xs hidden sm:table-cell">{t('signOpsColWhen')}</TableHead>
                    <TableHead className="text-xs text-end">{t('signOpsViewLog')}</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {visibleHistory.map((op) => {
                    const fp = op.signingKeySha256 ? op.signingKeySha256.slice(0, 10) : null;
                    const keyLabel = op.signingKeyAlias
                      ? `${op.signingKeyAlias}${fp ? ` · ${fp}` : ''}`
                      : fp;
                    return (
                      <TableRow key={op.id} className={op.status === 'failed' ? 'bg-red-500/5' : undefined}>
                        <TableCell className="max-w-[180px]">
                          <div className="space-y-0.5 min-w-0">
                            <div className="flex items-center gap-1.5">
                              <FileArchive className="h-3 w-3 shrink-0 text-muted-foreground" />
                              <Badge variant="secondary" className="text-[10px] h-4 px-1.5 font-mono" dir="ltr">
                                {op.kind === 'release-aab' ? 'AAB' : 'APK'}
                              </Badge>
                              <span className="font-mono text-xs" dir="ltr">v{op.version}</span>
                            </div>
                            {op.artifactFileName && (
                              <p className="font-mono text-[10px] text-muted-foreground truncate" dir="ltr" title={op.artifactFileName}>
                                {op.artifactFileName}
                              </p>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="font-mono text-xs" dir="ltr">
                          {op.version}
                        </TableCell>
                        <TableCell>
                          <div className="space-y-1">
                            {operationStatusChip(op)}
                            {op.status === 'failed' && op.error && (
                              <p className="max-w-[260px] truncate text-[10px] text-red-600 dark:text-red-400" title={op.error}>
                                {op.error}
                              </p>
                            )}
                            {op.status === 'success' && op.signatureStatus && (
                              <p className="text-[10px] text-muted-foreground">
                                {op.appVersionId ? t('signOpsDraftRegistered') : op.signatureStatus}
                              </p>
                            )}
                          </div>
                        </TableCell>
                        <TableCell className="hidden md:table-cell">
                          {keyLabel ? (
                            <span className="font-mono text-xs" dir="ltr" title={op.signingKeySource ?? ''}>
                              {keyLabel}
                            </span>
                          ) : (
                            <span className="text-xs text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell className="hidden lg:table-cell">
                          {op.sourceRun ? (
                            <span className="font-mono text-xs" dir="ltr">
                              #{op.sourceRun}
                              {op.sourceCommit ? ` · ${op.sourceCommit.slice(0, 7)}` : ''}
                            </span>
                          ) : (
                            <span className="text-xs text-muted-foreground">—</span>
                          )}
                        </TableCell>
                        <TableCell className="hidden sm:table-cell text-xs whitespace-nowrap">
                          {formatDateTime(op.createdAt, lang)}
                        </TableCell>
                        <TableCell className="text-end">
                          <Button
                            variant="ghost"
                            size="sm"
                            className="h-8 w-8 p-0"
                            aria-label={t('signOpsViewLog')}
                            title={t('signOpsViewLog')}
                            onClick={() => void openOperationLog(op)}
                          >
                            <ScrollText className="h-3.5 w-3.5" />
                          </Button>
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          )}
          {signHistory.length > 12 && (
            <div className="flex justify-center pt-2">
              <Button
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                onClick={() => setShowAllHistory((v) => !v)}
              >
                {showAllHistory
                  ? (lang === 'ar' ? 'عرض أقل (آخر 12)' : lang === 'fr' ? 'Afficher moins (12)' : 'Show less (12)')
                  : (lang === 'ar' ? `عرض الكل (${signHistory.length})` : lang === 'fr' ? `Tout afficher (${signHistory.length})` : `Show all (${signHistory.length})`)}
              </Button>
            </div>
          )}
          {signHistory.some((op) => op.status === 'failed') && (
            <div className="flex items-start gap-2 rounded-lg bg-muted/50 p-2.5 text-xs mt-3">
              <Info className="h-3.5 w-3.5 shrink-0 text-muted-foreground mt-0.5" />
              <span className="text-muted-foreground">{t('signOpsStillInInbox')}</span>
            </div>
          )}
        </CardContent>
      </Card>

      {/* ─── Operation log dialog ─── */}
      <Dialog open={!!logOperation} onOpenChange={(open) => !open && setLogOperation(null)}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-base">
              <ScrollText className="h-4 w-4 text-primary" />
              {t('signOpsLogTitle')}
            </DialogTitle>
            <DialogDescription>
              {logOperation && (
                <span className="font-mono" dir="ltr">
                  {logOperation.kind === 'release-aab' ? 'AAB' : 'APK'} · v{logOperation.version}
                  {logOperation.sourceRun ? ` · run #${logOperation.sourceRun}` : ''}
                  {logOperation.signingKeyAlias ? ` · key ${logOperation.signingKeyAlias}` : ''}
                </span>
              )}
            </DialogDescription>
          </DialogHeader>
          {logOperation && operationStatusChip(logOperation)}
          <pre
            className="max-h-72 overflow-y-auto rounded-lg bg-muted/60 p-3 font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-all custom-scrollbar"
            dir="ltr"
            aria-label={t('signOpsLogTitle')}
          >
            {logLoading ? '…' : logLines.join('\n') || '—'}
          </pre>
        </DialogContent>
      </Dialog>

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
