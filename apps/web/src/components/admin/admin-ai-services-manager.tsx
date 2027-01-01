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
 * (0.6.154 — a DEDICATED top-level manager in the admin sidebar, same level as
 * Agencies Management — not nested inside the agencies group anymore;
 * SUPER_ADMIN-only via the admin- prefix guard).
 */

import { useState, useEffect, useCallback } from 'react';
import { apiFetch } from '@/lib/api-fetch';
import { useLanguage } from '@/hooks/use-language';
import type { TranslationKeys } from '@/i18n';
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
import { motion } from 'framer-motion';
import { apiErrorText } from '@/lib/api-error-i18n';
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

// ─── 0.6.156 — provider-specific credential fields + model specialties ─────

type ModelSpecialty = 'llm' | 'image' | 'embedding' | 'audio' | 'video' | 'other';

interface DiscoveredModelEntry {
  id: string;
  specialty: ModelSpecialty;
}

interface CredentialFieldSpec {
  id: string;
  label: { en: string; fr: string; ar: string };
  required: boolean;
  secret: boolean;
  hint?: string;
  pattern?: string;
  placeholder?: string;
}

/** Trilingual specialty filter labels — chips above the model selects. */
const SPECIALTY_TKEYS: Record<ModelSpecialty, TranslationKeys> = {
  llm: 'aiManagerSpecialtyLlm',
  image: 'aiManagerSpecialtyImage',
  embedding: 'aiManagerSpecialtyEmbedding',
  audio: 'aiManagerSpecialtyAudio',
  video: 'aiManagerSpecialtyVideo',
  other: 'aiManagerSpecialtyOther',
};

const SPECIALTY_ORDER: ModelSpecialty[] = ['llm', 'image', 'embedding', 'audio', 'video', 'other'];

/** Fallback credential fields when /overview has not loaded yet. */
const FALLBACK_CREDENTIAL_FIELDS: Record<ProviderId, CredentialFieldSpec[]> = {
  ZAI: [{ id: 'apiKey', label: { en: 'API key', fr: 'Clé API', ar: 'مفتاح API' }, required: true, secret: true }],
  GEMINI: [{ id: 'apiKey', label: { en: 'API key', fr: 'Clé API', ar: 'مفتاح API' }, required: true, secret: true }],
  CLAUDE: [{ id: 'apiKey', label: { en: 'API key', fr: 'Clé API', ar: 'مفتاح API' }, required: true, secret: true }],
  DEEPSEEK: [{ id: 'apiKey', label: { en: 'API key', fr: 'Clé API', ar: 'مفتاح API' }, required: true, secret: true }],
  OPENAI: [{ id: 'apiKey', label: { en: 'API key', fr: 'Clé API', ar: 'مفتاح API' }, required: true, secret: true }],
  CLOUDFLARE: [
    { id: 'apiKey', label: { en: 'API token', fr: 'Jeton API', ar: 'رمز API' }, required: true, secret: true },
    {
      id: 'accountId',
      label: { en: 'Account ID', fr: 'ID de compte', ar: 'معرّف الحساب' },
      required: true,
      secret: false,
      pattern: '^[0-9a-f]{32}$',
      hint: 'dash.cloudflare.com → Workers AI (right sidebar) — 32 hex characters.',
      placeholder: '0123456789abcdef0123456789abcdef',
    },
  ],
};

