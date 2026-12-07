'use client';

/**
 * Platform Settings → Fraud Guard (0.6.164).
 *
 * The five anti-abuse defenses, each independently toggleable:
 *   1. Persistent Phone Hash Registry (consumed_free_trials) — SHA-256 hash
 *      of every VERIFIED phone that claimed the free-plan benefit; survives
 *      account deletion; wiped by the admin app reset; exportable as CSV.
 *   2. Email Normalization — Gmail dots/+aliases collapse before uniqueness.
 *   3. Disposable Email Blocking — known temp-mail domains rejected (ALL
 *      account types).
 *   4. Mobile & Web Device Fingerprinting — Android ID (APK) + browser
 *      fingerprint hashes rate-limited alongside IP on agency creation.
 *   5. Fixed QR & Public Link Binding — deleted agencies' public codes are
 *      tombstoned and can never be re-issued (door posters + booking links
 *      stay bound to the original account).
 *
 * Backend: GET/PUT /api/admin/providers/fraud-guard + GET .../export.
 */

import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '@/lib/api-fetch';
import { useLanguage } from '@/hooks/use-language';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import { Switch } from '@/components/ui/switch';
import { Skeleton } from '@/components/ui/skeleton';
import { Label } from '@/components/ui/label';
import { Separator } from '@/components/ui/separator';
import {
  ShieldCheck, Fingerprint, MailX, Mail, Hash, QrCode, Download,
  Loader2, RefreshCw, Database,
} from 'lucide-react';
import { toast } from 'sonner';
import type { TranslationKeys } from '@/i18n';

type FraudKey = 'phone_registry' | 'email_normalization' | 'disposable_email' | 'device_fingerprint' | 'qr_binding';

interface FraudSettings {
  phone_registry: boolean;
  email_normalization: boolean;
  disposable_email: boolean;
  device_fingerprint: boolean;
  qr_binding: boolean;
}

const KEY_ICONS: Record<FraudKey, typeof ShieldCheck> = {
  phone_registry: Hash,
  email_normalization: Mail,
  disposable_email: MailX,
  device_fingerprint: Fingerprint,
  qr_binding: QrCode,
};

