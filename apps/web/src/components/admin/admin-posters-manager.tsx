'use client';

/**
 * AdminPostersManager (0.6.157) — "Posters Manager" console (AI Poster Service).
 *
 * ONE super-admin surface for the AI Poster Service. FOUR tabs:
 *
 *   1. TEMPLATES — the poster template catalog (portrait art + optional
 *      trilingual headline JSON). Create/edit uploads fresh art (≤ 10 MB,
 *      jpg/png/webp/gif); rows can be sorted, toggled active and deleted.
 *      Template posters are UNLIMITED for agencies on every plan — this
 *      catalog is the free tier of the service.
 *
 *   2. PRESET PROMPTS — the trilingual one-tap idea chips agencies see in the
 *      studio's AI tab. Each prompt binds a category, a prompt string for the
 *      image model and a display label ({ar,fr,en}).
 *
 *   3. SETTINGS — the QR targets printed on EVERY poster (site / app download
 *      page / Google Play) + the corner watermark text.
 *
 *   4. USAGE — service-wide counters (AI vs template, month, ready/failed) +
 *      catalog sizes + the most active agencies.
 *
 * API: /api/posters/admin/* (SUPER_ADMIN session cookie) — apps/api
 * routes/posters.ts. Template imageUrl values are RELATIVE /api/upload/file/…
 * paths rendered through getProxiedUrl.
 *
 * Registered as view 'admin-posters-manager' → /admin/posters-manager
 * (DEDICATED top-level manager in the admin sidebar, same level as the AI
 * Services Manager; SUPER_ADMIN-only via the admin- prefix guard).
 */

import { useState, useEffect, useCallback } from 'react';
import { apiFetch } from '@/lib/api-fetch';
import { useLanguage } from '@/hooks/use-language';
// 0.6.158 — categories are imported from the AGENCY CATEGORIES MANAGER
// (live dictionary), never hardcoded.
import { useAgencyCategories, type AgencyCategoryRow } from '@/hooks/use-agency-categories';
import type { TranslationKeys } from '@/i18n';
import { Button } from '@/components/ui/button';
import { Card, CardContent } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Badge } from '@/components/ui/badge';
import { Skeleton } from '@/components/ui/skeleton';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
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
  BarChart3,
  Building2,
  CalendarDays,
  CheckCircle2,
  ImageIcon,
  LayoutTemplate,
  Loader2,
  Pencil,
  Plus,
  RefreshCw,
  Settings2,
  Trash2,
  Wand2,
  XCircle,
  type LucideIcon,
} from 'lucide-react';
import { toast } from 'sonner';
import { motion } from 'framer-motion';
import { getProxiedUrl } from '@/lib/utils';

// ─── Types (mirror apps/api routes/posters.ts admin payloads) ────────────────

/**
 * 0.6.158 — poster categories are DICTIONARY slugs from the agency
 * categories manager (e.g. 'DOCTOR' or a custom row's slug) plus the
 * special 'general' bucket. The pickers below render the LIVE dictionary
 * (useAgencyCategories) — no hardcoded category arrays anywhere.
 */

/**
 * Localized label for a stored category value:
 * 'general' → the trilingual catGeneral key; a dictionary slug/name → the
 * row's localized name (+ emoji icon); anything else (legacy seed slugs on
 * not-yet-backfilled rows) → prettified as-is.
 */
function categoryLabel(
  cat: string,
  t: (key: TranslationKeys) => string,
  categories: AgencyCategoryRow[],
  lang: string,
): string {
  if (cat === 'general') return t('catGeneral');
  const lower = cat.toLowerCase();
  const row = categories.find((r) => r.slug.toLowerCase() === lower || r.name.toLowerCase() === lower);
  if (row) {
    const localized = lang === 'ar' ? (row.nameAr || row.name) : lang === 'fr' ? (row.nameFr || row.name) : row.name;
    return row.icon ? `${row.icon} ${localized}` : localized;
  }
  return cat.charAt(0).toUpperCase() + cat.slice(1);
}

interface PosterTemplate {
  id: string;
  name: string;
  nameAr: string | null;
  nameFr: string | null;
  category: string;
  imageUrl: string | null;
  layout: string | null;
  headline: string | null;
  isActive: boolean;
  sortOrder: number;
}

interface PresetPrompt {
  id: string;
  category: string;
  prompt: string;
  /** JSON string {ar,fr,en} or null. */
  label: string | null;
  styleHints: string | null;
  isActive: boolean;
  sortOrder: number;
}

interface PosterSettings {
  siteUrl: string;
  downloadUrl: string;
  playStoreUrl: string;
  watermark: string;
}

interface TopAgencyRow {
  agencyId: string;
  count: number;
  agency: { id: string; name: string; customCode: string; category: string } | null;
}

interface PosterStats {
  total: number;
  aiTotal: number;
  templateTotal: number;
  thisMonth: number;
  failed: number;
  ready: number;
  templateCount: number;
  activeTemplates: number;
  promptCount: number;
  topAgencies: TopAgencyRow[];
}

interface TrilingualLabel {
  ar: string;
  fr: string;
  en: string;
}

interface DeleteTarget {
  kind: 'template' | 'prompt';
  id: string;
  title: string;
  detail: string;
}

// ─── Helpers ─────────────────────────────────────────────────────────────────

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

/** Trilingual display-label JSON ({ar,fr,en}) → safe object (null when absent). */
function parseTrilingual(raw: string | null): TrilingualLabel | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      ar: typeof parsed.ar === 'string' ? parsed.ar : '',
      fr: typeof parsed.fr === 'string' ? parsed.fr : '',
      en: typeof parsed.en === 'string' ? parsed.en : '',
    };
  } catch {
    return null;
  }
}

/** Client-side http(s) validation for the three QR target URLs. */
function isHttpUrl(value: string): boolean {
  return /^https?:\/\/.+/i.test(value.trim());
}

// ─── Stat card (admin-dashboard gradient-border family, emerald/teal only) ──

type StatTone = 'emerald' | 'teal' | 'rose';

