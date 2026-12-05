'use client';

/**
 * 0.6.157 — AI Poster Service — agency "Poster Studio" dialog.
 *
 * Rendered from the agency dashboard quick-actions (desktop) and the
 * SimpleMobileDashboard (mobile). Talks to the /api/posters/* surface:
 *   GET    /api/posters/templates  → category templates + usage snapshot
 *   GET    /api/posters/prompts    → preset AI prompt chips
 *   GET    /api/posters/mine       → latest 60 posters (+ usage)
 *   POST   /api/posters/generate   → TEMPLATE | AI_PROMPT poster job
 *   GET    /api/posters/assets     → uploaded background images
 *   POST   /api/posters/assets     → multipart image upload (paid plans)
 *   DELETE /api/posters/assets/:id
 *   DELETE /api/posters/:id
 *
 * Polls /api/posters/mine every 3s while any poster is PENDING/GENERATING
 * (apiFetch cacheTtl: 0 — realtime surfaces must never serve cached bytes).
 * All image URLs are relative API paths rendered through getProxiedUrl().
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { toast } from 'sonner';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  ImagePlus,
  Images,
  LayoutTemplate,
  Loader2,
  Lock,
  QrCode,
  Sparkles,
  Trash2,
  Wand2,
  X,
} from 'lucide-react';
import { useLanguage } from '@/hooks/use-language';
import type { Language } from '@/i18n';
import { apiFetch } from '@/lib/api-fetch';
import { getProxiedUrl } from '@/lib/utils';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Badge } from '@/components/ui/badge';
import { Progress } from '@/components/ui/progress';
import { Skeleton } from '@/components/ui/skeleton';
import { Textarea } from '@/components/ui/textarea';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/tooltip';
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

// ─── Types (mirror of the API serializer shapes) ────────────────────────────

type PosterSize = 'PAPER_PORTRAIT' | 'PAPER_LANDSCAPE' | 'SQUARE';
type PosterKind = 'TEMPLATE' | 'AI_PROMPT';
type PosterStatus = 'PENDING' | 'GENERATING' | 'READY' | 'FAILED';

interface PosterUsage {
  planName: string | null;
  aiLimit: number | null; // -1 or null = unlimited
  aiUsed: number;
  templateUnlimited: boolean;
  canUploadImages: boolean;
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

interface PosterPreset {
  id: string;
  category: string;
  prompt: string;
  label: string | null; // JSON string {ar,fr,en} or null
  styleHints: string | null;
}

interface PosterAsset {
  id: string;
  kind: string;
  name: string | null;
  url: string;
  storagePath: string;
  createdAt: string;
}

interface PosterElements {
  name: boolean;
  logo: boolean;
  address: boolean;
  phone: boolean;
  email: boolean;
  website: boolean;
  qrDownload: boolean;
  qrPlay: boolean;
  qrJoin: boolean;
  backgroundAssetId: string | null;
}

interface Poster {
  id: string;
  kind: PosterKind;
  templateId: string | null;
  templateName: string | null;
  prompt: string | null;
  status: PosterStatus;
  statusText: string | null;
  size: PosterSize;
  elements: PosterElements | null;
  imageUrl: string | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

const MAX_UPLOAD_BYTES = 5 * 1024 * 1024; // server rejects > 5 MB

/** Default poster element/QR selection (queue QR is the evergreen one). */
const DEFAULT_ELEMENTS: PosterElements = {
  name: true,
  logo: true,
  address: false,
  phone: true,
  email: false,
  website: false,
  qrDownload: true,
  qrPlay: false,
  qrJoin: true,
  backgroundAssetId: null,
};

// ─── Small helpers ──────────────────────────────────────────────────────────

function templateDisplayName(tpl: PosterTemplate, lang: Language): string {
  if (lang === 'ar') return tpl.nameAr || tpl.name;
  if (lang === 'fr') return tpl.nameFr || tpl.name;
  return tpl.name;
}

/** Preset chip label: trilingual JSON label → current language, else truncated prompt. */
function presetChipLabel(preset: PosterPreset, lang: Language): string {
  if (preset.label) {
    try {
      const parsed = JSON.parse(preset.label) as { ar?: string; fr?: string; en?: string };
      const value = parsed[lang];
      if (typeof value === 'string' && value.trim()) return value.trim();
    } catch {
      /* malformed label JSON — fall back to the prompt text */
    }
  }
  const text = preset.prompt.trim();
  return text.length > 28 ? `${text.slice(0, 28)}…` : text;
}