// 0.7.15 — mirrors the server registry's staticModels (the LIVE discovery
// is the primary source; these are only the known-good fallback ids shown
// when a provider's list endpoint is unreachable). GEMINI/CLAUDE/OPENAI
// refreshed against the official catalogs on 2026-12-21 — the old entries
// (gemini-2.5/2.0/1.5, gpt-4o/4.1, claude-4.x) are retired/shut down.
const PROVIDER_STATIC_MODELS: Record<ProviderId, string[]> = {
  ZAI: ['glm-4.7-flash', 'glm-4.6', 'glm-4.5-flash', 'glm-4.5-air', 'glm-4-plus'],
  GEMINI: [
    'gemini-4-hydrogen',
    'gemini-4-neon',
    'gemini-4-carbon',
    'gemini-3.8-flash',
    'gemini-3.6-flash',
    'gemini-3.5-flash-lite',
    'gemini-2.5-flash-lite',
  ],
  CLAUDE: ['claude-sonnet-5-5', 'claude-haiku-5-5', 'claude-opus-5-5'],
  DEEPSEEK: ['deepseek-chat', 'deepseek-reasoner'],
  OPENAI: ['gpt-6.2-sol', 'gpt-6.3-astra', 'gpt-6.1-terra', 'gpt-6-luna'],
  CLOUDFLARE: [
    '@cf/meta/llama-3.3-70b-instruct-fp8-fast',
    '@cf/meta/llama-3.1-8b-instruct',
    '@cf/meta/llama-3.1-8b-instruct-fp8',
    '@cf/qwen/qwen2.5-14b-instruct',
    '@cf/mistralai/mistral-7b-instruct-v0.3',
    '@cf/google/gemma-7b-it',
  ],
};

const staticEntries = (provider: ProviderId): DiscoveredModelEntry[] =>
  (PROVIDER_STATIC_MODELS[provider] || []).map((id) => ({ id, specialty: 'llm' as ModelSpecialty }));

interface ProviderOverview {
  id: ProviderId;
  defaultBase: string;
  keyHint: string;
  credentialFields: CredentialFieldSpec[];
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
  /** Non-secret extra credential values echoed by the server (accountId…). */
  extra: Record<string, string>;
  baseUrl: string | null;
  model: string | null;
  models: string[];
  modelEntries: DiscoveredModelEntry[];
  isActive: boolean;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastTestMessage: string | null;
}

interface TestResult {
  ok: boolean;
  message: string;
  /** Specialty-tagged entries (0.6.156) — filter chips feed off this. */
  models: DiscoveredModelEntry[];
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
  modelEntries: DiscoveredModelEntry[];
}

interface ServiceRow {
  serviceKey: string;
  name: { en: string; fr: string; ar: string };
  description: { en: string; fr: string; ar: string };
  /** 0.6.158 — execution kind (chat | image); image services (poster
   *  generation) probe through the managed IMAGE chain. */
  kind?: 'chat' | 'image';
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
  // 0.6.156 — provider-specific EXTRA credential values (Cloudflare accountId).
  const [addExtra, setAddExtra] = useState<Record<string, string>>({});
  const [addBaseUrl, setAddBaseUrl] = useState('');
  const [addTesting, setAddTesting] = useState(false);
  const [addTestResult, setAddTestResult] = useState<TestResult | null>(null);
  const [addModel, setAddModel] = useState('');
  // 0.6.156 — specialty filter + search over the discovered model list.
  const [addSpecFilter, setAddSpecFilter] = useState<'all' | ModelSpecialty>('all');
  const [addModelSearch, setAddModelSearch] = useState('');
  const [addSaving, setAddSaving] = useState(false);

  // ── Edit-key dialog ──
  const [editKey, setEditKey] = useState<KeyRow | null>(null);
  const [editLabel, setEditLabel] = useState('');
  const [editApiKey, setEditApiKey] = useState('');
  const [editExtra, setEditExtra] = useState<Record<string, string>>({});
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

  /** Credential fields for a provider — server registry, static fallback. */
  const credentialFieldsFor = (provider: ProviderId): CredentialFieldSpec[] =>
    overview?.providers.find((p) => p.id === provider)?.credentialFields || FALLBACK_CREDENTIAL_FIELDS[provider];