const STAT_TONES: Record<StatTone, { wrapper: string; card: string; iconBg: string; icon: string }> = {
  emerald: {
    wrapper: 'from-emerald-300/60 via-teal-300/40 to-emerald-300/60 dark:from-emerald-600/30 dark:via-teal-600/20 dark:to-emerald-600/30',
    card: 'from-emerald-50 to-teal-50/50 dark:from-emerald-950/40 dark:to-teal-950/20',
    iconBg: 'from-emerald-200 to-teal-200 dark:from-emerald-900/40 dark:to-teal-900/40',
    icon: 'text-emerald-600 dark:text-emerald-400',
  },
  teal: {
    wrapper: 'from-teal-300/60 via-emerald-300/40 to-teal-300/60 dark:from-teal-600/30 dark:via-emerald-600/20 dark:to-teal-600/30',
    card: 'from-teal-50 to-emerald-50/50 dark:from-teal-950/40 dark:to-emerald-950/20',
    iconBg: 'from-teal-200 to-emerald-200 dark:from-teal-900/40 dark:to-emerald-900/40',
    icon: 'text-teal-600 dark:text-teal-400',
  },
  rose: {
    wrapper: 'from-rose-300/60 via-amber-300/40 to-rose-300/60 dark:from-rose-600/30 dark:via-amber-600/20 dark:to-rose-600/30',
    card: 'from-rose-50 to-amber-50/40 dark:from-rose-950/40 dark:to-amber-950/20',
    iconBg: 'from-rose-200 to-amber-200 dark:from-rose-900/40 dark:to-amber-900/40',
    icon: 'text-rose-600 dark:text-rose-400',
  },
};

function PosterStatCard({ icon: Icon, label, value, tone }: {
  icon: LucideIcon;
  label: string;
  value: number;
  tone: StatTone;
}) {
  const toneClasses = STAT_TONES[tone];
  return (
    <div className={`rounded-2xl p-[1.5px] bg-gradient-to-br ${toneClasses.wrapper}`}>
      <Card className={`border-0 shadow-sm overflow-hidden rounded-[14px] bg-gradient-to-br ${toneClasses.card}`}>
        <CardContent className="p-4">
          <div className={`flex h-9 w-9 items-center justify-center rounded-xl bg-gradient-to-br ${toneClasses.iconBg}`}>
            <Icon className={`h-5 w-5 ${toneClasses.icon}`} />
          </div>
          <p className="mt-2 text-2xl font-bold text-foreground" dir="ltr">{value.toLocaleString()}</p>
          <p className="mt-0.5 text-xs text-muted-foreground leading-tight">{label}</p>
        </CardContent>
      </Card>
    </div>
  );
}

// ─── Component ───────────────────────────────────────────────────────────────

