'use client';

/**
 * 0.6.129 — first-session welcome dialog, rebuilt around the account-type
 * split the user asked for:
 *
 *  1. APPEARS ONLY ONCE PER DEVICE — the page.tsx trigger asks the server
 *     (lib/onboarding-device.ts → DeviceRegistration.onboardingCompletedAt),
 *     so this runs on the first session after the account is created or the
 *     first time the account is opened on a new device, and never again on
 *     the same device.
 *
 *  2. DIVERGES PER ACCOUNT TYPE — each role gets the steps ITS account needs:
 *       CUSTOMER      welcome → language → notification CHANNEL → turn ALERTS
 *                     (reminder minutes + SMS + per-event switches) → tips
 *       AGENCY_OWNER  welcome → language → channel → alerts → agency-setup
 *                     guide → owner tips
 *       AGENCY_STAFF  same as the customer flow (staff accounts receive the
 *                     same notification kinds)
 *       SUPER_ADMIN   short welcome → language (no queue-facing settings)
 *
 *  3. SETTINGS ARE ENFORCED — every choice is persisted to the account via
 *     PATCH /api/user/profile (language, notificationPref, reminderMinutes,
 *     smsNotificationsEnabled, notificationPreferences) by the host
 *     (page.tsx) and applied to the running session; they stay effective
 *     until the user changes them from the settings pages (customer settings
 *     page + the agency account-preferences card).
 */

import { useEffect, useMemo, useState } from 'react';
import { useAppStore, type UserRole } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Globe,
  Bell,
  Smartphone,
  MessageSquare,
  Phone,
  Sparkles,
  Check,
  ArrowRight,
  ArrowLeft,
  LayoutDashboard,
  Users,
  BarChart3,
  ShieldCheck,
  ListOrdered,
  Building2,
  Clock,
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { apiFetch } from '@/lib/api-fetch';
import type { TranslationKeys } from '@/i18n';

type NotificationPrefValue = 'APP_ONLY' | 'SMS' | 'WHATSAPP' | 'BOTH';

export interface OnboardingPreferences {
  language?: string;
  reminderMinutes?: number;
  smsNotificationsEnabled?: boolean;
  notificationPref?: NotificationPrefValue;
  notificationPreferences?: Record<string, boolean>;
}

interface OnboardingProps {
  open: boolean;
  user: {
    id: string;
    username: string;
    fullName: string;
    role: UserRole;
    language?: string;
  };
  onComplete: (preferences: OnboardingPreferences) => void;
  onSkip: () => void;
}

type StepId = 'welcome' | 'language' | 'channel' | 'alerts' | 'agencySetup' | 'ownerTips' | 'customerTips';

const NOTIF_CHANNEL_OPTIONS: Array<{
  value: NotificationPrefValue;
  labelKey: TranslationKeys;
  descKey: TranslationKeys;
  icon: typeof Bell;
}> = [
  { value: 'APP_ONLY', labelKey: 'notifChannelAppOnly', descKey: 'notifChannelAppOnlyDesc', icon: Smartphone },
  { value: 'SMS', labelKey: 'notifChannelSms', descKey: 'notifChannelSmsDesc', icon: MessageSquare },
  { value: 'WHATSAPP', labelKey: 'notifChannelWhatsapp', descKey: 'notifChannelWhatsappDesc', icon: Phone },
  { value: 'BOTH', labelKey: 'notifChannelBoth', descKey: 'notifChannelBothDesc', icon: Bell },
];

const QUEUE_EVENT_TOGGLES: Array<{ key: 'queue_called' | 'turn_approaching' | 'completed'; labelKey: TranslationKeys }> = [
  { key: 'queue_called', labelKey: 'queueCalledNotif' },
  { key: 'turn_approaching', labelKey: 'turnApproachingNotif' },
  { key: 'completed', labelKey: 'completedNotif' },
];