  const openAddDialog = () => {
    setAddProvider('ZAI');
    setAddLabel('');
    setAddApiKey('');
    setAddExtra({});
    setAddBaseUrl('');
    setAddTestResult(null);
    setAddModel('');
    setAddSpecFilter('all');
    setAddModelSearch('');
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
        body: JSON.stringify({
          provider: addProvider,
          apiKey: addApiKey.trim(),
          // 0.6.156 — extra credentials travel with the test (Cloudflare needs
          // the Account ID beside the token).
          extra: addExtra,
          baseUrl: addBaseUrl.trim() || undefined,
          // 0.7.15 — the SELECTED TEST TARGET now travels with the test.
          // Before, the body omitted it, so the server always re-picked the
          // probe model itself (statics-first) and the admin's model choice
          // was ignored — the probe stayed pinned on a retired id forever.
          model: addModel.trim() || undefined,
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      const result = unwrapPayload<TestResult>(body);
      setAddTestResult(result);
      // 0.6.156 — auto-pick a SANE default model: prefer the provider's
      // known-good ids over the alphabetically-first discovered one (which can
      // be a preview/tts/embedding variant that chats badly).
      if (!addModel && result.models.length > 0) {
        const statics = PROVIDER_STATIC_MODELS[addProvider] || [];
        const preferred = result.models.find((m) => statics.includes(m.id));
        const firstLlm = result.models.find((m) => m.specialty === 'llm');
        setAddModel(preferred?.id || firstLlm?.id || result.models[0].id);
      }
    } catch (error) {
      toast.error(`${t('aiManagerTestFailed')}: ${apiErrorText((error as Error).message, lang)}`);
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
          extra: addExtra,
          baseUrl: addBaseUrl.trim() || undefined,
          model: addModel.trim() || undefined,
          models: addTestResult?.models.map((m) => m.id),
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      toast.success(t('aiManagerKeyAdded'));
      setAddOpen(false);
      // Services tab lists the registered keys as bind options — refresh it too.
      await Promise.all([loadKeys(), loadServices(), loadOverview()]);
    } catch (error) {
      toast.error(`${t('aiManagerActionFailed')}: ${apiErrorText((error as Error).message, lang)}`);
    } finally {
      setAddSaving(false);
    }
  };

  const patchKey = async (id: string, data: Record<string, unknown>): Promise<boolean> => {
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
      return true;
    } catch (error) {
      toast.error(`${t('aiManagerActionFailed')}: ${apiErrorText((error as Error).message, lang)}`);
      return false;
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
      else toast.error(`${t('aiManagerTestFailed')} — ${apiErrorText(result.message, lang)}`);
      await loadKeys();
    } catch (error) {
      toast.error(`${t('aiManagerTestFailed')}: ${apiErrorText((error as Error).message, lang)}`);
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
      const discovery = unwrapPayload<{ models: DiscoveredModelEntry[]; source: string }>(body);
      toast.success(`${t('aiManagerRefreshModels')}: ${discovery.models.length} (${discovery.source})`);
      await loadKeys();
    } catch (error) {
      toast.error(`${t('aiManagerActionFailed')}: ${apiErrorText((error as Error).message, lang)}`);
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
      toast.error(`${t('aiManagerDeleteFailed')}: ${apiErrorText((error as Error).message, lang)}`);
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
      toast.error(`${t('aiManagerActionFailed')}: ${apiErrorText((error as Error).message, lang)}`);
    }
  };

  const testService = async (service: ServiceRow) => {
    setTestingServiceKey(service.serviceKey);
    try {
      const res = await apiFetch(`/api/admin/ai-manager/services/${service.serviceKey}/test`, { method: 'POST' });
      const body = await res.json();
      if (!res.ok) {
        const msg = errTextOf(body) || 'failed';
        setServiceOutcomes((prev) => ({ ...prev, [service.serviceKey]: { ok: false, text: apiErrorText(msg, lang) } }));
        toast.error(`${t('aiServiceTestFailed')} — ${apiErrorText(msg, lang)}`);
        return;
      }
      const result = unwrapPayload<{ ok: boolean; used?: string; provider?: string; model?: string; error?: string }>(body);
      if (result.ok) {
        const label = result.used === 'fallback' ? t('aiServiceUsedFallback') : t('aiServiceUsedDefault');
        setServiceOutcomes((prev) => ({ ...prev, [service.serviceKey]: { ok: true, text: `${label} — ${result.provider}·${result.model}` } }));
        toast.success(label);
      } else {
        setServiceOutcomes((prev) => ({ ...prev, [service.serviceKey]: { ok: false, text: apiErrorText(result.error, lang) } }));
        toast.error(`${t('aiServiceTestFailed')} — ${apiErrorText(result.error, lang)}`);
      }
      await loadServices();
    } catch (error) {
      toast.error(`${t('aiServiceTestFailed')}: ${apiErrorText((error as Error).message, lang)}`);
    } finally {
      setTestingServiceKey(null);
    }
  };

