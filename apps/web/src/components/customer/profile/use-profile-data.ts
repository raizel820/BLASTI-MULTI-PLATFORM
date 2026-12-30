'use client';
import { apiFetch } from "@/lib/api-fetch";
import { useState, useEffect, useCallback } from 'react';
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { toast } from 'sonner';
import type { Language } from '@/i18n';
import { updateDocumentDirection } from '@/store/use-app-store';
import { mergeSessionUser, markLocalAvatarMutation, markLocalLanguageMutation } from '@/lib/user-store-refresh';
import { mirrorNotifPrefs } from '@/lib/notification-channel';
import { apiErrorText, localizedText } from '@/lib/api-error-i18n';
import { IN_APP_PAYMENTS_ENABLED, PAYMENTS_DISABLED_MESSAGE } from '@/lib/app-edition';
import type {
  NotifPrefs,
  QueueStats,
  PurchaseHistoryItem,
  SmsStatsData,
} from '@/components/customer/profile/profile-types';

export function useProfileData() {
  const user = useAppStore((s) => s.user);
  const setUser = useAppStore((s) => s.setUser);
  const logout = useAppStore((s) => s.logout);
  const { t, lang } = useLanguage();

  const [phoneNumber, setPhoneNumber] = useState(user?.phoneNumber || '');
  const [savingPhone, setSavingPhone] = useState(false);

  // Personal info (Task 82) — name, email and avatar are now editable.
  const [fullName, setFullName] = useState(user?.fullName || '');
  const [email, setEmail] = useState(user?.email || '');
  const [avatarUrl, setAvatarUrl] = useState(user?.avatarUrl || '');
  const [savingPersonalInfo, setSavingPersonalInfo] = useState(false);

  const [notifPrefs, setNotifPrefs] = useState<NotifPrefs>({
    queue_called: true,
    turn_approaching: true,
    completed: true,
  });
  const [notifLoading, setNotifLoading] = useState(false);
  const [notifSaving, setNotifSaving] = useState(false);

  const [deleteConfirmText, setDeleteConfirmText] = useState('');
  const [deleteLoading, setDeleteLoading] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);

  const [currentPassword, setCurrentPassword] = useState('');
  const [newPasswordVal, setNewPasswordVal] = useState('');
  const [confirmPasswordVal, setConfirmPasswordVal] = useState('');
  const [changePasswordLoading, setChangePasswordLoading] = useState(false);

  const [reminderMinutesVal, setReminderMinutesVal] = useState(10);
  const [smsNotifEnabled, setSmsNotifEnabled] = useState(true);
  const [purchasedSms, setPurchasedSms] = useState(0);
  const [smsSettingsSaving, setSmsSettingsSaving] = useState(false);

  const [smsPurchasing, setSmsPurchasing] = useState(false);
  const [smsPurchasingPackId, setSmsPurchasingPackId] = useState<string | null>(null);

  const [purchaseHistory, setPurchaseHistory] = useState<PurchaseHistoryItem[]>([]);
  const [purchaseHistoryLoading, setPurchaseHistoryLoading] = useState(false);
  const [smsStatsData, setSmsStatsData] = useState<SmsStatsData>({ totalPurchased: 0, totalSpent: 0, pendingCount: 0 });

  const [queueStats, setQueueStats] = useState<QueueStats | null>(null);
  const [statsLoading, setStatsLoading] = useState(true);

  const [smsCount, setSmsCount] = useState(user?.freeSmsCount ?? 10);

  // 0.6.18 (field: "UID not shown / stale identity until refresh"): the
  // local states above are initialized ONCE from the store — a heal that
  // lands AFTER mount (schedulePostLoginProfileSync re-reads the profile
  // ~1.2s after login and merges uid/avatarUrl/identity into the store)
  // never reached an already-open page. Sync the healed identity whenever
  // the SESSION IDENTITY changes (login/logout/adopted account) — NOT on
  // every store mutation, so in-flight edits are never clobbered.
  const sessionUserId = user?.id;
  useEffect(() => {
    if (!user) return;
    setFullName(user.fullName || '');
    setEmail(user.email || '');
    setAvatarUrl(user.avatarUrl || '');
    setPhoneNumber(user.phoneNumber || '');
    if (typeof user.freeSmsCount === 'number') setSmsCount(user.freeSmsCount);
  }, [sessionUserId]);

  const fetchProfile = useCallback(async () => {
    if (!user?.id) return;
    setNotifLoading(true);
    try {
      const res = await apiFetch(`/api/user/profile?userId=${user.id}`);
      if (res.ok) {
        const data = await res.json();
        if (data.notificationPreferences) {
          setNotifPrefs(typeof data.notificationPreferences === 'string'
            ? JSON.parse(data.notificationPreferences)
            : data.notificationPreferences);
          // Mirror for the realtime alert paths (outside React) — keeps the
          // lock-screen alert mute/takeover prefs in effect app-wide.
          mirrorNotifPrefs(typeof data.notificationPreferences === 'string'
            ? JSON.parse(data.notificationPreferences)
            : data.notificationPreferences);
        }
        if (data.phoneNumber) setPhoneNumber(data.phoneNumber);
        if (data.fullName) setFullName(data.fullName);
        if (data.email !== undefined && data.email !== null) setEmail(data.email);
        if (data.avatarUrl !== undefined && data.avatarUrl !== null) setAvatarUrl(data.avatarUrl);
        if (data.freeSmsCount !== undefined) setSmsCount(data.freeSmsCount);
        if (data.reminderMinutes !== undefined) setReminderMinutesVal(data.reminderMinutes);
        if (data.smsNotificationsEnabled !== undefined) setSmsNotifEnabled(data.smsNotificationsEnabled);
        // Cross-device heal: the persisted store user may be older than the
        // DB (avatar uploaded on another device). Merge the authoritative
        // identity fields so the header/sidebar/identity-card avatars update
        // on THIS device too — without navigation side effects.
        // 0.6.17: uid joined the heal set — the profile/settings UID chips
        // render nothing while the persisted user predates the uid rollout.
        mergeSessionUser({
          fullName: typeof data.fullName === 'string' && data.fullName ? data.fullName : undefined,
          email: typeof data.email === 'string' && data.email ? data.email : undefined,
          phoneNumber: typeof data.phoneNumber === 'string' && data.phoneNumber ? data.phoneNumber : undefined,
          avatarUrl: typeof data.avatarUrl === 'string' && data.avatarUrl ? data.avatarUrl : undefined,
          freeSmsCount: typeof data.freeSmsCount === 'number' && Number.isFinite(data.freeSmsCount)
            ? data.freeSmsCount
            : undefined,
          uid: typeof data.uid === 'string' && data.uid ? data.uid : undefined,
        });
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setNotifLoading(false);
    }
  }, [user?.id, t]);

  const fetchStats = useCallback(async () => {
    if (!user?.id) return;
    setStatsLoading(true);
    try {
      const res = await apiFetch(`/api/user/stats?userId=${user.id}`);
      if (res.ok) { const data = await res.json(); setQueueStats(data); }
    } catch {
      toast.error(t('error'));
    } finally {
      setStatsLoading(false);
    }
  }, [user?.id, t]);

  const fetchPurchaseHistory = useCallback(async () => {
    if (!user?.id) return;
    setPurchaseHistoryLoading(true);
    try {
      const res = await apiFetch(`/api/sms/purchase?userId=${user.id}`);
      if (res.ok) {
        const data = await res.json();
        setPurchaseHistory(data.purchases || []);
        // Task 2-b: API now returns real aggregates (APPROVED-only sums + pending count)
        setSmsStatsData({
          totalPurchased: data.totalPurchased || 0,
          totalSpent: data.totalSpent || 0,
          pendingCount: data.pendingCount || 0,
        });
        setPurchasedSms(data.totalPurchased || 0);
      }
    } catch { /* silent */ } finally {
      setPurchaseHistoryLoading(false);
    }
  }, [user?.id]);

  useEffect(() => { fetchProfile(); fetchStats(); fetchPurchaseHistory(); }, []);

  // 0.6.95 — instant SMS-credit activation: when a payment settles (SMS pack
  // or subscription via the result view, the background watcher, or the
  // realtime push), refetch the profile so freeSmsCount and purchase history
  // update the moment the gateway confirms.
  useEffect(() => {
    if (process.env.NEXT_PUBLIC_BLASTI_EDITION === 'play' || !IN_APP_PAYMENTS_ENABLED) return;
    const onPaymentSettled = () => { fetchProfile(); fetchStats(); fetchPurchaseHistory(); };
    window.addEventListener('blasti:payment-settled', onPaymentSettled);
    return () => window.removeEventListener('blasti:payment-settled', onPaymentSettled);
  }, []);

  const handleLanguageChange = (newLang: string) => {
    const langTyped = newLang as Language;
    updateDocumentDirection(langTyped);
    if (user) {
      // Language revert fix: stamp the local mutation (blocks the profile
      // refresher from clobbering) + persist server-side like Settings does.
      markLocalLanguageMutation();
      useAppStore.setState({ user: { ...user, language: langTyped } });
      apiFetch('/api/user/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id, language: langTyped }),
      }).catch(() => { /* silent */ });
    }
  };

  const saveNotifPrefs = async () => {
    if (!user?.id) return;
    setNotifSaving(true);
    try {
      const res = await apiFetch('/api/user/preferences', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id, preferences: notifPrefs }),
      });
      if (res.ok) toast.success(t('success'));
    } catch { toast.error(t('error')); } finally { setNotifSaving(false); }
  };

  const handleSavePhone = async () => {
    if (!phoneNumber.trim() || !user) return;
    setSavingPhone(true);
    try {
      const res = await apiFetch('/api/user/profile', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id, phoneNumber: phoneNumber.trim() }),
      });
      if (res.ok) {
        toast.success(t('success'));
        setUser({ ...user, phoneNumber: phoneNumber.trim() });
      } else {
        const data = await res.json().catch(() => null);
        if (res.status === 409) toast.error(t('phoneNumberTaken'));
        else toast.error(data?.error ? apiErrorText(data.error, lang) : t('error'));
      }
    } catch { toast.error(t('error')); } finally { setSavingPhone(false); }
  };

  /**
   * Task 82 — save the editable personal info (name, email, phone, avatar).
   * Only changed fields are sent so untouched sections never fail validation.
   * The store user is refreshed from the authoritative API response.
   */
  const handleSavePersonalInfo = async (next: {
    fullName: string;
    email: string;
    phoneNumber: string;
    avatarUrl?: string;
  }): Promise<boolean> => {
    if (!user) return false;
    const trimmedName = next.fullName.trim();
    if (!trimmedName) { toast.error(t('requiredField')); return false; }
    const trimmedEmail = next.email.trim();
    if (trimmedEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmedEmail)) {
      toast.error(t('invalidEmail'));
      return false;
    }
    setSavingPersonalInfo(true);
    try {
      const body: Record<string, unknown> = {
        userId: user.id,
        fullName: trimmedName,
        // '' clears the email server-side (nullable column)
        email: trimmedEmail,
        phoneNumber: next.phoneNumber.trim(),
      };
      // Only send the avatar when it actually changed — sending '' would
      // wipe an existing avatar the customer never touched.
      if (next.avatarUrl !== undefined && next.avatarUrl !== (user.avatarUrl ?? '')) {
        body.avatarUrl = next.avatarUrl;
      }

      const res = await apiFetch('/api/user/profile', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        setFullName(data.fullName ?? trimmedName);
        setEmail(data.email ?? '');
        if (data.phoneNumber) setPhoneNumber(data.phoneNumber);
        if (data.avatarUrl !== undefined && data.avatarUrl !== null) setAvatarUrl(data.avatarUrl);
        // Refresh the session user so the header/avatar reflect the change.
        // 0.6.18: ADOPT the server's uid — the spread above preserved a stale
        // login-era user object with uid undefined, so a customer whose
        // account predates the uid rollout never saw their UID chip even
        // though the VPS (once updated) returns it on every PATCH.
        setUser({
          ...user,
          fullName: data.fullName ?? user.fullName,
          email: data.email ?? undefined,
          phoneNumber: data.phoneNumber ?? user.phoneNumber,
          avatarUrl: data.avatarUrl ?? user.avatarUrl,
          uid: data.uid ?? user.uid,
        });
        toast.success(t('success'));
        return true;
      }
      if (res.status === 409) {
        const msg = String(data?.error || '');
        toast.error(msg.includes('email') ? t('emailTaken') : t('phoneNumberTaken'));
      } else {
        toast.error(data?.error ? apiErrorText(data.error, lang) : t('error'));
      }
      return false;
    } catch {
      toast.error(t('error'));
      return false;
    } finally {
      setSavingPersonalInfo(false);
    }
  };

  /**
   * Task 2-d parity — persist a freshly-uploaded avatar IMMEDIATELY (same
   * contract as the Settings page card): the preview confirm uploads, this
   * PATCH points the DB at the new blob, and ONLY THEN may the replaced
   * upload be deleted. Deferring to the card's Save button would leave the
   * stored avatarUrl pointing at a deleted file whenever the customer skips
   * Save. Returns true when the API accepted the new URL.
   */
  const activateAvatar = async (url: string): Promise<boolean> => {
    if (!user) return false;
    try {
      const res = await apiFetch('/api/user/profile', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id, avatarUrl: url }),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data) {
        markLocalAvatarMutation(); // shield the fresh avatar from the refresher
        setAvatarUrl(data.avatarUrl ?? url);
        // Refresh the session user so the header/avatar reflect the change.
        // 0.6.18: adopt data.uid (see handleSavePersonalInfo).
        setUser({ ...user, avatarUrl: data.avatarUrl ?? url, uid: data.uid ?? user.uid });
        return true;
      }
      return false;
    } catch {
      return false;
    }
  };

  const handleSaveSmsSettings = async () => {
    if (!user?.id) return;
    setSmsSettingsSaving(true);
    try {
      const res = await apiFetch('/api/user/profile', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id, reminderMinutes: reminderMinutesVal, smsNotificationsEnabled: smsNotifEnabled }),
      });
      // 0.6.18: adopt the authoritative response — the next mount used to
      // re-paint the STALE cached GET (soft invalidation) and looked like the
      // save "did not stick" until a manual page refresh.
      const data = await res.json().catch(() => null);
      if (res.ok) {
        if (typeof data?.reminderMinutes === 'number') setReminderMinutesVal(data.reminderMinutes);
        if (typeof data?.smsNotificationsEnabled === 'boolean') setSmsNotifEnabled(data.smsNotificationsEnabled);
        if (typeof data?.freeSmsCount === 'number') setSmsCount(data.freeSmsCount);
        toast.success(t('smsSaved'));
      } else toast.error(t('error'));
    } catch { toast.error(t('error')); } finally { setSmsSettingsSaving(false); }
  };

  const handleChangePassword = async () => {
    if (!user?.id) return;
    if (!currentPassword || !newPasswordVal || !confirmPasswordVal) { toast.error(t('requiredField')); return; }
    if (newPasswordVal !== confirmPasswordVal) { toast.error(t('passwordMismatch')); return; }
    if (newPasswordVal.length < 6) { toast.error(t('passwordMinLength')); return; }
    setChangePasswordLoading(true);
    try {
      const res = await apiFetch('/api/user/change-password', {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id, currentPassword, newPassword: newPasswordVal }),
      });
      if (res.ok) { toast.success(t('passwordChanged')); setCurrentPassword(''); setNewPasswordVal(''); setConfirmPasswordVal(''); }
      else {
        const data = await res.json();
        toast.error(res.status === 401 ? t('wrongCurrentPassword') : (data.error ? apiErrorText(data.error, lang) : t('error')));
      }
    } catch { toast.error(t('error')); } finally { setChangePasswordLoading(false); }
  };

  const handleDeleteAccount = async () => {
    if (!user?.id) return;
    setDeleteLoading(true);
    try {
      const res = await apiFetch('/api/user/delete-account', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id }),
      });
      if (res.ok) { toast.success(t('accountDeleted')); setDeleteDialogOpen(false); logout(); }
      else { const data = await res.json(); toast.error(data.error ? apiErrorText(data.error, lang) : t('deleteAccountError')); }
    } catch { toast.error(t('error')); } finally { setDeleteLoading(false); setDeleteConfirmText(''); }
  };

  const handlePurchaseSms = async (packId: string) => {
    // 0.6.135 — play edition: the manual (receipt-verification) purchase is a
    // payment flow — blocked at the source. The wallet UI hides the pack
    // buttons; this guard keeps the request unreachable regardless.
    // 0.6.171 — the guard uses the BUILD-TIME LITERAL (not the re-exported
    // const) so the bundler folds the branch and dead-code-eliminates the
    // whole purchase POST below from the play bundle.
    if (process.env.NEXT_PUBLIC_BLASTI_EDITION === 'play' || !IN_APP_PAYMENTS_ENABLED) {
      // 0.8.00 — silent return in Play builds: NO payment wording at all.
      return;
    }
    if (!user?.id) return;
    if (smsPurchasing) { toast.error(t('smsAlreadyPurchasing')); return; }
    setSmsPurchasing(true);
    setSmsPurchasingPackId(packId);
    try {
      const res = await apiFetch('/api/sms/purchase', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ packId, userId: user.id }),
      });
      if (res.ok) {
        const data = await res.json();
        toast.success(`${t('smsPurchaseSuccess')} — ${t('newBalance')}: ${data.newBalance}`);
        setPurchasedSms((prev) => prev + parseInt(packId, 10));
        await fetchProfile();
      } else if (res.status === 429) { toast.error(t('smsAlreadyPurchasing')); }
      else { const data = await res.json(); toast.error(data.error ? apiErrorText(data.error, lang) : t('smsPurchaseFailed')); }
    } catch { toast.error(t('smsPurchaseFailed')); } finally { setSmsPurchasing(false); setSmsPurchasingPackId(null); }
  };

  const totalAvailable = smsCount + purchasedSms;
  const totalPercent = totalAvailable > 0 ? Math.min(100, (smsCount / totalAvailable) * 100) : 0;

  const handleToggleNotifPref = (key: keyof NotifPrefs) => {
    setNotifPrefs((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  return {
    // Store
    user, setUser, logout, t, lang,
    // Phone
    phoneNumber, savingPhone, setPhoneNumber, handleSavePhone,
    // Personal info (name/email/avatar — Task 82)
    fullName, setFullName, email, setEmail, avatarUrl, setAvatarUrl,
    savingPersonalInfo, handleSavePersonalInfo,
    activateAvatar,
    // Notif prefs
    notifPrefs, notifLoading, notifSaving, handleToggleNotifPref, saveNotifPrefs,
    // Delete account
    deleteDialogOpen, setDeleteDialogOpen, deleteConfirmText, setDeleteConfirmText, deleteLoading, handleDeleteAccount,
    // Change password
    currentPassword, setCurrentPassword, newPasswordVal, setNewPasswordVal, confirmPasswordVal, setConfirmPasswordVal, changePasswordLoading, handleChangePassword,
    // SMS settings
    reminderMinutesVal, setReminderMinutesVal, smsNotifEnabled, setSmsNotifEnabled, smsSettingsSaving, handleSaveSmsSettings, smsCount,
    // SMS wallet
    purchasedSms, totalAvailable, totalPercent, smsPurchasing, smsPurchasingPackId, handlePurchaseSms,
    // Purchase history
    purchaseHistory, purchaseHistoryLoading, smsStatsData,
    // Stats
    queueStats, statsLoading,
    // Language & theme
    handleLanguageChange,
  };
}