function statusBadgeClass(status: PosterStatus): string {
  switch (status) {
    case 'READY':
      return 'bg-emerald-100 text-emerald-700 border-emerald-300 dark:bg-emerald-900/40 dark:text-emerald-300 dark:border-emerald-700';
    case 'FAILED':
      return 'bg-rose-100 text-rose-700 border-rose-300 dark:bg-rose-900/40 dark:text-rose-300 dark:border-rose-700';
    case 'GENERATING':
      return 'bg-amber-100 text-amber-700 border-amber-300 dark:bg-amber-900/40 dark:text-amber-300 dark:border-amber-700';
    default:
      return 'bg-slate-100 text-slate-600 border-slate-300 dark:bg-slate-800/60 dark:text-slate-300 dark:border-slate-600';
  }
}

function statusKey(status: PosterStatus): 'posterStatusPending' | 'posterStatusGenerating' | 'posterStatusReady' | 'posterStatusFailed' {
  switch (status) {
    case 'READY':
      return 'posterStatusReady';
    case 'FAILED':
      return 'posterStatusFailed';
    case 'GENERATING':
      return 'posterStatusGenerating';
    default:
      return 'posterStatusPending';
  }
}

function sizeAspectClass(size: PosterSize): string {
  switch (size) {
    case 'PAPER_LANDSCAPE':
      return 'aspect-[4/3]';
    case 'SQUARE':
      return 'aspect-square';
    default:
      return 'aspect-[3/4]';
  }
}

// ─── Main component ─────────────────────────────────────────────────────────

