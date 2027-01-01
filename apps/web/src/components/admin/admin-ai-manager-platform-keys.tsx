'use client';

/**
 * PlatformKeysTab (0.6.153) — "Platform Keys" tab of the AI Services Manager.
 *
 * 0.6.153 UNIFICATION: every API-key setting that used to live on OTHER admin
 * pages now lives HERE, in ONE place:
 *
 *   1. LEGACY AI KEYS — the translation-agent page used to manage its own
 *      key rows (bundled 'zai' SDK / openai-compatible). Each row imports
 *      into the unified encrypted registry (API Keys tab) and the legacy
 *      row is deleted — a true move. The first imported active key is
 *      auto-bound as the translation-agent default when unbound.
 *
 *   2. MESSAGING CHANNELS — SMS (eSMS Africa), Email (Resend) and WhatsApp
 *      (Meta Cloud) keys + sender/endpoint fields, moved from the
 *      Notifications & Providers hub. Registry-driven: the forms render
 *      from GET /api/admin/providers registry[].fields, so backend provider
 *      changes surface here without a frontend edit. Secrets come back
 *      masked; saving a still-masked value keeps the stored secret.
 *
 *   3. MAPS KEYS — Google Maps API key + Geocoding API key, moved from the
 *      Maps settings page (replace/remove semantics; full values never
 *      round-trip — the snapshot exposes a masked form only).
 *
 *   4. PAYMENT GATEWAY — Chargily API key + secret key + mode + master
 *      switch, moved from the payment pages. Keys save encrypted via
 *      /api/settings/bulk; live tests exercise the real gateway.
 *
 * API: see apps/api/src/routes/ai-manager.ts + admin-providers.ts +
 * map-settings.ts + payment-checkout.ts. Strings: i18n 06153 additions
 * (aiManagerPlatform*).
 */

import { useState, useEffect, useCallback } from 'react';
import { apiFetch } from '@/lib/api-fetch';
import { useLanguage } from '@/hooks/use-language';
import { apiErrorText } from '@/lib/api-error-i18n';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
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
  Bot,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Landmark,
  Loader2,
  MapPinned,
  MessageSquare,
  RefreshCw,
  ShieldCheck,
  ShoppingCart,
  Upload,
  XCircle,
} from 'lucide-react';
import { toast } from 'sonner';
import type { TranslationKeys } from '@/i18n';

// ─── Types ───────────────────────────────────────────────────────────────────

interface LegacyKeyRow {
  id: string;
  label: string;
  /** Legacy discriminator: 'zai' | 'openai-compatible'. */
  provider: string;
  baseUrl: string | null;
  model: string | null;
  /** Unified registry provider the row will land in when imported. */
  mappedProvider: string;
  maskedKey: string;
  isActive: boolean;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastTestMessage: string | null;
  updatedAt: string;
}

type MsgChannel = 'SMS' | 'EMAIL' | 'WHATSAPP';

interface ProviderFieldMeta {
  key: string;
  label: string;
  target: 'apiKey' | 'senderId' | 'phoneNumberId' | 'accountId' | 'apiUrl' | 'extra';
  secret?: boolean;
  required?: boolean;
  placeholder?: string;
  help?: string;
}

interface RegistryEntry {
  id: string;
  name: string;
  channel: MsgChannel;
  description: string;
  docsUrl: string;
  defaultApiUrl: string;
  fields: ProviderFieldMeta[];
  extraFields?: ProviderFieldMeta[];
  notes?: string[];
}

interface ChannelConfig {
  channel: MsgChannel;
  provider: string;
  enabled: boolean;
  apiKey: string;
  hasApiKey: boolean;
  senderId: string;
  phoneNumberId: string;
  accountId: string;
  apiUrl: string;
  extra: Record<string, string>;
  lastTestAt: string | null;
  lastTestOk: boolean | null;
  lastTestError: string | null;
  configured: boolean;
}

/** Per-channel editable state, keyed by the registry field's `target`. */
interface ChannelForm {
  enabled: boolean;
  apiKey: string;
  senderId: string;
  phoneNumberId: string;
  accountId: string;
  apiUrl: string;
  extras: Record<string, string>;
  /** Displayed key still contains the mask → never send it back. */
  keyIsMasked: boolean;
}

interface MapsSecretStatus {
  key: string;
  label: string;
  configured: boolean;
  masked: string | null;
  source: 'DB' | 'ENV' | 'DEFAULT';
  lastUpdatedAt: string | null;
}

interface ChargilyKeyMeta {
  prefix: string;
  kind: 'secret' | 'public' | 'masked' | 'empty' | 'invalid';
  mode: 'sandbox' | 'live' | null;
  length: number;
  decryptOk: boolean;
}

interface ChargilyState {
  apiKey: string;
  secretKey: string;
  mode: 'sandbox' | 'live';
  savedMode: 'sandbox' | 'live';
  enabled: boolean;
  savedEnabled: boolean;
  apiKeySaved: boolean;
  secretKeySaved: boolean;
  apiKeyMeta: ChargilyKeyMeta | null;
  secretKeyMeta: ChargilyKeyMeta | null;
}

const MSG_CHANNELS: MsgChannel[] = ['SMS', 'EMAIL', 'WHATSAPP'];
const CHANNEL_ICON: Record<MsgChannel, typeof MessageSquare> = {
  SMS: MessageSquare,
  EMAIL: Bot,
  WHATSAPP: MessageSquare,
};
const CHANNEL_LABEL_KEY: Record<MsgChannel, TranslationKeys> = {
  SMS: 'aiManagerPlatformChannelSms',
  EMAIL: 'aiManagerPlatformChannelEmail',
  WHATSAPP: 'aiManagerPlatformChannelWhatsapp',
};

/** True when a displayed secret is still the masked placeholder. */
function isMaskedValue(v: string): boolean {
  return v.includes('••••');
}

