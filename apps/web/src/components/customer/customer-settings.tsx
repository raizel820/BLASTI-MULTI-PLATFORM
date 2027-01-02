'use client';
/**
 * Customer Settings — Task 79-b rebuild (Design System v2).
 * iOS-style grouped rows. ALL logic preserved 1:1:
 *  - GET /api/user/profile (fullName, phoneNumber, notificationPreferences)
 *  - PATCH /api/user/profile (save profile; language; avatarUrl after upload)
 *  - POST /api/upload?type=avatar (FormData: file + userId + type) — picked file
 *    first shows in the ImageUploadPreviewDialog (Task 2-d); upload runs on
 *    confirm, then the replaced avatar upload is best-effort deleted.
 *  - PATCH /api/user/change-password (validation + wrongCurrentPassword mapping)
 *  - PATCH /api/user/preferences (notification prefs)
 *  - DELETE /api/user/delete-account (typed confirmation → logout)
 *  - NotificationPrefs channel component (APP_ONLY / SMS / WHATSAPP / BOTH)
 *  - Logout: store logout() + success toast
 */
import { apiFetch } from '@/lib/api-fetch';
import { apiErrorText } from '@/lib/api-error-i18n';
import { logError } from '@/lib/remote-logger';
import { registerAvatarOverrideFromFile } from '@/lib/avatar-override';
import { markLocalAvatarMutation } from '@/lib/user-store-refresh';
import { cacheGet, cacheSet, cacheKeyFor } from '@/lib/local-cache';
import { useState, useEffect } from 'react';
import { useAppStore } from '@/store/use-app-store';
import { AccountUidChip, ManualLogUpload } from '@/components/shared/account-log-tools';
import { useLanguage } from '@/hooks/use-language';
import { markLocalLanguageMutation } from '@/lib/user-store-refresh';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import { Skeleton } from '@/components/ui/skeleton';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select';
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
import { UserAvatar } from '@/components/shared/user-avatar';
// Task 2-d — preview the picked image before it is uploaded/set active.
import { ImageUploadPreviewDialog } from '@/components/shared/image-upload-preview-dialog';
// Task 2-c-2 — manual full data resync (shared: web + Capacitor mobile + Electron desktop).
import { FullResyncButton } from '@/components/shared/full-resync-button';
import { AppUpdateSettingsCard } from '@/components/shared/app-update-settings-card';
import { AccountVerificationCard } from '@/components/shared/account-verification-card';
// Task 2-a — real app version for the About row (the native probe wins; the
// bundle APP_VERSION constant is the fallback in plain browsers / Electron).
import { getAppVersion } from '@/lib/app-version';
import { APP_VERSION } from '@/lib/version';
import {
  User,
  Bell,
  BellRing,
  Clock,
  CheckCircle2,
  KeyRound,
  Trash2,
  Globe,
  Info,
  Loader2,
  Camera,
  Check,
  CalendarDays,
  Shield,
  AlertTriangle,
  LogOut,
  Sun,
  Moon,
  Monitor,
  LifeBuoy,
} from 'lucide-react';
import { MobileDiagnosticsSheet } from '@/components/shared/mobile-diagnostics-sheet';
import { isNativeShell } from '@/lib/native-diagnostics';
import { toast } from 'sonner';
import { motion } from 'framer-motion';
import { useTheme } from 'next-themes';
import type { Language } from '@/i18n';
import { updateDocumentDirection } from '@/store/use-app-store';
import { NotificationPrefs } from '@/components/customer/notification-prefs';
import { BiometricSettingsCard } from '@/components/shared/biometric-settings';
import { ProfileSoundSettings } from './profile/profile-sound-settings';