export function AdminFraudGuard() {
  const { t } = useLanguage();
  const [settings, setSettings] = useState<FraudSettings | null>(null);
  const [registryCount, setRegistryCount] = useState<number | null>(null);
  const [retiredCodesCount, setRetiredCodesCount] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [savingKey, setSavingKey] = useState<FraudKey | null>(null);
  const [exporting, setExporting] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch('/api/admin/providers/fraud-guard', { cacheTtl: 0 });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.success) {
        setSettings(json.settings as FraudSettings);
        setRegistryCount(typeof json.registryCount === 'number' ? json.registryCount : null);
        setRetiredCodesCount(typeof json.retiredCodesCount === 'number' ? json.retiredCodesCount : null);
      } else {
        toast.error(json?.error || t('fraudGuardLoadFailed'));
      }
    } catch {
      toast.error(t('fraudGuardLoadFailed'));
    } finally {
      setLoading(false);
    }
  }, [t]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = async (key: FraudKey, enabled: boolean) => {
    setSavingKey(key);
    // Optimistic flip — revert on failure.
    const prev = settings;
    setSettings((s) => (s ? { ...s, [key]: enabled } : s));
    try {
      const res = await apiFetch('/api/admin/providers/fraud-guard', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ key, enabled }),
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.success && json.settings) {
        setSettings(json.settings as FraudSettings);
        toast.success(t('fraudGuardSaved'));
      } else {
        setSettings(prev ?? null);
        toast.error(json?.error || t('fraudGuardSaveFailed'));
      }
    } catch {
      setSettings(prev ?? null);
      toast.error(t('fraudGuardSaveFailed'));
    } finally {
      setSavingKey(null);
    }
  };

  const exportRegistry = async () => {
    setExporting(true);
    try {
      const res = await apiFetch('/api/admin/providers/fraud-guard/export');
      if (!res.ok) {
        toast.error(t('fraudGuardExportFailed'));
        return;
      }
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `consumed_free_trials_${new Date().toISOString().slice(0, 10)}.csv`;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      toast.success(t('fraudGuardExportDone'));
    } catch {
      toast.error(t('fraudGuardExportFailed'));
    } finally {
      setExporting(false);
    }
  };

  const ITEMS: Array<{ key: FraudKey; titleKey: TranslationKeys; descKey: TranslationKeys }> = [
    { key: 'phone_registry', titleKey: 'fraudGuardPhoneRegistry', descKey: 'fraudGuardPhoneRegistryDesc' },
    { key: 'email_normalization', titleKey: 'fraudGuardEmailNormalization', descKey: 'fraudGuardEmailNormalizationDesc' },
    { key: 'disposable_email', titleKey: 'fraudGuardDisposableEmail', descKey: 'fraudGuardDisposableEmailDesc' },
    { key: 'device_fingerprint', titleKey: 'fraudGuardDeviceFingerprint', descKey: 'fraudGuardDeviceFingerprintDesc' },
    { key: 'qr_binding', titleKey: 'fraudGuardQrBinding', descKey: 'fraudGuardQrBindingDesc' },
  ];

  if (loading) {
    return (
      <div className="space-y-3" aria-busy="true">
        {Array.from({ length: 3 }).map((_, i) => (
          <Skeleton key={i} className="h-24 w-full rounded-2xl" />
        ))}
      </div>
    );
  }

  if (!settings) {
    return (
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80">
        <CardContent className="py-10 text-center text-sm text-muted-foreground">
          {t('fraudGuardLoadFailed')}
        </CardContent>
      </Card>
    );
  }

  return (
    <div className="space-y-4">
      {/* Registry stats + export (Data Manager surface) */}
      <Card className="border-0 shadow-sm bg-white dark:bg-gray-900/80 dark:border-gray-800/50">
        <CardContent className="py-4 flex flex-wrap items-center gap-3">
          <div className="h-9 w-9 rounded-lg bg-gradient-to-br from-slate-200 to-slate-300 dark:from-slate-800 dark:to-slate-700 flex items-center justify-center shadow-sm">
            <Database className="h-4 w-4 text-slate-600 dark:text-slate-300" />
          </div>
          <div className="flex-1 min-w-[12rem]">
            <p className="text-xs font-semibold text-foreground">{t('fraudGuardRegistryTitle')}</p>
            <p className="text-[11px] text-muted-foreground">
              {t('fraudGuardRegistryCount')}: <span className="font-bold text-foreground">{registryCount ?? '—'}</span>
              {' · '}
              {t('fraudGuardRetiredCount')}: <span className="font-bold text-foreground">{retiredCodesCount ?? '—'}</span>
            </p>
          </div>
          <Button variant="outline" size="sm" onClick={exportRegistry} disabled={exporting} className="min-h-[40px]">
            {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
            {t('fraudGuardExport')}
          </Button>
          <Button variant="ghost" size="sm" onClick={() => void load()} disabled={loading} className="min-h-[40px]">
            <RefreshCw className="h-4 w-4" />
            <span className="sr-only">{t('refresh')}</span>
          </Button>
        </CardContent>
      </Card>

      {/* The five toggles */}
      {ITEMS.map(({ key, titleKey, descKey }) => {
        const Icon = KEY_ICONS[key];
        const enabled = settings[key];
        return (
          <Card key={key} className="border-0 shadow-sm bg-white dark:bg-gray-900/80 dark:border-gray-800/50">
            <CardContent className="py-4 flex items-start gap-3">
              <div className={`h-9 w-9 rounded-lg flex items-center justify-center shadow-sm shrink-0 ${
                enabled
                  ? 'bg-gradient-to-br from-emerald-200 to-teal-300 dark:from-emerald-900/40 dark:to-teal-800/40'
                  : 'bg-gradient-to-br from-slate-200 to-slate-300 dark:from-slate-800 dark:to-slate-700'
              }`}>
                <Icon className={`h-4 w-4 ${enabled ? 'text-emerald-700 dark:text-emerald-400' : 'text-slate-500 dark:text-slate-400'}`} />
              </div>
              <div className="flex-1 min-w-0">
                <div className="flex items-center gap-2 flex-wrap">
                  <Label className="text-xs font-bold text-foreground">{t(titleKey)}</Label>
                  <Badge variant="secondary" className={enabled
                    ? 'bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300 text-[10px]'
                    : 'bg-slate-100 text-slate-600 dark:bg-slate-800 dark:text-slate-400 text-[10px]'}>
                    {enabled ? t('active') : t('inactive')}
                  </Badge>
                </div>
                <p className="text-[11px] leading-relaxed text-muted-foreground mt-1">{t(descKey)}</p>
              </div>
              <Switch
                checked={enabled}
                onCheckedChange={(v) => void toggle(key, v)}
                disabled={savingKey === key}
                aria-label={t(titleKey)}
              />
            </CardContent>
          </Card>
        );
      })}

      <Separator />
      <p className="text-[11px] leading-relaxed text-muted-foreground px-1">{t('fraudGuardFooterNote')}</p>
    </div>
  );
}
