'use client';

/**
 * AdminAiServicesManager (0.6.152) — "AI Services Manager" console.
 *
 * ONE super-admin surface for everything AI on the platform. TWO tabs:
 *
 *   1. API KEYS — register keys from the supported providers (ZAI GLM,
 *      Google Gemini, Claude, DeepSeek, ChatGPT, Cloudflare Workers AI). The
 *      add-key flow TESTS the key live and DISCOVERS the models the key is allowed
 *      to use (provider model-list endpoint → known-good static fallback),
 *      then the admin selects the model the key uses. Registered keys can be
 *      re-tested, re-discovered, edited, toggled active and deleted at will.
 *
 *   2. AI SERVICES — every platform service that consumes AI (translation
 *      agent, category creation, …). Each service binds a DEFAULT
 *      (key + model) and a FALLBACK (key + model): when the default call
 *      fails the fallback is tried automatically (aiChatForService). A
 *      "Test now" probe exercises the whole chain live and the card shows
 *      the outcome of the last real call.
 *
 * API: /api/admin/ai-manager/* (SUPER_ADMIN) — routes/ai-manager.ts.
 * Runtime consumers: apps/api/src/lib/ai-manager.ts (aiChatForService) used
 * by the translation-agent engine BEFORE its legacy key paths.
 *
 * Registered as view 'admin-ai-services-manager' → /admin/ai-services-manager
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
  Sparkles,
  Plus,
  Loader2,
  RefreshCw,
  KeyRound,
  Trash2,
  Pencil,
  Bot,
  CheckCircle2,
  XCircle,
  ShieldCheck,
  ArrowDownUp,
  PlayCircle,
  Info,
  PlugZap,
} from 'lucide-react';
import { toast } from 'sonner';
import { AdminAgenciesManagementSectionPage } from '@/components/admin/admin-agencies-management-section-page';
import { PlatformKeysTab } from '@/components/admin/admin-ai-manager-platform-keys';

// ─── Types (mirror routes/ai-manager.ts payloads) ────────────────────────────

type ProviderId = 'ZAI' | 'GEMINI' | 'CLAUDE' | 'DEEPSEEK' | 'OPENAI' | 'CLOUDFLARE';

const PROVIDER_LABELS: Record<ProviderId, string> = {
  ZAI: 'ZAI GLM',
  GEMINI: 'Google Gemini',
  CLAUDE: 'Claude (Anthropic)',
  DEEPSEEK: 'DeepSeek',
  OPENAI: 'ChatGPT (OpenAI)',
  CLOUDFLARE: 'Cloudflare Workers AI',
};

const PROVIDER_STATIC_MODELS: Record<ProviderId, string[]> = {
  ZAI: ['glm-4.7-flash', 'glm-4.6', 'glm-4.5-flash', 'glm-4.5-air', 'glm-4-plus'],
  GEMINI: ['gemini-2.5-flash', 'gemini-2.5-pro', 'gemini-2.0-flash', 'gemini-2.0-flash-lite', 'gemini-1.5-flash'],
  CLAUDE: ['claude-sonnet-4-5', 'claude-opus-4-1', 'claude-haiku-4-5', 'claude-3-5-haiku-latest', 'claude-3-7-sonnet-latest'],
  DEEPSEEK: ['deepseek-chat', 'deepseek-reasoner'],
  OPENAI: ['gpt-4o-mini', 'gpt-4o', 'gpt-4.1-mini', 'gpt-4.1', 'o4-mini'],
  CLOUDFLARE: [
    '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    '@cf/meta/llama-3.1-8b-instruct',
    '@cf/meta/llama-3.1-8b-instruct-fp8',
    '@cf/qwen/qwen2.5-14b-instruct',
    '@cf/mistralai/mistral-7b-instruct-v0.3',
    '@cf/google/gemma-7b-it',
  ],
};

interface ProviderOverview {
  id: ProviderId;
  defaultBase: string;
  keyHint: string;
  keys: number;
  activeKeys: number;
}

interface Overview {
  providers: ProviderOverview[];
  totals: { keys: number; activeKeys: number; services: number; configuredServices: number; healthyKeys: number };
}

interface KeyRow {
  id: string;
  label: string;
  provider: ProviderId;
  maskedKey: string;
  baseUrl: string | null;
  model: string | null;
  models: string[];
  isActive: boolean;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastTestMessage: string | null;
}

interface TestResult {
  ok: boolean;
  message: string;
  models: string[];
  source: 'live' | 'static';
  chatOk?: boolean;
  chatMessage?: string;
}

interface ServiceKeyOpt {
  id: string;
  label: string;
  provider: ProviderId;
  model: string | null;
  models: string[];
}

interface ServiceRow {
  serviceKey: string;
  name: { en: string; fr: string; ar: string };
  description: { en: string; fr: string; ar: string };
  enabled: boolean;
  defaultKeyId: string | null;
  defaultModel: string | null;
  fallbackKeyId: string | null;
  fallbackModel: string | null;
  lastUsedAt: string | null;
  lastResultOk: boolean | null;
  lastResultMessage: string | null;
}

interface ServiceTestOutcome {
  ok: boolean;
  text: string;
}

/** apiClient auto-unwraps `{ success, data }` envelopes — accept both shapes. */
function unwrapPayload<T>(payload: unknown): T {
  if (payload && typeof payload === 'object' && !Array.isArray(payload) && 'data' in (payload as Record<string, unknown>)) {
    return ((payload as { data?: unknown }).data ?? payload) as T;
  }
  return payload as T;
}

