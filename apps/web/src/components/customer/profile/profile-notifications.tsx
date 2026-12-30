'use client';

import { useEffect, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import {
  AlertTriangle,
  Bell,
  BellRing,
  Check,
  CheckCircle2,
  Clock,
  ExternalLink,
  Loader2,
  MonitorSmartphone,
} from 'lucide-react';
import { motion } from 'framer-motion';
import { useLanguage } from '@/hooks/use-language';
import { canUseFullScreenIntent, openFullScreenIntentSettings } from '@/lib/notification-channel';
import type { TranslationKeys } from '@/i18n';
import type { NotifPrefs, ProfileNotificationsProps } from './profile-types';

const notifCardDefs = [
  {
    key: 'queue_called' as const,
    icon: BellRing,
    color: 'emerald' as const,
  },
  {
    key: 'turn_approaching' as const,
    icon: Clock,
    color: 'amber' as const,
  },
  {
    key: 'completed' as const,
    icon: CheckCircle2,
    color: 'teal' as const,
  },
  {
    key: 'lockscreenTakeover' as const,
    icon: MonitorSmartphone,
    color: 'slate' as const,
  },
];

const colorStyles = {
  emerald: {
    active: 'border-emerald-300 dark:border-emerald-700 bg-emerald-50/80 dark:bg-emerald-900/20',
    iconBg: 'bg-emerald-100 dark:bg-emerald-800/40',
    iconColor: 'text-emerald-600 dark:text-emerald-400',
    badge: 'bg-emerald-500',
  },
  amber: {
    active: 'border-amber-300 dark:border-amber-700 bg-amber-50/80 dark:bg-amber-900/20',
    iconBg: 'bg-amber-100 dark:bg-amber-800/40',
    iconColor: 'text-amber-600 dark:text-amber-400',
    badge: 'bg-amber-500',
  },
  teal: {
    active: 'border-teal-300 dark:border-teal-700 bg-teal-50/80 dark:bg-teal-900/20',
    iconBg: 'bg-teal-100 dark:bg-teal-800/40',
    iconColor: 'text-teal-600 dark:text-teal-400',
    badge: 'bg-teal-500',
  },
  slate: {
    active: 'border-slate-300 dark:border-slate-700 bg-slate-50/80 dark:bg-slate-900/20',
    iconBg: 'bg-slate-100 dark:bg-slate-800/40',
    iconColor: 'text-slate-600 dark:text-slate-400',
    badge: 'bg-slate-500',
  },
};

const notifLabels: Record<keyof NotifPrefs, { label: TranslationKeys; description: TranslationKeys }> = {
  queue_called: { label: 'queueCalledNotif', description: 'queueCalledNotifDesc' },
  turn_approaching: { label: 'turnApproachingNotif', description: 'turnApproachingNotifDesc' },
  completed: { label: 'completedNotif', description: 'completedNotifDesc' },
  lockscreenTakeover: { label: 'lockscreenTakeoverLabel', description: 'lockscreenTakeoverDesc' },
};

export function ProfileNotifications({ notifPrefs, notifSaving, notifLoading, onTogglePref, onSave, t }: ProfileNotificationsProps) {
  const { lang } = useLanguage();
  const [isNativeAndroid, setIsNativeAndroid] = useState(false);
  const [fsiMissing, setFsiMissing] = useState(false);

  // 0.8.10 — Android 14+ USE_FULL_SCREEN_INTENT permission prompt (direct APK
  // only; Play AAB removes the permission by policy and relies on CallStyle /
  // high-priority lock-screen notifications).
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const cap = (window as unknown as {
      Capacitor?: { isNativePlatform?: () => boolean; getPlatform?: () => string };
    }).Capacitor;
    const native = Boolean(cap?.isNativePlatform?.() && (!cap.getPlatform || cap.getPlatform() === 'android'));
    setIsNativeAndroid(native);
    if (!native || process.env.NEXT_PUBLIC_BLASTI_EDITION === 'play') return;

    const checkFsi = () => {
      void canUseFullScreenIntent().then((allowed) => setFsiMissing(!allowed));
    };
    checkFsi();
    const onVisible = () => {
      if (document.visibilityState === 'visible') checkFsi();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, []);

  return (
    <motion.div
      initial={{ opacity: 0, y: 15 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ delay: 0.1 }}
    >
      <Card className="border-0 shadow-sm mb-4">
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <Bell className="h-4 w-4 text-emerald-600" />
            {t('notifPrefs')}
          </CardTitle>
        </CardHeader>
        <CardContent className="pt-0">
          <p className="text-xs text-muted-foreground mb-4">{t('notifPrefsDesc')}</p>
          {isNativeAndroid && fsiMissing && (
            <div className="mb-4 rounded-xl border border-amber-300/70 bg-amber-50/90 dark:border-amber-700/60 dark:bg-amber-950/30 p-3.5 space-y-2.5">
              <div className="flex items-start gap-2.5">
                <AlertTriangle className="h-4 w-4 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div className="text-xs space-y-1">
                  <p className="font-semibold text-amber-900 dark:text-amber-200">
                    {lang === 'ar'
                      ? 'تفعيل إشعار ملء الشاشة على أندرويد 14+'
                      : lang === 'fr'
                        ? 'Activer les alertes plein écran (Android 14+)'
                        : 'Enable full-screen call alerts (Android 14+)'}
                  </p>
                  <p className="text-amber-800/90 dark:text-amber-300/90 leading-relaxed">
                    {lang === 'ar'
                      ? 'لظهور شاشة الدور الكاملة فوق شاشة القفل مثل المكالمات، اسمح بالتطبيق في إعدادات إشعارات ملء الشاشة.'
                      : lang === 'fr'
                        ? 'Pour afficher l’alerte plein écran sur l’écran verrouillé, autorisez les notifications plein écran dans les réglages.'
                        : 'To display the full-screen turn alert over the lock screen like an incoming call, allow full-screen notifications in Settings.'}
                  </p>
                </div>
              </div>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="w-full h-9 text-xs border-amber-400/70 text-amber-900 hover:bg-amber-100 dark:text-amber-100 dark:border-amber-600 dark:hover:bg-amber-900/40 gap-1.5"
                onClick={() => void openFullScreenIntentSettings()}
              >
                <ExternalLink className="h-3.5 w-3.5" />
                {lang === 'ar'
                  ? 'فتح إعدادات النظام'
                  : lang === 'fr'
                    ? 'Ouvrir les réglages'
                    : 'Open system settings'}
              </Button>
            </div>
          )}
          <div className="space-y-3">
            {notifCardDefs.map((item) => {
              const isEnabled = notifPrefs[item.key];
              const Icon = item.icon;
              const styles = colorStyles[item.color];
              const labels = notifLabels[item.key];
              return (
                <motion.button
                  key={item.key}
                  whileHover={{ scale: 1.01 }}
                  whileTap={{ scale: 0.99 }}
                  onClick={() => onTogglePref(item.key)}
                  aria-pressed={isEnabled}
                  className={`w-full flex items-center gap-3 p-3.5 rounded-xl border-2 transition-all duration-300 text-start toggle-item-hover ${
                    isEnabled
                      ? styles.active
                      : 'border-transparent bg-gray-50 dark:bg-gray-800/30 opacity-70'
                  }`}
                >
                  <div className={`h-10 w-10 rounded-xl ${styles.iconBg} flex items-center justify-center flex-shrink-0 transition-colors`}>
                    <Icon className={`h-5 w-5 ${styles.iconColor}`} />
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <p className={`text-sm font-semibold ${isEnabled ? 'text-foreground' : 'text-muted-foreground'}`}>
                        {t(labels.label)}
                      </p>
                      {isEnabled && (
                        <motion.span
                          initial={{ scale: 0 }}
                          animate={{ scale: 1 }}
                          className="text-[9px] font-bold bg-emerald-600 text-white px-1.5 py-0.5 rounded-full"
                        >
                          ON
                        </motion.span>
                      )}
                    </div>
                    <p className="text-[11px] text-muted-foreground mt-0.5">
                      {t(labels.description) || (item.key === 'queue_called' ? 'Get notified when your turn is called' : item.key === 'turn_approaching' ? 'Alert when your turn is approaching' : item.key === 'completed' ? 'Notify when service is completed' : 'Show the app on the lock screen when called (off = notification only)')}
                    </p>
                  </div>
                  {/* Toggle indicator */}
                  <motion.div
                    animate={{ backgroundColor: isEnabled ? '#10b981' : '#d1d5db' }}
                    transition={{ duration: 0.2 }}
                    className="relative h-6 w-11 rounded-full flex-shrink-0"
                  >
                    <motion.span
                      layout
                      transition={{ type: 'spring', stiffness: 500, damping: 30 }}
                      className={`absolute top-0.5 h-5 w-5 bg-white rounded-full shadow-md ${
                        // Task 79-b: logical inset (RTL-safe) — same pattern as Task 39.
                        isEnabled ? 'start-[22px]' : 'start-[2px]'
                      }`}
                    />
                  </motion.div>
                </motion.button>
              );
            })}
          </div>
          <Button
            size="sm"
            className="mt-4 w-full bg-emerald-600 hover:bg-emerald-700 text-white rounded-lg h-10"
            onClick={onSave}
            disabled={notifSaving || notifLoading}
          >
            {notifSaving ? <Loader2 className="h-4 w-4 animate-spin me-2" /> : <Check className="h-4 w-4 me-2" />}
            {t('save')}
          </Button>
          {isNativeAndroid && (
            <p className="mt-3 text-[11px] text-muted-foreground leading-relaxed">
              {lang === 'ar'
                ? 'ملاحظة: على هواتف Xiaomi / Samsung / Oppo / Realme، يُنصح بضبط البطارية للتطبيق على «غير مقيد» لضمان وصول إشعارات الدور فوراً عند إغلاق التطبيق.'
                : lang === 'fr'
                  ? 'Astuce : sur Xiaomi / Samsung / Oppo / Realme, réglez la batterie de l’application sur « Non restreinte » pour recevoir les alertes immédiatement.'
                  : 'Tip: on Xiaomi / Samsung / Oppo / Realme devices, set battery usage to "Unrestricted" so turn alerts arrive immediately when closed.'}
            </p>
          )}
        </CardContent>
      </Card>
    </motion.div>
  );
}