/** Pull `payload.data ?? payload` — apiFetch may or may not unwrap envelopes. */
function unwrap<T>(body: unknown): T | null {
  if (body && typeof body === 'object' && 'data' in (body as Record<string, unknown>)) {
    return ((body as { data?: unknown }).data ?? null) as T | null;
  }
  return (body ?? null) as T | null;
}

function errText(body: unknown, fallback: string, lang?: 'ar' | 'fr' | 'en'): string {
  const b = body as { error?: string; details?: string; message?: string } | null;
  const raw = (b && typeof b.error === 'string' && b.error) || (b && typeof b.message === 'string' && b.message) || '';
  if (!raw) return fallback;
  const base = lang ? apiErrorText(raw, lang) : raw;
  const details = b && typeof b.details === 'string' && b.details && b.details !== raw ? ` — ${b.details.slice(0, 180)}` : '';
  return `${base}${details}`;
}

function timeAgo(iso: string | null, lang: string): string {
  if (!iso) return '';
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.round(diff / 60000);
  if (lang === 'ar') return mins < 1 ? 'الآن' : mins < 60 ? `قبل ${mins} د` : `قبل ${Math.round(mins / 60)} س`;
  if (lang === 'fr') return mins < 1 ? 'à l’instant' : mins < 60 ? `il y a ${mins} min` : `il y a ${Math.round(mins / 60)} h`;
  return mins < 1 ? 'just now' : mins < 60 ? `${mins}m ago` : `${Math.round(mins / 60)}h ago`;
}

// ─── Component ───────────────────────────────────────────────────────────────

