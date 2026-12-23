'use client';

/**
 * AdminEnvManager (0.6.156) — Platform Settings → Environment Manager.
 *
 * A secure, registry-driven configuration surface for the platform's .env
 * file(s) — SUPER_ADMIN only (routes/env-manager.ts + the admin- view guard).
 * Built as the "System Configuration Manager" recommended in the feature
 * request, NOT a raw file editor:
 *
 *   - variables grouped into categories (Database, Authentication, Email,
 *     Payments, Cloud, Messaging, AI, General) + discovered custom variables
 *   - secret values are MASKED server-side (first 2 … last 2) and never
 *     returned in full — the API has no endpoint that can dump the file
 *   - editing a value validates it, batching into PENDING changes; saving
 *     requires the acting super admin's PASSWORD CONFIRMATION
 *   - every save/restore backs up the previous file first (keep 20) and
 *     writes an audit row (who changed what, when — values masked)
 *   - restore = rollback to a previous backup (current state backed up too)
 *   - connectivity tests for Database / Email / Payments using pending or
 *     stored values
 *   - after a save the page reports WHICH services need a restart; a
 *     controlled restart endpoint exists (supervisor-gated, audited)
 *   - SSH / private-key / signing material is listed as LOCKED — visible but
 *     never readable or editable here
 *
 * Two scopes: 'api' (runtime .env read by the API server) and 'web'
 * (apps/web/.env.production — build-time values, flagged "requires rebuild").
 */

import { useState, useEffect, useCallback } from 'react';
import { apiFetch } from '@/lib/api-fetch';
import { useLanguage } from '@/hooks/use-language';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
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
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import {
  FileCog,
  Plus,
  Loader2,
  RefreshCw,
  Pencil,
  Trash2,
  Lock,
  ShieldCheck,
  CheckCircle2,
  XCircle,
  History,
  Archive,
  Undo2,
  Info,
  TriangleAlert,
  Server,
  Globe,
  Database,
  Mail,
  Wallet,
  X,
} from 'lucide-react';
import { toast } from 'sonner';
import { apiErrorText } from '@/lib/api-error-i18n';
import { motion } from 'framer-motion';

// ─── Types (mirror routes/env-manager.ts payloads) ──────────────────────────

type EnvScope = 'api' | 'web';

interface Trilingual {
  en: string;
  fr: string;
  ar: string;
}

interface EnvVarView {
  key: string;
  category: string;
  description?: Trilingual;
  secret: boolean;
  locked: boolean;
  required: boolean;
  deletable: boolean;
  restart?: 'api' | 'web' | 'api+web';
  validation?: string;
  multiline?: boolean;
  present: boolean;
  value?: string;
  maskedValue?: string;
  lockedReason?: string;
}

interface EnvConfig {
  file: { scope: EnvScope; path: string; exists: boolean; requiresRebuild: boolean };
  categories: Array<{ id: string; label: Trilingual }>;
  variables: EnvVarView[];
  customCount: number;
  auditTotal: number;
}

interface PendingChange {
  key: string;
  action: 'set' | 'delete';
  value?: string;
  /** display-only context */
  secret: boolean;
  newMasked?: string;
}

interface SaveResult {
  applied: Array<{ key: string; action: string; oldMasked?: string; newMasked?: string }>;
  restart: { api: boolean; web: boolean };
  requiresRebuild: boolean;
  backupFile: string | null;
}

interface BackupMeta {
  file: string;
  sizeBytes: number;
  createdAt: string;
}

interface DiffRow {
  key: string;
  inBackup: boolean;
  inCurrent: boolean;
  changed: boolean;
  backupMasked?: string;
  currentMasked?: string;
}

interface AuditRow {
  id: string;
  actorName: string;
  action: string;
  variables: string;
  success: boolean;
  detail?: string | null;
  createdAt: string;
}

interface TestResultView {
  ok: boolean;
  message: string;
  target: string;
}

/** apiClient auto-unwraps `{ success, data }` envelopes — accept both shapes. */
function unwrapPayload<T>(payload: unknown): T {
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && 'data' in (payload as Record<string, unknown>)) {
    return ((payload as { data?: unknown }).data ?? payload) as T;
  }
  return payload as T;
}

function errTextOf(body: unknown): string {
  const e = (body as { error?: unknown } | null)?.error;
  return typeof e === 'string' && e.trim() ? e.trim() : '';
}