export function CustomerSettings() {
  const user = useAppStore((s) => s.user);
  const setUser = useAppStore((s) => s.setUser);
  const logout = useAppStore((s) => s.logout);
  const { t, lang } = useLanguage();
  const { theme, setTheme } = useTheme();

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  // Profile state
  const [fullName, setFullName] = useState(user?.fullName || '');
  const [phoneNumber, setPhoneNumber] = useState(user?.phoneNumber || '');
  const [profileSaved, setProfileSaved] = useState(false);

  // Change password
  const [currentPassword, setCurrentPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [passwordLoading, setPasswordLoading] = useState(false);

  // Notification preferences
  const [notifPrefs, setNotifPrefs] = useState({
    queue_called: true,
    turn_approaching: true,
    completed: true,
  });
  const [notifSaving, setNotifSaving] = useState(false);

  // 0.6.129 — turn-alert fields (reminder minutes + SMS toggle): the same
  // settings the first-session welcome dialog configures and enforces;
  // editable here so the account stays in control after the first session.
  const [alertReminder, setAlertReminder] = useState(10);
  const [alertSms, setAlertSms] = useState(true);
  const [alertSaving, setAlertSaving] = useState(false);

  // Language
  const [selectedLang, setSelectedLang] = useState<Language>(lang);

  // Delete account
  const [deleteOpen, setDeleteOpen] = useState(false);
  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleteLoading, setDeleteLoading] = useState(false);

  // Avatar
  const [avatarUploading, setAvatarUploading] = useState(false);
  // Task 2-d — avatar preview dialog: pick → preview → confirm uploads.
  const [avatarPreviewOpen, setAvatarPreviewOpen] = useState(false);
  const [pendingAvatarFile, setPendingAvatarFile] = useState<File | null>(null);
  const [pendingAvatarUrl, setPendingAvatarUrl] = useState<string | null>(null);

  // Task 2-a — real app version (shell-injected Capacitor Device plugin;
  // null in plain browsers → keeps the '1.0.0' fallback in the About row).
  const [appVersion, setAppVersion] = useState<string | null>(null);
  // Shell diagnostics (native shells only) — one tap from the About card.
  const [diagOpen, setDiagOpen] = useState(false);

  useEffect(() => {
    fetchProfile();
  }, []);

  useEffect(() => {
    let mounted = true;
    getAppVersion()
      .then((version) => {
        if (mounted && version) setAppVersion(version);
      })
      .catch(() => { /* never rejects per contract — kept defensive */ });
    return () => { mounted = false; };
  }, []);

  /** Apply a profile payload (fresh or cached) to the local state. */
  const applyProfile = (
    data: {
      fullName?: string;
      phoneNumber?: string;
      notificationPreferences?: unknown;
      reminderMinutes?: number;
      smsNotificationsEnabled?: boolean;
    } | null,
  ) => {
    if (!data) return;
    if (data.notificationPreferences) {
      setNotifPrefs(
        typeof data.notificationPreferences === 'string'
          ? JSON.parse(data.notificationPreferences)
          : data.notificationPreferences
      );
    }
    if (data.phoneNumber) setPhoneNumber(data.phoneNumber);
    if (data.fullName) setFullName(data.fullName);
    // 0.6.129 — turn-alert fields ride the same profile payload.
    if (typeof data.reminderMinutes === 'number') setAlertReminder(data.reminderMinutes);
    if (typeof data.smsNotificationsEnabled === 'boolean') setAlertSms(data.smsNotificationsEnabled);
  };

  /**
   * Task 84 — INSTANT settings paint + stale-while-revalidate.
   * The store already carries the profile basics, so the view renders
   * immediately; the cached profile applies on mount and the network
   * refreshes silently. The old flow gated the whole screen on
   * /api/user/profile (30s+ on a dead/slow API — the black-screen bug).
   */
  const fetchProfile = async () => {
    if (!user?.id) return;
    setLoading(false);
    const key = cacheKeyFor('/api/user/profile', { userId: user.id });
    const cached = await cacheGet<Record<string, unknown>>(key);
    if (cached) applyProfile(cached.data as { fullName?: string; phoneNumber?: string });
    try {
      const res = await apiFetch(`/api/user/profile?userId=${user.id}`);
      if (res.ok) {
        const data = await res.json();
        applyProfile(data);
        await cacheSet(key, data);
      } else if (!cached) {
        toast.error(t('error'));
      }
    } catch {
      // Store/cached data already on screen — refresh failed silently.
      if (!cached) toast.error(t('error'));
    }
  };

  const handleSaveProfile = async () => {
    if (!user?.id || !fullName.trim()) return;
    setSaving(true);
    try {
      const res = await apiFetch('/api/user/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: user.id,
          fullName: fullName.trim(),
          phoneNumber: phoneNumber.trim() || null,
        }),
      });
      if (res.ok) {
        toast.success(t('success'));
        if (user) setUser({ ...user, fullName: fullName.trim(), phoneNumber: phoneNumber.trim() });
        setProfileSaved(true);
        setTimeout(() => setProfileSaved(false), 2000);
      } else {
        const data = await res.json();
        toast.error(data.error ? apiErrorText(data.error, lang) : t('error'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setSaving(false);
    }
  };

  const handleChangePassword = async () => {
    if (!user?.id) return;
    if (!currentPassword || !newPassword || !confirmPassword) {
      toast.error(t('requiredField'));
      return;
    }
    if (newPassword !== confirmPassword) {
      toast.error(t('passwordMismatch'));
      return;
    }
    if (newPassword.length < 6) {
      toast.error(t('passwordMinLength'));
      return;
    }
    setPasswordLoading(true);
    try {
      const res = await apiFetch('/api/user/change-password', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id, currentPassword, newPassword }),
      });
      if (res.ok) {
        toast.success(t('passwordChanged'));
        setCurrentPassword('');
        setNewPassword('');
        setConfirmPassword('');
      } else {
        const data = await res.json();
        toast.error(data.error === 'Current password is incorrect' ? t('wrongCurrentPassword') : (data.error ? apiErrorText(data.error, lang) : t('error')));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setPasswordLoading(false);
    }
  };

  const handleSaveNotifs = async () => {
    if (!user?.id) return;
    setNotifSaving(true);
    try {
      const res = await apiFetch('/api/user/preferences', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id, preferences: notifPrefs }),
      });
      if (res.ok) {
        toast.success(t('success'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setNotifSaving(false);
    }
  };

  // 0.6.129 — persist the turn-alert settings (same fields the welcome
  // dialog writes: User.reminderMinutes + User.smsNotificationsEnabled).
  const handleSaveAlerts = async () => {
    if (!user?.id) return;
    setAlertSaving(true);
    try {
      const res = await apiFetch('/api/user/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          userId: user.id,
          reminderMinutes: alertReminder,
          smsNotificationsEnabled: alertSms,
        }),
      });
      if (res.ok) {
        toast.success(t('success'));
      } else {
        const data = await res.json().catch(() => null);
        toast.error(data?.error ? apiErrorText(data?.error, lang) : t('error'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setAlertSaving(false);
    }
  };

  const handleLanguageChange = (newLang: string) => {
    const langTyped = newLang as Language;
    setSelectedLang(langTyped);
    updateDocumentDirection(langTyped);
    if (user) {
      // Language revert fix: stamp the mutation so a concurrent profile
      // refresher (started before this switch) cannot merge stale 'ar' over
      // the fresh choice — same guard the avatar flow uses.
      markLocalLanguageMutation();
      setUser({ ...user, language: langTyped });
    }
    // Save to server
    apiFetch('/api/user/profile', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: user?.id, language: langTyped }),
    }).catch(() => { /* silent */ });
  };

  // Task 2-d — file pick only VALIDATES + OPENS the preview dialog now;
  // the upload + PATCH runs in handleAvatarPreviewConfirm on user confirm.
  const handleAvatarUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    // Allow re-picking the same file later
    e.target.value = '';
    if (!file || !user?.id) return;
    if (!file.type.startsWith('image/')) {
      toast.error(t('error'));
      return;
    }
    // Same 5 MB cap the agency logo picker enforces (shared key).
    if (file.size > 5 * 1024 * 1024) {
      toast.error(t('fileTooLarge'));
      return;
    }
    setPendingAvatarFile(file);
    setPendingAvatarUrl(URL.createObjectURL(file));
    setAvatarPreviewOpen(true);
  };

  // Task 2-d — close + cleanup (also used by the dialog's own onOpenChange).
  const closeAvatarPreview = () => {
    setAvatarPreviewOpen(false);
    setPendingAvatarFile(null);
    if (pendingAvatarUrl) URL.revokeObjectURL(pendingAvatarUrl);
    setPendingAvatarUrl(null);
  };

  const handleAvatarPreviewConfirm = async () => {
    if (!pendingAvatarFile || !user?.id) return;
    setAvatarUploading(true);
    try {
      // Task 2-d — capture the CURRENT avatar BEFORE overwriting so the
      // replaced upload can be deleted from the server (best-effort).
      const previousAvatarUrl = user.avatarUrl || null;
      const formData = new FormData();
      formData.append('file', pendingAvatarFile);
      formData.append('userId', user.id);
      // Task 24 FIX: declare the upload type as a form field too — the cloud
      // route reads formData 'type' first and previously only saw 'general'.
      formData.append('type', 'avatar');
      const res = await apiFetch('/api/upload?type=avatar', {
        method: 'POST',
        body: formData,
      });
      if (res.ok) {
        const data = await res.json();
        toast.success(t('success'));
        // Session display guarantee: register the LOCAL bytes of the picked
        // file under the new URL so the new avatar renders instantly and a
        // failed first fetch of the brand-new URL can never regress this
        // session's avatar to a placeholder (mobile field report).
        void registerAvatarOverrideFromFile(data.url, pendingAvatarFile);
        markLocalAvatarMutation(); // shield the fresh avatar from the refresher
        if (user) setUser({ ...user, avatarUrl: data.url });
        // Persist avatarUrl to the database
        try {
          await apiFetch('/api/user/profile', {
            method: 'PATCH',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ userId: user?.id, avatarUrl: data.url }),
          });
        } catch { /* silent */ }
        closeAvatarPreview();
        // Task 2-d — best-effort delete of the REPLACED avatar upload
        // (fire-and-forget: never blocks or errors the UX on failure).
        if (
          previousAvatarUrl &&
          previousAvatarUrl !== data.url &&
          previousAvatarUrl.includes('/api/upload/file/')
        ) {
          apiFetch('/api/upload/asset', {
            method: 'DELETE',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ url: previousAvatarUrl }),
          }).catch(() => { /* best-effort cleanup */ });
        }
      } else {
        // 0.6.55 — profile-image failures carry the trigger tag so the Logs
        // Manager's error-trigger filter isolates them (user mandate).
        const detail = await res.json().catch(() => ({}));
        logError('profile', `avatar upload failed (HTTP ${res.status})`, { status: res.status, error: (detail as { error?: string })?.error }, 'profile-image');
        toast.error(t('error'));
      }
    } catch (err) {
      logError('profile', 'avatar upload threw', { error: err instanceof Error ? err.message : String(err) }, 'profile-image');
      toast.error(t('error'));
    } finally {
      setAvatarUploading(false);
    }
  };

  const handleDeleteAccount = async () => {
    if (!user?.id) return;
    setDeleteLoading(true);
    try {
      const res = await apiFetch('/api/user/delete-account', {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id }),
      });
      if (res.ok) {
        toast.success(t('accountDeleted'));
        setDeleteOpen(false);
        logout();
      } else {
        const data = await res.json();
        toast.error(data.error ? apiErrorText(data.error, lang) : t('deleteAccountError'));
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setDeleteLoading(false);
      setDeleteConfirmText('');
    }
  };

  const getMemberSince = () => {
    if (!user?.createdAt) return '';
    return new Date(user.createdAt).toLocaleDateString(
      lang === 'ar' ? 'ar-DZ' : lang === 'fr' ? 'fr-DZ' : 'en-US',
      { year: 'numeric', month: 'long', day: 'numeric' }
    );
  };

  const notifCards = [
    { key: 'queue_called' as const, label: t('queueCalledNotif'), desc: t('queueCalledNotifDesc'), icon: BellRing, color: 'emerald' as const },
    { key: 'turn_approaching' as const, label: t('turnApproachingNotif'), desc: t('turnApproachingNotifDesc'), icon: Clock, color: 'amber' as const },
    { key: 'completed' as const, label: t('completedNotif'), desc: t('completedNotifDesc'), icon: CheckCircle2, color: 'teal' as const },
  ];

  const themeOptions = [
    { value: 'light', icon: Sun, label: t('lightMode') },
    { value: 'dark', icon: Moon, label: t('darkMode') },
    { value: 'system', icon: Monitor, label: t('systemTheme') },
  ];

  if (loading) {
    return (
      <div className="px-4 py-3 pb-24 lg:pb-8">
        <div className="max-w-5xl mx-auto space-y-4">
          <Skeleton className="h-8 w-32 rounded-xl" />
          <Skeleton className="h-48 rounded-2xl" />
          <Skeleton className="h-40 rounded-2xl" />
          <Skeleton className="h-32 rounded-2xl" />
        </div>
      </div>
    );
  }

  return (
    <div className="px-4 py-3 pb-24 lg:pb-8">
      <div className="max-w-5xl mx-auto space-y-4">
        {/* Header */}
        <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25 }}>
          <h1 className="text-lg font-bold text-foreground">{t('settings')}</h1>
          <p className="text-xs text-muted-foreground mt-0.5">{t('customerSettingsDesc')}</p>
        </motion.div>

        {/* ─── Account group ─── */}
        <motion.section
          initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25, delay: 0.05 }}
          aria-label={t('account')}
        >
          <h2 className="text-sm font-semibold text-muted-foreground mb-2 px-1">{t('account')}</h2>
          <div className="rounded-2xl border border-border bg-white dark:bg-gray-900/80 shadow-sm overflow-hidden divide-y divide-border/60">
            {/* Identity row with avatar upload */}
            <div className="p-4 flex items-center gap-3">
              <div className="relative shrink-0">
                <div className="h-14 w-14 rounded-full overflow-hidden bg-emerald-600 flex items-center justify-center text-white text-lg font-bold ring-2 ring-emerald-100 dark:ring-emerald-900">
                  <UserAvatar avatarUrl={user?.avatarUrl} fullName={user?.fullName} />
                </div>
                <label
                  className="absolute bottom-0 end-0 h-7 w-7 rounded-full bg-emerald-600 flex items-center justify-center cursor-pointer ring-2 ring-white dark:ring-gray-900 shadow hover:bg-emerald-700 transition-colors"
                  aria-label={t('edit')}
                >
                  {avatarUploading ? <Loader2 className="h-3.5 w-3.5 text-white animate-spin" /> : <Camera className="h-3.5 w-3.5 text-white" />}
                  <input type="file" accept="image/*" className="hidden" onChange={handleAvatarUpload} disabled={avatarUploading} />
                </label>
              </div>
              <div className="min-w-0">
                <p className="text-sm font-bold text-foreground truncate">{user?.fullName || t('defaultUser')}</p>
                <p className="text-xs text-muted-foreground truncate">@{user?.username}</p>
                <span className="mt-0.5 inline-flex items-center gap-1 text-[10px] font-semibold text-emerald-700 dark:text-emerald-400">
                  <CalendarDays className="h-3 w-3" />
                  {t('memberSince')} {getMemberSince()}
                </span>
              </div>
            </div>
            {/* Immutable account UID — one-tap copy (logs-1/uid-0.6.14) */}
            {user?.uid ? (
              <div className="p-4">
                <Label className="text-xs text-muted-foreground mb-1.5 block">{t('uid')}</Label>
                <AccountUidChip uid={user.uid} className="w-full" />
              </div>
            ) : null}
            {/* Editable name */}
            <div className="p-4 space-y-1.5">
              <Label htmlFor="settings-fullname" className="text-xs text-muted-foreground">{t('fullName')}</Label>
              <Input
                id="settings-fullname"
                value={fullName}
                onChange={(e) => setFullName(e.target.value)}
                placeholder={t('fullName')}
                className="h-11 rounded-xl"
              />
            </div>
            {/* Editable phone */}
            <div className="p-4 space-y-1.5">
              <Label htmlFor="settings-phone" className="text-xs text-muted-foreground">{t('phoneNumber')}</Label>
              <Input
                id="settings-phone"
                type="tel"
                value={phoneNumber}
                onChange={(e) => setPhoneNumber(e.target.value)}
                placeholder={t('phonePlaceholder')}
                className="h-11 rounded-xl"
                dir="ltr"
              />
            </div>
            {/* Save */}
            <div className="p-4">
              <Button
                className="w-full h-12 min-h-[48px] bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-sm rounded-xl"
                onClick={handleSaveProfile}
                disabled={saving || !fullName.trim()}
              >
                {saving ? <Loader2 className="h-4 w-4 animate-spin me-2" /> : profileSaved ? <Check className="h-4 w-4 me-2" /> : <CheckCircle2 className="h-4 w-4 me-2" />}
                {t('save')}
              </Button>
            </div>
          </div>
        </motion.section>

        {/* ─── Appearance group (theme + language quick setters) ─── */}
        <motion.section
          initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25, delay: 0.1 }}
          aria-label={t('appearance')}
        >
          <h2 className="text-sm font-semibold text-muted-foreground mb-2 px-1">{t('appearance')}</h2>
          <div className="rounded-2xl border border-border bg-white dark:bg-gray-900/80 shadow-sm overflow-hidden divide-y divide-border/60">
            {/* Theme quick setter — same keys as theme-selector logic */}
            <div className="p-4">
              <p className="text-xs font-medium text-foreground mb-2">{t('appearanceDesc')}</p>
              <div className="grid grid-cols-3 gap-2">
                {themeOptions.map((opt) => {
                  const Icon = opt.icon;
                  const active = opt.value === 'dark' ? theme === 'dark' : opt.value === 'light' ? theme !== 'dark' : theme === 'system';
                  return (
                    <button
                      key={opt.value}
                      onClick={() => setTheme(opt.value)}
                      aria-pressed={active}
                      className={`h-11 rounded-xl border-2 flex items-center justify-center gap-1.5 text-xs font-semibold transition-colors ${
                        active
                          ? 'border-emerald-500 bg-emerald-50 text-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-400'
                          : 'border-border text-muted-foreground hover:border-emerald-200 dark:hover:border-emerald-800'
                      }`}
                    >
                      <Icon className="h-4 w-4" />
                      {opt.label}
                    </button>
                  );
                })}
              </div>
            </div>
            {/* Language quick setter (persists to server) */}
            <div className="p-4 flex items-center justify-between gap-3">
              <div className="flex items-center gap-2.5 min-w-0">
                <div className="h-9 w-9 rounded-xl bg-teal-100 dark:bg-teal-900/40 flex items-center justify-center shrink-0">
                  <Globe className="h-4 w-4 text-teal-600 dark:text-teal-400" />
                </div>
                <p className="text-sm font-medium text-foreground">{t('language')}</p>
              </div>
              <Select value={selectedLang} onValueChange={handleLanguageChange}>
                <SelectTrigger className="h-10 w-36 rounded-xl">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ar">العربية</SelectItem>
                  <SelectItem value="en">{t('languageEnglish')}</SelectItem>
                  <SelectItem value="fr">Français</SelectItem>
                </SelectContent>
              </Select>
            </div>
          </div>
        </motion.section>

        {/* ─── Notifications group ─── */}
        <motion.section
          initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25, delay: 0.15 }}
          aria-label={t('notifications')}
        >
          <h2 className="text-sm font-semibold text-muted-foreground mb-2 px-1">{t('notifications')}</h2>
          <div className="rounded-2xl border border-border bg-white dark:bg-gray-900/80 shadow-sm overflow-hidden divide-y divide-border/60">
            <div className="p-4 space-y-3">
              <div className="flex items-center gap-2">
                <Bell className="h-4 w-4 text-emerald-600" />
                <p className="text-sm font-semibold text-foreground">{t('notifPrefs')}</p>
              </div>
              <p className="text-xs text-muted-foreground -mt-1.5">{t('notifPrefsDesc')}</p>
              {notifCards.map((item) => {
                const isEnabled = notifPrefs[item.key];
                const Icon = item.icon;
                return (
                  <div
                    key={item.key}
                    className={`flex items-center gap-3 p-3 rounded-xl border transition-colors ${
                      isEnabled
                        ? 'border-emerald-200 dark:border-emerald-800 bg-emerald-50/60 dark:bg-emerald-900/20'
                        : 'border-transparent bg-muted/50 dark:bg-gray-800/30'
                    }`}
                  >
                    <div className={`h-9 w-9 rounded-lg flex items-center justify-center shrink-0 ${
                      isEnabled
                        ? 'bg-emerald-100 dark:bg-emerald-800/40 text-emerald-600 dark:text-emerald-400'
                        : 'bg-gray-100 dark:bg-gray-800 text-muted-foreground'
                    }`}>
                      <Icon className="h-4 w-4" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <p className={`text-sm font-medium ${isEnabled ? 'text-foreground' : 'text-muted-foreground'}`}>{item.label}</p>
                      <p className="text-[11px] text-muted-foreground">{item.desc}</p>
                    </div>
                    <Switch
                      checked={isEnabled}
                      onCheckedChange={(checked) => setNotifPrefs(prev => ({ ...prev, [item.key]: checked }))}
                    />
                  </div>
                );
              })}
              <Button
                className="w-full h-12 min-h-[48px] bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-sm rounded-xl"
                onClick={handleSaveNotifs}
                disabled={notifSaving}
              >
                {notifSaving ? <Loader2 className="h-4 w-4 animate-spin me-2" /> : <Check className="h-4 w-4 me-2" />}
                {t('save')}
              </Button>
            </div>
            {/* Channel preference (APP_ONLY / SMS / WHATSAPP / BOTH) — preserved component */}
            <div className="p-4 border-t border-border/60">
              <NotificationPrefs />
            </div>

            {/* 0.6.129 — turn-alert settings (reminder minutes + SMS toggle):
                the same settings the first-session welcome dialog enforces,
                editable here so the account stays in control. */}
            <div className="p-4 border-t border-border/60 space-y-3">
              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground flex items-center gap-1.5">
                  <Clock className="h-3.5 w-3.5" />
                  {t('reminderTime')}
                </Label>
                <Select
                  value={String(alertReminder)}
                  onValueChange={(val) => setAlertReminder(Number(val))}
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
                  checked={alertSms}
                  onCheckedChange={setAlertSms}
                  aria-label={t('smsNotifToggle')}
                />
              </div>

              <Button
                className="w-full h-12 min-h-[48px] bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-sm rounded-xl"
                onClick={handleSaveAlerts}
                disabled={alertSaving}
              >
                {alertSaving ? <Loader2 className="h-4 w-4 animate-spin me-2" /> : <Check className="h-4 w-4 me-2" />}
                {t('save')}
              </Button>
            </div>
          </div>
        </motion.section>

        {/* ─── Notification sound (volume + custom song — Task 82) ─── */}
        <ProfileSoundSettings t={t} />

        {/* ─── Contact verification (strict-rule companion) ─── */}
        <motion.section
          initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25, delay: 0.17 }}
          aria-label="Contact verification"
        >
          <AccountVerificationCard />
        </motion.section>

        {/* ─── Updates (auto-download + Wi-Fi-only + manual check) ─── */}
        <motion.section
          initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25, delay: 0.18 }}
          aria-label={t('updateSettingsSection')}
        >
          <h2 className="text-sm font-semibold text-muted-foreground mb-2 px-1">{t('updateSettingsSection')}</h2>
          <AppUpdateSettingsCard />
        </motion.section>

        {/* ─── Diagnostics (logs-1): manual log push to the VPS vault ─── */}
        <motion.section
          initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25, delay: 0.19 }}
          aria-label={t('uploadLogsNow')}
        >
          <h2 className="text-sm font-semibold text-muted-foreground mb-2 px-1">{t('uploadLogsNow')}</h2>
          <div className="rounded-2xl border border-border bg-white dark:bg-gray-900/80 shadow-sm p-4">
            <ManualLogUpload />
          </div>
        </motion.section>

        {/* ─── Security group (biometric login + password) ─── */}
        <motion.section
          initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25, delay: 0.2 }}
          aria-label={t('security')}
        >
          <h2 className="text-sm font-semibold text-muted-foreground mb-2 px-1">{t('security')}</h2>
          <div className="space-y-3">
            {/* Task 80 — biometric quick-unlock (device keystore-backed) */}
            <BiometricSettingsCard />
            {/* Change password (preserved) */}
            <div className="rounded-2xl border border-border bg-white dark:bg-gray-900/80 shadow-sm p-4 space-y-3">
              <div className="flex items-center gap-2">
                <KeyRound className="h-4 w-4 text-emerald-600" />
                <p className="text-sm font-semibold text-foreground">{t('changePassword')}</p>
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="settings-cur-pass" className="text-xs text-muted-foreground">{t('currentPassword')}</Label>
                <Input
                  id="settings-cur-pass"
                  type="password"
                  value={currentPassword}
                  onChange={(e) => setCurrentPassword(e.target.value)}
                  placeholder="••••••"
                  className="h-11 rounded-xl"
                  dir="ltr"
                  autoComplete="current-password"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="settings-new-pass" className="text-xs text-muted-foreground">{t('newPassword')}</Label>
                <Input
                  id="settings-new-pass"
                  type="password"
                  value={newPassword}
                  onChange={(e) => setNewPassword(e.target.value)}
                  placeholder="••••••"
                  className="h-11 rounded-xl"
                  dir="ltr"
                  autoComplete="new-password"
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="settings-conf-pass" className="text-xs text-muted-foreground">{t('confirmNewPassword')}</Label>
                <Input
                  id="settings-conf-pass"
                  type="password"
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="••••••"
                  className="h-11 rounded-xl"
                  dir="ltr"
                  autoComplete="new-password"
                  onKeyDown={(e) => { if (e.key === 'Enter') handleChangePassword(); }}
                />
              </div>
              <Button
                className="w-full h-12 min-h-[48px] bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-sm rounded-xl"
                onClick={handleChangePassword}
                disabled={passwordLoading || !currentPassword || !newPassword || !confirmPassword}
              >
                {passwordLoading ? <Loader2 className="h-4 w-4 animate-spin me-2" /> : <KeyRound className="h-4 w-4 me-2" />}
                {t('changePassword')}
              </Button>
            </div>
            {/* Task 2-c-2 — account-level full data resync (shared component,
                same block the agency settings render) */}
            <FullResyncButton />
          </div>
        </motion.section>

        {/* ─── About group ─── */}
        <motion.section
          initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25, delay: 0.25 }}
          aria-label={t('about')}
        >
          <h2 className="text-sm font-semibold text-muted-foreground mb-2 px-1">{t('about')}</h2>
          <div className="rounded-2xl border border-border bg-white dark:bg-gray-900/80 shadow-sm overflow-hidden divide-y divide-border/60">
            <div className="p-3.5 flex items-center gap-3">
              <div className="h-9 w-9 rounded-xl bg-emerald-100 dark:bg-emerald-900/30 flex items-center justify-center shrink-0">
                <User className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
              </div>
              <p className="text-xs text-muted-foreground">{t('username')}</p>
              <p className="text-sm font-medium text-foreground ms-auto truncate">@{user?.username}</p>
            </div>
            <div className="p-3.5 flex items-center gap-3">
              <div className="h-9 w-9 rounded-xl bg-teal-100 dark:bg-teal-900/30 flex items-center justify-center shrink-0">
                <Shield className="h-4 w-4 text-teal-600 dark:text-teal-400" />
              </div>
              <p className="text-xs text-muted-foreground">{t('status')}</p>
              <p className="text-sm font-medium text-foreground ms-auto">{t('customerRole')}</p>
            </div>
            <div className="p-3.5 flex items-center gap-3">
              <div className="h-9 w-9 rounded-xl bg-amber-100 dark:bg-amber-900/30 flex items-center justify-center shrink-0">
                <CalendarDays className="h-4 w-4 text-amber-600 dark:text-amber-400" />
              </div>
              <p className="text-xs text-muted-foreground">{t('memberSince')}</p>
              <p className="text-sm font-medium text-foreground ms-auto truncate">{getMemberSince()}</p>
            </div>
            <div className="p-3.5 flex items-center gap-3">
              <div className="h-9 w-9 rounded-xl bg-muted dark:bg-gray-800 flex items-center justify-center shrink-0">
                <Info className="h-4 w-4 text-muted-foreground" />
              </div>
              <p className="text-xs text-muted-foreground">{t('appVersion')}</p>
              <p className="text-sm font-medium text-foreground ms-auto" dir="ltr">{appVersion ?? APP_VERSION}</p>
            </div>
            {isNativeShell() && (
              <button
                type="button"
                onClick={() => setDiagOpen(true)}
                className="w-full p-3.5 flex items-center gap-3 hover:bg-muted/50 transition-colors text-start min-h-[52px]"
              >
                <div className="h-9 w-9 rounded-xl bg-emerald-100 dark:bg-emerald-900/30 flex items-center justify-center shrink-0">
                  <LifeBuoy className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                </div>
                <p className="text-xs text-muted-foreground">{t('diagOpenButton')}</p>
                <p className="text-sm font-medium text-emerald-600 dark:text-emerald-400 ms-auto">›</p>
              </button>
            )}
          </div>
        </motion.section>

        {/* ─── Logout (exact logic preserved) ─── */}
        <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25, delay: 0.3 }}>
          <Button
            variant="outline"
            className="w-full h-11 rounded-xl border-red-200 text-red-600 hover:bg-red-50 dark:border-red-800 dark:text-red-400 dark:hover:bg-red-900/20 font-semibold"
            onClick={() => {
              logout();
              toast.success(t('logout'));
            }}
          >
            <LogOut className="h-4 w-4 me-2" />
            {t('logout')}
          </Button>
        </motion.div>

        {/* ─── Delete account ─── */}
        <motion.div initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ duration: 0.25, delay: 0.35 }}>
          <button
            className="w-full h-11 rounded-xl border border-red-300 bg-red-50 text-red-700 hover:bg-red-100 dark:border-red-700 dark:bg-red-950/50 dark:text-red-300 dark:hover:bg-red-900/40 transition-colors flex items-center justify-center gap-2 text-sm font-semibold"
            onClick={() => setDeleteOpen(true)}
          >
            <Trash2 className="h-4 w-4" />
            {t('deleteAccount')}
          </button>
        </motion.div>

        {/* Task 2-d — avatar preview: confirm here actually uploads + activates */}
        <ImageUploadPreviewDialog
          open={avatarPreviewOpen}
          onOpenChange={(open) => { if (!open) closeAvatarPreview(); }}
          previewUrl={pendingAvatarUrl ?? ''}
          shape="circle"
          title={t('imagePreviewTitle')}
          description={t('imagePreviewDesc')}
          confirmLabel={t('confirm')}
          cancelLabel={t('cancel')}
          loading={avatarUploading}
          onConfirm={handleAvatarPreviewConfirm}
        />

        {/* Shell diagnostics (native shells only; renders null elsewhere) */}
        <MobileDiagnosticsSheet open={diagOpen} onOpenChange={setDiagOpen} />

        {/* Delete Account Dialog (preserved confirmation flow) */}
        <AlertDialog open={deleteOpen} onOpenChange={(open) => { setDeleteOpen(open); if (!open) setDeleteConfirmText(''); }}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle className="flex items-center gap-2 text-red-600">
                <AlertTriangle className="h-5 w-5" />
                {t('deleteAccount')}
              </AlertDialogTitle>
              <AlertDialogDescription>{t('deleteUserWarning')}</AlertDialogDescription>
            </AlertDialogHeader>
            <div className="space-y-3 py-2">
              <div className="p-3 rounded-xl bg-red-50 dark:bg-red-900/10 border border-red-200/50 dark:border-red-800/30">
                <p className="text-xs font-medium text-red-700 dark:text-red-400">{t('deleteAccountWarning')}</p>
              </div>
              <div className="space-y-1.5">
                <Label className="text-xs text-muted-foreground">{t('typeDeleteToConfirm')}</Label>
                <Input
                  value={deleteConfirmText}
                  onChange={(e) => setDeleteConfirmText(e.target.value)}
                  placeholder="delete"
                  className="h-11 rounded-xl"
                  dir="ltr"
                />
              </div>
            </div>
            <AlertDialogFooter>
              <AlertDialogCancel>{t('cancel')}</AlertDialogCancel>
              <AlertDialogAction
                onClick={handleDeleteAccount}
                disabled={deleteLoading || !['delete', 'حذف', 'supprimer'].includes(deleteConfirmText.trim().toLowerCase())}
                className="bg-red-600 hover:bg-red-700 text-white"
              >
                {deleteLoading ? <Loader2 className="h-4 w-4 animate-spin me-1" /> : null}
                {t('deleteAccount')}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </div>
    </div>
  );
}
