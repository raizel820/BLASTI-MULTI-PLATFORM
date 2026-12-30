'use client';

/**
 * UPDATE MESSAGES TAB (0.6.137) — the admin writes the message users see for
 * EVERY kind of update, in EN/AR/FR, with {version} {commit} {run}
 * {platform} {date} placeholders. Replaces the CI's hardcoded
 * "Automated build from commit xxx (run #N)" release notes:
 *
 *   app   → installer release notes (applied at publish/upload/build time —
 *           every client's update dialog renders them unchanged)
 *   delta → shown when the update arrives as a differential patch
 *   push  → default message for a pushed-update campaign (used when the
 *           admin sends a push without typing a message)
 *
 * Data: GET/PUT /api/app-versions/update-messages (admin).
 * An EMPTY kind = not configured = the previous behaviour, so configuring is
 * purely additive.
 */

import { useCallback, useEffect, useState } from 'react';
import { toast } from 'sonner';
import { apiFetch } from '@/lib/api-fetch';
import { useLanguage } from '@/hooks/use-language';
import { t, type TranslationKeys } from '@/i18n';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Textarea } from '@/components/ui/textarea';
import { Loader2, RefreshCw, Save, MessageSquareText, RotateCcw } from 'lucide-react';

interface LocalizedTemplate {
  en?: string;
  ar?: string;
  fr?: string;
}

type Templates = {
  app?: LocalizedTemplate;
  delta?: LocalizedTemplate;
  push?: LocalizedTemplate;
};

type Kind = 'app' | 'delta' | 'push';

const KINDS: Array<{ key: Kind; titleKey: TranslationKeys; descKey: TranslationKeys }> = [
  { key: 'app', titleKey: 'updateMsgKindApp', descKey: 'updateMsgKindAppDesc' },
  { key: 'delta', titleKey: 'updateMsgKindDelta', descKey: 'updateMsgKindDeltaDesc' },
  { key: 'push', titleKey: 'updateMsgKindPush', descKey: 'updateMsgKindPushDesc' },
];

const PLACEHOLDERS = ['{version}', '{commit}', '{run}', '{platform}', '{date}'] as const;

const SAMPLE_VARS: Record<string, string> = {
  version: '0.6.137',
  commit: 'abc1234',
  run: '42',
  platform: 'android',
  date: new Date().toISOString().slice(0, 10),
};

function interpolatePreview(tpl: string | undefined): string {
  if (!tpl) return '';
  return tpl.replace(/\{(version|commit|run|platform|date)\}/g, (_m, name: string) => SAMPLE_VARS[name] ?? '');
}