export function PosterStudioDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (v: boolean) => void }) {
  const { t, lang } = useLanguage();

  // Remote data
  const [templates, setTemplates] = useState<PosterTemplate[]>([]);
  const [prompts, setPrompts] = useState<PosterPreset[]>([]);
  const [assets, setAssets] = useState<PosterAsset[]>([]);
  const [posters, setPosters] = useState<Poster[]>([]);
  const [usage, setUsage] = useState<PosterUsage | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadedOnce, setLoadedOnce] = useState(false);

  // Composer state
  const [activeTab, setActiveTab] = useState('templates');
  const [selectedTemplateId, setSelectedTemplateId] = useState<string | null>(null);
  const [promptText, setPromptText] = useState('');
  const [presetId, setPresetId] = useState<string | null>(null);
  const [size, setSize] = useState<PosterSize>('PAPER_PORTRAIT');
  const [elements, setElements] = useState<PosterElements>(DEFAULT_ELEMENTS);
  const [generating, setGenerating] = useState(false);
  const [uploading, setUploading] = useState(false);

  // Gallery state
  const [deleteTarget, setDeleteTarget] = useState<Poster | null>(null);
  const [deleting, setDeleting] = useState(false);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const aiUnlimited = !usage || usage.aiLimit === -1 || usage.aiLimit === null;
  const quotaExhausted =
    !!usage && usage.aiLimit !== -1 && usage.aiLimit !== null && usage.aiUsed >= usage.aiLimit;

  // ── Data loading ──────────────────────────────────────────────────────────

  const refreshPosters = useCallback(async () => {
    try {
      const res = await apiFetch('/api/posters/mine', { cacheTtl: 0 });
      if (res.ok) {
        const data = await res.json();
        if (data?.success) {
          setPosters(Array.isArray(data.posters) ? data.posters : []);
          if (data.usage) setUsage(data.usage as PosterUsage);
        }
      }
    } catch {
      /* poll — silent */
    }
  }, []);

  // First-open parallel load: templates + prompts + assets + mine.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setLoading(true);
    void (async () => {
      const [tplRes, prRes, asRes, mineRes] = await Promise.all([
        apiFetch('/api/posters/templates', { cacheTtl: 0 }),
        apiFetch('/api/posters/prompts', { cacheTtl: 0 }),
        apiFetch('/api/posters/assets', { cacheTtl: 0 }),
        apiFetch('/api/posters/mine', { cacheTtl: 0 }),
      ]);
      if (cancelled) return;
      try {
        if (tplRes.ok) {
          const data = await tplRes.json();
          if (data?.success) {
            setTemplates(Array.isArray(data.templates) ? data.templates : []);
            if (data.usage) setUsage(data.usage as PosterUsage);
          }
        }
        if (prRes.ok) {
          const data = await prRes.json();
          if (data?.success) setPrompts(Array.isArray(data.prompts) ? data.prompts : []);
        }
        if (asRes.ok) {
          const data = await asRes.json();
          if (data?.success) setAssets(Array.isArray(data.assets) ? data.assets : []);
        }
        if (mineRes.ok) {
          const data = await mineRes.json();
          if (data?.success) {
            setPosters(Array.isArray(data.posters) ? data.posters : []);
            if (data.usage) setUsage(data.usage as PosterUsage);
          }
        }
      } catch {
        toast.error(t('error'));
      } finally {
        if (!cancelled) {
          setLoading(false);
          setLoadedOnce(true);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [open]);

  // 3s poll while any poster is PENDING/GENERATING and the dialog is open.
  const hasPending = posters.some((p) => p.status === 'PENDING' || p.status === 'GENERATING');
  useEffect(() => {
    if (!open || !hasPending) return;
    const id = setInterval(() => {
      void refreshPosters();
    }, 3000);
    return () => clearInterval(id);
  }, [open, hasPending, refreshPosters]);

  // ── Uploads ───────────────────────────────────────────────────────────────

  const refreshAssets = useCallback(async () => {
    try {
      const res = await apiFetch('/api/posters/assets', { cacheTtl: 0 });
      if (res.ok) {
        const data = await res.json();
        if (data?.success) setAssets(Array.isArray(data.assets) ? data.assets : []);
      }
    } catch {
      /* silent */
    }
  }, []);

  const handleUploadFile = useCallback(
    async (file: File) => {
      if (file.size > MAX_UPLOAD_BYTES) {
        toast.error(t('posterUploadLimit'));
        return;
      }
      setUploading(true);
      try {
        const form = new FormData();
        form.append('file', file);
        form.append('kind', 'image');
        const res = await apiFetch('/api/posters/assets', { method: 'POST', body: form });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.success) {
          toast.success(t('posterUploadTitle'));
          await refreshAssets();
        } else {
          toast.error(data?.error || t('error'));
        }
      } catch {
        toast.error(t('error'));
      } finally {
        setUploading(false);
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
    },
    [refreshAssets, t],
  );

  const handleDeleteAsset = useCallback(
    async (assetId: string) => {
      try {
        const res = await apiFetch(`/api/posters/assets/${assetId}`, { method: 'DELETE' });
        const data = await res.json().catch(() => null);
        if (res.ok && data?.success) {
          if (elements.backgroundAssetId === assetId) {
            setElements((prev) => ({ ...prev, backgroundAssetId: null }));
          }
          await refreshAssets();
        } else {
          toast.error(data?.error || t('error'));
        }
      } catch {
        toast.error(t('error'));
      }
    },
    [elements.backgroundAssetId, refreshAssets, t],
  );

  // ── Generation ────────────────────────────────────────────────────────────

  const generate = useCallback(
    async (kind: PosterKind) => {
      if (generating) return;
      if (kind === 'AI_PROMPT' && !promptText.trim()) {
        toast.error(t('posterNeedPrompt'));
        return;
      }
      setGenerating(true);
      try {
        const body: Record<string, unknown> = {
          kind,
          size,
          elements: { ...elements, backgroundAssetId: elements.backgroundAssetId ?? null },
        };
        if (kind === 'TEMPLATE') {
          body.templateId = selectedTemplateId;
        } else {
          body.prompt = promptText.trim();
          if (presetId) body.presetId = presetId;
        }
        const res = await apiFetch('/api/posters/generate', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        const data = await res.json().catch(() => null);
        if (!res.ok) {
          // 402 PLAN_LIMIT / SUBSCRIPTION_DORMANT and 400 validation errors all
          // carry { success:false, error } — surface the server message.
          toast.error(data?.error || t('error'));
          if (res.status === 402) void refreshPosters(); // re-sync usage counters
          return;
        }
        if (data?.success && data?.poster) {
          const poster = data.poster as Poster;
          setPosters((prev) => [poster, ...prev].slice(0, 60));
          if (kind === 'AI_PROMPT') {
            setUsage((u) => (u ? { ...u, aiUsed: u.aiUsed + 1 } : u));
          }
          // Jump to the gallery so the owner sees the job composing live.
          setActiveTab('posters');
        }
      } catch {
        toast.error(t('error'));
      } finally {
        setGenerating(false);
      }
    },
    [elements, generating, presetId, promptText, refreshPosters, selectedTemplateId, size, t],
  );

  // ── Poster delete ─────────────────────────────────────────────────────────

  const confirmDeletePoster = useCallback(async () => {
    if (!deleteTarget) return;
    setDeleting(true);
    try {
      const res = await apiFetch(`/api/posters/${deleteTarget.id}`, { method: 'DELETE' });
      const data = await res.json().catch(() => null);
      if (res.ok && data?.success) {
        setPosters((prev) => prev.filter((p) => p.id !== deleteTarget.id));
        setDeleteTarget(null);
      } else {
        toast.error(data?.error || t('error'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setDeleting(false);
    }
  }, [deleteTarget, t]);

  // ── Render helpers ────────────────────────────────────────────────────────

  const toggleElement = (key: keyof Pick<PosterElements, 'name' | 'logo' | 'address' | 'phone' | 'email' | 'website'>, checked: boolean) =>
    setElements((prev) => ({ ...prev, [key]: checked }));

  const toggleQr = (key: keyof Pick<PosterElements, 'qrDownload' | 'qrPlay' | 'qrJoin'>, checked: boolean) =>
    setElements((prev) => ({ ...prev, [key]: checked }));

  const renderUsageBanner = () => (
    <div
      className={`rounded-2xl border p-3 transition-colors ${
        quotaExhausted
          ? 'border-rose-300 bg-rose-50 dark:border-rose-800 dark:bg-rose-900/20'
          : 'border-emerald-200 bg-emerald-50/70 dark:border-emerald-800 dark:bg-emerald-900/20'
      }`}
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Badge
            variant="outline"
            className={`gap-1.5 font-semibold ${
              quotaExhausted
                ? 'border-rose-300 text-rose-700 dark:border-rose-700 dark:text-rose-300'
                : 'border-emerald-300 text-emerald-700 dark:border-emerald-700 dark:text-emerald-300'
            }`}
          >
            {quotaExhausted ? <AlertTriangle className="h-3.5 w-3.5" /> : <Sparkles className="h-3.5 w-3.5" />}
            {aiUnlimited
              ? t('posterUsageAiUnlimited')
              : t('posterUsageAi', { used: String(usage?.aiUsed ?? 0), limit: String(usage?.aiLimit ?? 0) })}
          </Badge>
          {usage?.planName ? (
            <span className="text-xs font-medium text-muted-foreground">{usage.planName}</span>
          ) : null}
        </div>
        <span className="rounded-full bg-white/70 px-2.5 py-1 text-[11px] font-medium text-emerald-700 dark:bg-emerald-900/40 dark:text-emerald-300">
          {t('posterTemplatesUnlimitedNote')}
        </span>
      </div>
      {!aiUnlimited && usage ? (
        <Progress
          value={usage.aiLimit && usage.aiLimit > 0 ? Math.min(100, Math.round((usage.aiUsed / usage.aiLimit) * 100)) : 100}
          className={`mt-2.5 h-2 ${quotaExhausted ? '[&>[data-slot=progress-indicator]]:bg-rose-500' : '[&>[data-slot=progress-indicator]]:bg-emerald-500'}`}
        />
      ) : null}
    </div>
  );

  const renderElementRow = (key: 'name' | 'logo' | 'address' | 'phone' | 'email' | 'website', labelKey: 'posterElementName' | 'posterElementLogo' | 'posterElementAddress' | 'posterElementPhone' | 'posterElementEmail' | 'posterElementWebsite') => (
    <label
      key={key}
      className="flex min-h-11 cursor-pointer select-none items-center gap-2.5 rounded-xl border border-border/60 bg-background/60 px-3 py-2 transition-colors hover:border-emerald-400/70 dark:hover:border-emerald-600"
    >
      <Checkbox
        checked={elements[key]}
        onCheckedChange={(v) => toggleElement(key, v === true)}
        className="data-[state=checked]:border-emerald-600 data-[state=checked]:bg-emerald-600 data-[state=checked]:text-white"
      />
      <span className="text-sm font-medium">{t(labelKey)}</span>
    </label>
  );

  const renderQrRow = (key: 'qrDownload' | 'qrPlay' | 'qrJoin', labelKey: 'posterQrDownload' | 'posterQrPlay' | 'posterQrJoin') => (
    <label
      key={key}
      className="flex min-h-11 cursor-pointer select-none items-center gap-2.5 rounded-xl border border-border/60 bg-background/60 px-3 py-2 transition-colors hover:border-teal-400/70 dark:hover:border-teal-600"
    >
      <Checkbox
        checked={elements[key]}
        onCheckedChange={(v) => toggleQr(key, v === true)}
        className="data-[state=checked]:border-teal-600 data-[state=checked]:bg-teal-600 data-[state=checked]:text-white"
      />
      <span className="text-sm font-medium">{t(labelKey)}</span>
    </label>
  );

  /** Shared composer options — reused verbatim by the Templates and AI tabs. */
  const renderOptionsPanel = () => (
    <div className="mt-4 space-y-4 rounded-2xl border border-border/70 bg-muted/30 p-4">
      {/* Agency info elements */}
      <div className="space-y-2">
        <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
          <LayoutTemplate className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
          {t('posterElementsTitle')}
        </p>
        <div className="grid grid-cols-2 gap-2">
          {renderElementRow('name', 'posterElementName')}
          {renderElementRow('logo', 'posterElementLogo')}
          {renderElementRow('address', 'posterElementAddress')}
          {renderElementRow('phone', 'posterElementPhone')}
          {renderElementRow('email', 'posterElementEmail')}
          {renderElementRow('website', 'posterElementWebsite')}
        </div>
      </div>

      {/* QR codes */}
      <div className="space-y-2">
        <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
          <QrCode className="h-3.5 w-3.5 text-teal-600 dark:text-teal-400" />
          {t('posterQrTitle')}
        </p>
        <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
          {renderQrRow('qrDownload', 'posterQrDownload')}
          {renderQrRow('qrPlay', 'posterQrPlay')}
          {renderQrRow('qrJoin', 'posterQrJoin')}
        </div>
        <p className="text-[11px] leading-snug text-muted-foreground">{t('posterQrHint')}</p>
      </div>

      {/* Size */}
      <div className="space-y-2">
        <p className="text-xs font-bold uppercase tracking-wide text-muted-foreground">{t('posterSizeTitle')}</p>
        <Select value={size} onValueChange={(v) => setSize(v as PosterSize)}>
          <SelectTrigger className="min-h-11 w-full rounded-xl text-sm">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="PAPER_PORTRAIT">{t('posterSizePortrait')}</SelectItem>
            <SelectItem value="PAPER_LANDSCAPE">{t('posterSizeLandscape')}</SelectItem>
            <SelectItem value="SQUARE">{t('posterSizeSquare')}</SelectItem>
          </SelectContent>
        </Select>
      </div>

      {/* Custom background image (paid plans) */}
      <div className="space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <p className="flex items-center gap-1.5 text-xs font-bold uppercase tracking-wide text-muted-foreground">
            <ImagePlus className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
            {t('posterUploadTitle')}
          </p>
          {elements.backgroundAssetId && usage?.canUploadImages ? (
            <button
              type="button"
              onClick={() => setElements((prev) => ({ ...prev, backgroundAssetId: null }))}
              className="inline-flex min-h-8 items-center gap-1 rounded-full border border-emerald-300 bg-emerald-50 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-700 transition-colors hover:bg-emerald-100 dark:border-emerald-700 dark:bg-emerald-900/30 dark:text-emerald-300 dark:hover:bg-emerald-900/50"
            >
              <X className="h-3 w-3" />
              {t('posterUploadClear')}
            </button>
          ) : null}
        </div>

        {usage?.canUploadImages ? (
          <>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={uploading}
                onClick={() => fileInputRef.current?.click()}
                className="min-h-9 gap-2 rounded-xl border-emerald-300 text-emerald-700 hover:bg-emerald-50 dark:border-emerald-700 dark:text-emerald-300 dark:hover:bg-emerald-900/30"
              >
                {uploading ? <Loader2 className="h-4 w-4 animate-spin" /> : <ImagePlus className="h-4 w-4" />}
                {t('posterUploadBtn')}
              </Button>
              <span className="text-[11px] text-muted-foreground">
                {t('posterUploadLimit')} · {t('posterUploadHint')}
              </span>
            </div>
            <input
              ref={fileInputRef}
              type="file"
              accept="image/*"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) void handleUploadFile(file);
              }}
            />
            {assets.length === 0 ? (
              <p className="text-xs text-muted-foreground">{t('posterUploadEmpty')}</p>
            ) : (
              <div className="grid grid-cols-4 gap-2 sm:grid-cols-6">
                {assets.map((asset) => {
                  const selected = elements.backgroundAssetId === asset.id;
                  return (
                    <div key={asset.id} className="relative">
                      <Tooltip>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            onClick={() => setElements((prev) => ({ ...prev, backgroundAssetId: asset.id }))}
                            className={`block aspect-square w-full overflow-hidden rounded-xl border-2 transition-all ${
                              selected
                                ? 'border-emerald-500 ring-2 ring-emerald-500'
                                : 'border-border/60 hover:border-emerald-400/70 dark:hover:border-emerald-600'
                            }`}
                            aria-pressed={selected}
                          >
                            <img
                              src={getProxiedUrl(asset.url)}
                              alt={asset.name || 'poster background'}
                              className="h-full w-full object-cover"
                              loading="lazy"
                            />
                          </button>
                        </TooltipTrigger>
                        <TooltipContent>{t('posterUploadUse')}</TooltipContent>
                      </Tooltip>
                      <button
                        type="button"
                        aria-label={t('posterUploadDelete')}
                        onClick={() => void handleDeleteAsset(asset.id)}
                        className="absolute -top-1.5 -end-1.5 flex h-5 w-5 items-center justify-center rounded-full bg-rose-600 text-white shadow transition-colors hover:bg-rose-700"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  );
                })}
              </div>
            )}
          </>
        ) : (
          <div className="flex items-start gap-2.5 rounded-xl border border-dashed border-amber-300 bg-amber-50/60 p-3 dark:border-amber-700 dark:bg-amber-900/10">
            <Lock className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <div className="min-w-0">
              <p className="text-sm font-medium text-amber-800 dark:text-amber-300">{t('posterUploadLocked')}</p>
              <p className="mt-0.5 text-xs text-muted-foreground">{t('posterUploadHint')}</p>
            </div>
          </div>
        )}
      </div>
    </div>
  );

  const renderCreateButton = (kind: PosterKind) => {
    const disabled = generating || (kind === 'TEMPLATE' ? !selectedTemplateId : quotaExhausted);
    return (
      <Button
        type="button"
        disabled={disabled}
        onClick={() => void generate(kind)}
        className={`mt-4 min-h-11 w-full gap-2 rounded-2xl text-sm font-semibold text-white shadow-lg transition-all duration-200 disabled:opacity-50 ${
          kind === 'AI_PROMPT' && quotaExhausted
            ? 'bg-rose-600 shadow-rose-500/20 hover:bg-rose-700'
            : 'bg-gradient-to-br from-emerald-500 to-teal-600 shadow-emerald-500/20 hover:from-emerald-600 hover:to-teal-700'
        }`}
      >
        {generating ? <Loader2 className="h-4 w-4 animate-spin" /> : kind === 'TEMPLATE' ? <LayoutTemplate className="h-4 w-4" /> : <Wand2 className="h-4 w-4" />}
        {generating
          ? t('posterGenerating')
          : kind === 'TEMPLATE'
            ? t('posterGenerateFromTemplate')
            : t('posterGenerateFromPrompt')}
      </Button>
    );
  };

  const renderTemplatesTab = () => {
    if (loading && !loadedOnce) {
      return (
        <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
          {[0, 1, 2, 3, 4, 5].map((i) => (
            <Skeleton key={i} className="aspect-[3/4] rounded-xl" />
          ))}
        </div>
      );
    }
    if (templates.length === 0) {
      return (
        <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border/70 p-8 text-center">
          <LayoutTemplate className="h-8 w-8 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">{t('posterNoTemplates')}</p>
        </div>
      );
    }
    return (
      <>
        <p className="text-xs text-muted-foreground">{t('posterSelectTemplate')}</p>
        <div className="mt-2 grid grid-cols-2 gap-3 sm:grid-cols-3">
          {templates.map((tpl) => {
            const selected = selectedTemplateId === tpl.id;
            return (
              <motion.button
                key={tpl.id}
                type="button"
                initial={{ opacity: 0, y: 8 }}
                animate={{ opacity: 1, y: 0 }}
                whileHover={{ scale: 1.02 }}
                whileTap={{ scale: 0.98 }}
                onClick={() => setSelectedTemplateId(tpl.id)}
                className={`group relative overflow-hidden rounded-2xl border-2 bg-background text-start transition-all duration-200 ${
                  selected ? 'border-emerald-500 ring-2 ring-emerald-500' : 'border-border/60 hover:border-emerald-400/70 dark:hover:border-emerald-600'
                }`}
                aria-pressed={selected}
              >
                <div className="aspect-[3/4] w-full overflow-hidden bg-muted">
                  {tpl.imageUrl ? (
                    <img
                      src={getProxiedUrl(tpl.imageUrl)}
                      alt={templateDisplayName(tpl, lang)}
                      className="h-full w-full object-cover"
                      loading="lazy"
                    />
                  ) : (
                    <div className="flex h-full w-full items-center justify-center">
                      <LayoutTemplate className="h-8 w-8 text-muted-foreground" />
                    </div>
                  )}
                </div>
                <div className="flex items-center justify-between gap-1.5 p-2">
                  <span className="min-w-0 truncate text-xs font-semibold">{templateDisplayName(tpl, lang)}</span>
                  <Badge variant="secondary" className="shrink-0 px-1.5 py-0 text-[10px] uppercase">
                    {tpl.category}
                  </Badge>
                </div>
                {selected ? (
                  <span className="absolute top-2 end-2 flex h-6 w-6 items-center justify-center rounded-full bg-emerald-500 text-white shadow">
                    <CheckCircle2 className="h-4 w-4" />
                  </span>
                ) : null}
              </motion.button>
            );
          })}
        </div>
        {renderOptionsPanel()}
        {renderCreateButton('TEMPLATE')}
      </>
    );
  };

  const renderAiTab = () => (
    <>
      <Textarea
        value={promptText}
        onChange={(e) => setPromptText(e.target.value)}
        placeholder={t('posterPromptPlaceholder')}
        rows={4}
        className="min-h-24 resize-none rounded-2xl text-sm"
      />
      <p className="mt-1.5 text-[11px] leading-snug text-muted-foreground">{t('posterPromptHint')}</p>
      {prompts.length > 0 ? (
        <div className="mt-3 space-y-2">
          <p className="text-xs font-bold uppercase tracking-wide text-muted-foreground">{t('posterPresetChips')}</p>
          <div className="flex flex-wrap gap-2">
            {prompts.map((preset) => (
              <button
                key={preset.id}
                type="button"
                onClick={() => {
                  setPresetId(preset.id);
                  setPromptText(preset.prompt);
                }}
                className={`min-h-9 max-w-full rounded-full border px-3 py-1.5 text-xs font-medium transition-all ${
                  presetId === preset.id
                    ? 'border-emerald-500 bg-emerald-50 text-emerald-700 ring-2 ring-emerald-500 dark:bg-emerald-900/30 dark:text-emerald-300'
                    : 'border-border/70 bg-background text-foreground/80 hover:border-emerald-400/70 hover:text-foreground dark:hover:border-emerald-600'
                }`}
              >
                {presetChipLabel(preset, lang)}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      {renderOptionsPanel()}
      {renderCreateButton('AI_PROMPT')}
    </>
  );

  const renderPosterCard = (poster: Poster) => {
    const inFlight = poster.status === 'PENDING' || poster.status === 'GENERATING';
    return (
      <motion.div
        key={poster.id}
        initial={{ opacity: 0, y: 8 }}
        animate={{ opacity: 1, y: 0 }}
        className="overflow-hidden rounded-2xl border border-border/70 bg-background"
      >
        <div className={`relative w-full overflow-hidden bg-muted ${sizeAspectClass(poster.size)}`}>
          {poster.status === 'READY' && poster.imageUrl ? (
            <img
              src={getProxiedUrl(poster.imageUrl)}
              alt={poster.templateName || poster.prompt || 'poster'}
              className="h-full w-full object-cover"
              loading="lazy"
            />
          ) : inFlight ? (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2">
              <Skeleton className="h-2/3 w-2/3 rounded-xl" />
              <span className="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
                {t(statusKey(poster.status))}
              </span>
            </div>
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-2 p-3 text-center">
              <AlertTriangle className="h-6 w-6 text-rose-500" />
              <p className="text-xs text-muted-foreground">{poster.error || t('posterStatusFailed')}</p>
            </div>
          )}
          <Badge className={`absolute top-2 start-2 border font-semibold ${statusBadgeClass(poster.status)}`}>
            {t(statusKey(poster.status))}
          </Badge>
        </div>
        <div className="flex items-center justify-between gap-2 p-3">
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-semibold">
              {poster.templateName || poster.prompt || t(statusKey(poster.status))}
            </p>
            <p className="text-[10px] text-muted-foreground">
              {new Date(poster.createdAt).toLocaleDateString()}
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {poster.status === 'READY' && poster.imageUrl ? (
              <Button asChild size="sm" variant="outline" className="min-h-9 gap-1.5 rounded-xl border-emerald-300 text-emerald-700 hover:bg-emerald-50 dark:border-emerald-700 dark:text-emerald-300 dark:hover:bg-emerald-900/30">
                <a href={getProxiedUrl(poster.imageUrl)} download target="_blank" rel="noreferrer">
                  <Download className="h-4 w-4" />
                  {t('posterDownload')}
                </a>
              </Button>
            ) : null}
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={inFlight}
                  onClick={() => setDeleteTarget(poster)}
                  className="min-h-9 rounded-xl text-rose-600 hover:bg-rose-50 hover:text-rose-700 dark:text-rose-400 dark:hover:bg-rose-900/30"
                  aria-label={t('posterDeleteConfirm')}
                >
                  <Trash2 className="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t('posterDeleteConfirm')}</TooltipContent>
            </Tooltip>
          </div>
        </div>
      </motion.div>
    );
  };

  const renderPostersTab = () => {
    if (loading && !loadedOnce) {
      return (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {[0, 1, 2].map((i) => (
            <Skeleton key={i} className="aspect-[3/4] rounded-2xl" />
          ))}
        </div>
      );
    }
    if (posters.length === 0) {
      return (
        <div className="flex flex-col items-center gap-2 rounded-2xl border border-dashed border-border/70 p-8 text-center">
          <Images className="h-8 w-8 text-muted-foreground" />
          <p className="text-sm text-muted-foreground">{t('posterNoPosters')}</p>
        </div>
      );
    }
    return (
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {posters.map((poster) => renderPosterCard(poster))}
      </div>
    );
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-4xl w-[95vw] rounded-2xl p-4 sm:p-6">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2 text-start">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br from-emerald-500 to-teal-600 text-white shadow-md shadow-emerald-500/20">
              <Sparkles className="h-4 w-4" />
            </span>
            {t('posterStudioTitle')}
          </DialogTitle>
          <DialogDescription className="text-start text-sm">{t('posterStudioDesc')}</DialogDescription>
        </DialogHeader>

        {renderUsageBanner()}

        <div className="max-h-[75vh] overflow-y-auto custom-scrollbar pe-1">
          <Tabs value={activeTab} onValueChange={setActiveTab} className="gap-4">
            <TabsList className="grid h-auto w-full grid-cols-3 rounded-2xl p-1">
              <TabsTrigger value="templates" className="min-h-9 gap-1.5 rounded-xl text-xs sm:text-sm">
                <LayoutTemplate className="h-3.5 w-3.5" />
                <span className="truncate">{t('posterTabTemplates')}</span>
              </TabsTrigger>
              <TabsTrigger value="ai" className="min-h-9 gap-1.5 rounded-xl text-xs sm:text-sm">
                <Wand2 className="h-3.5 w-3.5" />
                <span className="truncate">{t('posterTabAiPrompt')}</span>
              </TabsTrigger>
              <TabsTrigger value="posters" className="min-h-9 gap-1.5 rounded-xl text-xs sm:text-sm">
                <Images className="h-3.5 w-3.5" />
                <span className="truncate">{t('posterTabMyPosters')}</span>
              </TabsTrigger>
            </TabsList>
            <TabsContent value="templates" className="mt-0">
              {renderTemplatesTab()}
            </TabsContent>
            <TabsContent value="ai" className="mt-0">
              {renderAiTab()}
            </TabsContent>
            <TabsContent value="posters" className="mt-0">
              {renderPostersTab()}
            </TabsContent>
          </Tabs>
        </div>

        {/* Poster delete confirmation */}
        <AlertDialog open={!!deleteTarget} onOpenChange={(v) => (!v ? setDeleteTarget(null) : undefined)}>
          <AlertDialogContent className="rounded-2xl">
            <AlertDialogHeader>
              <AlertDialogTitle>{t('posterDeleteConfirm')}</AlertDialogTitle>
              <AlertDialogDescription>{deleteTarget?.templateName || deleteTarget?.prompt || ''}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={deleting}>{t('cancel')}</AlertDialogCancel>
              <AlertDialogAction
                disabled={deleting}
                onClick={(e) => {
                  e.preventDefault();
                  void confirmDeletePoster();
                }}
                className="bg-rose-600 text-white hover:bg-rose-700"
              >
                {deleting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                {t('delete')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  );
}