/** Server error text from a non-ok apiFetch response body. */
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

export function AdminAiServicesManager() {
  const { t, lang } = useLanguage();

  // ── Overview + keys + services ──
  const [overview, setOverview] = useState<Overview | null>(null);
  const [keys, setKeys] = useState<KeyRow[]>([]);
  const [keysLoading, setKeysLoading] = useState(true);
  const [services, setServices] = useState<ServiceRow[]>([]);
  const [serviceKeys, setServiceKeys] = useState<ServiceKeyOpt[]>([]);
  const [servicesLoading, setServicesLoading] = useState(true);

  // ── Per-row busy states ──
  const [busyKeyId, setBusyKeyId] = useState<string | null>(null);
  const [testingServiceKey, setTestingServiceKey] = useState<string | null>(null);
  const [serviceOutcomes, setServiceOutcomes] = useState<Record<string, ServiceTestOutcome>>({});

  // ── Add-key dialog ──
  const [addOpen, setAddOpen] = useState(false);
  const [addProvider, setAddProvider] = useState<ProviderId>('ZAI');
  const [addLabel, setAddLabel] = useState('');
  const [addApiKey, setAddApiKey] = useState('');
  const [addBaseUrl, setAddBaseUrl] = useState('');
  const [addTesting, setAddTesting] = useState(false);
  const [addTestResult, setAddTestResult] = useState<TestResult | null>(null);
  const [addModel, setAddModel] = useState('');
  const [addSaving, setAddSaving] = useState(false);

  // ── Edit-key dialog ──
  const [editKey, setEditKey] = useState<KeyRow | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editApiKey, setEditApiKey] = useState('');
  const [editBaseUrl, setEditBaseUrl] = useState('');
  const [editSaving, setEditSaving] = useState(false);

  // ── Delete confirm ──
  const [deleteTarget, setDeleteTarget] = useState<KeyRow | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  // ── Data loaders ──

  const loadOverview = useCallback(async () => {
    try {
      const res = await apiFetch('/api/admin/ai-manager/overview');
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      setOverview(unwrapPayload<Overview>(body));
    } catch {
      toast.error(t('aiManagerOverviewFailed'));
    }
  }, [t]);

  const loadKeys = useCallback(async () => {
    try {
      const res = await apiFetch('/api/admin/ai-manager/keys');
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      setKeys(unwrapPayload<{ keys: KeyRow[] }>(body).keys || []);
    } catch {
      toast.error(t('aiManagerKeysFailed'));
    } finally {
      setKeysLoading(false);
    }
  }, [t]);

  const loadServices = useCallback(async () => {
    try {
      const res = await apiFetch('/api/admin/ai-manager/services');
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      const data = unwrapPayload<{ services: ServiceRow[]; keys: ServiceKeyOpt[] }>(body);
      setServices(data.services || []);
      setServiceKeys(data.keys || []);
    } catch {
      toast.error(t('aiManagerServicesFailed'));
    } finally {
      setServicesLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadOverview();
    void loadKeys();
    void loadServices();
  }, [loadOverview, loadKeys, loadServices]);

  // ── Key actions ──

  const openAddDialog = () => {
    setAddProvider('ZAI');
    setAddLabel('');
    setAddApiKey('');
    setAddBaseUrl('');
    setAddTestResult(null);
    setAddModel('');
    setAddOpen(true);
  };

  const resetAddTest = () => {
    setAddTestResult(null);
    setAddModel('');
  };

  const runAddTest = async () => {
    if (!addApiKey.trim()) return;
    setAddTesting(true);
    try {
      const res = await apiFetch('/api/admin/ai-manager/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ provider: addProvider, apiKey: addApiKey.trim(), baseUrl: addBaseUrl.trim() || undefined }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      const result = unwrapPayload<TestResult>(body);
      setAddTestResult(result);
      if (!addModel && result.models.length > 0) setAddModel(result.models[0]);
    } catch (error) {
      toast.error(`${t('aiManagerTestFailed')}: ${(error as Error).message}`);
    } finally {
      setAddTesting(false);
    }
  };

  const saveNewKey = async () => {
    if (!addApiKey.trim()) return;
    setAddSaving(true);
    try {
      const res = await apiFetch('/api/admin/ai-manager/keys', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          provider: addProvider,
          label: addLabel.trim() || undefined,
          apiKey: addApiKey.trim(),
          baseUrl: addBaseUrl.trim() || undefined,
          model: addModel.trim() || undefined,
          models: addTestResult?.models,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      toast.success(t('aiManagerKeyAdded'));
      setAddOpen(false);
      // Services tab lists the registered keys as bind options — refresh it too.
      await Promise.all([loadKeys(), loadServices(), loadOverview()]);
    } catch (error) {
      toast.error(`${t('aiManagerActionFailed')}: ${(error as Error).message}`);
    } finally {
      setAddSaving(false);
    }
  };

  const patchKey = async (id: string, data: Record<string, unknown>) => {
    setBusyKeyId(id);
    try {
      const res = await apiFetch(`/api/admin/ai-manager/keys/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      // Keys feed the service-binding selects (label/provider/models) — keep
      // the Services tab data in sync after any key mutation.
      await loadKeys();
      await loadServices();
    } catch (error) {
      toast.error(`${t('aiManagerActionFailed')}: ${(error as Error).message}`);
    } finally {
      setBusyKeyId(null);
    }
  };

  const testStoredKey = async (key: KeyRow) => {
    setBusyKeyId(key.id);
    try {
      const res = await apiFetch(`/api/admin/ai-manager/keys/${key.id}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: key.model || undefined }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      const result = unwrapPayload<TestResult>(body);
      if (result.ok) toast.success(`${t('aiManagerTestOk')} — ${result.message}`);
      else toast.error(`${t('aiManagerTestFailed')} — ${result.message}`);
      await loadKeys();
    } catch (error) {
      toast.error(`${t('aiManagerTestFailed')}: ${(error as Error).message}`);
    } finally {
      setBusyKeyId(null);
    }
  };

  const refreshKeyModels = async (key: KeyRow) => {
    setBusyKeyId(key.id);
    try {
      const res = await apiFetch(`/api/admin/ai-manager/keys/${key.id}/models`, { method: 'POST' });
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      const discovery = unwrapPayload<{ models: string[]; source: string }>(body);
      toast.success(`${t('aiManagerRefreshModels')}: ${discovery.models.length} (${discovery.source})`);
      await loadKeys();
    } catch (error) {
      toast.error(`${t('aiManagerActionFailed')}: ${(error as Error).message}`);
    } finally {
      setBusyKeyId(null);
    }
  };

  const deleteKey = async () => {
    if (!deleteTarget) return;
    setDeleteBusy(true);
    try {
      const res = await apiFetch(`/api/admin/ai-manager/keys/${deleteTarget.id}`, { method: 'DELETE' });
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      toast.success(t('aiManagerKeyDeleted'));
      setDeleteTarget(null);
      await Promise.all([loadKeys(), loadServices(), loadOverview()]);
    } catch (error) {
      toast.error(`${t('aiManagerDeleteFailed')}: ${(error as Error).message}`);
    } finally {
      setDeleteBusy(false);
    }
  };

  // ── Service actions ──

  const patchService = async (serviceKey: string, data: Record<string, unknown>) => {
    try {
      const res = await apiFetch(`/api/admin/ai-manager/services/${serviceKey}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      await loadServices();
    } catch (error) {
      toast.error(`${t('aiManagerActionFailed')}: ${(error as Error).message}`);
    }
  };

  const testService = async (service: ServiceRow) => {
    setTestingServiceKey(service.serviceKey);
    try {
      const res = await apiFetch(`/api/admin/ai-manager/services/${service.serviceKey}/test`, { method: 'POST' });
      const body = await res.json();
      if (!res.ok) {
        const msg = errTextOf(body) || 'failed';
        setServiceOutcomes((prev) => ({ ...prev, [service.serviceKey]: { ok: false, text: msg } }));
        toast.error(`${t('aiServiceTestFailed')} — ${msg}`);
        return;
      }
      const result = unwrapPayload<{ ok: boolean; used?: string; provider?: string; model?: string; error?: string }>(body);
      if (result.ok) {
        const label = result.used === 'fallback' ? t('aiServiceUsedFallback') : t('aiServiceUsedDefault');
        setServiceOutcomes((prev) => ({ ...prev, [service.serviceKey]: { ok: true, text: `${label} — ${result.provider}·${result.model}` } }));
        toast.success(label);
      } else {
        setServiceOutcomes((prev) => ({ ...prev, [service.serviceKey]: { ok: false, text: result.error || 'failed' } }));
        toast.error(`${t('aiServiceTestFailed')} — ${result.error}`);
      }
      await loadServices();
    } catch (error) {
      toast.error(`${t('aiServiceTestFailed')}: ${(error as Error).message}`);
    } finally {
      setTestingServiceKey(null);
    }
  };

  // ── Derived helpers ──

  const modelsForKeyId = (keyId: string | null): { options: string[]; provider: ProviderId | null } => {
    const k = serviceKeys.find((sk) => sk.id === keyId);
    if (!k) return { options: [], provider: null };
    return { options: k.models.length > 0 ? k.models : PROVIDER_STATIC_MODELS[k.provider] || [], provider: k.provider };
  };

  const localized = (obj: { en: string; fr: string; ar: string }) => (lang === 'ar' ? obj.ar : lang === 'fr' ? obj.fr : obj.en);

  const addModelOptions = addTestResult?.models.length
    ? addTestResult.models
    : PROVIDER_STATIC_MODELS[addProvider] || [];

  // ── Render ──

  return (
    <AdminAgenciesManagementSectionPage icon={Sparkles} titleKey="aiManagerTitle" descKey="aiManagerDesc">
      <Tabs defaultValue="keys" className="space-y-4">
        <TabsList className="grid w-full max-w-2xl grid-cols-3">
          <TabsTrigger value="keys" className="gap-2">
            <KeyRound className="h-4 w-4" />
            {t('aiManagerTabKeys')}
            {overview && overview.totals.keys > 0 && (
              <Badge variant="secondary" className="ms-1 h-5 px-1.5 text-[10px]">{overview.totals.keys}</Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="services" className="gap-2">
            <Bot className="h-4 w-4" />
            {t('aiManagerTabServices')}
            {overview && overview.totals.services > 0 && (
              <Badge variant="secondary" className="ms-1 h-5 px-1.5 text-[10px]">{overview.totals.services}</Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="platform" className="gap-2">
            <PlugZap className="h-4 w-4" />
            {t('aiManagerTabPlatform')}
          </TabsTrigger>
        </TabsList>

        {/* ─── API Keys tab ──────────────────────────────────────────── */}
        <TabsContent value="keys" className="space-y-4">
          {/* Providers strip */}
          <div>
            <p className="mb-2 text-xs font-medium text-muted-foreground">{t('aiManagerProvidersRow')}</p>
            <div className="grid grid-cols-2 gap-2 md:grid-cols-3 lg:grid-cols-5">
              {overview
                ? overview.providers.map((p) => (
                    <Card key={p.id} className="p-3">
                      <div className="flex items-center justify-between gap-2">
                        <span className="truncate text-xs font-semibold">{PROVIDER_LABELS[p.id]}</span>
                        <Badge variant={p.activeKeys > 0 ? 'default' : 'outline'} className="h-5 shrink-0 px-1.5 text-[10px]">
                          {p.activeKeys}/{p.keys}
                        </Badge>
                      </div>
                    </Card>
                  ))
                : Array.from({ length: 5 }).map((_, i) => <Skeleton key={i} className="h-11" />)}
            </div>
          </div>

          {/* Keys section header + add button */}
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">{t('aiManagerTabKeys')}</h2>
            <Button size="sm" onClick={openAddDialog} className="gap-2">
              <Plus className="h-4 w-4" />
              {t('aiManagerAddKey')}
            </Button>
          </div>

          {keysLoading ? (
            <div className="space-y-2">
              <Skeleton className="h-16" />
              <Skeleton className="h-16" />
            </div>
          ) : keys.length === 0 ? (
            <Card className="p-8 text-center">
              <KeyRound className="mx-auto mb-3 h-10 w-10 text-muted-foreground/40" />
              <p className="text-sm font-medium">{t('aiManagerNoKeys')}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t('aiManagerNoKeysHint')}</p>
            </Card>
          ) : (
            <Card className="overflow-hidden">
              <div className="max-h-[65vh] overflow-y-auto">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="min-w-[180px]">{t('aiManagerKeyColumn')}</TableHead>
                      <TableHead>{t('aiManagerProviderColumn')}</TableHead>
                      <TableHead className="min-w-[180px]">{t('aiManagerModelColumn')}</TableHead>
                      <TableHead>{t('aiManagerStatusColumn')}</TableHead>
                      <TableHead className="text-end">{t('aiManagerActionsColumn')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {keys.map((key) => {
                      const modelOptions = key.models.length > 0 ? key.models : PROVIDER_STATIC_MODELS[key.provider] || [];
                      return (
                        <TableRow key={key.id}>
                          <TableCell>
                            <div className="font-medium">{key.label}</div>
                            <div className="font-mono text-[11px] text-muted-foreground">{key.maskedKey}</div>
                          </TableCell>
                          <TableCell>
                            <Badge variant="outline" className="text-[10px]">{PROVIDER_LABELS[key.provider]}</Badge>
                          </TableCell>
                          <TableCell>
                            <Select
                              value={key.model || 'none'}
                              onValueChange={(v) => void patchKey(key.id, { model: v === 'none' ? null : v })}
                              disabled={busyKeyId === key.id}
                            >
                              <SelectTrigger className="h-8 w-full min-w-[150px] text-xs" aria-label={t('aiManagerModel')}>
                                <SelectValue placeholder={t('aiManagerModelPlaceholder')} />
                              </SelectTrigger>
                              <SelectContent className="max-h-60">
                                <SelectItem value="none">{t('aiManagerModelPlaceholder')}</SelectItem>
                                {modelOptions.map((m) => (
                                  <SelectItem key={m} value={m} className="font-mono text-xs">{m}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </TableCell>
                          <TableCell>
                            <div className="flex flex-col gap-1">
                              <Badge variant={key.isActive ? 'default' : 'secondary'} className="w-fit text-[10px]">
                                {key.isActive ? t('aiManagerStatusActive') : t('aiManagerStatusInactive')}
                              </Badge>
                              <span className={`text-[10px] ${key.lastTestOk === true ? 'text-emerald-600 dark:text-emerald-400' : key.lastTestOk === false ? 'text-red-600 dark:text-red-400' : 'text-muted-foreground'}`}>
                                {t('aiManagerLastTest')}: {timeAgo(key.lastTestAt, lang)} — {key.lastTestOk === null || key.lastTestOk === undefined ? t('aiManagerNeverTested') : key.lastTestMessage}
                              </span>
                            </div>
                          </TableCell>
                          <TableCell>
                            <div className="flex items-center justify-end gap-1">
                              <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => void testStoredKey(key)} disabled={busyKeyId === key.id} aria-label={t('aiManagerTest')} title={t('aiManagerTest')}>
                                {busyKeyId === key.id ? <Loader2 className="h-4 w-4 animate-spin" /> : <PlayCircle className="h-4 w-4" />}
                              </Button>
                              <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => void refreshKeyModels(key)} disabled={busyKeyId === key.id} aria-label={t('aiManagerRefreshModels')} title={t('aiManagerRefreshModels')}>
                                <RefreshCw className="h-4 w-4" />
                              </Button>
                              <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => { setEditKey(key); setEditLabel(key.label); setEditApiKey(''); setEditBaseUrl(key.baseUrl || ''); }} aria-label={t('aiManagerEdit')} title={t('aiManagerEdit')}>
                                <Pencil className="h-4 w-4" />
                              </Button>
                              <Button variant="ghost" size="icon" className="h-8 w-8 text-red-600 hover:text-red-700 dark:text-red-400" onClick={() => setDeleteTarget(key)} aria-label={t('aiManagerDelete')} title={t('aiManagerDelete')}>
                                <Trash2 className="h-4 w-4" />
                              </Button>
                              <Switch
                                checked={key.isActive}
                                onCheckedChange={(v) => void patchKey(key.id, { isActive: v })}
                                disabled={busyKeyId === key.id}
                                aria-label={key.isActive ? t('aiManagerStatusActive') : t('aiManagerStatusInactive')}
                                className="ms-1"
                              />
                            </div>
                          </TableCell>
                        </TableRow>
                      );
                    })}
                  </TableBody>
                </Table>
              </div>
            </Card>
          )}
        </TabsContent>

        {/* ─── AI Services tab ───────────────────────────────────────── */}
        <TabsContent value="services" className="space-y-4">
          {servicesLoading ? (
            <div className="space-y-4">
              <Skeleton className="h-48" />
              <Skeleton className="h-48" />
            </div>
          ) : (
            <div className="max-h-[70vh] space-y-4 overflow-y-auto pe-1">
              {services.map((service) => {
                const defaultModels = modelsForKeyId(service.defaultKeyId);
                const fallbackModels = modelsForKeyId(service.fallbackKeyId);
                const outcome = serviceOutcomes[service.serviceKey];
                return (
                  <Card key={service.serviceKey} className="p-4 md:p-5">
                    {/* Header: name + enabled */}
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <Bot className="h-4 w-4 shrink-0 text-primary" />
                          <h3 className="truncate text-sm font-semibold">{localized(service.name)}</h3>
                          <Badge variant={service.enabled ? 'default' : 'secondary'} className="text-[10px]">
                            {service.enabled ? t('aiServiceEnabled') : t('aiServiceDisabled')}
                          </Badge>
                        </div>
                        <p className="mt-1 text-xs text-muted-foreground">{localized(service.description)}</p>
                      </div>
                      <Switch
                        checked={service.enabled}
                        onCheckedChange={(v) => void patchService(service.serviceKey, { enabled: v })}
                        aria-label={`${service.name.en} — ${service.enabled ? t('aiServiceEnabled') : t('aiServiceDisabled')}`}
                      />
                    </div>

                    {/* Bindings: default + fallback */}
                    <div className="mt-4 grid grid-cols-1 gap-4 lg:grid-cols-2">
                      {/* Default */}
                      <div className="rounded-xl border bg-muted/30 p-3">
                        <p className="mb-2 text-xs font-semibold text-primary">{t('aiServiceDefaultSection')}</p>
                        <div className="space-y-2">
                          <div>
                            <Label className="text-[11px] text-muted-foreground">{t('aiServiceDefaultKey')}</Label>
                            <Select
                              value={service.defaultKeyId || 'none'}
                              onValueChange={(v) => void patchService(service.serviceKey, { defaultKeyId: v === 'none' ? null : v })}
                            >
                              <SelectTrigger className="h-8 w-full text-xs" aria-label={t('aiServiceDefaultKey')}>
                                <SelectValue placeholder={t('aiServiceNoBinding')} />
                              </SelectTrigger>
                              <SelectContent className="max-h-60">
                                <SelectItem value="none">{t('aiServiceNoBinding')}</SelectItem>
                                {serviceKeys.map((k) => (
                                  <SelectItem key={k.id} value={k.id}>
                                    {k.label} — {PROVIDER_LABELS[k.provider]}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          <div>
                            <Label className="text-[11px] text-muted-foreground">{t('aiServiceDefaultModel')}</Label>
                            <Select
                              value={service.defaultModel || 'key-default'}
                              onValueChange={(v) => void patchService(service.serviceKey, { defaultModel: v === 'key-default' ? null : v })}
                              disabled={!service.defaultKeyId}
                            >
                              <SelectTrigger className="h-8 w-full text-xs" aria-label={t('aiServiceDefaultModel')}>
                                <SelectValue placeholder={t('aiServiceModelAuto')} />
                              </SelectTrigger>
                              <SelectContent className="max-h-60">
                                <SelectItem value="key-default">{t('aiServiceModelAuto')}</SelectItem>
                                {defaultModels.options.map((m) => (
                                  <SelectItem key={m} value={m} className="font-mono text-xs">{m}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        </div>
                      </div>

                      {/* Fallback */}
                      <div className="rounded-xl border border-dashed p-3">
                        <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-amber-600 dark:text-amber-400">
                          <ArrowDownUp className="h-3.5 w-3.5" />
                          {t('aiServiceFallbackSection')}
                        </p>
                        <div className="space-y-2">
                          <div>
                            <Label className="text-[11px] text-muted-foreground">{t('aiServiceFallbackKey')}</Label>
                            <Select
                              value={service.fallbackKeyId || 'none'}
                              onValueChange={(v) => void patchService(service.serviceKey, { fallbackKeyId: v === 'none' ? null : v })}
                            >
                              <SelectTrigger className="h-8 w-full text-xs" aria-label={t('aiServiceFallbackKey')}>
                                <SelectValue placeholder={t('aiServiceNoBinding')} />
                              </SelectTrigger>
                              <SelectContent className="max-h-60">
                                <SelectItem value="none">{t('aiServiceNoBinding')}</SelectItem>
                                {serviceKeys.map((k) => (
                                  <SelectItem key={k.id} value={k.id}>
                                    {k.label} — {PROVIDER_LABELS[k.provider]}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                          <div>
                            <Label className="text-[11px] text-muted-foreground">{t('aiServiceFallbackModel')}</Label>
                            <Select
                              value={service.fallbackModel || 'key-default'}
                              onValueChange={(v) => void patchService(service.serviceKey, { fallbackModel: v === 'key-default' ? null : v })}
                              disabled={!service.fallbackKeyId}
                            >
                              <SelectTrigger className="h-8 w-full text-xs" aria-label={t('aiServiceFallbackModel')}>
                                <SelectValue placeholder={t('aiServiceModelAuto')} />
                              </SelectTrigger>
                              <SelectContent className="max-h-60">
                                <SelectItem value="key-default">{t('aiServiceModelAuto')}</SelectItem>
                                {fallbackModels.options.map((m) => (
                                  <SelectItem key={m} value={m} className="font-mono text-xs">{m}</SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                          </div>
                        </div>
                      </div>
                    </div>

                    <p className="mt-2 flex items-center gap-1 text-[11px] text-muted-foreground">
                      <Info className="h-3 w-3 shrink-0" />
                      {t('aiServiceBindHint')}
                    </p>

                    {/* Footer: last call + test now */}
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2 border-t pt-3">
                      <div className="min-w-0 text-[11px]">
                        <span className="text-muted-foreground">{t('aiServiceLastCall')}: {timeAgo(service.lastUsedAt, lang)} — </span>
                        {service.lastResultOk === null || service.lastResultOk === undefined ? (
                          <span className="text-muted-foreground">{t('aiServiceNeverCalled')}</span>
                        ) : service.lastResultOk ? (
                          <span className="text-emerald-600 dark:text-emerald-400">{service.lastResultMessage}</span>
                        ) : (
                          <span className="text-red-600 dark:text-red-400">{service.lastResultMessage}</span>
                        )}
                      </div>
                      <Button
                        size="sm"
                        variant="outline"
                        className="gap-2"
                        onClick={() => void testService(service)}
                        disabled={testingServiceKey === service.serviceKey}
                      >
                        {testingServiceKey === service.serviceKey ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
                        {t('aiServiceTestNow')}
                      </Button>
                    </div>

                    {/* Live probe outcome */}
                    {outcome && (
                      <div className={`mt-2 flex items-center gap-2 rounded-lg px-3 py-2 text-xs ${outcome.ok ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300' : 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300'}`}>
                        {outcome.ok ? <CheckCircle2 className="h-3.5 w-3.5 shrink-0" /> : <XCircle className="h-3.5 w-3.5 shrink-0" />}
                        <span className="break-all">{outcome.text}</span>
                      </div>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </TabsContent>

        {/* ─── Platform Keys tab (0.6.153 unification) ──────────────── */}
        <TabsContent value="platform" className="space-y-4">
          <PlatformKeysTab
            onRegistryChanged={() => {
              void loadOverview();
              void loadKeys();
              void loadServices();
            }}
          />
        </TabsContent>
      </Tabs>

      {/* ─── Add-key dialog ──────────────────────────────────────────── */}
      <Dialog open={addOpen} onOpenChange={setAddOpen}>
        <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <KeyRound className="h-4 w-4" />
              {t('aiManagerAddKey')}
            </DialogTitle>
            <DialogDescription>{t('aiManagerDesc')}</DialogDescription>
          </DialogHeader>

          <div className="space-y-3">
            {/* Provider */}
            <div>
              <Label htmlFor="ai-add-provider">{t('aiManagerProvider')}</Label>
              <Select
                value={addProvider}
                onValueChange={(v) => { setAddProvider(v as ProviderId); resetAddTest(); }}
              >
                <SelectTrigger id="ai-add-provider" className="w-full">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {(Object.keys(PROVIDER_LABELS) as ProviderId[]).map((p) => (
                    <SelectItem key={p} value={p}>{PROVIDER_LABELS[p]}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
              <p className="mt-1 text-[11px] text-muted-foreground">{overview?.providers.find((p) => p.id === addProvider)?.keyHint}</p>
            </div>

            {/* Label */}
            <div>
              <Label htmlFor="ai-add-label">{t('aiManagerKeyLabel')}</Label>
              <Input id="ai-add-label" value={addLabel} onChange={(e) => setAddLabel(e.target.value)} placeholder={t('aiManagerKeyLabelPlaceholder')} />
            </div>

            {/* API key */}
            <div>
              <Label htmlFor="ai-add-key">{t('aiManagerKeyValue')}</Label>
              <Input
                id="ai-add-key"
                type="password"
                value={addApiKey}
                onChange={(e) => { setAddApiKey(e.target.value); resetAddTest(); }}
                placeholder={t('aiManagerKeyValuePlaceholder')}
                autoComplete="off"
              />
            </div>

            {/* Base URL (optional) */}
            <div>
              <Label htmlFor="ai-add-base">{t('aiManagerBaseUrl')}</Label>
              <Input
                id="ai-add-base"
                value={addBaseUrl}
                onChange={(e) => { setAddBaseUrl(e.target.value); resetAddTest(); }}
                placeholder={overview?.providers.find((p) => p.id === addProvider)?.defaultBase || 'https://'}
                dir="ltr"
                className="font-mono text-xs"
              />
              <p className="mt-1 text-[11px] text-muted-foreground">{t('aiManagerBaseUrlHint')}</p>
            </div>

            {/* Test & discover */}
            <div className="rounded-xl border p-3">
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-full gap-2"
                onClick={() => void runAddTest()}
                disabled={addTesting || !addApiKey.trim()}
              >
                {addTesting ? <Loader2 className="h-4 w-4 animate-spin" /> : <ShieldCheck className="h-4 w-4" />}
                {addTesting ? t('aiManagerTestRunning') : t('aiManagerTestDiscover')}
              </Button>

              {addTestResult && (
                <div className="mt-3 space-y-2">
                  <div className={`flex items-start gap-2 rounded-lg px-3 py-2 text-xs ${addTestResult.ok ? 'bg-emerald-50 text-emerald-700 dark:bg-emerald-950/40 dark:text-emerald-300' : 'bg-red-50 text-red-700 dark:bg-red-950/40 dark:text-red-300'}`}>
                    {addTestResult.ok ? <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0" /> : <XCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />}
                    <span className="break-all">{addTestResult.message}{addTestResult.chatMessage ? ` — ${addTestResult.chatMessage}` : ''}</span>
                  </div>
                  <p className="text-[11px] text-muted-foreground">
                    {addTestResult.source === 'live'
                      ? `${t('aiManagerModelsFound').replace('{n}', String(addTestResult.models.length))}`
                      : t('aiManagerModelsStatic')}
                  </p>
                </div>
              )}
            </div>

            {/* Model select */}
            <div>
              <Label htmlFor="ai-add-model">{t('aiManagerModel')}</Label>
              <Select value={addModel || 'none'} onValueChange={(v) => setAddModel(v === 'none' ? '' : v)}>
                <SelectTrigger id="ai-add-model" className="w-full">
                  <SelectValue placeholder={t('aiManagerModelPlaceholder')} />
                </SelectTrigger>
                <SelectContent className="max-h-60">
                  <SelectItem value="none">{t('aiManagerModelPlaceholder')}</SelectItem>
                  {addModelOptions.map((m) => (
                    <SelectItem key={m} value={m} className="font-mono text-xs">{m}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          </div>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setAddOpen(false)}>Cancel</Button>
            <Button onClick={() => void saveNewKey()} disabled={addSaving || !addApiKey.trim()} className="gap-2">
              {addSaving && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('aiManagerSaveKey')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ─── Edit-key dialog ─────────────────────────────────────────── */}
      <Dialog open={Boolean(editKey)} onOpenChange={(open) => { if (!open) setEditKey(null); }}>
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              <Pencil className="h-4 w-4" />
              {t('aiManagerEditTitle')}
            </DialogTitle>
            {editKey && <DialogDescription className="font-mono text-xs">{editKey.maskedKey}</DialogDescription>}
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label htmlFor="ai-edit-label">{t('aiManagerKeyLabel')}</Label>
              <Input id="ai-edit-label" value={editLabel} onChange={(e) => setEditLabel(e.target.value)} />
            </div>
            <div>
              <Label htmlFor="ai-edit-key">{t('aiManagerKeyValue')}</Label>
              <Input
                id="ai-edit-key"
                type="password"
                value={editApiKey}
                onChange={(e) => setEditApiKey(e.target.value)}
                placeholder={t('aiManagerEditKeyHint')}
                autoComplete="off"
              />
            </div>
            <div>
              <Label htmlFor="ai-edit-base">{t('aiManagerBaseUrl')}</Label>
              <Input id="ai-edit-base" value={editBaseUrl} onChange={(e) => setEditBaseUrl(e.target.value)} dir="ltr" className="font-mono text-xs" />
              <p className="mt-1 text-[11px] text-muted-foreground">{t('aiManagerBaseUrlHint')}</p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setEditKey(null)}>Cancel</Button>
            <Button
              onClick={async () => {
                if (!editKey) return;
                setEditSaving(true);
                try {
                  await patchKey(editKey.id, {
                    label: editLabel,
                    ...(editApiKey.trim() ? { apiKey: editApiKey.trim() } : {}),
                    baseUrl: editBaseUrl.trim() || null,
                  });
                  toast.success(t('aiManagerKeyUpdated'));
                  setEditKey(null);
                } finally {
                  setEditSaving(false);
                }
              }}
              disabled={editSaving || !editLabel.trim()}
              className="gap-2"
            >
              {editSaving && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('aiManagerSaveKey')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ─── Delete confirm ──────────────────────────────────────────── */}
      <AlertDialog open={Boolean(deleteTarget)} onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('aiManagerDeleteConfirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget?.label} — {deleteTarget?.maskedKey}
              <br />
              {t('aiManagerDeleteConfirmText')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteBusy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); void deleteKey(); }}
              disabled={deleteBusy}
              className="bg-red-600 text-white hover:bg-red-700 focus-visible:ring-red-600"
            >
              {deleteBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : t('aiManagerDelete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </AdminAgenciesManagementSectionPage>
  );
}

export default AdminAiServicesManager;