export function OnboardingWizard({ open, user, onComplete, onSkip }: OnboardingProps) {
  const { t } = useLanguage();
  const [step, setStep] = useState(0);
  const [selectedLang, setSelectedLang] = useState(user.language || 'ar');
  const [reminderMinutes, setReminderMinutes] = useState(10);
  const [smsEnabled, setSmsEnabled] = useState(true);
  const [notifPref, setNotifPref] = useState<NotificationPrefValue>('APP_ONLY');
  const [eventPrefs, setEventPrefs] = useState<Record<string, boolean>>({
    queue_called: true,
    turn_approaching: true,
    completed: true,
  });

  // 0.6.129 — prefill the account's CURRENT settings so the dialog shows
  // where the account actually stands (e.g. re-firing on a new device must
  // not silently reset choices the user made on another device).
  useEffect(() => {
    if (!open || !user.id) return;
    let cancelled = false;
    (async () => {
      try {
        const res = await apiFetch(`/api/user/profile?userId=${user.id}`);
        if (!res.ok || cancelled) return;
        const data = await res.json();
        if (cancelled) return;
        if (typeof data.reminderMinutes === 'number') setReminderMinutes(data.reminderMinutes);
        if (typeof data.smsNotificationsEnabled === 'boolean') setSmsEnabled(data.smsNotificationsEnabled);
        if (['APP_ONLY', 'SMS', 'WHATSAPP', 'BOTH'].includes(data.notificationPref)) {
          setNotifPref(data.notificationPref as NotificationPrefValue);
        }
        if (data.notificationPreferences) {
          const parsed =
            typeof data.notificationPreferences === 'string'
              ? JSON.parse(data.notificationPreferences)
              : data.notificationPreferences;
          if (parsed && typeof parsed === 'object') {
            setEventPrefs((prev) => ({ ...prev, ...parsed }));
          }
        }
      } catch {
        /* defaults stay */
      }
    })();
    return () => { cancelled = true; };
  }, [open, user.id]);

  // Task 31-A: welcome + setup copy customized per account type. SUPER_ADMIN
  // keeps the generic welcome/setup keys (no role-specific entries exist).
  const welcomeTitleKey =
    user.role === 'CUSTOMER' ? 'welcomeTitleCustomer'
      : user.role === 'AGENCY_OWNER' ? 'welcomeTitleOwner'
        : user.role === 'AGENCY_STAFF' ? 'welcomeTitleStaff'
          : 'welcomeTo';
  const setupDescKey =
    user.role === 'CUSTOMER' ? 'setupDescCustomer'
      : user.role === 'AGENCY_OWNER' ? 'setupDescOwner'
        : user.role === 'AGENCY_STAFF' ? 'setupDescStaff'
          : 'setupAccountDesc';

  // 0.6.129 — the step PLAN is the per-account divergence: each role gets the
  // steps its account needs (see the header comment for the full map).
  const steps: StepId[] = useMemo(() => {
    switch (user.role) {
      case 'SUPER_ADMIN':
        return ['welcome', 'language'];
      case 'AGENCY_OWNER':
        return ['welcome', 'language', 'channel', 'alerts', 'agencySetup', 'ownerTips'];
      case 'AGENCY_STAFF':
        return ['welcome', 'language', 'channel', 'alerts', 'customerTips'];
      default:
        return ['welcome', 'language', 'channel', 'alerts', 'customerTips'];
    }
  }, [user.role]);

  const totalSteps = steps.length;
  const currentStep = steps[Math.min(step, totalSteps - 1)];

  const handleFinish = () => {
    onComplete({
      language: selectedLang,
      reminderMinutes,
      smsNotificationsEnabled: smsEnabled,
      notificationPref: notifPref,
      notificationPreferences: eventPrefs,
    });
  };

  const handleNext = () => {
    if (step < totalSteps - 1) {
      setStep(step + 1);
    } else {
      handleFinish();
    }
  };

  const handleBack = () => {
    if (step > 0) setStep(step - 1);
  };

  const slideVariants = {
    enter: (dir: number) => ({ x: dir > 0 ? 100 : -100, opacity: 0 }),
    center: { x: 0, opacity: 1 },
    exit: (dir: number) => ({ x: dir < 0 ? 100 : -100, opacity: 0 }),
  };

  const [direction, setDirection] = useState(0);

  const goNext = () => { setDirection(1); handleNext(); };
  const goBack = () => { setDirection(-1); handleBack(); };

  return (
    <Dialog open={open} onOpenChange={(v) => { if (!v) onSkip(); }}>
      {/* 0.6.51 mobile audit — overflow-hidden had no inner scroll region: a
          tall step clipped mid-element with no way down. Scroll the content
          (x-hidden keeps the step slide animation contained) within a dvh cap. */}
      <DialogContent className="sm:max-w-[480px] p-0 gap-0 max-h-[90dvh] overflow-x-hidden overflow-y-auto border-0 bg-white dark:bg-gray-950 custom-scrollbar">
        <DialogHeader className="sr-only">
          <DialogTitle>{t(welcomeTitleKey)}</DialogTitle>
          <DialogDescription>{t(setupDescKey)}</DialogDescription>
        </DialogHeader>
        {/* Step indicator */}
        <div className="px-6 pt-6 pb-4">
          <div className="flex items-center gap-2 mb-4">
            <div className="flex-1 h-1.5 rounded-full bg-gray-100 dark:bg-gray-800 overflow-hidden">
              <motion.div
                className="h-full rounded-full bg-gradient-to-r from-emerald-500 to-teal-400"
                animate={{ width: `${((step + 1) / totalSteps) * 100}%` }}
                transition={{ duration: 0.3 }}
              />
            </div>
            <span className="text-xs text-muted-foreground whitespace-nowrap font-medium">
              {step + 1}/{totalSteps}
            </span>
          </div>

          <AnimatePresence mode="wait" custom={direction}>
            <motion.div
              key={currentStep}
              custom={direction}
              variants={slideVariants}
              initial="enter"
              animate="center"
              exit="exit"
              transition={{ duration: 0.25, ease: 'easeInOut' }}
            >
              {/* ── Welcome ── */}
              {currentStep === 'welcome' && (
                <div className="space-y-4">
                  <div className="flex items-center gap-3 mb-2">
                    <div className="h-16 w-16 rounded-2xl overflow-hidden shadow-lg shadow-emerald-500/20">
                      <img src="/logo.png" alt="BLASTI" width={48} height={48} className="h-full w-full object-contain" />
                    </div>
                    <div>
                      <h2 className="text-lg font-bold text-foreground">{t(welcomeTitleKey)}</h2>
                      <p className="text-xs text-muted-foreground">BLASTI</p>
                    </div>
                  </div>
                  <div className="bg-gradient-to-br from-emerald-50 to-teal-50 dark:from-emerald-900/20 dark:to-teal-900/20 rounded-xl p-4">
                    <p className="text-sm text-emerald-800 dark:text-emerald-300 font-medium">
                      {t('helloUser', { name: user.fullName || user.username })}!
                    </p>
                    <p className="text-sm text-muted-foreground mt-1">
                      {t(setupDescKey)}
                    </p>
                    <p className="text-xs text-muted-foreground mt-2">
                      @{user.username} · {user.role === 'SUPER_ADMIN' ? t('superAdmin') : user.role === 'AGENCY_OWNER' ? t('agencyOwner') : user.role === 'AGENCY_STAFF' ? t('agencyStaff') : t('customer')}
                    </p>
                  </div>
                  {user.role === 'SUPER_ADMIN' && (
                    <div className="bg-amber-50 dark:bg-amber-900/20 rounded-xl p-3 flex items-start gap-2">
                      <ShieldCheck className="h-5 w-5 text-amber-600 dark:text-amber-400 mt-0.5 flex-shrink-0" />
                      <p className="text-xs text-amber-700 dark:text-amber-400">
                        {t('adminOnboardingNote')}
                      </p>
                    </div>
                  )}
                </div>
              )}

              {/* ── Language ── */}
              {currentStep === 'language' && (
                <div className="space-y-4">
                  <div className="flex items-center gap-3 mb-2">
                    <div className="h-10 w-10 rounded-xl bg-gradient-to-br from-teal-100 to-teal-200 dark:from-teal-900/40 dark:to-teal-800/40 flex items-center justify-center">
                      <Globe className="h-5 w-5 text-teal-600 dark:text-teal-400" />
                    </div>
                    <div>
                      <h2 className="text-lg font-bold text-foreground">{t('chooseLanguage')}</h2>
                    </div>
                  </div>
                  <div className="space-y-2">
                    {[
                      { value: 'ar', label: 'العربية', desc: t('languageArabic') },
                      { value: 'fr', label: 'Français', desc: t('languageFrench') },
                      { value: 'en', label: t('languageEnglish'), desc: t('languageEnglish') },
                    ].map((lang) => (
                      <button
                        key={lang.value}
                        onClick={() => setSelectedLang(lang.value)}
                        className={`w-full flex items-center gap-3 p-3 rounded-xl border-2 transition-all duration-200 text-start ${
                          selectedLang === lang.value
                            ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-900/20 shadow-sm'
                            : 'border-transparent hover:bg-gray-50 dark:hover:bg-gray-900/50'
                        }`}
                      >
                        <div className={`h-10 w-10 rounded-xl flex items-center justify-center flex-shrink-0 ${
                          selectedLang === lang.value
                            ? 'bg-emerald-100 dark:bg-emerald-900/40'
                            : 'bg-gray-100 dark:bg-gray-800'
                        }`}>
                          <span className="text-base font-bold">{lang.label.slice(0, 2)}</span>
                        </div>
                        <div className="flex-1">
                          <p className="text-sm font-medium text-foreground">{lang.label}</p>
                          <p className="text-xs text-muted-foreground">{lang.desc}</p>
                        </div>
                        {selectedLang === lang.value && (
                          <Check className="h-4 w-4 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
                        )}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* ── Notification channel (role-customized setting) ── */}
              {currentStep === 'channel' && (
                <div className="space-y-4">
                  <div className="flex items-center gap-3 mb-2">
                    <div className="h-10 w-10 rounded-xl bg-gradient-to-br from-emerald-100 to-emerald-200 dark:from-emerald-900/40 dark:to-emerald-800/40 flex items-center justify-center">
                      <Bell className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
                    </div>
                    <div>
                      <h2 className="text-lg font-bold text-foreground">{t('onboardingChannelTitle')}</h2>
                      <p className="text-xs text-muted-foreground">{t('onboardingChannelDesc')}</p>
                    </div>
                  </div>
                  <div className="space-y-2">
                    {NOTIF_CHANNEL_OPTIONS.map((option) => {
                      const Icon = option.icon;
                      const isSelected = notifPref === option.value;
                      return (
                        <button
                          key={option.value}
                          onClick={() => setNotifPref(option.value)}
                          className={`w-full flex items-center gap-3 p-3 rounded-xl border-2 transition-all duration-200 text-start ${
                            isSelected
                              ? 'border-emerald-500 bg-emerald-50 dark:bg-emerald-900/20 shadow-sm'
                              : 'border-transparent bg-gray-50/60 dark:bg-gray-900/40 hover:bg-gray-100 dark:hover:bg-gray-900/70'
                          }`}
                        >
                          <div className={`h-10 w-10 rounded-xl flex items-center justify-center flex-shrink-0 ${
                            isSelected
                              ? 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-600 dark:text-emerald-400'
                              : 'bg-gray-100 dark:bg-gray-800 text-muted-foreground'
                          }`}>
                            <Icon className="h-5 w-5" />
                          </div>
                          <div className="flex-1 min-w-0">
                            <p className="text-sm font-medium text-foreground">{t(option.labelKey)}</p>
                            <p className="text-xs text-muted-foreground">{t(option.descKey)}</p>
                          </div>
                          {isSelected && (
                            <Check className="h-4 w-4 text-emerald-600 dark:text-emerald-400 flex-shrink-0" />
                          )}
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* ── Turn alerts (role-customized settings) ── */}
              {currentStep === 'alerts' && (
                <div className="space-y-4">
                  <div className="flex items-center gap-3 mb-2">
                    <div className="h-10 w-10 rounded-xl bg-gradient-to-br from-amber-100 to-amber-200 dark:from-amber-900/40 dark:to-amber-800/40 flex items-center justify-center">
                      <Clock className="h-5 w-5 text-amber-600 dark:text-amber-400" />
                    </div>
                    <div>
                      <h2 className="text-lg font-bold text-foreground">{t('onboardingAlertsTitle')}</h2>
                      <p className="text-xs text-muted-foreground">{t('onboardingAlertsDesc')}</p>
                    </div>
                  </div>

                  {/* Reminder Time */}
                  <div className="space-y-2">
                    <Label className="text-sm font-medium text-foreground">{t('reminderTime')}</Label>
                    <div className="grid grid-cols-3 gap-2">
                      {[5, 10, 15, 20, 30].map((min) => (
                        <button
                          key={min}
                          onClick={() => setReminderMinutes(min)}
                          className={`py-2 px-3 rounded-lg text-sm font-medium transition-all duration-200 ${
                            reminderMinutes === min
                              ? 'bg-emerald-600 text-white shadow-sm'
                              : 'bg-gray-100 dark:bg-gray-800 text-foreground hover:bg-gray-200 dark:hover:bg-gray-700'
                          }`}
                        >
                          {min} {t('minutes')}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* SMS Toggle */}
                  <div className="flex items-center justify-between p-3 rounded-xl bg-gray-50 dark:bg-gray-900/50">
                    <div className="flex items-center gap-3">
                      <div className="h-9 w-9 rounded-lg bg-emerald-100 dark:bg-emerald-900/30 flex items-center justify-center flex-shrink-0">
                        <MessageSquare className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                      </div>
                      <div>
                        <p className="text-sm font-medium text-foreground">{t('smsNotifications')}</p>
                        <p className="text-[10px] text-muted-foreground">{t('smsNotifToggleDesc')}</p>
                      </div>
                    </div>
                    <button
                      onClick={() => setSmsEnabled(!smsEnabled)}
                      className={`relative h-6 w-11 rounded-full transition-colors duration-200 flex-shrink-0 ${
                        smsEnabled ? 'bg-emerald-600' : 'bg-gray-300 dark:bg-gray-600'
                      }`}
                      role="switch"
                      aria-checked={smsEnabled}
                    >
                      <span
                        className={`absolute top-[3px] h-[18px] w-[18px] rounded-full bg-white shadow-sm transition-all duration-200 pointer-events-none ${
                          // Task 39: logical inset instead of translateX —
                          // translateX slid the knob 20px PAST the track edge
                          // in RTL (the app's default Arabic direction).
                          smsEnabled ? 'start-[23px]' : 'start-[3px]'
                        }`}
                      />
                    </button>
                  </div>

                  {/* Per-event switches — CUSTOMER accounts decide which queue
                      events notify them (mirrors the settings page block). */}
                  {user.role === 'CUSTOMER' && (
                    <div className="space-y-2">
                      <Label className="text-sm font-medium text-foreground">{t('queueEventsTitle')}</Label>
                      {QUEUE_EVENT_TOGGLES.map((event) => {
                        const enabled = eventPrefs[event.key] !== false;
                        return (
                          <div
                            key={event.key}
                            className={`flex items-center justify-between p-3 rounded-xl border transition-colors ${
                              enabled
                                ? 'border-emerald-200 dark:border-emerald-800 bg-emerald-50/60 dark:bg-emerald-900/20'
                                : 'border-transparent bg-gray-50 dark:bg-gray-900/50'
                            }`}
                          >
                            <div className="min-w-0 pe-2">
                              <p className={`text-sm font-medium ${enabled ? 'text-foreground' : 'text-muted-foreground'}`}>
                                {t(event.labelKey)}
                              </p>
                            </div>
                            <Switch
                              checked={enabled}
                              onCheckedChange={(checked) =>
                                setEventPrefs((prev) => ({ ...prev, [event.key]: checked }))
                              }
                              aria-label={t(event.labelKey)}
                            />
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              {/* ── Agency setup guide (AGENCY_OWNER) ── */}
              {currentStep === 'agencySetup' && (
                <div className="space-y-4">
                  <div className="flex items-center gap-3 mb-2">
                    <div className="h-10 w-10 rounded-xl bg-gradient-to-br from-emerald-100 to-teal-100 dark:from-emerald-900/40 dark:to-teal-800/40 flex items-center justify-center">
                      <Building2 className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
                    </div>
                    <div>
                      <h2 className="text-lg font-bold text-foreground">{t('createYourAgency')}</h2>
                    </div>
                  </div>
                  <div className="bg-gradient-to-br from-emerald-50 to-teal-50 dark:from-emerald-900/20 dark:to-teal-900/20 rounded-xl p-4">
                    <p className="text-sm text-emerald-800 dark:text-emerald-300 font-medium">
                      {t('onboardingCreateAgencyDesc')}
                    </p>
                  </div>
                  <div className="space-y-3">
                    {[
                      { icon: Building2, text: t('onboardingAgencyStep1'), color: 'from-emerald-100 to-emerald-200 dark:from-emerald-900/40 dark:to-emerald-800/40', iconColor: 'text-emerald-600 dark:text-emerald-400' },
                      { icon: ListOrdered, text: t('onboardingAgencyStep2'), color: 'from-teal-100 to-teal-200 dark:from-teal-900/40 dark:to-teal-800/40', iconColor: 'text-teal-600 dark:text-teal-400' },
                      { icon: Users, text: t('onboardingAgencyStep3'), color: 'from-cyan-100 to-cyan-200 dark:from-cyan-900/40 dark:to-cyan-800/40', iconColor: 'text-cyan-600 dark:text-cyan-400' },
                    ].map((tip, i) => (
                      <motion.div
                        key={i}
                        initial={{ opacity: 0, x: -20 }}
                        animate={{ opacity: 1, x: 0 }}
                        transition={{ delay: i * 0.1 }}
                        className="flex items-start gap-3 p-3 rounded-xl bg-gray-50 dark:bg-gray-900/50"
                      >
                        <div className={`h-9 w-9 rounded-lg bg-gradient-to-br ${tip.color} flex items-center justify-center flex-shrink-0 shadow-sm`}>
                          <tip.icon className={`h-4 w-4 ${tip.iconColor}`} />
                        </div>
                        <p className="text-sm text-foreground leading-relaxed">{tip.text}</p>
                      </motion.div>
                    ))}
                  </div>
                </div>
              )}

              {/* ── Owner tips ── */}
              {currentStep === 'ownerTips' && (
                <div className="space-y-4">
                  <div className="flex items-center gap-3 mb-2">
                    <div className="h-10 w-10 rounded-xl bg-gradient-to-br from-teal-100 to-teal-200 dark:from-teal-900/40 dark:to-teal-800/40 flex items-center justify-center">
                      <Sparkles className="h-5 w-5 text-teal-600 dark:text-teal-400" />
                    </div>
                    <div>
                      <h2 className="text-lg font-bold text-foreground">{t('quickTips')}</h2>
                    </div>
                  </div>
                  <div className="space-y-3">
                    {[
                      { icon: LayoutDashboard, text: t('agencyTip1'), color: 'from-emerald-100 to-emerald-200 dark:from-emerald-900/40 dark:to-emerald-800/40', iconColor: 'text-emerald-600 dark:text-emerald-400' },
                      { icon: ListOrdered, text: t('agencyTip2'), color: 'from-teal-100 to-teal-200 dark:from-teal-900/40 dark:to-teal-800/40', iconColor: 'text-teal-600 dark:text-teal-400' },
                      { icon: BarChart3, text: t('agencyTip3'), color: 'from-amber-100 to-amber-200 dark:from-amber-900/40 dark:to-amber-800/40', iconColor: 'text-amber-600 dark:text-amber-400' },
                      { icon: Users, text: t('agencyTip4'), color: 'from-rose-100 to-rose-200 dark:from-rose-900/40 dark:to-rose-800/40', iconColor: 'text-rose-600 dark:text-rose-400' },
                    ].map((tip, i) => (
                      <motion.div
                        key={i}
                        initial={{ opacity: 0, x: -20 }}
                        animate={{ opacity: 1, x: 0 }}
                        transition={{ delay: i * 0.1 }}
                        className="flex items-start gap-3 p-3 rounded-xl bg-gray-50 dark:bg-gray-900/50"
                      >
                        <div className={`h-9 w-9 rounded-lg bg-gradient-to-br ${tip.color} flex items-center justify-center flex-shrink-0 shadow-sm`}>
                          <tip.icon className={`h-4 w-4 ${tip.iconColor}`} />
                        </div>
                        <p className="text-sm text-foreground leading-relaxed">{tip.text}</p>
                      </motion.div>
                    ))}
                  </div>
                </div>
              )}

              {/* ── Customer / staff tips ── */}
              {currentStep === 'customerTips' && (
                <div className="space-y-4">
                  <div className="flex items-center gap-3 mb-2">
                    <div className="h-10 w-10 rounded-xl bg-gradient-to-br from-emerald-100 to-emerald-200 dark:from-emerald-900/40 dark:to-emerald-800/40 flex items-center justify-center">
                      <Smartphone className="h-5 w-5 text-emerald-600 dark:text-emerald-400" />
                    </div>
                    <div>
                      <h2 className="text-lg font-bold text-foreground">{t('stayNotified')}</h2>
                    </div>
                  </div>
                  <div className="space-y-3">
                    {[
                      { icon: Bell, text: t('customerTip1'), color: 'from-emerald-100 to-emerald-200 dark:from-emerald-900/40 dark:to-emerald-800/40', iconColor: 'text-emerald-600 dark:text-emerald-400' },
                      { icon: MessageSquare, text: t('customerTip2'), color: 'from-teal-100 to-teal-200 dark:from-teal-900/40 dark:to-teal-800/40', iconColor: 'text-teal-600 dark:text-teal-400' },
                      { icon: Globe, text: t('customerTip3'), color: 'from-amber-100 to-amber-200 dark:from-amber-900/40 dark:to-amber-800/40', iconColor: 'text-amber-600 dark:text-amber-400' },
                    ].map((tip, i) => (
                      <motion.div
                        key={i}
                        initial={{ opacity: 0, x: -20 }}
                        animate={{ opacity: 1, x: 0 }}
                        transition={{ delay: i * 0.1 }}
                        className="flex items-start gap-3 p-3 rounded-xl bg-gray-50 dark:bg-gray-900/50"
                      >
                        <div className={`h-9 w-9 rounded-lg bg-gradient-to-br ${tip.color} flex items-center justify-center flex-shrink-0 shadow-sm`}>
                          <tip.icon className={`h-4 w-4 ${tip.iconColor}`} />
                        </div>
                        <p className="text-sm text-foreground leading-relaxed">{tip.text}</p>
                      </motion.div>
                    ))}
                  </div>
                </div>
              )}
            </motion.div>
          </AnimatePresence>
        </div>

        {/* Action Buttons */}
        <div className="px-6 pb-6 pt-2 flex items-center justify-between gap-2 border-t border-gray-100 dark:border-gray-800">
          <Button
            variant="ghost"
            size="sm"
            onClick={onSkip}
            className="text-muted-foreground text-xs"
          >
            {t('skip')}
          </Button>
          <div className="flex items-center gap-2">
            {step > 0 && (
              <Button
                variant="outline"
                size="sm"
                onClick={goBack}
                className="h-9 gap-1"
              >
                <ArrowLeft className="h-3.5 w-3.5 rtl:rotate-180" />
                {t('back')}
              </Button>
            )}
            <Button
              size="sm"
              onClick={goNext}
              className="h-9 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white gap-1.5 shadow-sm"
            >
              {step === totalSteps - 1 ? t('getStarted') : t('next')}
              <ArrowRight className="h-3.5 w-3.5 rtl:rotate-180" />
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
