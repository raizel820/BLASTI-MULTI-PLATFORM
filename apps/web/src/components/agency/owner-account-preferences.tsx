'use client';

/**
 * 0.6.129 — ACCOUNT preferences for agency-side accounts (owner + staff).
 *
 * The first-session welcome dialog configures the personal settings every
 * account needs — language, notification channel, turn-alert reminder and
 * SMS toggle — but until now the agency settings page only offered
 * agency-OPERATIONAL settings (hours, services, staff, branches...), so an
 * agency owner had NO settings-page surface to change those personal
 * choices later. This card is that surface: it reads and enforces the same
 * account fields the dialog writes (User.language, User.notificationPref,
 * User.reminderMinutes, User.smsNotificationsEnabled) and they stay in
 * effect until changed here.
 *
 * The notification-channel block reuses the self-contained NotificationPrefs
 * component (same one the customer settings page uses) — one editor, one
 * behavior, both roles.
 */

import { useEffect, useState } from 'react';
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { apiFetch } from '@/lib/api-fetch';
import { applyAccountLanguage } from '@/lib/account-language';
import { Card } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
import { Button } from '@/components/ui/button';
import { Loader2, Check, UserCog, Clock, BellRing } from 'lucide-react';
import { motion } from 'framer-motion';
import { toast } from 'sonner';
import { NotificationPrefs } from '@/components/customer/notification-prefs';

export function OwnerAccountPreferences() {
  const user = useAppStore((s) => s.user);
  const { t } = useLanguage();
  const [reminderMinutes, setReminderMinutes] = useState(10);
  const [smsEnabled, setSmsEnabled] = useState(true);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!user?.id) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await apiFetch(`/api/user/profile?userId=${user.id}`);
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (cancelled) return;
        if (typeof data.reminderMinutes === 'number') setReminderMinutes(data.reminderMinutes);
        if (typeof data.smsNotificationsEnabled === 'boolean') setSmsEnabled(data.smsNotificationsEnabled);
      } catch {
        /* defaults stay */
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [user?.id]);

  const handleSaveAlerts = async () => {
    if (!user?.id) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/user/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: user.id,
          reminderMinutes,
          smsNotificationsEnabled: smsEnabled,
        }),
      });
      if (res.ok) {
        toast.success(t('preferencesSaved'));
      } else {
        const data = await res.json().catch(() => null);
        toast.error(data?.error || t('error'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setSaving(false);
    }
  };

  return (
    <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }}>
      <Card className="border-0 shadow-sm overflow-hidden bg-white dark:bg-gray-900/80 dark:border-gray-800/50 dark:backdrop-blur-sm dark:shadow-gray-900/50">
        {/* Header */}
        <div className="p-4 border-b border-border/60">
          <div className="flex items-center gap-3">
            <div className="h-9 w-9 rounded-xl bg-gradient-to-br from-emerald-100 to-teal-100 dark:from-emerald-900/40 dark:to-teal-800/40 flex items-center justify-center flex-shrink-0">
              <UserCog className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
            </div>
            <div className="min-w-0">
              <p className="text-sm font-semibold text-foreground">{t('ownerAccountPrefsTitle')}</p>
              <p className="text-xs text-muted-foreground">{t('ownerAccountPrefsDesc')}</p>
            </div>
          </div>
        </div>

        {/* Language — enforced instantly (store + pre-login store + server). */}
        <div className="p-4 space-y-2">
          <Label className="text-xs text-muted-foreground">{t('language')}</Label>
          <Select
            value={user?.language || 'ar'}
            onValueChange={(value) => {
              void applyAccountLanguage(value);
              toast.success(t('preferencesSaved'));
            }}
          >
            <SelectTrigger className="h-11">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="ar">{t('languageArabic')}</SelectItem>
              <SelectItem value="fr">{t('languageFrench')}</SelectItem>
              <SelectItem value="en">{t('languageEnglish')}</SelectItem>
            </SelectContent>
          </Select>
        </div>

        {/* Notification channel — shared self-contained editor. */}
        <div className="p-4 border-t border-border/60">
          <NotificationPrefs />
        </div>

        {/* Turn alerts — reminder minutes + SMS toggle (same fields the
            welcome dialog configures for this account). */}
        <div className="p-4 border-t border-border/60 space-y-3">
          <div className="space-y-1.5">
            <Label className="text-xs text-muted-foreground flex items-center gap-1.5">
              <Clock className="h-3.5 w-3.5" />
              {t('reminderTime')}
            </Label>
            <Select
              value={String(reminderMinutes)}
              onValueChange={(val) => setReminderMinutes(Number(val))}
              disabled={loading}
            >
              <SelectTrigger className="h-11">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="5">5 {t('minutes')}</SelectItem>
                <SelectItem value="10">10 {t('minutes')}</SelectItem>
                <SelectItem value="15">15 {t('minutes')}</SelectItem>
                <SelectItem value="20">20 {t('minutes')}</SelectItem>
                <SelectItem value="30">30 {t('minutes')}</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-[11px] text-muted-foreground mt-1">{t('reminderMinutesDesc')}</p>
          </div>

          <div className="flex items-center justify-between p-3.5 rounded-xl bg-gray-50 dark:bg-gray-800/30">
            <div className="flex items-center gap-3 flex-1 min-w-0">
              <div className="h-10 w-10 rounded-xl bg-emerald-100 dark:bg-emerald-900/30 flex items-center justify-center flex-shrink-0">
                <BellRing className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
              </div>
              <div className="min-w-0">
                <p className="text-sm font-semibold text-foreground">{t('smsNotifToggle')}</p>
                <p className="text-[11px] text-muted-foreground mt-0.5">{t('smsNotifToggleDesc')}</p>
              </div>
            </div>
            <Switch
              checked={smsEnabled}
              onCheckedChange={setSmsEnabled}
              disabled={loading}
              aria-label={t('smsNotifToggle')}
            />
          </div>

          <Button
            className="w-full h-10 bg-emerald-600 hover:bg-emerald-700 text-white rounded-xl"
            onClick={handleSaveAlerts}
            disabled={saving || loading}
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin me-2" /> : <Check className="h-4 w-4 me-2" />}
            {t('save')}
          </Button>
        </div>
      </Card>
    </motion.div>
  );
}