export function PlatformKeysTab({ onRegistryChanged }: { onRegistryChanged?: () => void }) {
  const { t, lang } = useLanguage();
  const langStr = lang === 'ar' ? 'ar' : lang === 'fr' ? 'fr' : 'en';

  // ── Legacy AI keys ──
  const [legacy, setLegacy] = useState<LegacyKeyRow[] | null>(null);
  const [legacyLoading, setLegacyLoading] = useState(true);
  const [importingId, setImportingId] = useState<string | null>(null);
  const [importingAll, setImportingAll] = useState(false);

  // ── Messaging channels ──
  const [registry, setRegistry] = useState<RegistryEntry[] | null>(null);
  const [configs, setConfigs] = useState<Record<MsgChannel, ChannelConfig> | null>(null);
  const [forms, setForms] = useState<Partial<Record<MsgChannel, ChannelForm>>>({});
  const [savingChannel, setSavingChannel] = useState<MsgChannel | null>(null);
  const [testingChannel, setTestingChannel] = useState<MsgChannel | null>(null);
  const [showSecret, setShowSecret] = useState<Record<string, boolean>>({});
  const [channelsLoading, setChannelsLoading] = useState(true);
  const [channelsFailed, setChannelsFailed] = useState(false);

  // ── Maps keys ──
  const [mapsSecrets, setMapsSecrets] = useState<MapsSecretStatus[] | null>(null);
  const [mapsLoading, setMapsLoading] = useState(true);
  const [mapsInputs, setMapsInputs] = useState<Record<string, string>>({});
  const [mapsBusy, setMapsBusy] = useState<string | null>(null);

  // ── Chargily ──
  const [chargily, setChargily] = useState<ChargilyState | null>(null);
  const [chargilyLoading, setChargilyLoading] = useState(true);
  const [chargilySaving, setChargilySaving] = useState(false);
  const [testingConnection, setTestingConnection] = useState(false);
  const [testingCheckout, setTestingCheckout] = useState(false);
  const [showChargily, setShowChargily] = useState<Record<'apiKey' | 'secretKey', boolean>>({ apiKey: false, secretKey: false });

  // ── Loaders ────────────────────────────────────────────────────────────────

  const loadLegacy = useCallback(async () => {
    setLegacyLoading(true);
    try {
      const res = await apiFetch('/api/admin/ai-manager/legacy-keys');
      const body = res.ok ? await res.json().catch(() => null) : null;
      const data = unwrap<{ keys: LegacyKeyRow[] }>(body);
      setLegacy(data?.keys ?? []);
    } catch {
      setLegacy([]);
    } finally {
      setLegacyLoading(false);
    }
  }, []);

  const loadChannels = useCallback(async () => {
    setChannelsLoading(true);
    setChannelsFailed(false);
    try {
      const res = await apiFetch('/api/admin/providers');
      const body = res.ok ? await res.json().catch(() => null) : null;
      const data = unwrap<{ channels: ChannelConfig[]; registry: RegistryEntry[] }>(body);
      if (!data?.registry || !data?.channels) {
        setChannelsFailed(true);
        setRegistry(null);
        setConfigs(null);
        return;
      }
      setRegistry(data.registry);
      const byChannel = {} as Record<MsgChannel, ChannelConfig>;
      const nextForms: Partial<Record<MsgChannel, ChannelForm>> = {};
      for (const channel of MSG_CHANNELS) {
        const config = data.channels.find((ch) => ch.channel === channel);
        if (!config) continue;
        byChannel[channel] = config;
        nextForms[channel] = {
          enabled: config.enabled,
          apiKey: config.apiKey || '',
          senderId: config.senderId || '',
          phoneNumberId: config.phoneNumberId || '',
          accountId: config.accountId || '',
          apiUrl: config.apiUrl || '',
          extras: { ...(config.extra || {}) },
          keyIsMasked: isMaskedValue(config.apiKey || ''),
        };
      }
      setConfigs(byChannel);
      setForms(nextForms);
    } catch {
      setChannelsFailed(true);
    } finally {
      setChannelsLoading(false);
    }
  }, []);

  const loadMaps = useCallback(async () => {
    setMapsLoading(true);
    try {
      const res = await apiFetch('/api/admin/settings/maps');
      const body = res.ok ? await res.json().catch(() => null) : null;
      const snap = unwrap<{ secrets: MapsSecretStatus[] }>(body);
      setMapsSecrets(snap?.secrets ?? []);
    } catch {
      setMapsSecrets([]);
    } finally {
      setMapsLoading(false);
    }
  }, []);

  const loadChargily = useCallback(async () => {
    setChargilyLoading(true);
    try {
      // Bypass GET cache so post-save reload always reads live DB state & keyMeta.
      const res = await apiFetch('/api/settings/category/payment', { cacheTtl: 0 });
      const body = await res.json().catch(() => null);
      const list = unwrap<Array<{ key: string; value?: string; encrypted?: boolean; keyMeta?: ChargilyKeyMeta }>>(body);
      const rows = Array.isArray(list) ? list : [];
      const byKey: Record<string, string> = {};
      const encrypted: Record<string, boolean> = {};
      const meta: Record<string, ChargilyKeyMeta | null> = {};
      for (const row of rows) {
        byKey[row.key] = row.encrypted ? '' : (row.value || '');
        encrypted[row.key] = Boolean(row.encrypted);
        if (row.keyMeta) meta[row.key] = row.keyMeta;
      }
      const mode: 'sandbox' | 'live' = byKey.chargily_mode === 'live' ? 'live' : 'sandbox';
      const enabled = byKey.chargily_enabled !== 'false';
      setChargily({
        apiKey: '',
        secretKey: '',
        mode,
        savedMode: mode,
        enabled,
        savedEnabled: enabled,
        apiKeySaved: Boolean(encrypted.chargily_api_key || (byKey.chargily_api_key || '').trim()),
        secretKeySaved: Boolean(encrypted.chargily_secret_key || (byKey.chargily_secret_key || '').trim()),
        apiKeyMeta: meta.chargily_api_key ?? null,
        secretKeyMeta: meta.chargily_secret_key ?? null,
      });
    } catch {
      setChargily(null);
    } finally {
      setChargilyLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadLegacy();
    void loadChannels();
    void loadMaps();
    void loadChargily();
  }, [loadLegacy, loadChannels, loadMaps, loadChargily]);

  // ── Actions: legacy import ────────────────────────────────────────────────

  const importLegacy = async (row: LegacyKeyRow) => {
    setImportingId(row.id);
    try {
      const res = await apiFetch(`/api/admin/ai-manager/legacy-keys/${row.id}/import`, { method: 'POST' });
      const body = await res.json().catch(() => null);
      if (res.ok && (body as { success?: boolean })?.success !== false) {
        const data = unwrap<{ autoBound?: boolean }>(body);
        toast.success(t('aiManagerPlatformImported') + (data?.autoBound ? ` — ${t('aiManagerPlatformAutoBound')}` : ''));
        await loadLegacy();
        onRegistryChanged?.();
      } else {
        toast.error(errText(body, t('aiManagerPlatformLoadFailed'), lang));
      }
    } catch {
      toast.error(t('aiManagerPlatformLoadFailed'));
    } finally {
      setImportingId(null);
    }
  };

  const importAllLegacy = async () => {
    if (!legacy?.length) return;
    setImportingAll(true);
    let okCount = 0;
    let autoBound = false;
    for (const row of [...legacy]) {
      try {
        const res = await apiFetch(`/api/admin/ai-manager/legacy-keys/${row.id}/import`, { method: 'POST' });
        const body = res.ok ? await res.json().catch(() => null) : null;
        if (res.ok && (body as { success?: boolean })?.success !== false) {
          okCount += 1;
          if (unwrap<{ autoBound?: boolean }>(body)?.autoBound) autoBound = true;
        }
      } catch {
        /* keep going — report the tally at the end */
      }
    }
    setImportingAll(false);
    if (okCount > 0) {
      toast.success(`${t('aiManagerPlatformImported')} ×${okCount}` + (autoBound ? ` — ${t('aiManagerPlatformAutoBound')}` : ''));
      await loadLegacy();
      onRegistryChanged?.();
    } else {
      toast.error(t('aiManagerPlatformLoadFailed'));
    }
  };

  // ── Actions: messaging channels ───────────────────────────────────────────

  const patchForm = (channel: MsgChannel, patch: Partial<ChannelForm>) => {
    setForms((prev) => ({ ...prev, [channel]: { ...prev[channel]!, ...patch } }));
  };

  const saveChannel = async (channel: MsgChannel) => {
    const form = forms[channel];
    if (!form) return;
    setSavingChannel(channel);
    try {
      const apiKeyTrimmed = form.apiKey.trim();
      const body: Record<string, unknown> = {
        enabled: form.enabled,
        apiKeyIsMasked: form.keyIsMasked,
        senderId: form.senderId.trim(),
        phoneNumberId: form.phoneNumberId.trim(),
        accountId: form.accountId.trim(),
        apiUrl: form.apiUrl.trim(),
        extra: Object.fromEntries(Object.entries(form.extras).filter(([, v]) => String(v).trim() !== '')),
      };
      if (!form.keyIsMasked && apiKeyTrimmed) body.apiKey = apiKeyTrimmed;
      const res = await apiFetch(`/api/admin/providers/${channel}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const respBody = await res.json().catch(() => null);
      if (res.ok && (respBody as { success?: boolean })?.success !== false) {
        const saved = unwrap<ChannelConfig>(respBody);
        if (saved) {
          setConfigs((prev) => (prev ? { ...prev, [channel]: saved } : prev));
          setForms((prev) => ({
            ...prev,
            [channel]: {
              enabled: saved.enabled,
              apiKey: saved.apiKey || '',
              senderId: saved.senderId || '',
              phoneNumberId: saved.phoneNumberId || '',
              accountId: saved.accountId || '',
              apiUrl: saved.apiUrl || '',
              extras: { ...(saved.extra || {}) },
              keyIsMasked: isMaskedValue(saved.apiKey || ''),
            },
          }));
        }
        toast.success(t('aiManagerPlatformSaved'));
      } else {
        toast.error(errText(respBody, t('aiManagerPlatformLoadFailed'), lang));
      }
    } catch {
      toast.error(t('aiManagerPlatformLoadFailed'));
    } finally {
      setSavingChannel(null);
    }
  };

  const testChannel = async (channel: MsgChannel) => {
    setTestingChannel(channel);
    try {
      const res = await apiFetch(`/api/admin/providers/${channel}/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode: 'connection' }),
      });
      const body = await res.json().catch(() => null);
      const ok = Boolean((body as { success?: boolean })?.success);
      if (ok) toast.success(t('aiManagerPlatformTestOk'));
      else toast.error(`${t('aiManagerPlatformTestFail')}: ${errText(body, '', lang)}`.trim());
      // The test outcome is recorded server-side — refresh the status boxes.
      await loadChannels();
    } catch {
      toast.error(t('aiManagerPlatformTestFail'));
    } finally {
      setTestingChannel(null);
    }
  };

  // ── Actions: maps keys ────────────────────────────────────────────────────

  const saveMapsKey = async (secret: MapsSecretStatus, remove: boolean) => {
    const value = (mapsInputs[secret.key] || '').trim();
    if (!remove && (!value || isMaskedValue(value))) {
      toast.error(t('aiManagerPlatformNeedFullKey'));
      return;
    }
    setMapsBusy(secret.key);
    try {
      const group = secret.key.includes('geocoding') ? 'geocoding' : 'google';
      const body = { [group]: { apiKey: remove ? null : value } };
      const res = await apiFetch('/api/admin/settings/maps', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const respBody = await res.json().catch(() => null);
      if (res.ok && (respBody as { success?: boolean })?.success !== false) {
        toast.success(remove ? t('aiManagerPlatformRemoved') : t('aiManagerPlatformKeySaved'));
        setMapsInputs((prev) => ({ ...prev, [secret.key]: '' }));
        await loadMaps();
      } else {
        toast.error(errText(respBody, t('aiManagerPlatformLoadFailed'), lang));
      }
    } catch {
      toast.error(t('aiManagerPlatformLoadFailed'));
    } finally {
      setMapsBusy(null);
    }
  };

  // ── Actions: Chargily ─────────────────────────────────────────────────────

  const saveChargily = async () => {
    if (!chargily) return;
    const apiKey = chargily.apiKey.trim();
    const secretKey = chargily.secretKey.trim();
    if (apiKey && isMaskedValue(apiKey)) {
      toast.error(t('aiManagerPlatformNeedFullKey'));
      return;
    }
    if (secretKey && isMaskedValue(secretKey)) {
      toast.error(t('aiManagerPlatformNeedFullKey'));
      return;
    }
    if (secretKey && secretKey.includes('pk_')) {
      toast.error(lang === 'ar'
        ? 'لا يمكن وضع المفتاح العام (pk_…) في خانة المفتاح السري — أدخل test_sk_… أو live_sk_…'
        : lang === 'fr'
          ? 'Impossible de placer la clé publique (pk_…) dans le champ clé secrète — utilisez test_sk_… ou live_sk_…'
          : 'Public key (pk_…) cannot go in the Secret Key slot — enter test_sk_… or live_sk_…');
      return;
    }
    const pendingKeyMode = secretKey.startsWith('test_sk_') ? 'sandbox' : secretKey.startsWith('live_sk_') ? 'live' : chargily.secretKeyMeta?.mode ?? null;
    if (pendingKeyMode && pendingKeyMode !== chargily.mode) {
      toast.error(lang === 'ar'
        ? `تعارض في الوضع: المفتاح السري يخص بيئة ${pendingKeyMode} بينما الوضع المحدد هو ${chargily.mode}. غيّر الوضع أو المفتاح قبل الحفظ.`
        : lang === 'fr'
          ? `Conflit de mode : la clé secrète appartient à ${pendingKeyMode} alors que le mode est ${chargily.mode}.`
          : `Mode mismatch: the secret key belongs to ${pendingKeyMode} while mode is ${chargily.mode}.`);
      return;
    }
    setChargilySaving(true);
    try {
      const settings: Array<Record<string, unknown>> = [];
      if (apiKey) {
        settings.push({ key: 'chargily_api_key', value: apiKey, encrypted: true, category: 'payment', description: 'Chargily API key for payment processing', valueType: 'string' });
      }
      if (secretKey) {
        settings.push({ key: 'chargily_secret_key', value: secretKey, encrypted: true, category: 'payment', description: 'Chargily secret key for webhook verification', valueType: 'string' });
      }
      settings.push({ key: 'chargily_mode', value: chargily.mode, encrypted: false, category: 'payment', description: 'Chargily mode: sandbox or live', valueType: 'string' });
      settings.push({ key: 'chargily_enabled', value: chargily.enabled ? 'true' : 'false', encrypted: false, category: 'payment', description: 'Chargily gateway master switch (enable/disable without deleting keys)', valueType: 'boolean' });
      const res = await apiFetch('/api/settings/bulk', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings }),
      });
      const respBody = await res.json().catch(() => null);
      if (res.ok && (respBody as { success?: boolean })?.success !== false) {
        toast.success(t('aiManagerPlatformSaved'));
        await loadChargily();
      } else {
        toast.error(errText(respBody, t('aiManagerPlatformLoadFailed'), lang));
      }
    } catch {
      toast.error(t('aiManagerPlatformLoadFailed'));
    } finally {
      setChargilySaving(false);
    }
  };

  const runPaymentTest = async (kind: 'connection' | 'checkout') => {
    if (chargily && (chargily.apiKey.trim() || chargily.secretKey.trim() || chargily.mode !== chargily.savedMode || chargily.enabled !== chargily.savedEnabled)) {
      toast.warning(lang === 'ar'
        ? 'لديك تغييرات غير محفوظة — الاختبار يفحص القيم المحفوظة حالياً. احفظ أولاً إذا عدّلت المفتاح أو الوضع.'
        : lang === 'fr'
          ? 'Modifications non enregistrées — le test vérifie les valeurs déjà enregistrées.'
          : 'Unsaved changes — the test checks the currently saved values. Save first if you changed keys or mode.');
    }
    const busySetter = kind === 'connection' ? setTestingConnection : setTestingCheckout;
    busySetter(true);
    try {
      const res = await apiFetch(kind === 'connection' ? '/api/payment/test' : '/api/payment/test-checkout', { cacheTtl: 0 });
      const body = await res.json().catch(() => null);
      const data = unwrap<{ mode?: string; dzdBalance?: number | null; checkoutId?: string }>(body);
      const ok = res.ok && Boolean((body as { success?: boolean })?.success !== false && (data || (body as { success?: boolean })?.success === true));
      if (ok) {
        if (kind === 'connection') {
          const extra = data?.mode ? ` (${data.mode}${typeof data.dzdBalance === 'number' ? ` · ${data.dzdBalance.toLocaleString()} DZD` : ''})` : '';
          toast.success(`${t('aiManagerPlatformTestOk')}${extra}`);
        } else {
          toast.success(`${t('aiManagerPlatformCheckoutOk')}${data?.mode ? ` (${data.mode})` : ''}`);
        }
      } else {
        toast.error(errText(body, t('aiManagerPlatformTestFail'), lang));
      }
    } catch {
      toast.error(t('aiManagerPlatformTestFail'));
    } finally {
      busySetter(false);
    }
  };

  // ── Render helpers ────────────────────────────────────────────────────────

  const statusBadges = (ok: boolean | null, at: string | null) => (
    <div className="flex items-center gap-1.5 flex-wrap">
      {ok === true && (
        <Badge className="gap-1 bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400 text-[10px]">
          <CheckCircle2 className="h-2.5 w-2.5" />{t('aiManagerPlatformTestOk')}
        </Badge>
      )}
      {ok === false && (
        <Badge className="gap-1 bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-400 text-[10px]">
          <XCircle className="h-2.5 w-2.5" />{t('aiManagerPlatformTestFail')}
        </Badge>
      )}
      {ok === null && (
        <Badge variant="outline" className="text-[10px] text-muted-foreground">{t('aiManagerPlatformNeverTested')}</Badge>
      )}
      {at && <span className="text-[9px] text-muted-foreground">{timeAgo(at, langStr)}</span>}
    </div>
  );

  const sectionHeader = (icon: React.ReactNode, titleKey: TranslationKeys, descKey: TranslationKeys, extra?: React.ReactNode) => (
    <CardHeader className="pb-3">
      <CardTitle className="text-base flex items-center gap-2">
        {icon}
        <span className="min-w-0">{t(titleKey)}</span>
        {extra}
      </CardTitle>
      <p className="text-xs text-muted-foreground mt-1 leading-relaxed">{t(descKey)}</p>
    </CardHeader>
  );

  const loadingSkeleton = (
    <div className="space-y-2 p-4">
      <Skeleton className="h-4 w-1/3" />
      <Skeleton className="h-10 w-full" />
      <Skeleton className="h-10 w-2/3" />
    </div>
  );

  // ── Render ────────────────────────────────────────────────────────────────

  return (
    <div className="space-y-4" data-testid="platform-keys-tab">
      {/* ─── 1. Legacy AI keys (translation agent) ─── */}
      <Card>
        {sectionHeader(
          <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-emerald-200 to-teal-300 dark:from-emerald-900/40 dark:to-teal-800/40 flex items-center justify-center shadow-sm">
            <Upload className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
          </div>,
          'aiManagerPlatformLegacyTitle',
          'aiManagerPlatformLegacyDesc',
          legacy && legacy.length > 0 ? (
            <Button size="sm" variant="outline" className="ms-auto h-8 gap-1.5" onClick={() => void importAllLegacy()} disabled={importingAll}>
              {importingAll ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
              {t('aiManagerPlatformImportAll')}
            </Button>
          ) : undefined,
        )}
        <CardContent className="pt-0">
          {legacyLoading ? (
            loadingSkeleton
          ) : !legacy || legacy.length === 0 ? (
            <div className="flex items-center gap-2 rounded-xl border border-emerald-200/70 dark:border-emerald-900/40 bg-emerald-50/60 dark:bg-emerald-950/20 p-3">
              <ShieldCheck className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              <p className="text-xs text-emerald-800 dark:text-emerald-300">{t('aiManagerPlatformLegacyEmpty')}</p>
            </div>
          ) : (
            <div className="space-y-3">
              <p className="text-[11px] text-muted-foreground leading-relaxed">{t('aiManagerPlatformImportHint')}</p>
              <div className="max-h-80 overflow-y-auto rounded-lg border">
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead className="text-xs">{t('aiManagerKeyColumn')}</TableHead>
                      <TableHead className="text-xs">{t('aiManagerProviderColumn')}</TableHead>
                      <TableHead className="text-xs hidden md:table-cell">{t('aiManagerModelColumn')}</TableHead>
                      <TableHead className="text-xs">{t('aiManagerStatusColumn')}</TableHead>
                      <TableHead className="text-xs text-end">{t('aiManagerActionsColumn')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {legacy.map((row) => (
                      <TableRow key={row.id}>
                        <TableCell className="max-w-40">
                          <p className="text-xs font-semibold truncate">{row.label}</p>
                          <p className="font-mono text-[10px] text-muted-foreground" dir="ltr">{row.maskedKey}</p>
                        </TableCell>
                        <TableCell>
                          <Badge variant="outline" className="text-[10px] gap-1">
                            {row.mappedProvider}
                            <span className="text-muted-foreground">← {row.provider}</span>
                          </Badge>
                        </TableCell>
                        <TableCell className="hidden md:table-cell">
                          <span className="font-mono text-[10px]">{row.model || '—'}</span>
                        </TableCell>
                        <TableCell>{statusBadges(row.lastTestOk ?? null, row.lastTestAt)}</TableCell>
                        <TableCell className="text-end">
                          <Button
                            size="sm"
                            className="h-8 gap-1.5"
                            onClick={() => void importLegacy(row)}
                            disabled={importingId === row.id || importingAll}
                          >
                            {importingId === row.id ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Upload className="h-3.5 w-3.5" />}
                            {t('aiManagerPlatformImport')}
                          </Button>
                        </TableCell>
                      </TableRow>
                    ))}
                  </TableBody>
                </Table>
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      {/* ─── 2. Messaging channels ─── */}
      <Card>
        {sectionHeader(
          <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-emerald-200 to-teal-300 dark:from-emerald-900/40 dark:to-teal-800/40 flex items-center justify-center shadow-sm">
            <MessageSquare className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
          </div>,
          'aiManagerPlatformChannelsTitle',
          'aiManagerPlatformChannelsDesc',
          <Button size="sm" variant="ghost" className="ms-auto h-8 gap-1.5" onClick={() => void loadChannels()}>
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>,
        )}
        <CardContent className="pt-0 space-y-4">
          {channelsLoading ? (
            loadingSkeleton
          ) : channelsFailed || !registry || !configs ? (
            <div className="flex items-center justify-between rounded-xl border border-red-200 dark:border-red-900/40 bg-red-50/60 dark:bg-red-950/20 p-3">
              <p className="text-xs text-red-700 dark:text-red-300">{t('aiManagerPlatformLoadFailed')}</p>
              <Button size="sm" variant="outline" onClick={() => void loadChannels()}>{t('aiManagerPlatformRetry')}</Button>
            </div>
          ) : (
            MSG_CHANNELS.map((channel) => {
              const config = configs[channel];
              const entry = registry.find((r) => r.channel === channel);
              const form = forms[channel];
              const Icon = CHANNEL_ICON[channel];
              if (!config || !entry || !form) return null;
              const fields = [...(entry.fields || []), ...(entry.extraFields || [])];
              return (
                <div key={channel} className="rounded-xl border p-4 space-y-4">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <div className="h-9 w-9 rounded-xl bg-gradient-to-br from-emerald-200 to-teal-300 dark:from-emerald-900/40 dark:to-teal-800/40 flex items-center justify-center shrink-0">
                        <Icon className="h-4.5 w-4.5 text-emerald-700 dark:text-emerald-400" />
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm font-bold truncate">{entry.name}</p>
                        <p className="text-[10px] text-muted-foreground">{t(CHANNEL_LABEL_KEY[channel])} · {entry.id}</p>
                      </div>
                    </div>
                    <div className="flex items-center gap-2 shrink-0">
                      <Switch
                        checked={form.enabled}
                        onCheckedChange={(checked) => patchForm(channel, { enabled: checked })}
                        aria-label={t('aiManagerPlatformEnabled')}
                      />
                    </div>
                  </div>

                  <div className="flex items-center gap-1.5 flex-wrap">
                    {config.hasApiKey ? (
                      <Badge variant="outline" className="gap-1 text-[10px] text-emerald-700 dark:text-emerald-400">
                        <KeyRound className="h-2.5 w-2.5" />{t('aiManagerPlatformKeyExists')}
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="text-[10px] text-muted-foreground">{t('aiManagerPlatformNoKey')}</Badge>
                    )}
                    {statusBadges(config.lastTestOk, config.lastTestAt)}
                  </div>
                  {config.lastTestOk === false && config.lastTestError && (
                    <p className="text-[10px] text-red-500/80 break-all line-clamp-2" dir="ltr">{config.lastTestError}</p>
                  )}

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                    {fields.map((field) => {
                      const value =
                        field.target === 'extra'
                          ? (form.extras[field.key] ?? '')
                          : field.target === 'apiKey'
                            ? form.apiKey
                            : field.target === 'senderId'
                              ? form.senderId
                              : field.target === 'phoneNumberId'
                                ? form.phoneNumberId
                                : field.target === 'accountId'
                                  ? form.accountId
                                  : form.apiUrl;
                      const secretVisible = showSecret[`${channel}:${field.key}`] === true;
                      return (
                        <div key={`${channel}:${field.key}`} className={field.target === 'apiUrl' || field.target === 'apiKey' ? 'md:col-span-2' : ''}>
                          <Label className="text-xs font-medium" htmlFor={`pk-${channel}-${field.key}`}>
                            {field.label}
                            {field.required && <span className="text-red-500"> *</span>}
                          </Label>
                          <div className="relative mt-1">
                            <Input
                              id={`pk-${channel}-${field.key}`}
                              type={field.secret && !secretVisible ? 'password' : 'text'}
                              value={value}
                              dir={field.target === 'apiUrl' || field.target === 'apiKey' ? 'ltr' : undefined}
                              placeholder={field.placeholder || (field.secret ? '••••••••' : '')}
                              onChange={(e) => {
                                const v = e.target.value;
                                if (field.target === 'extra') patchForm(channel, { extras: { ...form.extras, [field.key]: v } });
                                else if (field.target === 'apiKey') patchForm(channel, { apiKey: v, keyIsMasked: isMaskedValue(v) });
                                else if (field.target === 'senderId') patchForm(channel, { senderId: v });
                                else if (field.target === 'phoneNumberId') patchForm(channel, { phoneNumberId: v });
                                else if (field.target === 'accountId') patchForm(channel, { accountId: v });
                                else patchForm(channel, { apiUrl: v });
                              }}
                              className={field.secret ? 'pe-9 font-mono text-xs' : 'text-xs'}
                            />
                            {field.secret && (
                              <button
                                type="button"
                                aria-label={secretVisible ? 'hide' : 'show'}
                                onClick={() => setShowSecret((prev) => ({ ...prev, [`${channel}:${field.key}`]: !secretVisible }))}
                                className="absolute end-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                              >
                                {secretVisible ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                              </button>
                            )}
                          </div>
                          {field.help && <p className="text-[10px] text-muted-foreground mt-1 leading-relaxed">{field.help}</p>}
                        </div>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    <Button size="sm" onClick={() => void saveChannel(channel)} disabled={savingChannel === channel} className="gap-1.5">
                      {savingChannel === channel ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                      {t('aiManagerPlatformSave')}
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => void testChannel(channel)} disabled={testingChannel === channel} className="gap-1.5">
                      {testingChannel === channel ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                      {t('aiManagerPlatformTestConn')}
                    </Button>
                  </div>
                </div>
              );
            })
          )}
        </CardContent>
      </Card>

      {/* ─── 3. Maps keys ─── */}
      <Card>
        {sectionHeader(
          <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-emerald-200 to-teal-300 dark:from-emerald-900/40 dark:to-teal-800/40 flex items-center justify-center shadow-sm">
            <MapPinned className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
          </div>,
          'aiManagerPlatformMapsTitle',
          'aiManagerPlatformMapsDesc',
          <Button size="sm" variant="ghost" className="ms-auto h-8 gap-1.5" onClick={() => void loadMaps()}>
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>,
        )}
        <CardContent className="pt-0 space-y-3">
          {mapsLoading ? (
            loadingSkeleton
          ) : !mapsSecrets || mapsSecrets.length === 0 ? (
            <p className="text-xs text-muted-foreground">{t('aiManagerPlatformLoadFailed')}</p>
          ) : (
            mapsSecrets.map((secret) => (
              <div key={secret.key} className="rounded-xl border p-4 space-y-3">
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <div className="flex items-center gap-2 min-w-0">
                    <KeyRound className="h-4 w-4 text-muted-foreground shrink-0" />
                    <div className="min-w-0">
                      <p className="text-sm font-semibold truncate">{secret.label}</p>
                      <p className="font-mono text-[10px] text-muted-foreground" dir="ltr">{secret.key}</p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5">
                    {secret.configured ? (
                      <Badge className="gap-1 bg-emerald-100 text-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-400 text-[10px]">
                        <CheckCircle2 className="h-2.5 w-2.5" />{t('aiManagerPlatformConfigured')}
                      </Badge>
                    ) : (
                      <Badge variant="outline" className="text-[10px] text-muted-foreground">{t('aiManagerPlatformNotSet')}</Badge>
                    )}
                    <Badge variant="outline" className="text-[10px]">{t('aiManagerPlatformSource')}: {secret.source}</Badge>
                  </div>
                </div>
                {secret.masked && (
                  <p className="font-mono text-[11px] text-muted-foreground" dir="ltr">{secret.masked}</p>
                )}
                <div className="flex flex-col sm:flex-row gap-2">
                  <Input
                    type="password"
                    value={mapsInputs[secret.key] ?? ''}
                    placeholder="••••••••"
                    dir="ltr"
                    onChange={(e) => setMapsInputs((prev) => ({ ...prev, [secret.key]: e.target.value }))}
                    className="font-mono text-xs flex-1"
                    aria-label={secret.label}
                  />
                  <div className="flex gap-2">
                    <Button
                      size="sm"
                      onClick={() => void saveMapsKey(secret, false)}
                      disabled={mapsBusy === secret.key || !(mapsInputs[secret.key] || '').trim()}
                      className="gap-1.5"
                    >
                      {mapsBusy === secret.key ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <KeyRound className="h-3.5 w-3.5" />}
                      {t('aiManagerPlatformReplace')}
                    </Button>
                    {secret.configured && secret.source === 'DB' && (
                      <Button
                        size="sm"
                        variant="outline"
                        onClick={() => void saveMapsKey(secret, true)}
                        disabled={mapsBusy === secret.key}
                        className="gap-1.5"
                      >
                        <XCircle className="h-3.5 w-3.5" />
                        {t('aiManagerPlatformRemove')}
                      </Button>
                    )}
                  </div>
                </div>
              </div>
            ))
          )}
        </CardContent>
      </Card>

      {/* ─── 4. Payment gateway (Chargily) ─── */}
      <Card>
        {sectionHeader(
          <div className="h-8 w-8 rounded-lg bg-gradient-to-br from-emerald-200 to-teal-300 dark:from-emerald-900/40 dark:to-teal-800/40 flex items-center justify-center shadow-sm">
            <Landmark className="h-4 w-4 text-emerald-700 dark:text-emerald-400" />
          </div>,
          'aiManagerPlatformChargilyTitle',
          'aiManagerPlatformChargilyDesc',
        )}
        <CardContent className="pt-0 space-y-4">
          {chargilyLoading ? (
            loadingSkeleton
          ) : !chargily ? (
            <p className="text-xs text-muted-foreground">{t('aiManagerPlatformLoadFailed')}</p>
          ) : (
            <>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                {(['apiKey', 'secretKey'] as const).map((slot) => {
                  const fieldKey = slot === 'apiKey' ? 'aiManagerPlatformApiKey' : 'aiManagerPlatformSecretKey';
                  const saved = slot === 'apiKey' ? chargily.apiKeySaved : chargily.secretKeySaved;
                  const keyMeta = slot === 'apiKey' ? chargily.apiKeyMeta : chargily.secretKeyMeta;
                  const visible = showChargily[slot];
                  const slotMismatch = Boolean(keyMeta?.mode && keyMeta.mode !== chargily.savedMode);
                  const badSlot = Boolean(keyMeta && (keyMeta.decryptOk === false || (slot === 'secretKey' && keyMeta.kind === 'public')));
                  return (
                    <div key={slot}>
                      <div className="flex items-center justify-between gap-2 flex-wrap">
                        <Label className="text-xs font-medium" htmlFor={`chargily-${slot}`}>{t(fieldKey as TranslationKeys)}</Label>
                        <div className="flex items-center gap-1">
                          {keyMeta && keyMeta.prefix && (
                            <Badge variant="outline" dir="ltr" className={`font-mono text-[10px] ${badSlot || slotMismatch ? 'border-red-300 text-red-700 dark:border-red-800 dark:text-red-400' : 'text-muted-foreground'}`}>
                              {keyMeta.decryptOk === false ? 'DECRYPT ERR' : `${keyMeta.prefix}…${keyMeta.mode ? ` · ${keyMeta.mode}` : ''}`}
                            </Badge>
                          )}
                          {saved ? (
                            <Badge variant="outline" className="gap-1 text-[10px] text-emerald-700 dark:text-emerald-400">
                              <CheckCircle2 className="h-2.5 w-2.5" />{t('aiManagerPlatformKeyExists')}
                            </Badge>
                          ) : (
                            <Badge variant="outline" className="text-[10px] text-muted-foreground">{t('aiManagerPlatformNoKey')}</Badge>
                          )}
                        </div>
                      </div>
                      <div className="relative mt-1">
                        <Input
                          id={`chargily-${slot}`}
                          type={visible ? 'text' : 'password'}
                          value={chargily[slot]}
                          dir="ltr"
                          placeholder="••••••••"
                          onChange={(e) => setChargily({ ...chargily, [slot]: e.target.value })}
                          className="pe-9 font-mono text-xs"
                        />
                        <button
                          type="button"
                          aria-label={visible ? 'hide' : 'show'}
                          onClick={() => setShowChargily((prev) => ({ ...prev, [slot]: !visible }))}
                          className="absolute end-2 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground"
                        >
                          {visible ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                        </button>
                      </div>
                      <p className="text-[10px] text-muted-foreground mt-1">{slot === 'secretKey' ? t('aiManagerPlatformChargilySecretHint') : t('aiManagerPlatformChargilyKeyHint')}</p>
                    </div>
                  );
                })}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <Label className="text-xs font-medium">{t('aiManagerPlatformMode')}</Label>
                  <Select value={chargily.mode} onValueChange={(v) => setChargily({ ...chargily, mode: v === 'live' ? 'live' : 'sandbox' })}>
                    <SelectTrigger className="mt-1 h-9 text-xs"><SelectValue /></SelectTrigger>
                    <SelectContent>
                      <SelectItem value="sandbox">{t('aiManagerPlatformSandbox')}</SelectItem>
                      <SelectItem value="live">{t('aiManagerPlatformLive')}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="flex items-center justify-between rounded-xl border p-3">
                  <div className="min-w-0">
                    <p className="text-xs font-semibold">{t('aiManagerPlatformEnabled')}</p>
                    <p className="text-[10px] text-muted-foreground">{t('aiManagerPlatformEnabledHint')}</p>
                  </div>
                  <Switch checked={chargily.enabled} onCheckedChange={(checked) => setChargily({ ...chargily, enabled: checked })} aria-label={t('aiManagerPlatformEnabled')} />
                </div>
              </div>

              {((chargily.secretKeyMeta?.mode && chargily.secretKeyMeta.mode !== chargily.savedMode)
                || chargily.secretKeyMeta?.decryptOk === false
                || chargily.secretKeyMeta?.kind === 'public'
                || chargily.apiKeyMeta?.decryptOk === false) && (
                <div className="flex items-start gap-2 rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50/80 dark:bg-red-950/30 p-3 text-xs text-red-800 dark:text-red-300">
                  <XCircle className="h-4 w-4 shrink-0 mt-0.5" />
                  <p>
                    {chargily.secretKeyMeta?.decryptOk === false || chargily.apiKeyMeta?.decryptOk === false
                      ? (lang === 'ar' ? 'تعذّر فك تشفير أحد مفاتيح Chargily المحفوظة — أعد إدخال المفتاح وحفظه.' : 'Failed to decrypt a stored Chargily key — re-enter and save it.')
                      : chargily.secretKeyMeta?.kind === 'public'
                        ? (lang === 'ar' ? 'خانة المفتاح السري تحتوي على مفتاح عام (pk_…) — استبدله بالمفتاح السري (test_sk_… أو live_sk_…).' : 'The Secret Key slot contains a public key (pk_…) — replace it with your SECRET key.')
                        : (lang === 'ar'
                          ? `تعارض في الوضع المحفوظ: المفتاح السري (${chargily.secretKeyMeta?.prefix}…) يخص ${chargily.secretKeyMeta?.mode} بينما الوضع المحفوظ هو ${chargily.savedMode}.`
                          : `Saved mode mismatch: secret key (${chargily.secretKeyMeta?.prefix}…) is for ${chargily.secretKeyMeta?.mode} while saved mode is ${chargily.savedMode}.`)}
                  </p>
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" onClick={() => void saveChargily()} disabled={chargilySaving} className="gap-1.5">
                  {chargilySaving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShieldCheck className="h-3.5 w-3.5" />}
                  {t('aiManagerPlatformSave')}
                </Button>
                <Button size="sm" variant="outline" onClick={() => void runPaymentTest('connection')} disabled={testingConnection} className="gap-1.5">
                  {testingConnection ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <RefreshCw className="h-3.5 w-3.5" />}
                  {t('aiManagerPlatformTestConn')}
                </Button>
                <Button size="sm" variant="outline" onClick={() => void runPaymentTest('checkout')} disabled={testingCheckout} className="gap-1.5">
                  {testingCheckout ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ShoppingCart className="h-3.5 w-3.5" />}
                  {t('aiManagerPlatformTestCheckout')}
                </Button>
              </div>
            </>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