  // ── Derived helpers ──

  const modelsForKeyId = (keyId: string | null): { options: DiscoveredModelEntry[]; provider: ProviderId | null } => {
    const k = serviceKeys.find((sk) => sk.id === keyId);
    if (!k) return { options: [], provider: null };
    return { options: k.modelEntries.length > 0 ? k.modelEntries : staticEntries(k.provider), provider: k.provider };
  };

  const localized = (obj: { en: string; fr: string; ar: string }) => (lang === 'ar' ? obj.ar : lang === 'fr' ? obj.fr : obj.en);

  const addModelEntries: DiscoveredModelEntry[] = addTestResult?.models.length
    ? addTestResult.models
    : staticEntries(addProvider);

  /** Entries available for the model select after the specialty chip + search. */
  const addFilteredModelEntries = addModelEntries.filter((m) => {
    if (addSpecFilter !== 'all' && m.specialty !== addSpecFilter) return false;
    if (addModelSearch.trim() && !m.id.toLowerCase().includes(addModelSearch.trim().toLowerCase())) return false;
    return true;
  });

  /** Specialties actually present in the current list — chips for the rest hide. */
  const addAvailableSpecialties = SPECIALTY_ORDER.filter((s) => addModelEntries.some((m) => m.specialty === s));

  // ── Render ──