export function UpdateMessagesTab() {
  const { lang } = useLanguage();
  const [templates, setTemplates] = useState<Templates>({});
  const [dirty, setDirty] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch('/api/app-versions/update-messages');
      const data = await res.json().catch(() => null);
      if (data?.success) {
        setTemplates((data.templates ?? {}) as Templates);
        setDirty(false);
      } else {
        toast.error(t('updateMsgLoadFailed', lang));
      }
    } catch {
      toast.error(t('updateMsgLoadFailed', lang));
    } finally {
      setLoading(false);
    }
  }, [lang]);

  useEffect(() => { void load(); }, [load]);

  const setKindLang = (kind: Kind, l: 'en' | 'ar' | 'fr', value: string) => {
    setDirty(true);
    setTemplates((prev) => {
      const kindTpl = { ...(prev[kind] ?? {}) } as LocalizedTemplate;
      if (value.trim()) kindTpl[l] = value;
      else delete kindTpl[l];
      const next = { ...prev };
      if (Object.keys(kindTpl).length === 0) delete next[kind];
      else next[kind] = kindTpl;
      return next;
    });
  };

  const save = async () => {
    setSaving(true);
    try {
      const res = await apiFetch('/api/app-versions/update-messages', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(templates),
      });
      const data = await res.json().catch(() => null);
      if (data?.success) {
        setTemplates((data.templates ?? {}) as Templates);
        setDirty(false);
        toast.success(t('updateMsgSaved', lang));
      } else {
        toast.error(data?.error || t('updateMsgSaveFailed', lang));
      }
    } catch {
      toast.error(t('updateMsgSaveFailed', lang));
    } finally {
      setSaving(false);
    }
  };

  const configuredCount = KINDS.filter(({ key }) => !!templates[key]).length;

  return (
    <div className="space-y-4" dir={lang === 'ar' ? 'rtl' : 'ltr'}>
      {/* Header */}
      <div className="rounded-xl border bg-card p-4 flex flex-wrap items-center gap-3">
        <span className="h-9 w-9 rounded-lg bg-sky-500/15 flex items-center justify-center">
          <MessageSquareText className="h-5 w-5 text-sky-600" />
        </span>
        <div className="min-w-0 flex-1">
          <p className="text-sm font-semibold">{t('updateMsgTitle', lang)}</p>
          <p className="text-xs text-muted-foreground">{t('updateMsgDesc', lang)}</p>
        </div>
        <Badge variant="outline" className="text-[10px] shrink-0">
          {t('updateMsgConfiguredCount', lang).replace('{count}', String(configuredCount))}
        </Badge>
        <Button variant="outline" size="sm" onClick={() => void load()} disabled={loading} className="gap-2 shrink-0">
          {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
          {t('refresh', lang)}
        </Button>
      </div>

      {/* Placeholder help */}
      <div className="rounded-xl border border-dashed bg-muted/30 p-3 space-y-1.5">
        <p className="text-xs font-medium">{t('updateMsgPlaceholdersTitle', lang)}</p>
        <div className="flex flex-wrap gap-1.5" dir="ltr">
          {PLACEHOLDERS.map((p) => (
            <button
              key={p}
              type="button"
              onClick={() => {
                void navigator.clipboard?.writeText(p).then(() => toast.success(`${p} ✓`)).catch(() => {});
              }}
              className="rounded bg-muted hover:bg-muted/70 px-1.5 py-0.5 text-[10px] font-mono cursor-pointer transition-colors"
            >
              {p}
            </button>
          ))}
        </div>
        <p className="text-[11px] text-muted-foreground">{t('updateMsgPlaceholdersHint', lang)}</p>
      </div>

      {loading ? (
        <div className="flex items-center justify-center py-8"><Loader2 className="h-5 w-5 animate-spin text-muted-foreground" /></div>
      ) : (
        <>
          {KINDS.map(({ key, titleKey, descKey }) => {
            const tpl = templates[key] ?? {};
            return (
              <div key={key} className="rounded-xl border bg-card p-4 space-y-3">
                <div className="flex items-start justify-between gap-2 flex-wrap">
                  <div className="min-w-0">
                    <p className="text-sm font-semibold">{t(titleKey, lang)}</p>
                    <p className="text-xs text-muted-foreground">{t(descKey, lang)}</p>
                  </div>
                  {templates[key]
                    ? <Badge className="bg-emerald-500/15 text-emerald-700 border border-emerald-500/40 hover:bg-emerald-500/15 text-[10px] shrink-0">{t('updateMsgConfigured', lang)}</Badge>
                    : <Badge variant="outline" className="text-[10px] shrink-0">{t('updateMsgNotConfigured', lang)}</Badge>}
                </div>

                <div className="grid grid-cols-1 gap-3">
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-muted-foreground" dir="ltr">English</p>
                    <Textarea
                      dir="ltr"
                      rows={2}
                      value={tpl.en ?? ''}
                      onChange={(e) => setKindLang(key, 'en', e.target.value)}
                      placeholder={t('updateMsgPlaceholderEn', lang)}
                      className="text-xs min-h-[44px]"
                    />
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-muted-foreground">العربية</p>
                    <Textarea
                      dir="rtl"
                      rows={2}
                      value={tpl.ar ?? ''}
                      onChange={(e) => setKindLang(key, 'ar', e.target.value)}
                      placeholder={t('updateMsgPlaceholderAr', lang)}
                      className="text-xs min-h-[44px]"
                    />
                  </div>
                  <div className="space-y-1">
                    <p className="text-xs font-medium text-muted-foreground" dir="ltr">Français</p>
                    <Textarea
                      dir="ltr"
                      rows={2}
                      value={tpl.fr ?? ''}
                      onChange={(e) => setKindLang(key, 'fr', e.target.value)}
                      placeholder={t('updateMsgPlaceholderFr', lang)}
                      className="text-xs min-h-[44px]"
                    />
                  </div>
                </div>

                {(() => {
                  const previewSrc = (lang === 'ar' ? tpl.ar : lang === 'fr' ? tpl.fr : tpl.en) || tpl.en || tpl.ar || tpl.fr;
                  const previewDir = previewSrc === tpl.ar ? 'rtl' : 'ltr';
                  if (!previewSrc) return null;
                  return (
                    <div className="rounded-lg bg-muted/50 p-2.5 space-y-0.5">
                      <p className="text-[10px] font-medium text-muted-foreground uppercase tracking-wide">{t('updateMsgPreview', lang)}</p>
                      <p className="text-xs whitespace-pre-line" dir={previewDir}>{interpolatePreview(previewSrc) || '—'}</p>
                    </div>
                  );
                })()}
              </div>
            );
          })}

          {/* Save + reset */}
          <div className="flex items-center gap-2 flex-wrap">
            <Button size="sm" onClick={() => void save()} disabled={saving} className="gap-2">
              {saving ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
              {t('updateMsgSave', lang)}
            </Button>
            {dirty && (
              <Badge variant="outline" className="text-[10px] border-amber-500/40 text-amber-700 dark:text-amber-300">
                {lang === 'ar' ? 'تغييرات غير محفوظة' : lang === 'fr' ? 'Modifications non enregistrées' : 'Unsaved changes'}
              </Badge>
            )}
            <Button
              size="sm"
              variant="outline"
              className="gap-2"
              disabled={saving || configuredCount === 0}
              onClick={() => { setTemplates({}); setDirty(true); toast.info(t('updateMsgResetHint', lang)); }}
            >
              <RotateCcw className="h-3.5 w-3.5" />
              {t('updateMsgReset', lang)}
            </Button>
            <p className="text-[11px] text-muted-foreground">{t('updateMsgSaveHint', lang)}</p>
          </div>
        </>
      )}
    </div>
  );
}