export function AdminPostersManager() {
  const { t, lang } = useLanguage();
  // 0.6.158 — the LIVE agency-categories dictionary drives both pickers.
  const { categories: agencyCategories } = useAgencyCategories();

  // ── Catalog data ──
  const [templates, setTemplates] = useState<PosterTemplate[]>([]);
  const [templatesLoading, setTemplatesLoading] = useState(true);
  const [prompts, setPrompts] = useState<PresetPrompt[]>([]);
  const [promptsLoading, setPromptsLoading] = useState(true);
  const [stats, setStats] = useState<PosterStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(true);

  // ── Settings tab ──
  const [settingsLoading, setSettingsLoading] = useState(true);
  const [siteUrl, setSiteUrl] = useState('');
  const [downloadUrl, setDownloadUrl] = useState('');
  const [playStoreUrl, setPlayStoreUrl] = useState('');
  const [watermark, setWatermark] = useState('');
  const [settingsSaving, setSettingsSaving] = useState(false);

  // ── Template dialog (create + edit share ONE dialog) ──
  const [templateDialogOpen, setTemplateDialogOpen] = useState(false);
  const [editingTemplate, setEditingTemplate] = useState<PosterTemplate | null>(null);
  const [tplName, setTplName] = useState('');
  const [tplNameAr, setTplNameAr] = useState('');
  const [tplNameFr, setTplNameFr] = useState('');
  const [tplCategory, setTplCategory] = useState<string>('general');
  const [tplHeadline, setTplHeadline] = useState('');
  const [tplSortOrder, setTplSortOrder] = useState('0');
  const [tplIsActive, setTplIsActive] = useState(true);
  const [tplImageFile, setTplImageFile] = useState<File | null>(null);
  const [tplImagePreview, setTplImagePreview] = useState<string | null>(null);
  const [tplSaving, setTplSaving] = useState(false);

  // ── Prompt dialog ──
  const [promptDialogOpen, setPromptDialogOpen] = useState(false);
  const [editingPrompt, setEditingPrompt] = useState<PresetPrompt | null>(null);
  const [promptLabelAr, setPromptLabelAr] = useState('');
  const [promptLabelFr, setPromptLabelFr] = useState('');
  const [promptLabelEn, setPromptLabelEn] = useState('');
  const [promptText, setPromptText] = useState('');
  const [promptStyleHints, setPromptStyleHints] = useState('');
  const [promptCategory, setPromptCategory] = useState<string>('general');
  const [promptSortOrder, setPromptSortOrder] = useState('0');
  const [promptIsActive, setPromptIsActive] = useState(true);
  const [promptSaving, setPromptSaving] = useState(false);

  // ── Delete confirm ──
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null);
  const [deleteBusy, setDeleteBusy] = useState(false);

  // ── Per-row busy state (inline isActive switches) ──
  const [togglingPromptId, setTogglingPromptId] = useState<string | null>(null);

  // ── Data loaders (cacheTtl 0 — these lists refetch right after mutations) ──

  const loadTemplates = useCallback(async () => {
    try {
      const res = await apiFetch('/api/posters/admin/templates', { cacheTtl: 0 });
      const body = await res.json();
      if (res.status === 401) { toast.error(t('sessionExpired')); return; }
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      setTemplates(unwrapPayload<{ templates: PosterTemplate[] }>(body).templates || []);
    } catch {
      toast.error(t('error'));
    } finally {
      setTemplatesLoading(false);
    }
  }, [t]);

  const loadPrompts = useCallback(async () => {
    try {
      const res = await apiFetch('/api/posters/admin/prompts', { cacheTtl: 0 });
      const body = await res.json();
      if (res.status === 401) { toast.error(t('sessionExpired')); return; }
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      setPrompts(unwrapPayload<{ prompts: PresetPrompt[] }>(body).prompts || []);
    } catch {
      toast.error(t('error'));
    } finally {
      setPromptsLoading(false);
    }
  }, [t]);

  const loadSettings = useCallback(async () => {
    try {
      const res = await apiFetch('/api/posters/admin/settings', { cacheTtl: 0 });
      const body = await res.json();
      if (res.status === 401) { toast.error(t('sessionExpired')); return; }
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      const data = unwrapPayload<{ settings?: PosterSettings }>(body).settings ?? null;
      setSiteUrl(data?.siteUrl || '');
      setDownloadUrl(data?.downloadUrl || '');
      setPlayStoreUrl(data?.playStoreUrl || '');
      setWatermark(data?.watermark || '');
    } catch {
      toast.error(t('error'));
    } finally {
      setSettingsLoading(false);
    }
  }, [t]);

  const loadStats = useCallback(async () => {
    try {
      const res = await apiFetch('/api/posters/admin/stats', { cacheTtl: 0 });
      const body = await res.json();
      if (res.status === 401) { toast.error(t('sessionExpired')); return; }
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      setStats(unwrapPayload<{ stats?: PosterStats }>(body).stats ?? null);
    } catch {
      toast.error(t('error'));
    } finally {
      setStatsLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void loadTemplates();
    void loadPrompts();
    void loadSettings();
    void loadStats();
  }, [loadTemplates, loadPrompts, loadSettings, loadStats]);

  // ── Template dialog helpers ──

  const openCreateTemplate = () => {
    setEditingTemplate(null);
    setTplName('');
    setTplNameAr('');
    setTplNameFr('');
    setTplCategory('general');
    setTplHeadline('');
    setTplSortOrder('0');
    setTplIsActive(true);
    setTplImageFile(null);
    setTplImagePreview(null);
    setTemplateDialogOpen(true);
  };

  const openEditTemplate = (tpl: PosterTemplate) => {
    setEditingTemplate(tpl);
    setTplName(tpl.name);
    setTplNameAr(tpl.nameAr || '');
    setTplNameFr(tpl.nameFr || '');
    // Stored values are canonical dictionary slugs since the 0.6.158 backfill;
    // keep whatever the row holds (the API resolver re-validates on save).
    setTplCategory(tpl.category || 'general');
    setTplHeadline(tpl.headline || '');
    setTplSortOrder(String(tpl.sortOrder ?? 0));
    setTplIsActive(tpl.isActive);
    setTplImageFile(null);
    setTplImagePreview(tpl.imageUrl ? getProxiedUrl(tpl.imageUrl) : null);
    setTemplateDialogOpen(true);
  };

  const closeTemplateDialog = () => {
    // Drop the blob URL of a freshly-picked file (existing art URLs are not
    // object URLs — revoking those would break future renders).
    if (tplImagePreview && tplImageFile) URL.revokeObjectURL(tplImagePreview);
    setTemplateDialogOpen(false);
  };

  const onTplImageChange = (file: File | null) => {
    if (tplImagePreview && tplImageFile) URL.revokeObjectURL(tplImagePreview);
    setTplImageFile(file);
    setTplImagePreview(
      file
        ? URL.createObjectURL(file)
        : (editingTemplate?.imageUrl ? getProxiedUrl(editingTemplate.imageUrl) : null),
    );
  };

  /** POST (multipart, image required) or PATCH (JSON body without image swap,
   * multipart when new art is attached). JSON PATCH is used when no image is
   * chosen so clearing the headline/nameAr actually reaches the API (an empty
   * multipart field is indistinguishable from "not present"). */
  const saveTemplate = async () => {
    if (!tplName.trim()) { toast.error(t('requiredField')); return; }
    const headlineText = tplHeadline.trim();
    if (headlineText) {
      try { JSON.parse(headlineText); } catch {
        toast.error('Headline must be valid JSON — {"ar":"…","fr":"…","en":"…"}');
        return;
      }
    }
    if (!editingTemplate && !tplImageFile) { toast.error('Template art is required — pick a background image'); return; }
    if (tplImageFile && tplImageFile.size > 10 * 1024 * 1024) { toast.error('Template art must be ≤ 10 MB'); return; }

    const url = editingTemplate
      ? `/api/posters/admin/templates/${editingTemplate.id}`
      : '/api/posters/admin/templates';

    let options: Parameters<typeof apiFetch>[1];
    if (editingTemplate && !tplImageFile) {
      options = {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: tplName.trim(),
          nameAr: tplNameAr.trim() || null,
          nameFr: tplNameFr.trim() || null,
          category: tplCategory,
          headline: headlineText || null,
          isActive: tplIsActive,
          sortOrder: Math.trunc(Number(tplSortOrder)) || 0,
        }),
      };
    } else {
      const fd = new FormData();
      fd.append('name', tplName.trim());
      if (tplNameAr.trim()) fd.append('nameAr', tplNameAr.trim());
      if (tplNameFr.trim()) fd.append('nameFr', tplNameFr.trim());
      fd.append('category', tplCategory);
      if (headlineText) fd.append('headline', headlineText);
      fd.append('isActive', tplIsActive ? 'true' : 'false');
      fd.append('sortOrder', String(Math.trunc(Number(tplSortOrder)) || 0));
      if (tplImageFile) fd.append('image', tplImageFile);
      options = { method: editingTemplate ? 'PATCH' : 'POST', body: fd };
    }

    setTplSaving(true);
    try {
      const res = await apiFetch(url, options);
      const body = await res.json();
      if (res.status === 401) { toast.error(t('sessionExpired')); return; }
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      toast.success(t('success'));
      closeTemplateDialog();
      await loadTemplates();
      void loadStats();
    } catch (error) {
      toast.error(`${t('error')}: ${(error as Error).message}`);
    } finally {
      setTplSaving(false);
    }
  };

  // ── Prompt dialog helpers ──

  const openCreatePrompt = () => {
    setEditingPrompt(null);
    setPromptLabelAr('');
    setPromptLabelFr('');
    setPromptLabelEn('');
    setPromptText('');
    setPromptStyleHints('');
    setPromptCategory('general');
    setPromptSortOrder('0');
    setPromptIsActive(true);
    setPromptDialogOpen(true);
  };

  const openEditPrompt = (row: PresetPrompt) => {
    setEditingPrompt(row);
    const label = parseTrilingual(row.label);
    setPromptLabelAr(label?.ar || '');
    setPromptLabelFr(label?.fr || '');
    setPromptLabelEn(label?.en || '');
    setPromptText(row.prompt);
    setPromptStyleHints(row.styleHints || '');
    setPromptCategory(row.category || 'general');
    setPromptSortOrder(String(row.sortOrder ?? 0));
    setPromptIsActive(row.isActive);
    setPromptDialogOpen(true);
  };

  const savePrompt = async () => {
    const text = promptText.trim();
    if (text.length < 3) { toast.error('Prompt must be 3–600 characters'); return; }
    if (!promptLabelAr.trim()) { toast.error(t('requiredField')); return; }
    setPromptSaving(true);
    try {
      const res = await apiFetch(
        editingPrompt ? `/api/posters/admin/prompts/${editingPrompt.id}` : '/api/posters/admin/prompts',
        {
          method: editingPrompt ? 'PATCH' : 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            category: promptCategory,
            prompt: text.slice(0, 600),
            // ar required; fr/en fall back to ar when left empty.
            label: {
              ar: promptLabelAr.trim(),
              fr: promptLabelFr.trim() || promptLabelAr.trim(),
              en: promptLabelEn.trim() || promptLabelAr.trim(),
            },
            styleHints: promptStyleHints.trim(),
            isActive: promptIsActive,
            sortOrder: Math.trunc(Number(promptSortOrder)) || 0,
          }),
        },
      );
      const body = await res.json();
      if (res.status === 401) { toast.error(t('sessionExpired')); return; }
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      toast.success(t('success'));
      setPromptDialogOpen(false);
      await loadPrompts();
      void loadStats();
    } catch (error) {
      toast.error(`${t('error')}: ${(error as Error).message}`);
    } finally {
      setPromptSaving(false);
    }
  };

  /** Inline isActive toggle on a prompt row (no dialog). */
  const togglePromptActive = async (row: PresetPrompt, value: boolean) => {
    setTogglingPromptId(row.id);
    try {
      const res = await apiFetch(`/api/posters/admin/prompts/${row.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: value }),
      });
      const body = await res.json();
      if (res.status === 401) { toast.error(t('sessionExpired')); return; }
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      setPrompts((prev) => prev.map((p) => (p.id === row.id ? { ...p, isActive: value } : p)));
    } catch (error) {
      toast.error(`${t('error')}: ${(error as Error).message}`);
    } finally {
      setTogglingPromptId(null);
    }
  };

  // ── Settings save ──

  const saveSettings = async () => {
    if (!isHttpUrl(siteUrl) || !isHttpUrl(downloadUrl) || !isHttpUrl(playStoreUrl)) {
      toast.error('All three QR targets must be valid http(s) URLs');
      return;
    }
    setSettingsSaving(true);
    try {
      const res = await apiFetch('/api/posters/admin/settings', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          siteUrl: siteUrl.trim(),
          downloadUrl: downloadUrl.trim(),
          playStoreUrl: playStoreUrl.trim(),
          watermark: watermark.trim(),
        }),
      });
      const body = await res.json();
      if (res.status === 401) { toast.error(t('sessionExpired')); return; }
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      toast.success(t('posterAdminSettingsSaved'));
    } catch (error) {
      toast.error(`${t('error')}: ${(error as Error).message}`);
    } finally {
      setSettingsSaving(false);
    }
  };

  // ── Delete confirm ──

  const confirmDelete = async () => {
    if (!deleteTarget) return;
    const kind = deleteTarget.kind;
    setDeleteBusy(true);
    try {
      const path = kind === 'template'
        ? `/api/posters/admin/templates/${deleteTarget.id}`
        : `/api/posters/admin/prompts/${deleteTarget.id}`;
      const res = await apiFetch(path, { method: 'DELETE' });
      const body = await res.json();
      if (res.status === 401) { toast.error(t('sessionExpired')); return; }
      if (!res.ok) throw new Error(errTextOf(body) || 'failed');
      toast.success(t('success'));
      setDeleteTarget(null);
      if (kind === 'template') await loadTemplates();
      else await loadPrompts();
      void loadStats();
    } catch (error) {
      toast.error(`${t('error')}: ${(error as Error).message}`);
    } finally {
      setDeleteBusy(false);
    }
  };

  // ── Derived helpers ──

  /** Display chip text for a preset prompt: parsed label[current lang] or id. */
  const promptLabelOf = (row: PresetPrompt): string => {
    const label = parseTrilingual(row.label);
    if (label) {
      const text = (lang === 'ar' ? label.ar : lang === 'fr' ? label.fr : label.en)
        || label.ar || label.fr || label.en;
      if (text.trim()) return text.trim();
    }
    return row.id;
  };

  const statCards: Array<{ icon: LucideIcon; label: string; value: number; tone: StatTone }> = stats
    ? [
        { icon: ImageIcon, label: t('posterAdminStatsTotal'), value: stats.total, tone: 'emerald' },
        { icon: Wand2, label: t('posterAdminStatsAi'), value: stats.aiTotal, tone: 'teal' },
        { icon: LayoutTemplate, label: t('posterAdminStatsTemplateCount'), value: stats.templateTotal, tone: 'emerald' },
        { icon: CalendarDays, label: t('posterAdminStatsThisMonth'), value: stats.thisMonth, tone: 'teal' },
        { icon: CheckCircle2, label: t('posterAdminStatsReady'), value: stats.ready, tone: 'emerald' },
        { icon: XCircle, label: t('posterAdminStatsFailed'), value: stats.failed, tone: 'rose' },
      ]
    : [];

  // ── Render ──

  return (
    // 0.6.157 — standalone top-level shell (no back button): the Posters
    // Manager is its own sidebar entry, same premium header family as the
    // AI Services Manager.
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
                <ImageIcon className="h-5 w-5 text-white" />
              </span>
              {t('postersManagerTitle')}
            </h1>
            <p className="text-xs md:text-sm text-emerald-100 mt-1 ms-[48px]">{t('postersManagerDesc')}</p>
          </div>
        </div>
      </motion.div>

      <Tabs defaultValue="templates" className="space-y-4">
        <TabsList className="grid w-full max-w-3xl grid-cols-4">
          <TabsTrigger value="templates" className="gap-2" aria-label={t('posterAdminTabTemplates')}>
            <LayoutTemplate className="h-4 w-4" />
            <span className="hidden sm:inline">{t('posterAdminTabTemplates')}</span>
            {templates.length > 0 && (
              <Badge variant="secondary" className="ms-1 h-5 px-1.5 text-[10px]">{templates.length}</Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="prompts" className="gap-2" aria-label={t('posterAdminTabPrompts')}>
            <Wand2 className="h-4 w-4" />
            <span className="hidden sm:inline">{t('posterAdminTabPrompts')}</span>
            {prompts.length > 0 && (
              <Badge variant="secondary" className="ms-1 h-5 px-1.5 text-[10px]">{prompts.length}</Badge>
            )}
          </TabsTrigger>
          <TabsTrigger value="settings" className="gap-2" aria-label={t('posterAdminTabSettings')}>
            <Settings2 className="h-4 w-4" />
            <span className="hidden sm:inline">{t('posterAdminTabSettings')}</span>
          </TabsTrigger>
          <TabsTrigger value="usage" className="gap-2" aria-label={t('posterAdminTabStats')}>
            <BarChart3 className="h-4 w-4" />
            <span className="hidden sm:inline">{t('posterAdminTabStats')}</span>
          </TabsTrigger>
        </TabsList>

        {/* ─── Templates tab ─────────────────────────────────────────── */}
        <TabsContent value="templates" className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">{t('posterAdminTabTemplates')}</h2>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                variant="outline"
                size="icon"
                className="h-11 w-11 rounded-xl"
                onClick={() => void loadTemplates()}
                disabled={templatesLoading}
                aria-label={t('refresh')}
              >
                <RefreshCw className={`h-4 w-4 ${templatesLoading ? 'animate-spin' : ''}`} />
              </Button>
              <Button
                onClick={openCreateTemplate}
                className="h-11 min-h-[44px] gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-700"
              >
                <Plus className="h-4 w-4" />
                {t('posterAdminNewTemplate')}
              </Button>
            </div>
          </div>

          {templatesLoading ? (
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="aspect-[3/4] rounded-2xl" />
              ))}
            </div>
          ) : templates.length === 0 ? (
            <Card className="p-8 text-center bg-white dark:bg-gray-900/80">
              <LayoutTemplate className="mx-auto mb-3 h-10 w-10 text-muted-foreground/40" />
              <p className="text-sm font-medium">{t('posterAdminNewTemplate')}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t('posterAdminUploadArt')}</p>
              <Button
                className="mt-4 h-11 min-h-[44px] gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-700"
                onClick={openCreateTemplate}
              >
                <Plus className="h-4 w-4" />
                {t('posterAdminNewTemplate')}
              </Button>
            </Card>
          ) : (
            <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
              {templates.map((tpl) => {
                const altName = lang === 'ar' ? tpl.nameAr : lang === 'fr' ? tpl.nameFr : null;
                return (
                  <Card key={tpl.id} className="group overflow-hidden bg-white dark:bg-gray-900/80">
                    <div className="relative aspect-[3/4] w-full overflow-hidden bg-muted">
                      {tpl.imageUrl ? (
                        <img
                          src={getProxiedUrl(tpl.imageUrl)}
                          alt={tpl.name}
                          loading="lazy"
                          className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center">
                          <ImageIcon className="h-10 w-10 text-muted-foreground/40" />
                        </div>
                      )}
                      <div className="absolute inset-x-0 top-0 flex items-start justify-between gap-1 p-2">
                        <Badge variant="outline" className="border-white/40 bg-black/45 text-white text-[10px] backdrop-blur-sm">
                          {categoryLabel(tpl.category, t, agencyCategories, lang)}
                        </Badge>
                        <Badge
                          className={`text-[10px] ${tpl.isActive ? 'bg-emerald-600/90 text-white' : 'bg-black/45 text-gray-200 backdrop-blur-sm'}`}
                        >
                          {tpl.isActive ? t('active') : t('inactive')}
                        </Badge>
                      </div>
                    </div>
                    <CardContent className="space-y-2 p-3">
                      <div className="min-w-0">
                        <p className="truncate text-sm font-semibold">{tpl.name}</p>
                        {altName && <p className="truncate text-[11px] text-muted-foreground">{altName}</p>}
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <Badge variant="outline" className="text-[10px] text-muted-foreground" dir="ltr">
                          #{tpl.sortOrder}
                        </Badge>
                        <div className="flex items-center gap-1.5">
                          <Button
                            variant="outline"
                            size="icon"
                            className="h-11 w-11 min-h-[44px] min-w-[44px] rounded-xl"
                            onClick={() => openEditTemplate(tpl)}
                            aria-label={`${t('edit')} ${tpl.name}`}
                          >
                            <Pencil className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="outline"
                            size="icon"
                            className="h-11 w-11 min-h-[44px] min-w-[44px] rounded-xl border-rose-200 text-rose-600 hover:bg-rose-50 dark:border-rose-800 dark:hover:bg-rose-900/20"
                            onClick={() => setDeleteTarget({ kind: 'template', id: tpl.id, title: tpl.name, detail: t('posterAdminDeleteConfirm') })}
                            aria-label={`${t('delete')} ${tpl.name}`}
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      </div>
                    </CardContent>
                  </Card>
                );
              })}
            </div>
          )}
        </TabsContent>

        {/* ─── Preset prompts tab ────────────────────────────────────── */}
        <TabsContent value="prompts" className="space-y-4">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <h2 className="text-sm font-semibold">{t('posterAdminTabPrompts')}</h2>
              <p className="mt-0.5 text-xs text-muted-foreground">{t('posterAdminPromptsTitle')}</p>
            </div>
            <div className="flex shrink-0 items-center gap-2">
              <Button
                variant="outline"
                size="icon"
                className="h-11 w-11 rounded-xl"
                onClick={() => void loadPrompts()}
                disabled={promptsLoading}
                aria-label={t('refresh')}
              >
                <RefreshCw className={`h-4 w-4 ${promptsLoading ? 'animate-spin' : ''}`} />
              </Button>
              <Button
                onClick={openCreatePrompt}
                className="h-11 min-h-[44px] gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-700"
              >
                <Plus className="h-4 w-4" />
                {t('posterAdminNewPrompt')}
              </Button>
            </div>
          </div>

          {promptsLoading ? (
            <div className="space-y-2">
              <Skeleton className="h-14 rounded-xl" />
              <Skeleton className="h-14 rounded-xl" />
              <Skeleton className="h-14 rounded-xl" />
            </div>
          ) : prompts.length === 0 ? (
            <Card className="p-8 text-center bg-white dark:bg-gray-900/80">
              <Wand2 className="mx-auto mb-3 h-10 w-10 text-muted-foreground/40" />
              <p className="text-sm font-medium">{t('posterAdminNewPrompt')}</p>
              <p className="mt-1 text-xs text-muted-foreground">{t('posterAdminPromptsTitle')}</p>
              <Button
                className="mt-4 h-11 min-h-[44px] gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-700"
                onClick={openCreatePrompt}
              >
                <Plus className="h-4 w-4" />
                {t('posterAdminNewPrompt')}
              </Button>
            </Card>
          ) : (
            <Card className="overflow-hidden bg-white dark:bg-gray-900/80">
              <div className="custom-scrollbar max-h-[60vh] overflow-y-auto divide-y divide-border/60">
                {prompts.map((row) => (
                  <div key={row.id} className="flex flex-wrap items-center gap-2 px-3 py-2.5 md:flex-nowrap">
                    <Badge
                      variant="outline"
                      className="max-w-full truncate border-emerald-200 bg-emerald-50 text-emerald-700 md:max-w-[180px] dark:border-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300"
                    >
                      {promptLabelOf(row)}
                    </Badge>
                    <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={row.prompt} dir="auto">
                      {row.prompt}
                    </p>
                    <Badge variant="outline" className="text-[10px] text-muted-foreground">
                      {categoryLabel(row.category, t, agencyCategories, lang)}
                    </Badge>
                    <Switch
                      checked={row.isActive}
                      disabled={togglingPromptId === row.id}
                      onCheckedChange={(v) => void togglePromptActive(row, v)}
                      aria-label={t('posterAdminActive')}
                    />
                    <div className="flex items-center gap-1.5">
                      <Button
                        variant="outline"
                        size="icon"
                        className="h-11 w-11 min-h-[44px] min-w-[44px] rounded-xl"
                        onClick={() => openEditPrompt(row)}
                        aria-label={t('edit')}
                      >
                        <Pencil className="h-4 w-4" />
                      </Button>
                      <Button
                        variant="outline"
                        size="icon"
                        className="h-11 w-11 min-h-[44px] min-w-[44px] rounded-xl border-rose-200 text-rose-600 hover:bg-rose-50 dark:border-rose-800 dark:hover:bg-rose-900/20"
                        onClick={() => setDeleteTarget({ kind: 'prompt', id: row.id, title: promptLabelOf(row), detail: row.prompt })}
                        aria-label={t('delete')}
                      >
                        <Trash2 className="h-4 w-4" />
                      </Button>
                    </div>
                  </div>
                ))}
              </div>
            </Card>
          )}
        </TabsContent>

        {/* ─── Settings tab ──────────────────────────────────────────── */}
        <TabsContent value="settings" className="space-y-4">
          <Card className="bg-white dark:bg-gray-900/80">
            <CardContent className="space-y-4 p-4 md:p-5">
              <h2 className="flex items-center gap-2 text-sm font-semibold">
                <Settings2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                {t('posterAdminTabSettings')}
              </h2>
              <p className="text-xs text-muted-foreground">{t('posterAdminSettingsHint')}</p>
              {settingsLoading ? (
                <div className="space-y-3">
                  <Skeleton className="h-14 rounded-xl" />
                  <Skeleton className="h-14 rounded-xl" />
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    <div>
                      <Label htmlFor="poster-set-site">{t('posterAdminSettingsSite')}</Label>
                      <Input
                        id="poster-set-site"
                        value={siteUrl}
                        onChange={(e) => setSiteUrl(e.target.value)}
                        placeholder="https://…"
                        dir="ltr"
                        className="h-11 min-h-[44px] rounded-xl font-mono text-xs"
                        autoComplete="off"
                      />
                    </div>
                    <div>
                      <Label htmlFor="poster-set-download">{t('posterAdminSettingsDownload')}</Label>
                      <Input
                        id="poster-set-download"
                        value={downloadUrl}
                        onChange={(e) => setDownloadUrl(e.target.value)}
                        placeholder="https://…"
                        dir="ltr"
                        className="h-11 min-h-[44px] rounded-xl font-mono text-xs"
                        autoComplete="off"
                      />
                    </div>
                    <div>
                      <Label htmlFor="poster-set-play">{t('posterAdminSettingsPlay')}</Label>
                      <Input
                        id="poster-set-play"
                        value={playStoreUrl}
                        onChange={(e) => setPlayStoreUrl(e.target.value)}
                        placeholder="https://play.google.com/…"
                        dir="ltr"
                        className="h-11 min-h-[44px] rounded-xl font-mono text-xs"
                        autoComplete="off"
                      />
                    </div>
                    <div>
                      <Label htmlFor="poster-set-watermark">{t('posterAdminSettingsWatermark')}</Label>
                      <Input
                        id="poster-set-watermark"
                        value={watermark}
                        onChange={(e) => setWatermark(e.target.value)}
                        className="h-11 min-h-[44px] rounded-xl"
                      />
                    </div>
                  </div>
                  <Button
                    onClick={() => void saveSettings()}
                    disabled={settingsSaving}
                    className="h-11 min-h-[44px] gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-700"
                  >
                    {settingsSaving ? <Loader2 className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                    {t('save')}
                  </Button>
                </>
              )}
            </CardContent>
          </Card>
        </TabsContent>

        {/* ─── Usage tab ─────────────────────────────────────────────── */}
        <TabsContent value="usage" className="space-y-4">
          {statsLoading ? (
            <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
              {Array.from({ length: 6 }).map((_, i) => (
                <Skeleton key={i} className="h-32 rounded-2xl" />
              ))}
            </div>
          ) : (
            <>
              <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-6">
                {statCards.map((card) => (
                  <PosterStatCard key={card.label} icon={card.icon} label={card.label} value={card.value} tone={card.tone} />
                ))}
              </div>

              <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                {/* Catalog block */}
                <Card className="bg-white dark:bg-gray-900/80">
                  <CardContent className="space-y-3 p-4 md:p-5">
                    <h3 className="flex items-center gap-2 text-sm font-semibold">
                      <LayoutTemplate className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                      {t('posterAdminStatsCatalog')}
                    </h3>
                    <div className="space-y-1.5">
                      {([
                        { label: t('posterAdminStatsTemplateCount'), value: stats?.templateCount ?? 0 },
                        { label: t('posterAdminActive'), value: stats?.activeTemplates ?? 0 },
                        { label: t('posterAdminTabPrompts'), value: stats?.promptCount ?? 0 },
                      ]).map((row) => (
                        <div
                          key={row.label}
                          className="flex min-h-[44px] items-center justify-between gap-2 rounded-xl border border-border/60 bg-muted/20 px-3 py-2.5"
                        >
                          <span className="text-xs text-muted-foreground">{row.label}</span>
                          <span className="text-sm font-bold text-foreground" dir="ltr">{row.value.toLocaleString()}</span>
                        </div>
                      ))}
                    </div>
                  </CardContent>
                </Card>

                {/* Top agencies */}
                <Card className="bg-white dark:bg-gray-900/80">
                  <CardContent className="space-y-3 p-4 md:p-5">
                    <h3 className="flex items-center gap-2 text-sm font-semibold">
                      <Building2 className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                      {t('posterAdminStatsTopAgencies')}
                    </h3>
                    {!stats || stats.topAgencies.length === 0 ? (
                      <p className="py-6 text-center text-xs text-muted-foreground">—</p>
                    ) : (
                      <div className="custom-scrollbar max-h-64 space-y-1.5 overflow-y-auto">
                        {stats.topAgencies.map((row, idx) => (
                          <div
                            key={row.agencyId}
                            className="flex items-center gap-2 rounded-xl border border-border/60 bg-muted/20 px-3 py-2.5"
                          >
                            <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-emerald-100 text-[11px] font-bold text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">
                              {idx + 1}
                            </span>
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-xs font-semibold">{row.agency?.name || row.agencyId}</p>
                              {row.agency?.customCode && (
                                <p className="font-mono text-[10px] text-muted-foreground" dir="ltr">{row.agency.customCode}</p>
                              )}
                            </div>
                            <Badge variant="outline" className="shrink-0 text-[10px]" dir="ltr">
                              {row.count.toLocaleString()}
                            </Badge>
                          </div>
                        ))}
                      </div>
                    )}
                  </CardContent>
                </Card>
              </div>
            </>
          )}
        </TabsContent>
      </Tabs>

      {/* ─── Template create/edit dialog ─────────────────────────────── */}
      <Dialog open={templateDialogOpen} onOpenChange={(open) => { if (!open) closeTemplateDialog(); }}>
        <DialogContent className="custom-scrollbar sm:max-w-lg max-h-[92vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {editingTemplate ? <Pencil className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
              {editingTemplate ? t('posterAdminEditTemplate') : t('posterAdminNewTemplate')}
            </DialogTitle>
            {editingTemplate && <DialogDescription className="truncate">{editingTemplate.name}</DialogDescription>}
          </DialogHeader>
          <div className="space-y-3">
            <div>
              <Label htmlFor="poster-tpl-name">
                {t('posterAdminTemplateName')}
                <span className="text-red-500"> *</span>
              </Label>
              <Input
                id="poster-tpl-name"
                value={tplName}
                onChange={(e) => setTplName(e.target.value)}
                className="h-11 min-h-[44px] rounded-xl"
              />
            </div>
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div>
                <Label htmlFor="poster-tpl-name-ar">{t('posterAdminNameAr')}</Label>
                <Input
                  id="poster-tpl-name-ar"
                  value={tplNameAr}
                  onChange={(e) => setTplNameAr(e.target.value)}
                  dir="rtl"
                  className="h-11 min-h-[44px] rounded-xl"
                />
              </div>
              <div>
                <Label htmlFor="poster-tpl-name-fr">{t('posterAdminNameFr')}</Label>
                <Input
                  id="poster-tpl-name-fr"
                  value={tplNameFr}
                  onChange={(e) => setTplNameFr(e.target.value)}
                  dir="ltr"
                  className="h-11 min-h-[44px] rounded-xl"
                />
              </div>
            </div>
            <div>
              <Label htmlFor="poster-tpl-cat">{t('posterAdminCategory')}</Label>
              <Select value={tplCategory} onValueChange={(v) => setTplCategory(v)}>
                <SelectTrigger id="poster-tpl-cat" className="h-11 min-h-[44px] w-full rounded-xl">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent className="max-h-72">
                  {/* 0.6.158 — the LIVE agency-categories dictionary (manager =
                      single source of truth) + the poster-only 'general' bucket. */}
                  <SelectItem value="general">{t('catGeneral')}</SelectItem>
                  {agencyCategories.map((row) => (
                    <SelectItem key={row.id} value={row.slug}>
                      {categoryLabel(row.slug, t, agencyCategories, lang)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            <div>
              <Label htmlFor="poster-tpl-headline">{t('posterAdminHeadline')}</Label>
              <Textarea
                id="poster-tpl-headline"
                value={tplHeadline}
                onChange={(e) => setTplHeadline(e.target.value)}
                rows={3}
                dir="ltr"
                placeholder='{"ar":"…","fr":"…","en":"…"}'
                className="rounded-xl font-mono text-xs"
              />
              <p className="mt-1 text-[11px] text-muted-foreground">{t('posterAdminHeadlineHint')}</p>
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="poster-tpl-sort">{t('posterAdminSortOrder')}</Label>
                <Input
                  id="poster-tpl-sort"
                  type="number"
                  inputMode="numeric"
                  value={tplSortOrder}
                  onChange={(e) => setTplSortOrder(e.target.value)}
                  className="h-11 min-h-[44px] rounded-xl"
                />
              </div>
              <div className="flex min-h-[44px] items-center justify-between gap-3 rounded-xl border border-border/60 bg-muted/20 px-3 py-2.5">
                <Label htmlFor="poster-tpl-active" className="text-xs font-medium leading-tight">{t('posterAdminActive')}</Label>
                <Switch id="poster-tpl-active" checked={tplIsActive} onCheckedChange={setTplIsActive} />
              </div>
            </div>
            <div>
              <Label htmlFor="poster-tpl-image">
                {t('posterAdminUploadArt')}
                {!editingTemplate && <span className="text-red-500"> *</span>}
              </Label>
              <Input
                id="poster-tpl-image"
                type="file"
                accept="image/jpeg,image/png,image/webp,image/gif"
                onChange={(e) => onTplImageChange(e.target.files?.[0] ?? null)}
                className="h-11 min-h-[44px] rounded-xl file:me-2 file:rounded-md file:border-0 file:bg-muted file:px-2 file:text-xs"
              />
              <p className="mt-1 text-[11px] text-muted-foreground">JPG / PNG / WEBP / GIF — ≤ 10 MB</p>
              {tplImagePreview && (
                <div className="mt-2 flex items-center gap-3">
                  <img
                    src={tplImagePreview}
                    alt={tplName.trim() || 'template art preview'}
                    className="h-20 w-16 rounded-lg border object-cover"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    className="h-11 min-h-[44px] gap-1.5 rounded-xl border-rose-200 text-rose-600 hover:bg-rose-50 dark:border-rose-800 dark:hover:bg-rose-900/20"
                    onClick={() => onTplImageChange(null)}
                  >
                    <XCircle className="h-4 w-4" />
                    {editingTemplate ? t('posterAdminUploadArt') : t('cancel')}
                  </Button>
                </div>
              )}
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={closeTemplateDialog} disabled={tplSaving}>{t('cancel')}</Button>
            <Button
              onClick={() => void saveTemplate()}
              disabled={tplSaving || !tplName.trim()}
              className="gap-2 bg-emerald-600 hover:bg-emerald-700"
            >
              {tplSaving && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ─── Prompt create/edit dialog ───────────────────────────────── */}
      <Dialog open={promptDialogOpen} onOpenChange={(open) => { if (!open) setPromptDialogOpen(false); }}>
        <DialogContent className="custom-scrollbar sm:max-w-lg max-h-[92vh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="flex items-center gap-2">
              {editingPrompt ? <Pencil className="h-4 w-4" /> : <Plus className="h-4 w-4" />}
              {t('posterAdminNewPrompt')}
            </DialogTitle>
            <DialogDescription>{t('posterAdminPromptsTitle')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
            {/* Label {ar,fr,en} — THREE inputs, built into the object on save. */}
            <div className="space-y-2 rounded-xl border border-border/60 bg-muted/20 p-3">
              <Label htmlFor="poster-prm-label-ar">
                {t('posterAdminPromptLabel')}
                <span className="text-red-500"> *</span>
              </Label>
              <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
                <Input
                  id="poster-prm-label-ar"
                  value={promptLabelAr}
                  onChange={(e) => setPromptLabelAr(e.target.value)}
                  placeholder="AR"
                  dir="rtl"
                  aria-label="AR"
                  className="h-11 min-h-[44px] rounded-xl"
                />
                <Input
                  id="poster-prm-label-fr"
                  value={promptLabelFr}
                  onChange={(e) => setPromptLabelFr(e.target.value)}
                  placeholder="FR"
                  dir="ltr"
                  aria-label="FR"
                  className="h-11 min-h-[44px] rounded-xl"
                />
                <Input
                  id="poster-prm-label-en"
                  value={promptLabelEn}
                  onChange={(e) => setPromptLabelEn(e.target.value)}
                  placeholder="EN"
                  dir="ltr"
                  aria-label="EN"
                  className="h-11 min-h-[44px] rounded-xl"
                />
              </div>
            </div>
            <div>
              <Label htmlFor="poster-prm-text">
                {t('posterAdminPromptText')}
                <span className="text-red-500"> *</span>
              </Label>
              <Textarea
                id="poster-prm-text"
                value={promptText}
                onChange={(e) => setPromptText(e.target.value)}
                rows={4}
                dir="auto"
                className="rounded-xl"
              />
              <p className="mt-1 text-[11px] text-muted-foreground">3–600</p>
            </div>
            <div>
              <Label htmlFor="poster-prm-style">{t('posterAdminStyleHints')}</Label>
              <Input
                id="poster-prm-style"
                value={promptStyleHints}
                onChange={(e) => setPromptStyleHints(e.target.value)}
                className="h-11 min-h-[44px] rounded-xl"
              />
            </div>
            <div className="grid grid-cols-2 gap-3">
              <div>
                <Label htmlFor="poster-prm-cat">{t('posterAdminCategory')}</Label>
                <Select value={promptCategory} onValueChange={(v) => setPromptCategory(v)}>
                  <SelectTrigger id="poster-prm-cat" className="h-11 min-h-[44px] w-full rounded-xl">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent className="max-h-72">
                    {/* 0.6.158 — the LIVE agency-categories dictionary. */}
                    <SelectItem value="general">{t('catGeneral')}</SelectItem>
                    {agencyCategories.map((row) => (
                      <SelectItem key={row.id} value={row.slug}>
                        {categoryLabel(row.slug, t, agencyCategories, lang)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div>
                <Label htmlFor="poster-prm-sort">{t('posterAdminSortOrder')}</Label>
                <Input
                  id="poster-prm-sort"
                  type="number"
                  inputMode="numeric"
                  value={promptSortOrder}
                  onChange={(e) => setPromptSortOrder(e.target.value)}
                  className="h-11 min-h-[44px] rounded-xl"
                />
              </div>
            </div>
            <div className="flex min-h-[44px] items-center justify-between gap-3 rounded-xl border border-border/60 bg-muted/20 px-3 py-2.5">
              <Label htmlFor="poster-prm-active" className="text-xs font-medium leading-tight">{t('posterAdminActive')}</Label>
              <Switch id="poster-prm-active" checked={promptIsActive} onCheckedChange={setPromptIsActive} />
            </div>
          </div>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setPromptDialogOpen(false)} disabled={promptSaving}>{t('cancel')}</Button>
            <Button
              onClick={() => void savePrompt()}
              disabled={promptSaving || !promptLabelAr.trim() || promptText.trim().length < 3}
              className="gap-2 bg-emerald-600 hover:bg-emerald-700"
            >
              {promptSaving && <Loader2 className="h-4 w-4 animate-spin" />}
              {t('save')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* ─── Delete confirm ──────────────────────────────────────────── */}
      <AlertDialog open={Boolean(deleteTarget)} onOpenChange={(open) => { if (!open) setDeleteTarget(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t('delete')}</AlertDialogTitle>
            <AlertDialogDescription>
              <span className="font-semibold text-foreground">{deleteTarget?.title}</span>
              <br />
              {deleteTarget?.detail}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteBusy}>{t('cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={(e) => { e.preventDefault(); void confirmDelete(); }}
              disabled={deleteBusy}
              className="bg-red-600 text-white hover:bg-red-700 focus-visible:ring-red-600"
            >
              {deleteBusy ? <Loader2 className="h-4 w-4 animate-spin" /> : t('delete')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

export default AdminPostersManager;