  return (
    // 0.6.154 — standalone top-level shell (no agencies-hub back button): the
    // AI Services Manager is its own sidebar entry at the Agencies Management
    // level. Same premium header family as the section pages.
    <div className="p-4 lg:p-6 space-y-4">
      <motion.div
        initial={{ opacity: 0, y: -10 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.4 }}
        className="relative rounded-2xl overflow-hidden"
      >
        <div className="premium-header-gradient p-4 md:p-5 text-white">
          <div className="absolute inset-0 overflow-hidden">
            <div className="absolute -top-10 -end-10 w-40 h-40 rounded-full bg-white/10" />
            <div className="absolute -bottom-8 -start-8 w-32 h-32 rounded-full bg-white/5" />
          </div>
          <div className="relative">
            <h1 className="text-xl md:text-2xl font-bold text-white flex items-center gap-3">
              <span className="h-9 w-9 shrink-0 rounded-xl bg-white/20 backdrop-blur-sm flex items-center justify-center">
                <Sparkles className="h-5 w-5 text-white" />
              </span>
              {t('aiManagerTitle')}
            </h1>
            <p className="text-xs md:text-sm text-emerald-100 mt-1 ms-[48px]">{t('aiManagerDesc')}</p>
          </div>
        </div>
      </motion.div>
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
            <div className="grid grid-cols-2 gap-2 md:grid-cols-3 lg:grid-cols-3 xl:grid-cols-6">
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
                      const baseModelOptions = key.modelEntries.length > 0 ? key.modelEntries : staticEntries(key.provider);
                      // 0.7.15 — keep the stored selection VISIBLE even when it is
                      // no longer in the option list (stale discovered models):
                      // a Select whose value is missing from its items renders
                      // empty, which looked like "the model never changes".
                      const modelOptions =
                        key.model && !baseModelOptions.some((m) => m.id === key.model)
                          ? [...baseModelOptions, { id: key.model, specialty: 'other' as ModelSpecialty }]
                          : baseModelOptions;
                      const extraEntries = Object.entries(key.extra || {});
                      return (
                        <TableRow key={key.id}>
                          <TableCell>
                            <div className="font-medium">{key.label}</div>
                            <div className="font-mono text-[11px] text-muted-foreground">{key.maskedKey}</div>
                            {/* 0.6.156 — non-secret extra credentials (Cloudflare Account ID). */}
                            {extraEntries.map(([fieldId, value]) => (
                              <div key={fieldId} className="font-mono text-[10px] text-muted-foreground/70">
                                {fieldId}: {value}
                              </div>
                            ))}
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
                                  <SelectItem key={m.id} value={m.id} className="font-mono text-xs">{m.id}</SelectItem>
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
                              <Button variant="ghost" size="icon" className="h-8 w-8" onClick={() => { setEditKey(key); setEditLabel(key.label); setEditApiKey(''); setEditExtra({ ...key.extra }); setEditBaseUrl(key.baseUrl || ''); }} aria-label={t('aiManagerEdit')} title={t('aiManagerEdit')}>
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
                          {service.kind === 'image' && (
                            <Badge variant="outline" className="text-[10px] border-violet-300 dark:border-violet-700 text-violet-600 dark:text-violet-300">
                              {lang === 'ar' ? 'صور' : lang === 'fr' ? 'Images' : 'Image'}
                            </Badge>
                          )}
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
                                  <SelectItem key={m.id} value={m.id} className="font-mono text-xs">{m.id}</SelectItem>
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
                                  <SelectItem key={m.id} value={m.id} className="font-mono text-xs">{m.id}</SelectItem>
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

            {/* 0.6.156 — PROVIDER-SPECIFIC credential fields: not all providers
                use the same credentials. Cloudflare needs BOTH the API token
                AND the Account ID — fields come from the server registry. */}
            {credentialFieldsFor(addProvider).map((field) => {
              const isPrimary = field.id === 'apiKey';
              const value = isPrimary ? addApiKey : addExtra[field.id] || '';
              const onChange = (v: string) => {
                if (isPrimary) {
                  setAddApiKey(v);
                  resetAddTest();
                } else {
                  setAddExtra((prev) => ({ ...prev, [field.id]: v }));
                  resetAddTest();
                }
              };
              return (
                <div key={field.id}>
                  <Label htmlFor={`ai-add-${field.id}`}>
                    {localized(field.label)}
                    {field.required && <span className="text-red-500"> *</span>}
                  </Label>
                  <Input
                    id={`ai-add-${field.id}`}
                    type={field.secret ? 'password' : 'text'}
                    value={value}
                    onChange={(e) => onChange(e.target.value)}
                    placeholder={field.placeholder || t('aiManagerKeyValuePlaceholder')}
                    autoComplete="off"
                    dir="ltr"
                    className={field.secret ? '' : 'font-mono text-xs'}
                  />
                  {field.hint && <p className="mt-1 text-[11px] text-muted-foreground">{field.hint}</p>}
                </div>
              );
            })}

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

            {/* Model select — 0.7.15 MOVED ABOVE the test button: this select
                IS the test target. Before, it sat under the test result, so
                the admin only saw the model list after testing and could not
                aim the probe at a specific model. 0.6.156: specialty filter
                chips + search (the Cloudflare catalog alone lists 100+). */}
            <div className="space-y-2">
              <Label htmlFor="ai-add-model">{t('aiManagerModel')}</Label>
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setAddSpecFilter('all')}
                  className={`rounded-full border px-2.5 py-1 text-[11px] transition-colors ${addSpecFilter === 'all' ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-background text-muted-foreground hover:border-primary/40'}`}
                >
                  {t('aiManagerSpecialtyAll')} ({addModelEntries.length})
                </button>
                {addAvailableSpecialties.map((s) => (
                  <button
                    key={s}
                    type="button"
                    onClick={() => setAddSpecFilter(addSpecFilter === s ? 'all' : s)}
                    className={`rounded-full border px-2.5 py-1 text-[11px] transition-colors ${addSpecFilter === s ? 'border-primary bg-primary text-primary-foreground' : 'border-border bg-background text-muted-foreground hover:border-primary/40'}`}
                  >
                    {t(SPECIALTY_TKEYS[s])} ({addModelEntries.filter((m) => m.specialty === s).length})
                  </button>
                ))}
              </div>
              {addModelEntries.length > 12 && (
                <Input
                  id="ai-add-model-search"
                  value={addModelSearch}
                  onChange={(e) => setAddModelSearch(e.target.value)}
                  placeholder={t('aiManagerModelSearch')}
                  className="h-8 text-xs"
                  dir="ltr"
                />
              )}
              <Select value={addModel || 'none'} onValueChange={(v) => setAddModel(v === 'none' ? '' : v)}>
                <SelectTrigger id="ai-add-model" className="w-full">
                  <SelectValue placeholder={t('aiManagerModelPlaceholder')} />
                </SelectTrigger>
                <SelectContent className="max-h-60">
                  <SelectItem value="none">{t('aiManagerModelPlaceholder')}</SelectItem>
                  {addFilteredModelEntries.map((m) => (
                    <SelectItem key={m.id} value={m.id} className="font-mono text-xs">
                      {m.id}
                    </SelectItem>
                  ))}
                  {addFilteredModelEntries.length === 0 && (
                    <div className="px-3 py-2 text-xs text-muted-foreground">{t('aiManagerModelNoMatch')}</div>
                  )}
                </SelectContent>
              </Select>
              <p className="text-[11px] text-muted-foreground">
                {lang === 'ar'
                  ? 'الموديل المستهدف للاختبار — يُستخدم في فحص الاتصال ويُحفظ كموديل افتراضي للمفتاح.'
                  : lang === 'fr'
                    ? 'Modèle cible du test — utilisé par la sonde de connectivité et enregistré comme modèle par défaut de la clé.'
                    : 'Test target model — used by the connectivity probe and saved as the key default.'}
              </p>
            </div>

            {/* Test & discover — honors the model selected above (0.7.15). */}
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
          </div>

          <DialogFooter>
            <Button variant="ghost" onClick={() => setAddOpen(false)}>{t('cancel')}</Button>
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
            {/* 0.6.156 — the PRIMARY credential (API key/token): blank = keep. */}
            <div>
              <Label htmlFor="ai-edit-key">
                {localized(credentialFieldsFor(editKey?.provider || 'ZAI').find((f) => f.id === 'apiKey')?.label || { en: 'API key', fr: 'Clé API', ar: 'مفتاح API' })}
              </Label>
              <Input
                id="ai-edit-key"
                type="password"
                value={editApiKey}
                onChange={(e) => setEditApiKey(e.target.value)}
                placeholder={t('aiManagerEditKeyHint')}
                autoComplete="off"
              />
            </div>
            {/* 0.6.156 — provider-specific EXTRA credentials (edit in place). */}
            {editKey && credentialFieldsFor(editKey.provider).filter((f) => f.id !== 'apiKey').map((field) => {
              const stored = editKey.extra?.[field.id] || '';
              return (
                <div key={field.id}>
                  <Label htmlFor={`ai-edit-${field.id}`}>
                    {localized(field.label)}
                    {field.required && <span className="text-red-500"> *</span>}
                  </Label>
                  <Input
                    id={`ai-edit-${field.id}`}
                    type={field.secret ? 'password' : 'text'}
                    value={editExtra[field.id] || ''}
                    onChange={(e) => setEditExtra((prev) => ({ ...prev, [field.id]: e.target.value }))}
                    placeholder={field.secret ? (stored ? '••••••••' : '') : field.placeholder || ''}
                    autoComplete="off"
                    dir="ltr"
                    className={field.secret ? '' : 'font-mono text-xs'}
                  />
                  {field.hint && <p className="mt-1 text-[11px] text-muted-foreground">{field.hint}</p>}
                </div>
              );
            })}
            <div>
              <Label htmlFor="ai-edit-base">{t('aiManagerBaseUrl')}</Label>
              <Input id="ai-edit-base" value={editBaseUrl} onChange={(e) => setEditBaseUrl(e.target.value)} dir="ltr" className="font-mono text-xs" />
              <p className="mt-1 text-[11px] text-muted-foreground">{t('aiManagerBaseUrlHint')}</p>
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setEditKey(null)}>{t('cancel')}</Button>
            <Button
              onClick={async () => {
                if (!editKey) return;
                setEditSaving(true);
                try {
                  const ok = await patchKey(editKey.id, {
                    label: editLabel,
                    ...(editApiKey.trim() ? { apiKey: editApiKey.trim() } : {}),
                    // 0.6.156 — extra credentials are re-validated + re-encrypted.
                    extra: editExtra,
                    baseUrl: editBaseUrl.trim() || null,
                  });
                  if (ok) {
                    toast.success(t('aiManagerKeyUpdated'));
                    setEditKey(null);
                  }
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
            <AlertDialogCancel disabled={deleteBusy}>{t('cancel')}</AlertDialogCancel>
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
    </div>
  );
}

export default AdminAiServicesManager;