const CATEGORY_ICONS: Record<string, typeof Database> = {
  database: Database,
  auth: ShieldCheck,
  email: Mail,
  payments: Wallet,
  cloud: Globe,
  messaging: Globe,
  ai: FileCog,
  general: Server,
  custom: FileCog,
  security: Lock,
};

function timeAgo(iso: string | null | undefined, lang: string): string {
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

// ─── Component ──────────────────────────────────────────────────────────────

export function AdminEnvManager() {
  const { t, lang } = useLanguage();
  const localized = (obj: Trilingual | undefined) => (obj ? (lang === 'ar' ? obj.ar : lang === 'fr' ? obj.fr : obj.en) : '');

  // ── Config data ──
  const [scope, setScope] = useState<EnvScope>('api');
  const [config, setConfig] = useState<EnvConfig | null>(null);
  const [loading, setLoading] = useState(true);
  const [audit, setAudit] = useState<AuditRow[]>([]);
  const [backups, setBackups] = useState<BackupMeta[]>([]);

  // ── Pending changes (batched save) ──
  const [pending, setPending] = useState<PendingChange[]>([]);

  // ── Edit dialog ──
  const [editVar, setEditVar] = useState<EnvVarView | null>(null);
  const [editValue, setEditValue] = useState('');
  const [editValidating, setEditValidating] = useState(false);
  const [editValidationError, setEditValidationError] = useState('');

  // ── Add variable dialog ──
  const [addOpen, setAddOpen] = useState(false);
  const [addKey, setAddKey] = useState('');
  const [addValue, setAddValue] = useState('');
  const [addSecret, setAddSecret] = useState(false);
  const [addSaving, setAddSaving] = useState(false);

  // ── Save dialog (password confirmation) ──
  const [saveOpen, setSaveOpen] = useState(false);
  const [savePassword, setSavePassword] = useState('');
  const [saveReason, setSaveReason] = useState('');
  const [saving, setSaving] = useState(false);

  // ── Restart banner (after a successful save) ──
  const [restartNotice, setRestartNotice] = useState<{ api: boolean; web: boolean; requiresRebuild: boolean; instructions?: string } | null>(null);
  const [restartOpen, setRestartOpen] = useState(false);
  const [restartPassword, setRestartPassword] = useState('');
  const [restarting, setRestarting] = useState(false);

  // ── Tests ──
  const [tests, setTests] = useState<Record<string, TestResultView | 'running'>>({});

  // ── Backups ──
  const [diffRows, setDiffRows] = useState<{ backupFile: string; rows: DiffRow[] } | null>(null);
  const [restoreTarget, setRestoreTarget] = useState<BackupMeta | null>(null);
  const [restorePassword, setRestorePassword] = useState('');
  const [restoring, setRestoring] = useState(false);

  // ── Loaders ──

  const loadConfig = useCallback(async (targetScope: EnvScope) => {
    setLoading(true);
    try {
      const res = await apiFetch(`/api/admin/env-manager/config?scope=${targetScope}`);
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      setConfig(unwrapPayload<EnvConfig>(body));
    } catch (error) {
      toast.error(`${t('envManagerLoadFailed')}: ${apiErrorText((error as Error).message, lang)}`);
    } finally {
      setLoading(false);
    }
  }, [t]);

  const loadAudit = useCallback(async () => {
    try {
      const res = await apiFetch('/api/admin/env-manager/audit?limit=40');
      const body = await res.json();
      if (!res.ok) return;
      setAudit(unwrapPayload<{ rows: AuditRow[] }>(body).rows || []);
    } catch {
      /* audit is non-critical — silent */
    }
  }, []);

  const loadBackups = useCallback(async (targetScope: EnvScope) => {
    try {
      const res = await apiFetch(`/api/admin/env-manager/backups?scope=${targetScope}`);
      const body = await res.json();
      if (!res.ok) return;
      setBackups(unwrapPayload<{ backups: BackupMeta[] }>(body).backups || []);
    } catch {
      /* non-critical */
    }
  }, []);

  useEffect(() => {
    void loadConfig(scope);
    void loadBackups(scope);
    void loadAudit();
    setPending([]);
    setDiffRows(null);
    setRestartNotice(null);
  }, [scope, loadConfig, loadBackups, loadAudit]);

  // ── Pending-change helpers ──

  const queueChange = (change: PendingChange) => {
    setPending((prev) => [...prev.filter((p) => p.key !== change.key), change]);
  };

  const removeFromPending = (key: string) => {
    setPending((prev) => prev.filter((p) => p.key !== key));
  };

  // ── Edit flow ──

  const openEdit = (variable: EnvVarView) => {
    setEditVar(variable);
    setEditValue(variable.secret ? '' : variable.value || '');
    setEditValidationError('');
  };

  const confirmEdit = async () => {
    if (!editVar) return;
    setEditValidating(true);
    setEditValidationError('');
    try {
      const res = await apiFetch('/api/admin/env-manager/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: editVar.key, value: editValue }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      const result = unwrapPayload<{ ok: boolean; message?: string }>(body);
      if (!result.ok) {
        setEditValidationError(result.message ? apiErrorText(result.message, lang) : t('envManagerInvalidValue'));
        return;
      }
      const currentMasked = editVar.secret ? editVar.maskedValue : editVar.value;
      const newMasked = editVar.secret ? (editValue ? '••••••••' : '') : editValue;
      if (editValue === (editVar.secret ? '' : editVar.value || '')) {
        // Unchanged — nothing to queue.
        setEditVar(null);
        return;
      }
      queueChange({ key: editVar.key, action: 'set', value: editValue, secret: editVar.secret, newMasked });
      void currentMasked;
      setEditVar(null);
    } catch (error) {
      setEditValidationError((error as Error).message);
    } finally {
      setEditValidating(false);
    }
  };

  const confirmAdd = async () => {
    const key = addKey.trim().toUpperCase();
    if (!/^[A-Z][A-Z0-9_]*$/.test(key)) {
      toast.error(t('envManagerInvalidKeyFormat'));
      return;
    }
    if (config?.variables.some((v) => v.key === key)) {
      toast.error(t('envManagerKeyExists'));
      return;
    }
    setAddSaving(true);
    try {
      const res = await apiFetch('/api/admin/env-manager/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, value: addValue }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      const result = unwrapPayload<{ ok: boolean; message?: string }>(body);
      if (!result.ok) {
        toast.error(result.message ? apiErrorText(result.message, lang) : t('envManagerInvalidValue'));
        return;
      }
      queueChange({ key, action: 'set', value: addValue, secret: addSecret, newMasked: addSecret ? '••••••••' : addValue });
      setAddOpen(false);
      setAddKey('');
      setAddValue('');
      setAddSecret(false);
    } catch (error) {
      toast.error(`${t('envManagerActionFailed')}: ${apiErrorText((error as Error).message, lang)}`);
    } finally {
      setAddSaving(false);
    }
  };

  // ── Save flow ──

  const openSaveDialog = () => {
    setSavePassword('');
    setSaveReason('');
    setSaveOpen(true);
  };

  const submitSave = async () => {
    if (pending.length === 0) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/admin/env-manager/save', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope,
          password: savePassword,
          reason: saveReason.trim() || undefined,
          changes: pending.map((p) => ({ key: p.key, action: p.action, value: p.action === 'set' ? p.value : undefined })),
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      const result = unwrapPayload<SaveResult>(body);
      toast.success(`${t('envManagerSaved')} — ${result.applied.length} ✓`);
      setSaveOpen(false);
      setPending([]);
      setRestartNotice({ api: result.restart.api, web: result.restart.web || result.requiresRebuild, requiresRebuild: result.requiresRebuild });
      await Promise.all([loadConfig(scope), loadBackups(scope), loadAudit()]);
    } catch (error) {
      toast.error(`${t('envManagerSaveFailed')}: ${apiErrorText((error as Error).message, lang)}`);
    } finally {
      setSaving(false);
    }
  };

  // ── Restart flow ──

  const submitRestart = async (service: 'api' | 'web') => {
    setRestarting(true);
    try {
      const res = await apiFetch('/api/admin/env-manager/restart', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ service, password: restartPassword }),
      });
      const body = await res.json();
      if (!res.ok) {
        // The error text IS the controlled-restart instruction when the
        // supervisor does not allow self-exit — surface it in the banner.
        setRestartNotice((prev) => ({ api: service === 'api', web: service === 'web', requiresRebuild: false, instructions: errTextOf(body) }));
        toast.error(errTextOf(body) ? apiErrorText(errTextOf(body), lang) : t('envManagerRestartFailed'));
        setRestartOpen(false);
        return;
      }
      toast.success(t('envManagerRestartScheduled'));
      setRestartOpen(false);
      setRestartNotice(null);
    } catch (error) {
      toast.error(`${t('envManagerRestartFailed')}: ${apiErrorText((error as Error).message, lang)}`);
    } finally {
      setRestarting(false);
    }
  };

  // ── Tests ──

  const runTest = async (target: 'database' | 'email' | 'payments') => {
    setTests((prev) => ({ ...prev, [target]: 'running' }));
    try {
      // Pending values win — test what WOULD apply, not only what is stored.
      const pendingForTarget = Object.fromEntries(
        pending.filter((p) => p.action === 'set' && (target === 'database' ? p.key === 'DATABASE_URL' : target === 'email' ? p.key.startsWith('SMTP_') || p.key === 'RESEND_API_KEY' : p.key.startsWith('CHARGILY_'))).map((p) => [p.key, p.value || '']),
      );
      const res = await apiFetch('/api/admin/env-manager/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, target, values: pendingForTarget }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      const result = unwrapPayload<TestResultView>(body);
      setTests((prev) => ({ ...prev, [target]: result }));
      void loadAudit();
    } catch (error) {
      setTests((prev) => ({ ...prev, [target]: { ok: false, message: apiErrorText((error as Error).message, lang), target } }));
    }
  };

  // ── Backups ──

  const openDiff = async (backup: BackupMeta) => {
    try {
      const res = await apiFetch(`/api/admin/env-manager/backups/diff?scope=${scope}&file=${encodeURIComponent(backup.file)}`);
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      setDiffRows({ backupFile: backup.file, rows: unwrapPayload<{ rows: DiffRow[] }>(body).rows || [] });
    } catch (error) {
      toast.error(`${t('envManagerActionFailed')}: ${apiErrorText((error as Error).message, lang)}`);
    }
  };

  const submitRestore = async () => {
    if (!restoreTarget) return;
    setRestoring(true);
    try {
      const res = await apiFetch('/api/admin/env-manager/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope, file: restoreTarget.file, password: restorePassword }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      toast.success(`${t('envManagerRestored')} — ${restoreTarget.file}`);
      setRestoreTarget(null);
      setRestorePassword('');
      setRestartNotice({ api: true, web: scope === 'web', requiresRebuild: scope === 'web' });
      await Promise.all([loadConfig(scope), loadBackups(scope), loadAudit()]);
    } catch (error) {
      toast.error(`${t('envManagerRestoreFailed')}: ${apiErrorText((error as Error).message, lang)}`);
    } finally {
      setRestoring(false);
    }
  };

  // ── Derived ──

  const variablesByCategory = (categoryId: string): EnvVarView[] =>
    (config?.variables || []).filter((v) => v.category === categoryId).sort((a, b) => a.key.localeCompare(b.key));

  const pendingFor = (key: string): PendingChange | undefined => pending.find((p) => p.key === key);

  // ── Render ──

  return (
    <div className="space-y-4">
      {/* Restart / rebuild notice banner */}
      {restartNotice && (
        <motion.div initial={{ opacity: 0, y: -6 }} animate={{ opacity: 1, y: 0 }}>
          <div className="flex flex-wrap items-start gap-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-xs text-amber-800 dark:border-amber-500/40 dark:bg-amber-950/30 dark:text-amber-300">
            <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" />
            <div className="min-w-0 flex-1 space-y-1">
              <p className="font-semibold">{t('envManagerRestartNeeded')}</p>
              {restartNotice.requiresRebuild && <p>{t('envManagerRebuildNote')}</p>}
              {restartNotice.instructions && <p className="font-mono break-all">{restartNotice.instructions}</p>}
              <div className="flex flex-wrap gap-2 pt-1">
                {restartNotice.api && (
                  <Button size="sm" variant="outline" className="h-7 gap-1.5 text-xs" onClick={() => { setRestartPassword(''); setRestartOpen(true); }}>
                    <RefreshCw className="h-3.5 w-3.5" />
                    {t('envManagerRestartApi')}
                  </Button>
                )}
              </div>
            </div>
            <Button variant="ghost" size="icon" className="h-6 w-6 shrink-0" onClick={() => setRestartNotice(null)} aria-label="dismiss">
              <X className="h-3.5 w-3.5" />
            </Button>
          </div>
        </motion.div>
      )}

      {/* Pending changes banner */}
      {pending.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-primary/40 bg-primary/5 p-3 text-xs">
          <Info className="h-4 w-4 shrink-0 text-primary" />
          <span className="font-medium">{t('envManagerPendingCount').replace('{n}', String(pending.length))}</span>
          <div className="flex min-w-0 flex-1 flex-wrap gap-1">
            {pending.map((p) => (
              <Badge key={p.key} variant="outline" className="gap-1 font-mono text-[10px]">
                {p.key}: {p.action === 'delete' ? '∅' : p.newMasked || '••••••'}
                <button type="button" onClick={() => removeFromPending(p.key)} aria-label={`${t('envManagerDiscard')} ${p.key}`} className="ms-0.5 rounded hover:text-red-600">
                  <X className="h-3 w-3" />
                </button>
              </Badge>
            ))}
          </div>
          <div className="flex gap-2">
            <Button size="sm" variant="ghost" className="h-7 text-xs" onClick={() => setPending([])}>
              {t('envManagerDiscard')}
            </Button>
            <Button size="sm" className="h-7 gap-1.5 text-xs" onClick={openSaveDialog}>
              <ShieldCheck className="h-3.5 w-3.5" />
              {t('envManagerSaveChanges')}
            </Button>
          </div>
        </div>
      )}

      {/* Scope tabs */}
      <Tabs value={scope} onValueChange={(v) => setScope(v as EnvScope)}>
        <TabsList className="grid w-full max-w-md grid-cols-2">
          <TabsTrigger value="api" className="gap-2">
            <Server className="h-4 w-4" />
            {t('envManagerScopeApi')}
          </TabsTrigger>
          <TabsTrigger value="web" className="gap-2">
            <Globe className="h-4 w-4" />
            {t('envManagerScopeWeb')}
          </TabsTrigger>
        </TabsList>

        <TabsContent value="api" />
        <TabsContent value="web" />
      </Tabs>

      {/* Managed file banner */}
      <div className="rounded-xl border bg-muted/30 p-3 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          <FileCog className="h-4 w-4 text-primary" />
          <span className="font-medium">{t('envManagerFileLabel')}:</span>
          <code className="break-all rounded bg-background px-1.5 py-0.5 font-mono text-[11px]">{config?.file.path || '…'}</code>
          {config && !config.file.exists && <Badge variant="destructive" className="text-[10px]">{t('envManagerFileMissing')}</Badge>}
          {config?.file.requiresRebuild && <Badge variant="secondary" className="text-[10px]">{t('envManagerRebuildBadge')}</Badge>}
        </div>
        <p className="mt-1.5 flex items-center gap-1 text-[11px] text-muted-foreground">
          <Lock className="h-3 w-3 shrink-0" />
          {t('envManagerSecurityNote')}
        </p>
      </div>

      {/* Tests card */}
      <Card className="p-4">
        <h3 className="mb-3 text-sm font-semibold">{t('envManagerTestsTitle')}</h3>
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
          {(['database', 'email', 'payments'] as const).map((target) => {
            const result = tests[target];
            return (
              <div key={target} className="space-y-2">
                <Button size="sm" variant="outline" className="w-full gap-2" onClick={() => void runTest(target)} disabled={result === 'running'}>
                  {result === 'running' ? <Loader2 className="h-4 w-4 animate-spin" /> : target === 'database' ? <Database className="h-4 w-4" /> : target === 'email' ? <Mail className="h-4 w-4" /> : <Wallet className="h-4 w-4" />}
                  {target === 'database' ? t('envManagerTestDb') : target === 'email' ? t('envManagerTestEmail') : t('envManagerTestPayments')}
                </Button>
                {result && result !== 'running' && (
                  <div className={`flex items-start gap-1.5 rounded-lg px-2.5 py-2 text-[11px] ${result.ok ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300' : 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300'}`}>
                    {result.ok ? <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
                    <span className="break-all">{result.message}</span>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </Card>

      {/* Variables by category */}
      {loading ? (
        <div className="space-y-3">
          <Skeleton className="h-24" />
          <Skeleton className="h-24" />
        </div>
      ) : (
        (config?.categories || []).map((category) => {
          const Icon = CATEGORY_ICONS[category.id] || FileCog;
          const vars = variablesByCategory(category.id);
          if (vars.length === 0) return null;
          return (
            <Card key={category.id} className="overflow-hidden">
              <div className="flex items-center justify-between gap-2 border-b bg-muted/30 px-4 py-2.5">
                <h3 className="flex items-center gap-2 text-sm font-semibold">
                  <Icon className="h-4 w-4 text-primary" />
                  {localized(category.label)}
                  <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">{vars.length}</Badge>
                </h3>
                {category.id === 'custom' && (
                  <Button size="sm" variant="outline" className="h-7 gap-1.5 text-xs" onClick={() => { setAddKey(''); setAddValue(''); setAddSecret(false); setAddOpen(true); }}>
                    <Plus className="h-3.5 w-3.5" />
                    {t('envManagerAddVariable')}
                  </Button>
                )}
              </div>
              <div className="max-h-96 divide-y overflow-y-auto">
                {vars.map((variable) => {
                  const queued = pendingFor(variable.key);
                  const effectiveValue = variable.secret ? variable.maskedValue : variable.value;
                  return (
                    <div key={variable.key} className="flex flex-wrap items-center gap-2 px-4 py-2.5">
                      <div className="min-w-[180px] flex-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <code className="font-mono text-xs font-semibold">{variable.key}</code>
                          {variable.required && <Badge variant="secondary" className="text-[9px]">{t('envManagerRequiredBadge')}</Badge>}
                          {variable.locked && <Badge variant="outline" className="gap-0.5 text-[9px]"><Lock className="h-2.5 w-2.5" />{t('envManagerLockedBadge')}</Badge>}
                          {queued && <Badge className="text-[9px]">{queued.action === 'delete' ? '∅' : '✎'}</Badge>}
                          {variable.restart && <Badge variant="outline" className="text-[9px]">{variable.restart === 'api' ? '↻ API' : variable.restart === 'web' ? '↻ WEB' : '↻ API+WEB'}</Badge>}
                        </div>
                        {variable.description && <p className="mt-0.5 text-[11px] text-muted-foreground">{localized(variable.description)}</p>}
                        {variable.locked && variable.lockedReason && <p className="mt-0.5 text-[10px] text-amber-600 dark:text-amber-400">{t('envManagerLockedHint')}</p>}
                      </div>
                      <div className="min-w-[120px] max-w-[240px] truncate rounded bg-muted/50 px-2 py-1 font-mono text-[11px]" dir="ltr">
                        {variable.locked ? '••••••••' : variable.present ? effectiveValue || '—' : <span className="text-muted-foreground/60">{t('envManagerNotSet')}</span>}
                        {queued && queued.action === 'set' && (
                          <span className="ms-1 text-primary">→ {queued.secret ? '••••••••' : queued.newMasked}</span>
                        )}
                      </div>
                      <div className="flex items-center gap-1">
                        {!variable.locked && (
                          <>
                            <Button variant="ghost" size="icon" className="h-7 w-7" onClick={() => openEdit(variable)} aria-label={`${t('envManagerEdit')} ${variable.key}`} title={t('envManagerEdit')}>
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                            {variable.deletable && variable.present && (
                              <Button
                                variant="ghost"
                                size="icon"
                                className="h-7 w-7 text-red-600 hover:text-red-700 dark:text-red-400"
                                onClick={() => queueChange({ key: variable.key, action: 'delete', secret: variable.secret })}
                                aria-label={`${t('envManagerDelete')} ${variable.key}`}
                                title={t('envManagerDelete')}
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </Button>
                            )}
                          </>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </Card>
          );
        })
      )}

      {/* Backups card */}
      <Card className="p-4">
        <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold">
          <Archive className="h-4 w-4 text-primary" />
          {t('envManagerBackupsTitle')}
        </h3>
        {backups.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('envManagerBackupsEmpty')}</p>
        ) : (
          <div className="max-h-60 space-y-1.5 overflow-y-auto pe-1">
            {backups.map((backup) => (
              <div key={backup.file} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-xs">
                <div className="min-w-0">
                  <code className="font-mono text-[11px]">{backup.file}</code>
                  <span className="ms-2 text-[10px] text-muted-foreground">{timeAgo(backup.createdAt, lang)} · {(backup.sizeBytes / 1024).toFixed(1)} KB</span>
                </div>
                <div className="flex gap-1.5">
                  <Button size="sm" variant="ghost" className="h-7 gap-1.5 text-xs" onClick={() => void openDiff(backup)}>
                    <History className="h-3.5 w-3.5" />
                    {t('envManagerDiff')}
                  </Button>
                  <Button size="sm" variant="outline" className="h-7 gap-1.5 text-xs" onClick={() => { setRestorePassword(''); setRestoreTarget(backup); }}>
                    <Undo2 className="h-3.5 w-3.5" />
                    {t('envManagerRestore')}
                  </Button>
                </div>
              </div>
            ))}
          </div>
        )}
        {diffRows && (
          <div className="mt-3 rounded-xl border p-3">
            <p className="mb-2 text-xs font-semibold">{t('envManagerDiffTitle').replace('{file}', diffRows.backupFile)}</p>
            {diffRows.rows.filter((r) => r.changed).length === 0 ? (
              <p className="text-[11px] text-muted-foreground">{t('envManagerDiffEmpty')}</p>
            ) : (
              <div className="max-h-48 space-y-1 overflow-y-auto">
                {diffRows.rows
                  .filter((r) => r.changed)
                  .map((row) => (
                    <div key={row.key} className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                      <span className="font-semibold">{row.key}</span>
                      <span className="text-muted-foreground">{row.inBackup ? row.backupMasked : '∅'}</span>
                      <span>→</span>
                      <span>{row.inCurrent ? row.currentMasked : '∅'}</span>
                    </div>
                  ))}
              </div>
            )}
          </div>
        )}
      </Card>

      {/* Audit card */}
      <Card className="p-4">
        <h3 className="mb-3 flex items-center gap-2 text-sm font-semibold">
          <History className="h-4 w-4 text-primary" />
          {t('envManagerAuditTitle')}
          {config && config.auditTotal > 0 && <Badge variant="secondary" className="h-5 px-1.5 text-[10px]">{config.auditTotal}</Badge>}
        </h3>
        {audit.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t('envManagerAuditEmpty')}</p>
        ) : (
          <div className="max-h-72 space-y-1.5 overflow-y-auto pe-1">
            {audit.map((row) => {
              let variablesSummary = '';
              try {
                const parsed = JSON.parse(row.variables || '[]') as Array<{ key?: string; change?: string }>;
                variablesSummary = parsed.map((v) => v.key || '?').join(', ');
              } catch {
                variablesSummary = row.variables?.slice(0, 60) || '';
              }
              return (
                <div key={row.id} className="flex flex-wrap items-start gap-2 rounded-lg border px-3 py-2 text-xs">
                  <Badge variant={row.success ? 'default' : 'destructive'} className="h-5 shrink-0 px-1.5 text-[9px]">
                    {row.action}
                  </Badge>
                  <span className="font-medium">{row.actorName}</span>
                  <code className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground">{variablesSummary}</code>
                  {row.detail && <span className="w-full truncate text-[10px] text-muted-foreground">{row.detail}</span>}
                  <span className="shrink-0 text-[10px] text-muted-foreground">{timeAgo(row.createdAt, lang)}</span>
                </div>
              );
            })}
          </div>
        )}
      </Card>

      {/* ─── Edit variable dialog ─────────────────────────────────────── */}
      <Dialog open={Boolean(editVar)} onOpenChange={(open) => { if (!open) setEditVar(null); }}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="font-mono text-sm">{editVar?.key}</DialogTitle>
            <DialogDescription>{localized(editVar?.description)}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label htmlFor="env-edit-value">{t('envManagerNewValue')}</Label>
              <Input
                id="env-edit-value"
                type={editVar?.secret ? 'password' : 'text'}
                value={editValue}
                onChange={(e) => setEditValue(e.target.value)}
                placeholder={editVar?.secret ? t('envManagerKeepBlank') : (editVar?.value || '')}
                autoComplete="off"
                dir="ltr"
                className="font-mono text-xs"
              />
              {editVar?.secret && <p className="mt-1 text-[11px] text-muted-foreground">{t('envManagerSecretNote')}</p>}
              {editVar?.multiline && <p className="mt-1 text-[11px] text-muted-foreground">{t('envManagerMultilineNote')}</p>}
            </div>
            {editValidationError && (
              <div className="flex items-start gap-1.5 rounded-lg bg-red-50 px-3 py-2 text-xs text-red-700 dark:bg-red-950/40 dark:text-red-300">
                <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span className="break-all">{editValidationError}</span>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setEditVar(null)}>{t('cancel')}</Button>
            <Button onClick={() => void confirmEdit()} disabled={editValidating} className="gap-2">
              {editValidating && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('envManagerQueueChange')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ─── Add variable dialog ──────────────────────────────────────── */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm">
              <Plus className="h-4 w-4" />
              {t('envManagerAddVariable')}
            </DialogTitle>
            <DialogDescription>{t('envManagerAddNote')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label htmlFor="env-add-key">{t('envManagerAddKeyLabel')}</Label>
              <Input
                id="env-add-key"
                value={addKey}
                onChange={(e) => setAddKey(e.target.value.toUpperCase())}
                placeholder="MY_NEW_VARIABLE"
                autoComplete="off"
                dir="ltr"
                className="font-mono text-xs"
              />
            </div>
            <div>
              <Label htmlFor="env-add-value">{t('envManagerAddValueLabel')}</Label>
              <Input
                id="env-add-value"
                type={addSecret ? 'password' : 'text'}
                value={addValue}
                onChange={(e) => setAddValue(e.target.value)}
                autoComplete="off"
                dir="ltr"
                className="font-mono text-xs"
              />
              <label className="mt-1.5 flex items-center gap-2 text-[11px] text-muted-foreground">
                <input type="checkbox" checked={addSecret} onChange={(e) => setAddSecret(e.target.checked)} className="h-3.5 w-3.5" />
                {t('envManagerMarkSecret')}
              </label>
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setAddOpen(false)}>{t('cancel')}</Button>
            <Button onClick={() => void confirmAdd()} disabled={addSaving || !addKey.trim()} className="gap-2">
              {addSaving && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('envManagerQueueChange')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ─── Save dialog (password confirmation) ──────────────────────── */}
      <Dialog open={saveOpen} onOpenChange={setSaveOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm">
              <ShieldCheck className="h-4 w-4" />
              {t('envManagerSaveTitle')}
            </DialogTitle>
            <DialogDescription>{t('envManagerSaveNote')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div className="rounded-xl border bg-muted/30 p-3 text-xs">
              {pending.map((p) => (
                <div key={p.key} className="flex items-center justify-between gap-2 py-0.5 font-mono">
                  <span className="font-semibold">{p.key}</span>
                  <span className="text-muted-foreground">
                    {p.action === 'delete' ? '∅' : p.secret ? '••••••••' : p.newMasked}
                  </span>
                </div>
              ))}
            </div>
            <div>
              <Label htmlFor="env-save-password">{t('envManagerPasswordLabel')}</Label>
              <Input
                id="env-save-password"
                type="password"
                value={savePassword}
                onChange={(e) => setSavePassword(e.target.value)}
                placeholder="••••••••"
                autoComplete="current-password"
              />
              <p className="mt-1 text-[11px] text-muted-foreground">{t('envManagerPasswordNote')}</p>
            </div>
            <div>
              <Label htmlFor="env-save-reason">{t('envManagerReasonLabel')}</Label>
              <Input id="env-save-reason" value={saveReason} onChange={(e) => setSaveReason(e.target.value)} placeholder={t('envManagerReasonPlaceholder')} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setSaveOpen(false)}>{t('cancel')}</Button>
            <Button onClick={() => void submitSave()} disabled={saving || !savePassword} className="gap-2">
              {saving && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('envManagerConfirmSave')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ─── Restart dialog (password confirmation) ───────────────────── */}
      <Dialog open={restartOpen} onOpenChange={setRestartOpen}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2 text-sm">
              <RefreshCw className="h-4 w-4" />
              {t('envManagerRestartTitle')}
            </DialogTitle>
            <DialogDescription>{t('envManagerRestartNote')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label htmlFor="env-restart-password">{t('envManagerPasswordLabel')}</Label>
              <Input
                id="env-restart-password"
                type="password"
                value={restartPassword}
                onChange={(e) => setRestartPassword(e.target.value)}
                placeholder="••••••••"
                autoComplete="current-password"
              />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setRestartOpen(false)}>{t('cancel')}</Button>
            <Button onClick={() => void submitRestart('api')} disabled={restarting || !restartPassword} className="gap-2">
              {restarting && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('envManagerRestartApi')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ─── Restore confirm ──────────────────────────────────────────── */}
      <AlertDialog open={Boolean(restoreTarget)} onOpenChange={(open) => { if (!open) setRestoreTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('envManagerRestoreConfirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {restoreTarget?.file}
              <br />
              {t('envManagerRestoreConfirmText')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="space-y-2">
            <Label htmlFor="env-restore-password">{t('envManagerPasswordLabel')}</Label>
            <Input
              id="env-restore-password"
              type="password"
              value={restorePassword}
              onChange={(e) => setRestorePassword(e.target.value)}
              placeholder="••••••••"
              autoComplete="current-password"
            />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={restoring}>{t('cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); void submitRestore(); }}
              disabled={restoring || !restorePassword}
              className="bg-amber-600 text-white hover:bg-amber-700 focus-visible:ring-amber-600"
            >
              {restoring ? <Loader2 className="h-4 w-4 animate-spin" /> : t('envManagerRestore')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

export default AdminEnvManager;
