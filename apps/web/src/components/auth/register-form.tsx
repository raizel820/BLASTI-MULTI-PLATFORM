'use client'
import { apiFetch } from '@/lib/api-fetch';;
import { APP_VERSION } from '@/lib/version';

import { useState, useMemo, useRef, useCallback, useEffect } from 'react';
import { adoptLocalLanguagePreference } from '@/hooks/use-language'
import { type TranslationKeys } from '@/i18n';;
import { useAppStore } from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { useUpload } from '@/hooks/use-upload';
import { apiErrorText } from '@/lib/api-error-i18n';
import { getProxiedUrl } from '@/lib/utils';
import { PRESET_AVATARS, presetAvatarPath } from '@/components/auth/preset-avatars';
import { setNativeSessionToken } from '@/lib/api-client';
import { usePlatform } from '@/hooks/use-platform';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardFooter, CardHeader, CardTitle } from '@/components/ui/card';
import { Label } from '@/components/ui/label';
// Select removed - using custom role selector cards
import { LanguageSwitcher } from '@/components/shared/language-switcher';
import { ThemeToggle } from '@/components/shared/theme-toggle';
// Task 5-a — mandatory two-checkbox legal consent (role User Agreement +
// Privacy Policy, each with a "View document" versioned viewer).
import { LegalConsentBlock } from '@/components/legal/legal-consent';
import { ArrowLeft, ArrowRight, Loader2, Eye, EyeOff, UserPlus, Shield, Camera, Check, CircleDot, X, AlertCircle, Users, WifiOff, MapPin, Clock, Bell } from 'lucide-react';
import { toast } from 'sonner';
import { motion, AnimatePresence } from 'framer-motion';
// 0.6.60 — FIELD-INCIDENT fix: client-side Algerian phone normalization +
// validation. Previously ANY bad format flew to the cloud, got a 400 on a
// tiny inline label the user never noticed, burned the register rate-limit
// bucket, and ended in a blind "Too many requests" lockout.
import { canonicalDZPhone, isValidDZPhone } from '@/lib/phone';
import type { UserRole } from '@/store/use-app-store';
import {
  VerificationStep,
  type VerificationPending,
  type VerificationTargets,
  type VerificationDev,
  type VerificationSuccess,
} from './verification-step';
// Task 5 — Algeria address selectors (58 wilayas + their communes).
import {
  WilayaSelect,
  CommuneSelect,
  composeLocationLabel,
} from '@/components/shared/algeria-location-selects';

// FloatingInput component defined OUTSIDE RegisterForm to prevent remounting on state changes
function FloatingInput({ id, label, type = 'text', value, onChange, onFocus, onBlur, placeholder, dir, prefix, suffix, children, hasToggle, toggleVisible, onToggle, focusedField, error, autoComplete }: {
  id: string;
  label: string;
  type?: string;
  value: string;
  onChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  onFocus: () => void;
  onBlur: () => void;
  placeholder?: string;
  dir?: string;
  prefix?: React.ReactNode;
  suffix?: React.ReactNode;
  children?: React.ReactNode;
  hasToggle?: boolean;
  toggleVisible?: boolean;
  onToggle?: () => void;
  focusedField: string | null;
  error?: string | null;
  autoComplete?: string;
}) {
  const isActive = focusedField === id || value.length > 0;
  const hasError = !!error;
  return (
    <div className="relative space-y-1">
      <div className={`relative flex items-center rounded-xl border transition-colors duration-200 ${
        hasError
          ? 'border-red-400 ring-2 ring-red-500/20 bg-white dark:bg-gray-900 shadow-sm'
          : focusedField === id
            ? 'border-emerald-400 ring-2 ring-emerald-500/20 dark:ring-emerald-400/20 bg-white dark:bg-gray-900 shadow-sm'
            : 'border-gray-200 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-800/50'
      }`}>
        {prefix && <div className="ps-3.5 flex-shrink-0">{prefix}</div>}
        <div className="relative flex-1">
          <input
            id={id}
            type={type}
            value={value}
            onChange={onChange}
            onFocus={onFocus}
            onBlur={onBlur}
            placeholder={isActive ? placeholder : ' '}
            dir={dir}
            className={`peer h-12 w-full bg-transparent px-3.5 text-base text-foreground outline-none placeholder:text-muted-foreground/60 ${prefix ? 'ps-0' : ''} ${hasToggle ? 'pe-10' : ''}`}
            autoComplete={autoComplete ?? (type === 'password' ? 'new-password' : id === 'reg-username' ? 'username' : undefined)}
          />
          <label
            htmlFor={id}
            className={`pointer-events-none absolute transition-all duration-200 ease-out ${
              isActive
                ? `top-1.5 text-[10px] font-semibold ${hasError ? 'text-red-500 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400'}`
                : 'top-1/2 -translate-y-1/2 text-sm text-muted-foreground'
            } ${prefix ? 'start-3.5' : 'start-3.5'}`}
          >
            {label}
          </label>
        </div>
        {hasToggle && toggleVisible !== undefined && onToggle && (
          <button
            type="button"
            onClick={onToggle}
            className="absolute end-3 top-1/2 -translate-y-1/2 text-muted-foreground hover:text-foreground transition-colors p-1"
            tabIndex={-1}
          >
            {toggleVisible ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
          </button>
        )}
        {suffix && <div className="pe-3.5 flex-shrink-0">{suffix}</div>}
      </div>
      {/* Inline error message */}
      <AnimatePresence>
        {hasError && (
          <motion.div
            initial={{ opacity: 0, height: 0, y: -4 }}
            animate={{ opacity: 1, height: 'auto', y: 0 }}
            exit={{ opacity: 0, height: 0, y: -4 }}
            transition={{ duration: 0.2 }}
            className="overflow-hidden"
          >
            <div className="flex items-center gap-1.5 px-1 pt-0.5">
              <AlertCircle className="h-3 w-3 text-red-500 flex-shrink-0" />
              <span className="text-[11px] text-red-500 dark:text-red-400 leading-tight">{error}</span>
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

const STEPS = [
  { id: 1, label: 'account', labelKey: 'account' as const },
  { id: 2, label: 'profile', labelKey: 'fullName' as const },
  { id: 3, label: 'confirm', labelKey: 'confirm' as const },
];

// Task 22: email is now REQUIRED at registration (verified via OTP afterwards).
// Local trilingual copy for the new email field errors — the global i18n
// dictionaries are intentionally not modified (same pattern as the desktop
// agency login page).
const EMAIL_FIELD_COPY = {
  ar: {
    required: 'البريد الإلكتروني مطلوب',
    invalid: 'صيغة البريد الإلكتروني غير صحيحة',
  },
  fr: {
    required: 'L’adresse e-mail est requise',
    invalid: 'Format d’adresse e-mail invalide',
  },
  en: {
    required: 'Email is required',
    invalid: 'Invalid email address format',
  },
} as const;

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function isValidEmail(email: string): boolean {
  return EMAIL_REGEX.test(email);
}

// ─── Task 24/78 — preset profile icons ──────────────────────────────────────
// The twelve PEOPLE avatars live in ONE place (preset-avatars.ts) together
// with their canonical shared paths (0.6.38: the stored value is the static
// path served by every api — no upload, no per-user copy). This form imports
// them; the previously inlined duplicate (byte-identical, but a drift
// hazard) is gone.

// ─── Task 23: local trilingual UI copy for the new register UI ─────────────
// (global i18n dictionaries intentionally untouched — same pattern as
// EMAIL_FIELD_COPY above)

const REGISTER_UI_COPY = {
  ar: {
    profilePhoto: 'الصورة الشخصية',
    optional: 'اختياري',
    uploadPhoto: 'تحميل صورة',
    changePhoto: 'تغيير الصورة',
    orPickIcon: 'أو اختر صورة شخصية جاهزة:',
    pickIconAria: 'اختيار الصورة الشخصية',
    sizeHint: 'حتى 2 ميغابايت · JPG · PNG · GIF · WEBP',
    brandTaglineAgency: 'إدارة الطوابير ببساطة',
    brandTaglineCustomer: 'طابورك في جيبك',
    headlineAgency: 'نظام طوابير متكامل لوكالتك',
    headlineCustomer: 'لا تقف في الطابور — احجز دورك من أي مكان',
    subAgency: 'أنشئ حساب وكالتك، أكّد بريدك ورقم هاتفك، وابدأ خدمة عملائك في دقائق.',
    subCustomer: 'انضم إلى قوائم الانتظار عن بُعد، تابع دورك مباشرة، واستلم تنبيهًا قبل تمامه.',
    bulletsAgency: [
      { title: 'إدارة الطابور لحظة بلحظة', desc: 'قائمة انتظار مباشرة على كل أجهزتك وفروعك' },
      { title: 'يعمل بدون إنترنت', desc: 'بلاصتي أوفلاين-أولاً — تستمر في العمل دائمًا' },
      { title: 'إشعارات SMS وواتساب', desc: 'عملاؤك يعرفون دورهم قبل تمامه' },
    ],
    bulletsCustomer: [
      { title: 'انضم من أي مكان', desc: 'لا حاجة للتواجد في المكان — احجز دورك عن بُعد' },
      { title: 'تتبّع دورك مباشرة', desc: 'اعرف موعد دورك في الوقت الحقيقي على أي جهاز' },
      { title: 'تنبيه قبل دورك', desc: 'إشعارات SMS وواتساب قبل اقتراب دورك' },
    ],
    trustLine: 'بياناتك تبقى خاصة ومحمية',
  },
  fr: {
    profilePhoto: 'Photo de profil',
    optional: 'Facultatif',
    uploadPhoto: 'Téléverser une photo',
    changePhoto: 'Changer la photo',
    orPickIcon: 'Ou choisissez un avatar prêt à l’emploi :',
    pickIconAria: 'Choisir un avatar',
    sizeHint: 'Jusqu’à 2 Mo · JPG · PNG · GIF · WEBP',
    brandTaglineAgency: 'La gestion des files, en toute simplicité',
    brandTaglineCustomer: 'Votre file d’attente, dans votre poche',
    headlineAgency: 'Le système de files d’attente complet pour votre agence',
    headlineCustomer: 'Ne faites plus la queue — réservez votre tour de n’importe où',
    subAgency: 'Créez le compte de votre agence, vérifiez votre e-mail et votre téléphone, et servez vos clients en quelques minutes.',
    subCustomer: 'Rejoignez les files d’attente à distance, suivez votre tour en direct et recevez une alerte avant qu’il n’arrive.',
    bulletsAgency: [
      { title: 'Gestion de file en temps réel', desc: 'Une liste d’attente en direct sur tous vos appareils et agences' },
      { title: 'Fonctionne sans internet', desc: 'BLASTI est hors ligne d’abord — votre agence ne s’arrête jamais' },
      { title: 'Alertes SMS et WhatsApp', desc: 'Vos clients savent toujours quand leur tour approche' },
    ],
    bulletsCustomer: [
      { title: 'Rejoignez de n’importe où', desc: 'Pas besoin d’être sur place — prenez votre place à distance' },
      { title: 'Suivi du tour en direct', desc: 'Sachez exactement quand votre tour arrive, sur n’importe quel appareil' },
      { title: 'Rappel avant votre tour', desc: 'Notifications SMS et WhatsApp à l’approche de votre tour' },
    ],
    trustLine: 'Vos données restent privées et protégées',
  },
  en: {
    profilePhoto: 'Profile photo',
    optional: 'Optional',
    uploadPhoto: 'Upload a photo',
    changePhoto: 'Change photo',
    orPickIcon: 'Or pick a ready-made avatar:',
    pickIconAria: 'Pick avatar',
    sizeHint: 'Up to 2MB · JPG · PNG · GIF · WEBP',
    brandTaglineAgency: 'Queue management, simplified',
    brandTaglineCustomer: 'Your queue, in your pocket',
    headlineAgency: 'The complete queue system for your agency',
    headlineCustomer: 'Skip the queue — book your turn from anywhere',
    subAgency: 'Create your agency account, verify your email and phone, and start serving customers in minutes.',
    subCustomer: 'Join waiting lists remotely, track your turn live, and get notified before it is your time.',
    bulletsAgency: [
      { title: 'Realtime queue management', desc: 'A live waiting list across all your devices and branches' },
      { title: 'Works without internet', desc: 'BLASTI is offline-first — your agency never stops' },
      { title: 'SMS & WhatsApp alerts', desc: 'Your customers always know when their turn is near' },
    ],
    bulletsCustomer: [
      { title: 'Join from anywhere', desc: 'No need to be there in person — take your place remotely' },
      { title: 'Live turn tracking', desc: 'Know exactly when your turn is coming, on any device' },
      { title: 'Reminder before your turn', desc: 'SMS & WhatsApp notifications as your turn approaches' },
    ],
    trustLine: 'Your data stays private and secure',
  },
} as const;

function getPasswordStrength(password: string): { score: number; label: string; labelKey: string; color: string; bgColor: string; textColor: string } {
  let score = 0;
  if (password.length >= 6) score++;
  if (password.length >= 10) score++;
  if (/[A-Z]/.test(password)) score++;
  if (/[0-9]/.test(password)) score++;
  if (/[^A-Za-z0-9]/.test(password)) score++;

  if (score <= 1) return { score: 20, label: 'Weak', labelKey: 'weak', color: 'bg-red-500', bgColor: 'bg-red-100 dark:bg-red-900/30', textColor: 'text-red-500' };
  if (score <= 2) return { score: 40, label: 'Fair', labelKey: 'fair', color: 'bg-orange-500', bgColor: 'bg-orange-100 dark:bg-orange-900/30', textColor: 'text-orange-500' };
  if (score <= 3) return { score: 60, label: 'Good', labelKey: 'good', color: 'bg-yellow-500', bgColor: 'bg-yellow-100 dark:bg-yellow-900/30', textColor: 'text-yellow-500' };
  if (score <= 4) return { score: 80, label: 'Strong', labelKey: 'strong', color: 'bg-emerald-500', bgColor: 'bg-emerald-100 dark:bg-emerald-900/30', textColor: 'text-emerald-500' };
  return { score: 100, label: 'Very Strong', labelKey: 'veryStrong', color: 'bg-emerald-600', bgColor: 'bg-emerald-100 dark:bg-emerald-900/30', textColor: 'text-emerald-600' };
}

// Username availability check with debounce
function useUsernameAvailability(username: string, pendingToken?: string | null) {
  const [status, setStatus] = useState<'idle' | 'checking' | 'available' | 'taken' | 'error'>('idle');
  const abortRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const checkUsername = useCallback(async (name: string, token?: string | null) => {
    // Cancel any pending request
    if (abortRef.current) abortRef.current.abort();
    if (debounceRef.current) clearTimeout(debounceRef.current);

    if (!name || name.trim().length < 3) {
      setStatus('idle');
      return;
    }

    // Debounce: 500ms
    setStatus('checking');
    debounceRef.current = setTimeout(async () => {
      const controller = new AbortController();
      abortRef.current = controller;

      try {
        // 0.6.54 — in-flight signups hold usernames too; the registrant's OWN
        // pending row (staged token) must never block their own re-checks.
        const params = new URLSearchParams({ username: name.trim() });
        if (token) params.set('pendingToken', token);
        const res = await apiFetch(`/api/auth/check-username?${params.toString()}`, {
          signal: controller.signal,
        });

        if (controller.signal.aborted) return;

        // Task 23 fix: apiFetch NEVER throws — an unreachable/404 API returns
        // an ok:false response whose body has no `available` field. The old
        // code treated that as "taken", wrongly blocking registration on any
        // API hiccup. Only a real 200 with a boolean decides availability.
        let data: { available?: boolean } | null = null;
        try { data = await res.json(); } catch { data = null; }

        if (res.ok && data && typeof data.available === 'boolean') {
          setStatus(data.available ? 'available' : 'taken');
        } else {
          setStatus('error');
        }
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') return;
        setStatus('error');
      }
    }, 500);
  }, []);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      if (abortRef.current) abortRef.current.abort();
      if (debounceRef.current) clearTimeout(debounceRef.current);
    };
  }, []);

  return { status, checkUsername };
}

export function RegisterForm() {
  const setUser = useAppStore((s) => s.setUser);
  const setView = useAppStore((s) => s.setView);
  const goBack = useAppStore((s) => s.goBack);
  const setSessionToken = useAppStore((s) => s.setSessionToken);
  const { t, lang } = useLanguage();
  // The DESKTOP app serves agencies only → register as an agency account there.
  // The MOBILE app is customer-first: it defaults to CUSTOMER but still shows
  // the agency role card so agencies can sign up from the phone too.
  const { platform } = usePlatform();
  const isDesktopNative = platform.isElectron;
  // Local email-field error copy (trilingual — same as the desktop page).
  const emailCopy = EMAIL_FIELD_COPY[lang === 'ar' ? 'ar' : lang === 'fr' ? 'fr' : 'en'];
  // Task 23: local copy for the redesigned UI (brand panel, avatar picker).
  const ui = REGISTER_UI_COPY[lang === 'ar' ? 'ar' : lang === 'fr' ? 'fr' : 'en'];
  const [step, setStep] = useState(1);
  const [username, setUsername] = useState('');
  const [email, setEmail] = useState('');
  const [fullName, setFullName] = useState('');
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [phoneNumber, setPhoneNumber] = useState('');
  const [role, setRole] = useState<UserRole>(isDesktopNative ? 'AGENCY_OWNER' : 'CUSTOMER');

  // 0.7.00 PDP MODE — the register form reads the platform flag (public GET
  // /api/pdp-mode) and switches signups to the minimal form:
  // username + password + wilaya + commune ONLY (no name/email/phone, no OTP
  // step — the server creates the account immediately under the mode).
  // 0.7.13 FIX — the mode applies to AGENCY_OWNER signups too (the agency
  // account carries COMMERCIAL identity only; the natural-person owner data
  // is never collected). The old CUSTOMER-only condition kept showing the
  // personal fields for agency owners while the server silently discarded
  // the values.
  const [pdpModeEnabled, setPdpModeEnabled] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await apiFetch('/api/pdp-mode');
        const data = await res.json();
        if (!cancelled && data?.success) setPdpModeEnabled(!!data.enabled);
      } catch { /* mode unreadable → normal form */ }
    })();
    return () => { cancelled = true; };
  }, []);
  const pdpSignupActive = pdpModeEnabled && (role === 'CUSTOMER' || role === 'AGENCY_OWNER');
  const [adminCode, setAdminCode] = useState('');
  // Task 5 — optional Algeria address: wilaya = two-digit official code,
  // commune = baladiya LATIN name (the canonical form the API stores).
  const [wilayaCode, setWilayaCode] = useState('');
  const [communeName, setCommuneName] = useState('');
  const [loading, setLoading] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [showConfirm, setShowConfirm] = useState(false);
  const [agreeTerms, setAgreeTerms] = useState(false);
  const [focusedField, setFocusedField] = useState<string | null>(null);
  const [avatarPreview, setAvatarPreview] = useState<string | null>(null);
  const avatarInputRef = useRef<HTMLInputElement>(null);
  // Task 78 — captures the settled upload URL immediately (see avatarValue).
  const uploadedAvatarUrlRef = useRef<string | null>(null);
  // Task 23: the chosen preset icon (a data URI) — mutually exclusive with an
  // uploaded file. avatarValue (below) is what actually gets sent.
  const [selectedPreset, setSelectedPreset] = useState<string | null>(null);

  // Task 22-b: pending OTP verification after register/login — when set, the
  // card renders the shared VerificationStep instead of the wizard steps.
  const [verificationData, setVerificationData] = useState<{
    verificationToken: string;
    pending: VerificationPending;
    targets?: VerificationTargets | null;
    dev?: VerificationDev | null;
  } | null>(null);

  // 0.6.54 — STAGED registration: the account is created ONLY after the
  // email/phone OTP step completes. When the user goes back from the OTP
  // step to fix a typo (e.g. a wrong email), the staged token is KEPT here
  // so the re-submit UPDATES the same pending signup: no orphan account, no
  // "already registered" dead end, and re-issued codes for the edited
  // contact arrive instantly (no cooldown).
  const [pendingRegToken, setPendingRegToken] = useState<string | null>(null);

  // Inline field errors
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  // Username availability
  const { status: usernameStatus, checkUsername } = useUsernameAvailability(username, pendingRegToken);

  const avatarUpload = useUpload({
    type: 'avatar',
    maxSize: 2 * 1024 * 1024,
    accept: ['image/jpeg', 'image/png', 'image/gif', 'image/webp'],
    onSuccess: (result) => {
      uploadedAvatarUrlRef.current = result.url;
      setSelectedPreset(null);
      // 0.6.18: keep the LOCAL preview (blob/data URL) — swapping to the
      // remote URL blanks the circle when the cleartext image fails to paint.
      setAvatarPreview((prev) => prev ?? getProxiedUrl(result.url));
      toast.success(t('avatarUpdated' as any));
    },
    onError: (error) => {
      if (error !== 'Upload cancelled') {
        toast.error(apiErrorText(error, lang));
      }
      // Round 15: KEEP the local object-URL preview when an upload fails —
      // clearing it here is what made the chosen photo "never show in the
      // preview" whenever the (previously cloud-only) upload errored. The
      // user still sees their picked photo; the toast explains the failure
      // and avatarValue simply omits the avatar unless the upload succeeds.
    },
  });

  // The avatar that gets sent to the API: an uploaded file URL wins over a
  // picked preset icon. Computed INSIDE handleRegister (Task 78 — react-hooks
  // refs rule: ref.current must not be read during render): the ref captures
  // the settled upload result immediately, so a fast “Create account” tap
  // while the photo is still uploading never silently drops the avatar.

  const handleAvatarChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setSelectedPreset(null);
    uploadedAvatarUrlRef.current = null;
    setAvatarPreview(URL.createObjectURL(file));
    const result = await avatarUpload.upload(file);
    if (result?.url) uploadedAvatarUrlRef.current = result.url;
  };

  // Task 23: pick a preset profile icon instead of uploading a photo.
  // 0.6.38 — NO upload happens: the submitted value is the preset's shared
  // static path (presetAvatarPath, derived at submit), the preview keeps the
  // instant inline data URI. The server serves every preset through the
  // regular /api/upload/file/avatar/… namespace on all platforms.
  const handlePresetSelect = (uri: string) => {
    avatarUpload.reset();
    uploadedAvatarUrlRef.current = null;
    setSelectedPreset(uri);
    setAvatarPreview(uri);
  };

  const handleAvatarRemove = () => {
    avatarUpload.reset();
    uploadedAvatarUrlRef.current = null;
    setSelectedPreset(null);
    setAvatarPreview(null);
  };

  const passwordStrength = useMemo(() => getPasswordStrength(password), [password]);

  // Validate step 1 fields
  const validateStep1 = useCallback((): boolean => {
    const errors: Record<string, string> = {};

    if (!username.trim()) {
      errors.username = t('fieldRequired' as any);
    } else if (username.trim().length < 3) {
      errors.username = t('usernameMinLength');
    } else if (usernameStatus === 'taken') {
      errors.username = t('usernameTaken');
    }

    // Task 22: email is required (it will be verified via OTP)
    // 0.7.00 PDP — under the Personal Data Protection Mode the email is NOT
    // collected at all (the server creates the account immediately, no OTP).
    const trimmedEmail = email.trim();
    if (!pdpSignupActive) {
      if (!trimmedEmail) {
        errors.email = emailCopy.required;
      } else if (!isValidEmail(trimmedEmail)) {
        errors.email = emailCopy.invalid;
      }
    }

    if (!password) {
      errors.password = t('fieldRequired' as any);
    } else if (password.length < 6) {
      errors.password = t('passwordMinLength');
    }

    if (!confirmPassword) {
      errors.confirmPassword = t('fieldRequired' as any);
    } else if (password !== confirmPassword) {
      errors.confirmPassword = t('passwordMismatch');
    }

    setFieldErrors(errors);
    return Object.keys(errors).length === 0;
  }, [username, email, emailCopy, password, confirmPassword, usernameStatus, pdpSignupActive, t]);

  // Validate step 2 fields
  const validateStep2 = useCallback((): boolean => {
    const errors: Record<string, string> = {};

    // 0.7.00 PDP — no real name or phone is collected under the mode.
    if (!pdpSignupActive) {
      if (!fullName.trim()) {
        errors.fullName = t('fieldRequired' as any);
      }
      const canonicalPhone = canonicalDZPhone(phoneNumber);
      if (!phoneNumber.trim()) {
        errors.phoneNumber = t('fieldRequired' as any);
      } else if (!canonicalPhone || !isValidDZPhone(phoneNumber)) {
        errors.phoneNumber = t('phoneInvalid' as any);
      }
    }

    setFieldErrors(errors);
    return Object.keys(errors).length === 0;
  }, [fullName, phoneNumber, pdpSignupActive, t]);

  // Clear field error when user types
  const clearFieldError = useCallback((field: string) => {
    setFieldErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  }, []);

  const handleRegister = async () => {
    // Task 78 — never submit while the avatar upload is still in flight:
    // the account would be created without the photo (placeholder avatar).
    if (avatarUpload.uploading) {
      toast.error(t('photoStillUploading' as TranslationKeys));
      return;
    }

    // Full validation
    const errors: Record<string, string> = {};

    if (!username.trim() || username.trim().length < 3) {
      errors.username = t('usernameMinLength');
    } else if (usernameStatus === 'taken') {
      errors.username = t('usernameTaken');
    }

    // Task 22: email is required (it will be verified via OTP)
    // 0.7.12 PDP FIX — under the mode NO personal field is collected: the
    // email/fullName/phone requirements are skipped (the fields are hidden
    // and the payload omits them — the server's PDP schema accepts exactly
    // that). The old unconditional checks dead-ended every PDP signup with
    // "email required" against a field that does not exist.
    const trimmedEmail = email.trim();
    if (!pdpSignupActive) {
      if (!trimmedEmail) {
        errors.email = emailCopy.required;
      } else if (!isValidEmail(trimmedEmail)) {
        errors.email = emailCopy.invalid;
      }

      if (!fullName.trim()) {
        errors.fullName = t('fieldRequired' as any);
      }

      // 0.6.60 — validate the phone EXACTLY like the server (after the same
      // normalization) BEFORE submitting: the request never fires with a bad
      // number, so no 400, no wasted rate-limit window, and the error is
      // unmissable (inline + toast).
      const canonicalPhone = canonicalDZPhone(phoneNumber);
      if (!phoneNumber.trim()) {
        errors.phoneNumber = t('fieldRequired' as any);
      } else if (!canonicalPhone || !isValidDZPhone(phoneNumber)) {
        errors.phoneNumber = t('phoneInvalid' as any);
      }
    }

    if (!password || password.length < 6) {
      errors.password = t('passwordMinLength');
    }

    if (password !== confirmPassword) {
      errors.confirmPassword = t('passwordMismatch');
    }

    if (!agreeTerms) {
      // Task 5-a — LegalConsentBlock requires BOTH documents (User Agreement
      // + Privacy Policy); the block shows the same requirement inline.
      toast.error(t('legalConsentRequiredBoth'));
      return;
    }

    if (Object.keys(errors).length > 0) {
      setFieldErrors(errors);
      if (errors.username || errors.email || errors.password || errors.confirmPassword) {
        setStep(1);
      } else if (errors.fullName || errors.phoneNumber) {
        setStep(2);
      }
      toast.error(t('pleaseFixErrors' as any));
      return;
    }

    setLoading(true);
    try {
      // Task 5-a — widened to string | boolean so the Law 18-07 consent
      // flag rides along with the string fields.
      const body: Record<string, string | boolean> = {
        username: username.trim(),
        password,
        role,
        // Law 18-07 consent gate — the server rejects the request unless
        // consent is explicit (gated above via the LegalConsentBlock).
        agreeTerms: true,
      };

      // 0.7.12 PDP FIX — the personal fields ride along ONLY in the normal
      // mode. Under the mode the payload carries username + password + role
      // + consent (+ optional wilaya/commune) and NOTHING else: the server
      // discards any personal value, so the minimal form never sends one.
      if (!pdpSignupActive) {
        body.fullName = fullName.trim();
        body.email = trimmedEmail;
        // 0.6.60 — canonical form (see canonicalDZPhone above).
        const canonicalPhone = canonicalDZPhone(phoneNumber);
        if (canonicalPhone) {
          body.phoneNumber = canonicalPhone;
        }
      }
      // NOTE: no agency code here BY DESIGN — the agency (and its code) is
      // chosen ONLY in the create-agency wizard after registration. An extra
      // code field here made users think they were reserving their code at
      // sign-up, then the wizard rejected the same code as "already used".
      // Task 23: uploaded photo URL OR the picked preset icon. 0.6.38 — a
      // preset submits its SHARED static path (presetAvatarPath — same bytes
      // served to everyone, no upload round-trip); unknown picks keep the
      // inline data URI (the API accepts ≤ 8KB ones for older clients).
      // 0.7.12 PDP — a profile photo is personal data: never sent under the
      // mode (the picker is hidden — a stale in-flight upload is dropped).
      if (!pdpSignupActive) {
        const presetPath = selectedPreset ? presetAvatarPath(selectedPreset) : null;
        const avatarValue = avatarUpload.url || uploadedAvatarUrlRef.current || presetPath || selectedPreset;
        if (avatarValue) { body.avatarUrl = avatarValue; }
      }

      // Task 5 — Algeria address selectors. When BOTH wilaya and commune are
      // chosen, the selection is handed to the create-agency wizard through
      // localStorage ('blasti:reg-location', one-shot prefill) regardless of
      // the chosen role. CUSTOMER accounts additionally persist the address
      // on their User row via the register payload (AGENCY_OWNER owners set
      // the agency's address in the wizard instead). Omitted when not chosen.
      if (wilayaCode && communeName) {
        try {
          localStorage.setItem('blasti:reg-location', JSON.stringify({ wilaya: wilayaCode, commune: communeName }));
        } catch { /* storage unavailable — the wizard prefill is simply skipped */ }
      }
      if (role === 'CUSTOMER') {
        if (wilayaCode) body.wilaya = wilayaCode;
        if (communeName) body.commune = communeName;
      }

      // 0.6.54 — continuation token: when this is a RE-submit of a staged
      // signup (user went back from the OTP step), the server updates the
      // SAME pending registration instead of colliding with it.
      if (pendingRegToken) {
        body.pendingToken = pendingRegToken;
      }

      const res = await apiFetch('/api/auth/register', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // 0.6.67 — the desktop local API's register proxy now retries its
        // cloud fetch (2×15s); the renderer budget must cover the whole
        // proxy run so the transparent retry lands as ONE user action.
        timeout: 35000,
        body: JSON.stringify(body),
      });

      const data = await res.json();

      // ── Task 22-b: the account requires email+phone OTP verification ──
      // 0.6.54 — the response STAGES the signup (no User row exists yet) and
      // carries a short-lived staged token. The session is issued by
      // POST /api/auth/verify once BOTH codes pass — only then is the real
      // account created.
      if (res.ok && data.requiresVerification && data.verificationToken) {
        setPendingRegToken(null);
        setVerificationData({
          verificationToken: data.verificationToken,
          pending: (data.pending ?? { email: true, phone: true }) as VerificationPending,
          targets: data.targets ?? null,
          dev: data.dev ?? null,
        });
        return;
      }

      if (res.ok && data.user) {
        setUser(adoptLocalLanguagePreference(data.user));

        // ── Establish the session from the registration response ──
        // LEGACY/DEFENSIVE PATH: kept for a cloud without the verification
        // enforcement (or a local/offline path) that still signs the user in
        // at registration time and returns an explicit session token.
        if (data.token) {
          // 0.6.20 fresh-signup fix — a JUST-CREATED account has no agency and
          // no server data: the desktop main process must NOT run the staged
          // workspace import (it played a fake "importing existing data"
          // process). The create-agency flow triggers the real import.
          setSessionToken(data.token, { freshSignup: true });
          try { setNativeSessionToken(data.token); } catch { /* non-native runtime */ }
        }

        setRegistrationSuccess(true);
        toast.success(t('registerSuccess'));
        // NOTE: the onboarding wizard is intentionally NOT fired here.
        // It must appear when the user enters the dashboard for the first
        // time AFTER creating their agency (see page.tsx trigger, gated on
        // user.agencyId) — previously it popped over the create-agency form
        // 300ms after registration, which buried the agency wizard.
      } else {
        // Map API errors to field errors (case-insensitive — 0.6.54 adds the
        // agency-phone wording which starts with "This phone number…").
        const errText = String(data.error || '');
        const errLower = errText.toLowerCase();
        // 0.6.66 — network-class failures (the desktop local API answers 503
        // CLOUD_UNREACHABLE; a dead local API surfaces as 'Failed to fetch')
        // get the localized needs-internet message instead of raw English.
        if (data.code === 'CLOUD_UNREACHABLE' || /unreachab|network|failed to fetch|timed out|offline/i.test(errText)) {
          toast.error(t('accountNeedsInternet'));
        } else if (errLower.includes('username')) {
          setFieldErrors((prev) => ({ ...prev, username: apiErrorText(errText, lang) }));
          toast.error(apiErrorText(errText, lang));
        } else if (errLower.includes('email')) {
          // 409 'Email already registered' → inline error on the email field
          setFieldErrors((prev) => ({ ...prev, email: apiErrorText(errText, lang) }));
          toast.error(apiErrorText(errText, lang));
        } else if (errLower.includes('phone')) {
          setFieldErrors((prev) => ({ ...prev, phoneNumber: apiErrorText(errText, lang) }));
          // 0.6.60 — the inline label alone was invisible in the field
          // incident; the toast makes the rejection unmissable.
          toast.error(apiErrorText(errText, lang));
        } else if (Number(data?.retryAfter) > 0) {
          // 0.6.60 — rate-limited: say HOW LONG instead of a bare error.
          const secs = Math.max(1, Math.ceil(Number(data.retryAfter)));
          toast.error(t('tooManyRequestsRetry' as any).replace('{seconds}', String(secs)), { duration: Math.min(12000, 4000 + secs * 1000) });
        } else {
          toast.error(errText ? apiErrorText(errText, lang) : t('error'));
        }
      }
    } catch {
      toast.error(t('error'));
    } finally {
      setLoading(false);
    }
  };

  // ── Task 22-b: OTP verification finished → session bootstrap ──
  // Reuses THIS form's own register success path: setUser → setSessionToken
  // (store: persistence + electronAPI.setCloudSyncAuth → blasti-auth.json +
  // sync engine auth + electronAPI.setLocalApiSession + local API token key)
  // → native session token → success animation.
  const handleVerificationSuccess = (result: VerificationSuccess) => {
    setUser(adoptLocalLanguagePreference(result.user) as any);
    // 0.6.20 fresh-signup fix — same as the direct-register path: skip the
    // desktop workspace import; the create-agency wizard owns it now.
    setSessionToken(result.token, { freshSignup: true });
    try { setNativeSessionToken(result.token); } catch { /* non-native runtime */ }
    setRegistrationSuccess(true);
    setVerificationData(null);
    setPendingRegToken(null);
    toast.success(t('registerSuccess'));
    // NOTE: onboarding is NOT dispatched here — it is gated on the user
    // having an agency and fires on first dashboard entry after agency
    // creation (page.tsx).
  };

  // Verification token expired/invalid → back to the login view (a fresh
  // login re-issues the OTPs and a new verification token).
  const handleVerificationTokenInvalid = () => {
    setVerificationData(null);
    setPendingRegToken(null);
    setView('login');
  };

  // Manual back from the verification step (header arrow or back link).
  // 0.6.54 — the staged token is KEPT: re-submitting after fixing the typo
  // updates the SAME pending signup (the account was never created, so
  // nothing needs cleaning up and nothing is locked).
  const handleVerificationBack = () => {
    setPendingRegToken(verificationData?.verificationToken ?? null);
    setVerificationData(null);
    setStep(3);
  };

  const goToNext = () => {
    if (step === 1) {
      if (!validateStep1()) return;
    }
    if (step === 2) {
      if (!validateStep2()) return;
    }
    setFieldErrors({});
    if (step < 3) setStep(step + 1);
  };

  const goToPrev = () => {
    setFieldErrors({});
    if (step > 1) setStep(step - 1);
  };

  const isFocused = focusedField !== null;

  const slideVariants = {
    enter: (direction: number) => ({
      x: direction > 0 ? 200 : -200,
      opacity: 0,
      scale: 0.96,
      rotateY: direction > 0 ? 5 : -5,
    }),
    center: { x: 0, opacity: 1, scale: 1, rotateY: 0 },
    exit: (direction: number) => ({
      x: direction > 0 ? -200 : 200,
      opacity: 0,
      scale: 0.96,
      rotateY: direction > 0 ? -5 : 5,
    }),
  };

  const [direction, setDirection] = useState(0);
  const [registrationSuccess, setRegistrationSuccess] = useState(false);

  // Username availability suffix component
  const usernameSuffix = useMemo(() => {
    if (usernameStatus === 'checking') {
      return <Loader2 className="h-4 w-4 text-muted-foreground animate-spin" />;
    }
    if (usernameStatus === 'available' && username.trim().length >= 3) {
      return (
        <motion.div initial={{ scale: 0 }} animate={{ scale: 1 }} transition={{ type: 'spring', stiffness: 400, damping: 15 }}>
          <Check className="h-4 w-4 text-emerald-500" />
        </motion.div>
      );
    }
    if (usernameStatus === 'taken') {
      return (
        <motion.div initial={{ scale: 0 }} animate={{ scale: 1 }} transition={{ type: 'spring', stiffness: 400, damping: 15 }}>
          <X className="h-4 w-4 text-red-500" />
        </motion.div>
      );
    }
    return null;
  }, [usernameStatus, username]);

  // Task 23: role-aware brand-panel content (desktop native → agency voice,
  // PC web → customer voice)
  const brandBullets = isDesktopNative ? ui.bulletsAgency : ui.bulletsCustomer;
  const brandTagline = isDesktopNative ? ui.brandTaglineAgency : ui.brandTaglineCustomer;
  const brandHeadline = isDesktopNative ? ui.headlineAgency : ui.headlineCustomer;
  const brandSub = isDesktopNative ? ui.subAgency : ui.subCustomer;
  const bulletIcons = isDesktopNative
    ? [Users, WifiOff, Bell]
    : [MapPin, Clock, Bell];

  return (
    <div className="min-h-dvh flex flex-col relative overflow-hidden">
      {/* Animated background gradient + dot-grid pattern */}
      <div className="absolute inset-0 -z-10">
        <motion.div
          animate={{ backgroundPosition: ['0% 0%', '100% 100%', '0% 0%'] }}
          transition={{ duration: 20, repeat: Infinity, ease: 'linear' }}
          className="absolute inset-0 bg-[length:400%_400%] bg-gradient-to-br from-emerald-50 via-teal-50 to-emerald-100/80 dark:from-gray-950 dark:via-gray-900 dark:to-emerald-950/25"
        />
        {/* Subtle dot-grid pattern */}
        <div
          className="absolute inset-0 opacity-[0.025] dark:opacity-[0.04]"
          style={{
            backgroundImage: `radial-gradient(circle at 1px 1px, currentColor 1px, transparent 0)`,
            backgroundSize: '28px 28px',
          }}
        />
        {/* Animated gradient orbs */}
        <motion.div
          animate={{ x: [0, 20, 0], y: [0, -15, 0] }}
          transition={{ duration: 12, repeat: Infinity, ease: 'easeInOut' }}
          className="absolute bottom-1/4 start-1/3 w-72 h-72 bg-emerald-200/30 dark:bg-emerald-800/15 rounded-full blur-3xl"
        />
        <motion.div
          animate={{ x: [0, -15, 0], y: [0, 20, 0] }}
          transition={{ duration: 16, repeat: Infinity, ease: 'easeInOut', delay: 3 }}
          className="absolute top-0 end-1/4 w-64 h-64 bg-teal-200/30 dark:bg-teal-800/15 rounded-full blur-3xl"
        />
        <motion.div
          animate={{ y: [0, -20, 0], x: [0, 10, 0] }}
          transition={{ duration: 8, repeat: Infinity, ease: 'easeInOut' }}
          className="absolute top-[40%] end-[20%] w-32 h-32 bg-cyan-200/20 dark:bg-cyan-800/10 rounded-full blur-2xl"
        />
      </div>

      {/* Top Bar */}
      <header className="w-full px-4 py-3 flex items-center justify-between relative z-10">
        <Button
          variant="ghost"
          size="icon"
          onClick={verificationData ? handleVerificationBack : step === 1 ? goBack : goToPrev}
          className="h-10 w-10"
        >
          <ArrowLeft className="h-5 w-5 rtl:rotate-180" />
        </Button>
        <div className="flex items-center gap-2">
          <motion.div
            initial={{ scale: 0 }}
            animate={{ scale: 1 }}
            transition={{ type: 'spring', stiffness: 300, damping: 20 }}
            className="h-12 w-12 rounded-xl overflow-hidden"
          >
            <img src="/logo.png" alt="BLASTI" width={48} height={48} className="h-full w-full object-contain" />
          </motion.div>
          <span className="font-bold bg-gradient-to-r from-emerald-700 to-teal-600 dark:from-emerald-400 dark:to-teal-300 bg-clip-text text-transparent">
            BLASTI
          </span>
        </div>
        <div className="flex items-center gap-1">
          <LanguageSwitcher />
          <ThemeToggle />
        </div>
      </header>

      {/* Register Form — Task 23: two-panel responsive layout. Phone/tablet
          keeps the centered single card; lg+ (desktop app & PC web) splits
          into a brand panel + a wider form card. */}
      <div className="flex-1 flex items-center justify-center px-4 py-4 lg:py-10 relative z-10">
        <motion.div
          initial={{ opacity: 0, y: 30 }}
          animate={{ opacity: 1, y: 0 }}
          transition={{ duration: 0.5, ease: 'easeOut' }}
          className="w-full max-w-md lg:max-w-6xl"
        >
          <div className="lg:grid lg:grid-cols-[1.05fr_minmax(0,560px)] lg:gap-12 lg:items-center">
            {/* ── Brand panel (desktop app & PC web only, lg+) ── */}
            <div className="hidden lg:flex flex-col gap-8 select-none">
              <div className="flex items-center gap-4">
                <div className="h-16 w-16 rounded-2xl overflow-hidden shadow-lg shadow-emerald-500/10 ring-1 ring-emerald-500/20 bg-white/70 dark:bg-white/10 p-1.5">
                  <img src="/logo.png" alt="BLASTI" width={64} height={64} className="h-full w-full object-contain" />
                </div>
                <div>
                  <p className="text-3xl font-extrabold bg-gradient-to-r from-emerald-700 to-teal-600 dark:from-emerald-400 dark:to-teal-300 bg-clip-text text-transparent">
                    BLASTI
                  </p>
                  <p className="text-sm text-muted-foreground font-medium">{brandTagline}</p>
                </div>
              </div>

              <div className="space-y-3">
                <h2 className="text-3xl xl:text-4xl font-extrabold leading-tight text-foreground">
                  {brandHeadline}
                </h2>
                <p className="text-base text-muted-foreground leading-relaxed max-w-md">
                  {brandSub}
                </p>
              </div>

              <ul className="space-y-4">
                {brandBullets.map((bullet, idx) => {
                  const BulletIcon = bulletIcons[idx] ?? Check;
                  return (
                    <li key={bullet.title} className="flex items-start gap-3.5">
                      <span className="mt-0.5 h-9 w-9 rounded-xl bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center shadow-md shadow-emerald-500/20 flex-shrink-0">
                        <BulletIcon className="h-4.5 w-4.5 text-white" />
                      </span>
                      <div>
                        <p className="text-sm font-semibold text-foreground">{bullet.title}</p>
                        <p className="text-xs text-muted-foreground leading-relaxed">{bullet.desc}</p>
                      </div>
                    </li>
                  );
                })}
              </ul>

              <div className="flex items-center gap-2 text-xs text-muted-foreground/80">
                <Shield className="h-4 w-4 text-emerald-500" />
                <span>{ui.trustLine}</span>
              </div>
            </div>

            {/* ── Form card column ── */}
            <div className="relative mx-auto w-full max-w-md lg:max-w-none">
              <div className="relative">
                {/* Clean neutral card frame (removed spinning conic neon border) */}
                <div className="absolute inset-0 rounded-2xl border border-border/80 bg-card shadow-sm pointer-events-none" />
                {/* Gradient glow behind card */}
                <div
                  className={`absolute -inset-1 rounded-2xl bg-gradient-to-br from-emerald-400/20 to-teal-400/20 dark:from-emerald-500/10 dark:to-teal-500/10 blur-xl transition-opacity duration-700 ${isFocused ? 'opacity-100' : 'opacity-0'}`}
                />
                <Card className="relative shadow-xl border-0 bg-white/95 dark:bg-gray-900/95 backdrop-blur-md z-10">
                  <CardHeader className="text-center pb-2">
                    <motion.div
                      initial={{ scale: 0.5, opacity: 0 }}
                      animate={{ scale: 1, opacity: 1 }}
                      transition={{ type: 'spring', stiffness: 260, damping: 20, delay: 0.1 }}
                      className="mx-auto mb-3 h-14 w-14 rounded-2xl bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center shadow-lg shadow-emerald-500/25"
                    >
                      <UserPlus className="h-7 w-7 text-white" />
                    </motion.div>
                    <CardTitle className="text-2xl font-bold text-foreground">
                      {t('register')}
                    </CardTitle>
                  </CardHeader>

                  {verificationData ? (
                    /* ── Task 22-b: OTP verification view (replaces the wizard) ── */
                    <CardContent className="pt-2 pb-8">
                      <VerificationStep
                        verificationToken={verificationData.verificationToken}
                        pending={verificationData.pending}
                        targets={verificationData.targets}
                        dev={verificationData.dev}
                        lang={lang}
                        onVerified={handleVerificationSuccess}
                        onTokenInvalid={handleVerificationTokenInvalid}
                        onBack={handleVerificationBack}
                      />
                    </CardContent>
                  ) : (<>
                  {/* Step Progress Indicator with gradient active state */}
                  <div className="px-6 pb-2">
                    <div className="flex items-center justify-between">
                      {STEPS.map((s, idx) => {
                        const stepState = s.id < step ? 'completed' : s.id === step ? 'active' : 'pending';
                        return (
                          <div key={s.id} className="flex items-center flex-1 last:flex-none">
                            <div className="flex flex-col items-center">
                              <motion.div
                                animate={{
                                  scale: stepState === 'active' ? [1, 1.08, 1] : 1,
                                }}
                                transition={stepState === 'active' ? { duration: 2, repeat: Infinity, ease: 'easeInOut' } : { duration: 0.3 }}
                                className={`relative h-9 w-9 rounded-full flex items-center justify-center transition-all duration-300 border-2 ${
                                  stepState === 'completed'
                                    ? 'bg-gradient-to-br from-emerald-500 to-teal-500 border-emerald-500 text-white shadow-md shadow-emerald-500/25'
                                    : stepState === 'active'
                                      ? 'border-emerald-400 dark:border-emerald-500 text-emerald-600 dark:text-emerald-400 shadow-lg shadow-emerald-500/15'
                                      : 'border-gray-300 dark:border-gray-600 text-gray-400 dark:text-gray-500'
                                }`}
                              >
                                {/* Gradient glow behind active step */}
                                {stepState === 'active' && (
                                  <motion.div
                                    animate={{ opacity: [0.3, 0.6, 0.3], scale: [1, 1.3, 1] }}
                                    transition={{ duration: 2, repeat: Infinity, ease: 'easeInOut' }}
                                    className="absolute inset-0 rounded-full bg-gradient-to-br from-emerald-400/40 to-teal-400/40 blur-md"
                                  />
                                )}
                                {stepState === 'completed' ? (
                                  <motion.div initial={{ scale: 0 }} animate={{ scale: 1 }} transition={{ type: 'spring', stiffness: 400, damping: 15 }} className="relative z-10">
                                    <Check className="h-4 w-4" />
                                  </motion.div>
                                ) : (
                                  <span className={`text-xs font-bold relative z-10 ${stepState === 'active' ? 'bg-gradient-to-r from-emerald-600 to-teal-600 dark:from-emerald-400 dark:to-teal-400 bg-clip-text text-transparent' : ''}`}>{s.id}</span>
                                )}
                              </motion.div>
                              <span className={`text-[10px] mt-1.5 font-semibold transition-colors duration-300 ${
                                stepState === 'active' ? 'text-emerald-600 dark:text-emerald-400' : stepState === 'completed' ? 'text-emerald-600 dark:text-emerald-400' : 'text-muted-foreground'
                              }`}>
                                {s.id === 1 ? t('account') || 'Account' :
                                 s.id === 2 ? t('fullName') || 'Profile' :
                                 t('confirm') || 'Confirm'}
                              </span>
                            </div>
                            {idx < STEPS.length - 1 && (
                              <div className="flex-1 mx-2 mb-5">
                                <div className="h-[3px] rounded-full transition-all duration-500 overflow-hidden bg-gray-200 dark:bg-gray-700">
                                  <motion.div
                                    initial={{ width: 0 }}
                                    animate={{ width: s.id < step ? '100%' : '0%' }}
                                    transition={{ duration: 0.5, ease: 'easeOut' }}
                                    className="h-full rounded-full bg-gradient-to-r from-emerald-500 via-teal-500 to-cyan-500"
                                  />
                                </div>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Task 24: no fixed-height inner scroll on phones — the card grows
                      naturally and the DOCUMENT scrolls (parity with login-form).
                      A nested 55vh scroll window swallowed fields below the fold
                      (username reachable, everything else clipped) and fought the
                      soft keyboard (vh never shrinks) + invisible overlay scrollbar. */}
                  <CardContent className="space-y-4 pt-2">
                    <AnimatePresence mode="wait" custom={direction}>
                      <motion.div
                        key={step}
                        custom={direction}
                        variants={slideVariants}
                        initial="enter"
                        animate="center"
                        exit="exit"
                        transition={{ duration: 0.3, ease: 'easeInOut' }}
                        className="space-y-4"
                      >
                        {/* Step 1: Account */}
                        {step === 1 && (
                          <div className="space-y-4 lg:space-y-5">
                            {/* Profile photo — upload OR preset icon (Task 23) */}
                            {/* 0.7.12 PDP — a profile photo is personal data:
                                the picker is hidden entirely under the mode
                                (nothing personal is collected or sent). */}
                            {!pdpSignupActive && (
                            <div className="space-y-2">
                              <div className="flex items-center justify-between">
                                <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{ui.profilePhoto}</Label>
                                <span className="text-[10px] text-muted-foreground/60">({ui.optional})</span>
                              </div>
                              <div className="flex flex-col sm:flex-row items-center sm:items-start gap-4 rounded-xl border border-gray-200 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-800/50 p-4">
                                <input
                                  ref={avatarInputRef}
                                  type="file"
                                  accept="image/jpeg,image/png,image/gif,image/webp"
                                  className="hidden"
                                  onChange={handleAvatarChange}
                                />
                                {/* Avatar circle */}
                                <div className="relative flex-shrink-0">
                                  {avatarPreview ? (
                                    <div className="relative">
                                      <img
                                        src={avatarPreview}
                                        alt="Avatar"
                                        className="h-20 w-20 rounded-full object-cover border-2 border-emerald-300 dark:border-emerald-700 shadow-md"
                                      />
                                      {avatarUpload.uploading && (
                                        <div className="absolute inset-0 rounded-full bg-black/40 flex items-center justify-center">
                                          <Loader2 className="h-5 w-5 text-white animate-spin" />
                                        </div>
                                      )}
                                      <button
                                        type="button"
                                        onClick={handleAvatarRemove}
                                        aria-label={t('removePhoto' as TranslationKeys)}
                                        className="absolute -top-1 -end-1 h-6 w-6 rounded-full bg-red-500 flex items-center justify-center shadow-md hover:bg-red-600 transition-colors"
                                      >
                                        <X className="h-3 w-3 text-white" />
                                      </button>
                                    </div>
                                  ) : (
                                    <motion.button
                                      type="button"
                                      whileHover={{ scale: 1.05 }}
                                      whileTap={{ scale: 0.95 }}
                                      onClick={() => avatarInputRef.current?.click()}
                                      className="relative h-20 w-20 rounded-full bg-gradient-to-br from-emerald-100 to-teal-100 dark:from-emerald-900/30 dark:to-teal-900/30 flex items-center justify-center border-2 border-dashed border-emerald-300 dark:border-emerald-700 group cursor-pointer"
                                    >
                                      <Camera className="h-6 w-6 text-emerald-500 group-hover:text-emerald-600 transition-colors" />
                                      <div className="absolute -bottom-1 -end-1 h-7 w-7 rounded-full bg-emerald-500 flex items-center justify-center shadow-md">
                                        <span className="text-[10px] text-white font-bold">+</span>
                                      </div>
                                    </motion.button>
                                  )}
                                </div>
                                {/* Upload link + preset icon grid */}
                                <div className="flex-1 w-full min-w-0 space-y-2">
                                  <button
                                    type="button"
                                    onClick={() => avatarInputRef.current?.click()}
                                    className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-600 dark:text-emerald-400 hover:underline underline-offset-2"
                                  >
                                    <Camera className="h-3.5 w-3.5" />
                                    {avatarPreview && !selectedPreset ? ui.changePhoto : ui.uploadPhoto}
                                  </button>
                                  <p className="text-[11px] text-muted-foreground">{ui.orPickIcon}</p>
                                  <div className="flex flex-wrap gap-1.5">
                                    {PRESET_AVATARS.map((uri, i) => (
                                      <motion.button
                                        key={i}
                                        type="button"
                                        whileHover={{ scale: 1.12 }}
                                        whileTap={{ scale: 0.9 }}
                                        onClick={() => handlePresetSelect(uri)}
                                        aria-label={`${ui.pickIconAria} ${i + 1}`}
                                        className={`h-8 w-8 rounded-full overflow-hidden flex-shrink-0 transition-shadow ${
                                          selectedPreset === uri
                                            ? 'ring-2 ring-emerald-500 ring-offset-2 dark:ring-offset-gray-900 shadow-md'
                                            : 'hover:ring-2 hover:ring-emerald-300 dark:hover:ring-emerald-700'
                                        }`}
                                      >
                                        <img src={uri} alt="" className="h-full w-full" />
                                      </motion.button>
                                    ))}
                                  </div>
                                  <p className="text-[10px] text-muted-foreground/60">{ui.sizeHint}</p>
                                </div>
                              </div>
                            </div>
                            )}

                            {/* Role Selector with gradient active state */}
                            <div className="space-y-1.5">
                              <Label className="text-xs font-semibold text-muted-foreground uppercase tracking-wider">{t('selectRole')}</Label>
                              <div className={`grid gap-2 ${isDesktopNative ? 'grid-cols-1' : 'grid-cols-2'}`}>
                                {([
                                  // Desktop serves agencies only — hide the
                                  // customer option there. Mobile keeps BOTH
                                  // cards (customer listed first).
                                  ...(isDesktopNative ? [] : [{ value: 'CUSTOMER' as UserRole, label: t('loginAsCustomer'), icon: '👤' }]),
                                  { value: 'AGENCY_OWNER' as UserRole, label: t('loginAsAgency'), sublabel: t('ownerRole'), icon: '🏢' },
                                ]).map((roleOption) => (
                                  <motion.button
                                    key={roleOption.value}
                                    type="button"
                                    whileHover={{ scale: 1.02 }}
                                    whileTap={{ scale: 0.98 }}
                                    onClick={() => setRole(roleOption.value)}
                                    className={`relative h-14 rounded-xl border-2 transition-all duration-300 flex flex-col items-center justify-center gap-0.5 overflow-hidden ${
                                      role === roleOption.value
                                        ? 'border-emerald-400 dark:border-emerald-500 shadow-lg shadow-emerald-500/20'
                                        : 'border-gray-200 dark:border-gray-700 hover:border-emerald-200 dark:hover:border-emerald-800'
                                    }`}
                                  >
                                    {/* Gradient background for active state */}
                                    {role === roleOption.value && (
                                      <motion.div
                                        layoutId="roleGradientBg"
                                        className="absolute inset-0 bg-gradient-to-br from-emerald-500 to-teal-500 opacity-10 dark:opacity-20"
                                        transition={{ type: 'spring', stiffness: 300, damping: 30 }}
                                      />
                                    )}
                                    <span className="text-base relative z-10">{roleOption.icon}</span>
                                    <span className={`text-[10px] sm:text-xs font-semibold relative z-10 leading-tight ${
                                      role === roleOption.value
                                        ? 'bg-gradient-to-r from-emerald-600 to-teal-600 dark:from-emerald-400 dark:to-teal-400 bg-clip-text text-transparent'
                                        : 'text-muted-foreground'
                                    }`}>{roleOption.label}</span>
                                    {roleOption.sublabel && (
                                      <span className={`text-[8px] relative z-10 ${
                                        role === roleOption.value ? 'text-emerald-500/70 dark:text-emerald-400/70' : 'text-muted-foreground/60'
                                      }`}>({roleOption.sublabel})</span>
                                    )}
                                  </motion.button>
                                ))}
                              </div>
                            </div>

                            {/* Account fields — ONE input per line at all sizes
                                (Task 31-A: two inputs per row looked cramped
                                inside the desktop form card) */}
                            {pdpSignupActive && (
                              <div className="rounded-xl border border-emerald-300/60 dark:border-emerald-800/60 bg-emerald-50/60 dark:bg-emerald-950/30 p-3 space-y-1">
                                <p className="text-xs font-bold text-emerald-800 dark:text-emerald-300">{t('pdpRegisterNote')}</p>
                                <p className="text-[11px] leading-5 text-muted-foreground">{t('pdpRegisterUsernameRule')}</p>
                              </div>
                            )}
                            <div className="grid grid-cols-1 gap-4">
                              {/* Username with availability check */}
                              <div className="space-y-1">
                                <FloatingInput
                                  id="reg-username"
                                  label={t('username')}
                                  value={username}
                                  onChange={(e) => {
                                    setUsername(e.target.value);
                                    clearFieldError('username');
                                    checkUsername(e.target.value, pendingRegToken);
                                  }}
                                  onFocus={() => setFocusedField('username')}
                                  onBlur={() => setFocusedField(null)}
                                  placeholder={t('username')}
                                  suffix={usernameSuffix}
                                  focusedField={focusedField}
                                  error={fieldErrors.username}
                                />
                                {/* Username availability status below field */}
                                <AnimatePresence>
                                  {usernameStatus === 'available' && username.trim().length >= 3 && !fieldErrors.username && (
                                    <motion.div
                                      initial={{ opacity: 0, y: -4 }}
                                      animate={{ opacity: 1, y: 0 }}
                                      exit={{ opacity: 0, y: -4 }}
                                      className="flex items-center gap-1.5 px-1"
                                    >
                                      <Check className="h-3 w-3 text-emerald-500" />
                                      <span className="text-[11px] text-emerald-500 font-medium">{t('usernameAvailable' as any)}</span>
                                    </motion.div>
                                  )}
                                  {usernameStatus === 'taken' && !fieldErrors.username && (
                                    <motion.div
                                      initial={{ opacity: 0, y: -4 }}
                                      animate={{ opacity: 1, y: 0 }}
                                      exit={{ opacity: 0, y: -4 }}
                                      className="flex items-center gap-1.5 px-1"
                                    >
                                      <X className="h-3 w-3 text-red-500" />
                                      <span className="text-[11px] text-red-500 font-medium">{t('usernameTaken')}</span>
                                    </motion.div>
                                  )}
                                </AnimatePresence>
                              </div>

                              {/* Email (Task 22: required — verified via OTP after register) */}
                              {/* 0.7.00 PDP — hidden entirely under the mode: no email
                                  is collected at all (server creates the account
                                  immediately, no OTP step follows). */}
                              {!pdpSignupActive && (
                              <FloatingInput
                                id="reg-email"
                                label={t('email')}
                                type="email"
                                value={email}
                                onChange={(e) => {
                                  setEmail(e.target.value);
                                  clearFieldError('email');
                                }}
                                onFocus={() => setFocusedField('email')}
                                onBlur={() => setFocusedField(null)}
                                placeholder="name@example.com"
                                dir="ltr"
                                autoComplete="email"
                                focusedField={focusedField}
                                error={fieldErrors.email}
                              />
                              )}

                              {/* Password + strength */}
                              <div className="space-y-1.5">
                                <FloatingInput
                                  id="reg-password"
                                  label={t('password')}
                                  type={showPassword ? 'text' : 'password'}
                                  value={password}
                                  onChange={(e) => {
                                    setPassword(e.target.value);
                                    clearFieldError('password');
                                  }}
                                  onFocus={() => setFocusedField('password')}
                                  onBlur={() => setFocusedField(null)}
                                  placeholder={t('password')}
                                  hasToggle
                                  toggleVisible={showPassword}
                                  onToggle={() => setShowPassword(!showPassword)}
                                  focusedField={focusedField}
                                  error={fieldErrors.password}
                                />
                                {/* Password Strength Indicator with gradient colors */}
                                <AnimatePresence>
                                  {password.length > 0 && (
                                    <motion.div
                                      initial={{ opacity: 0, height: 0 }}
                                      animate={{ opacity: 1, height: 'auto' }}
                                      exit={{ opacity: 0, height: 0 }}
                                      className="space-y-1.5 pt-1"
                                    >
                                      <div className="flex items-center gap-2">
                                        <div className="flex-1 h-2 rounded-full bg-gray-100 dark:bg-gray-800 overflow-hidden">
                                          <motion.div
                                            initial={{ width: 0 }}
                                            animate={{ width: `${passwordStrength.score}%` }}
                                            transition={{ duration: 0.4, ease: 'easeOut' }}
                                            className={`h-full rounded-full ${
                                              passwordStrength.score <= 40
                                                ? 'bg-gradient-to-r from-red-500 to-orange-500'
                                                : passwordStrength.score <= 60
                                                  ? 'bg-gradient-to-r from-amber-400 to-yellow-500'
                                                  : 'bg-gradient-to-r from-emerald-500 via-teal-500 to-cyan-500'
                                            }`}
                                          />
                                        </div>
                                        <span className={`text-[10px] font-semibold min-w-[70px] text-end ${passwordStrength.textColor}`}>
                                          {t(passwordStrength.labelKey as any)}
                                        </span>
                                      </div>
                                      {/* Strength criteria indicators with gradient */}
                                      <div className="flex gap-1.5 flex-wrap">
                                        {[
                                          { test: password.length >= 6, key: 'minChars' },
                                          { test: /[A-Z]/.test(password), key: 'uppercase' },
                                          { test: /[0-9]/.test(password), key: 'number' },
                                          { test: /[^A-Za-z0-9]/.test(password), key: 'specialChar' },
                                        ].map((criteria) => (
                                          <motion.div
                                            key={criteria.key}
                                            initial={false}
                                            animate={{
                                              scale: criteria.test ? 1.05 : 1,
                                            }}
                                            transition={{ duration: 0.2, type: 'spring', stiffness: 300 }}
                                            className={`flex items-center gap-0.5 px-1.5 py-0.5 rounded-full transition-colors duration-300 ${
                                              criteria.test
                                                ? 'bg-gradient-to-r from-emerald-500 to-teal-500 text-white shadow-sm shadow-emerald-500/25'
                                                : 'bg-gray-100 dark:bg-gray-800 text-gray-400 dark:text-gray-500'
                                            }`}
                                          >
                                            {criteria.test ? (
                                              <motion.div
                                                initial={{ scale: 0 }}
                                                animate={{ scale: 1 }}
                                                transition={{ type: 'spring', stiffness: 400, damping: 15 }}
                                              >
                                                <Check className="h-2.5 w-2.5" />
                                              </motion.div>
                                            ) : (
                                              <span className="h-2.5 w-2.5" />
                                            )}
                                            <span className="text-[9px] font-medium">
                                              {t(criteria.key as any)}
                                            </span>
                                          </motion.div>
                                        ))}
                                      </div>
                                    </motion.div>
                                  )}
                                </AnimatePresence>
                              </div>

                              {/* Confirm password + match indicator */}
                              <div className="space-y-1.5">
                                <FloatingInput
                                  id="reg-confirm"
                                  label={t('confirmPassword')}
                                  type={showConfirm ? 'text' : 'password'}
                                  value={confirmPassword}
                                  onChange={(e) => {
                                    setConfirmPassword(e.target.value);
                                    clearFieldError('confirmPassword');
                                  }}
                                  onFocus={() => setFocusedField('confirm')}
                                  onBlur={() => setFocusedField(null)}
                                  placeholder={t('confirmPassword')}
                                  hasToggle
                                  toggleVisible={showConfirm}
                                  onToggle={() => setShowConfirm(!showConfirm)}
                                  focusedField={focusedField}
                                  error={fieldErrors.confirmPassword}
                                />
                                {/* Password match indicator */}
                                <AnimatePresence>
                                  {confirmPassword.length > 0 && password.length > 0 && !fieldErrors.confirmPassword && (
                                    <motion.div
                                      initial={{ opacity: 0, y: -4 }}
                                      animate={{ opacity: 1, y: 0 }}
                                      exit={{ opacity: 0, y: -4 }}
                                      className="flex items-center gap-1.5 px-1"
                                    >
                                      {password === confirmPassword ? (
                                        <>
                                          <Check className="h-3 w-3 text-emerald-500" />
                                          <span className="text-[11px] text-emerald-500 font-medium">{t('passwordsMatch' as any)}</span>
                                        </>
                                      ) : (
                                        <>
                                          <X className="h-3 w-3 text-red-500" />
                                          <span className="text-[11px] text-red-500 font-medium">{t('passwordMismatch')}</span>
                                        </>
                                      )}
                                    </motion.div>
                                  )}
                                </AnimatePresence>
                              </div>
                            </div>
                          </div>
                        )}

                        {/* Step 2: Profile — ONE input per line (Task 31-A) */}
                        {step === 2 && (
                          <div className="grid grid-cols-1 gap-4">
                            {/* 0.7.12 PDP — no real name / phone is collected
                                under the mode: both inputs stay hidden and the
                                location selectors below remain. */}
                            {!pdpSignupActive && (
                            <>
                            <FloatingInput
                              id="reg-fullname"
                              label={t('fullName')}
                              value={fullName}
                              onChange={(e) => {
                                setFullName(e.target.value);
                                clearFieldError('fullName');
                              }}
                              onFocus={() => setFocusedField('fullname')}
                              onBlur={() => setFocusedField(null)}
                              placeholder={t('fullName')}
                              focusedField={focusedField}
                              error={fieldErrors.fullName}
                            />

                            {/* Phone with Algeria prefix */}
                            <div className="space-y-1.5">
                              <div className={`relative flex items-center rounded-xl border transition-all duration-300 ${
                                fieldErrors.phoneNumber
                                  ? 'border-red-400 ring-2 ring-red-500/20'
                                  : focusedField === 'phone'
                                    ? 'border-emerald-400 ring-2 ring-emerald-500/20 dark:ring-emerald-400/20 bg-white dark:bg-gray-900'
                                    : 'border-gray-200 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-800/50'
                              }`}>
                                <div className="ps-3.5 flex-shrink-0">
                                  <div className="flex items-center h-12 px-2.5 rounded-lg bg-gray-100 dark:bg-gray-800 border border-gray-200/50 dark:border-gray-700/50 text-xs text-muted-foreground font-medium" dir="ltr">
                                    {t('algeriaPrefix')}
                                  </div>
                                </div>
                                <div className="relative flex-1">
                                  <input
                                    id="reg-phone"
                                    type="tel"
                                    value={phoneNumber}
                                    onChange={(e) => {
                                      setPhoneNumber(e.target.value);
                                      clearFieldError('phoneNumber');
                                    }}
                                    onFocus={() => setFocusedField('phone')}
                                    onBlur={() => setFocusedField(null)}
                                    placeholder={focusedField === 'phone' || phoneNumber ? t('phonePlaceholder') : ' '}
                                    dir="ltr"
                                    className="peer h-12 w-full bg-transparent px-3.5 text-base text-foreground outline-none placeholder:text-muted-foreground/60"
                                  />
                                  <label
                                    htmlFor="reg-phone"
                                    className={`pointer-events-none absolute transition-all duration-200 ease-out ${
                                      focusedField === 'phone' || phoneNumber.length > 0
                                        ? `top-1.5 text-[10px] font-semibold ${fieldErrors.phoneNumber ? 'text-red-500 dark:text-red-400' : 'text-emerald-600 dark:text-emerald-400'}`
                                        : 'top-1/2 -translate-y-1/2 text-sm text-muted-foreground'
                                    } start-0`}
                                  >
                                    {t('phoneWithPrefix')}
                                  </label>
                                </div>
                              </div>
                              <AnimatePresence>
                                {fieldErrors.phoneNumber && (
                                  <motion.div
                                    initial={{ opacity: 0, height: 0 }}
                                    animate={{ opacity: 1, height: 'auto' }}
                                    exit={{ opacity: 0, height: 0 }}
                                    className="overflow-hidden"
                                  >
                                    <div className="flex items-center gap-1.5 px-1 pt-0.5">
                                      <AlertCircle className="h-3 w-3 text-red-500 flex-shrink-0" />
                                      <span className="text-[11px] text-red-500 dark:text-red-400">{fieldErrors.phoneNumber}</span>
                                    </div>
                                  </motion.div>
                                )}
                              </AnimatePresence>
                            </div>
                            </>
                            )}

                            {/* Task 5 — Location (Algeria): optional wilaya +
                                baladiya selectors, shown for BOTH roles. The
                                commune list stays disabled until a wilaya is
                                picked; values follow the UI language. */}
                            <div className="space-y-1.5">
                              <div className="flex items-center gap-1.5 px-1">
                                <MapPin className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                                <span className="text-xs font-medium text-muted-foreground">
                                  {t('location.wilaya' as any)}
                                </span>
                              </div>
                              <WilayaSelect
                                value={wilayaCode}
                                onValueChange={(code) => {
                                  setWilayaCode(code);
                                  // Dependent list — reset the commune when
                                  // the wilaya changes.
                                  setCommuneName('');
                                }}
                                lang={lang}
                                placeholder={t('location.selectWilaya' as any)}
                                id="reg-wilaya"
                                aria-label={t('location.wilaya' as any)}
                                triggerClassName={`h-12 rounded-xl text-sm font-medium border-gray-200 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-800/50 data-[state=open]:border-emerald-400 focus-visible:border-emerald-400 focus-visible:ring-emerald-500/20 dark:focus-visible:ring-emerald-400/20`}
                              />
                              <div className="flex items-center gap-1.5 px-1 pt-1">
                                <span className="text-xs font-medium text-muted-foreground">
                                  {t('location.commune' as any)}
                                </span>
                              </div>
                              <CommuneSelect
                                wilayaCode={wilayaCode}
                                value={communeName}
                                onValueChange={setCommuneName}
                                lang={lang}
                                placeholder={t('location.selectCommune' as any)}
                                id="reg-commune"
                                aria-label={t('location.commune' as any)}
                                triggerClassName={`h-12 rounded-xl text-sm font-medium border-gray-200 dark:border-gray-700 bg-gray-50/50 dark:bg-gray-800/50 data-[state=open]:border-emerald-400 focus-visible:border-emerald-400 focus-visible:ring-emerald-500/20 dark:focus-visible:ring-emerald-400/20`}
                              />
                            </div>

                          </div>
                        )}

                        {/* Step 3: Confirm */}
                        {step === 3 && (
                          <>
                            {/* Success Checkmark Animation */}
                            <motion.div
                              initial={{ scale: 0, rotate: -180 }}
                              animate={{ scale: 1, rotate: 0 }}
                              transition={{ type: 'spring', stiffness: 200, damping: 15 }}
                              className="flex justify-center mb-4"
                            >
                              <div className="relative">
                                <motion.div
                                  animate={{ boxShadow: ['0 0 0 0 rgba(16,185,129,0.3)', '0 0 0 16px rgba(16,185,129,0)', '0 0 0 0 rgba(16,185,129,0)'] }}
                                  transition={{ duration: 2, repeat: Infinity , ease: 'easeInOut' }}
                                  className="h-20 w-20 rounded-full bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center shadow-lg"
                                >
                                  <CircleDot className="h-9 w-9 text-white" />
                                </motion.div>
                              </div>
                            </motion.div>

                            {/* Review Card */}
                            <div className="space-y-3 p-4 rounded-xl bg-gradient-to-br from-emerald-50/80 to-teal-50/80 dark:from-emerald-900/20 dark:to-teal-900/20 border border-emerald-100 dark:border-emerald-800/30">
                              <p className="text-xs font-semibold text-emerald-600 dark:text-emerald-400 uppercase tracking-wider">{t('reviewInfo') || 'Review Your Information'}</p>

                              <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-2.5">
                                <div className="flex items-center justify-between text-sm">
                                  <span className="text-muted-foreground">{t('username')}</span>
                                  <div className="flex items-center gap-1.5">
                                    <span className="font-semibold text-foreground">{username}</span>
                                    {usernameStatus === 'available' && (
                                      <Check className="h-3 w-3 text-emerald-500" />
                                    )}
                                  </div>
                                </div>
                                {/* 0.7.12 PDP — under the mode the review
                                    shows the minimal signup only (no name /
                                    email / phone rows). */}
                                {!pdpSignupActive && (
                                <>
                                <div className="flex items-center justify-between text-sm">
                                  <span className="text-muted-foreground">{t('fullName')}</span>
                                  <span className="font-semibold text-foreground">{fullName}</span>
                                </div>
                                <div className="flex items-center justify-between text-sm">
                                  <span className="text-muted-foreground">{t('email')}</span>
                                  <span className="font-semibold text-foreground" dir="ltr">{email.trim()}</span>
                                </div>
                                </>
                                )}
                                {phoneNumber && (
                                  <div className="flex items-center justify-between text-sm">
                                    <span className="text-muted-foreground">{t('phoneNumber')}</span>
                                    <span className="font-semibold text-foreground" dir="ltr">{phoneNumber}</span>
                                  </div>
                                )}
                                {/* Task 5 — chosen Algeria location (optional) */}
                                {(wilayaCode || communeName) && (
                                  <div className="flex items-center justify-between text-sm">
                                    <span className="text-muted-foreground">{t('location.wilaya' as any)}</span>
                                    <span className="font-semibold text-foreground">
                                      {composeLocationLabel(wilayaCode, communeName, lang) || communeName}
                                    </span>
                                  </div>
                                )}
                                <div className="flex items-center justify-between text-sm">
                                  <span className="text-muted-foreground">{t('selectRole')}</span>
                                  <span className="font-semibold text-foreground">
                                    {role === 'CUSTOMER' ? t('loginAsCustomer') : t('loginAsAgency')}
                                  </span>
                                </div>
                                <div className="flex items-center justify-between text-sm">
                                  <span className="text-muted-foreground">{t('password')}</span>
                                  <div className="flex items-center gap-2">
                                    <span className="font-semibold text-foreground">{'•'.repeat(Math.min(password.length, 10))}</span>
                                    <span className={`text-[10px] font-medium ${passwordStrength.textColor}`}>{t(passwordStrength.labelKey as any)}</span>
                                  </div>
                                </div>
                              </div>
                            </div>

                            {/* Task 5-a — MANDATORY legal consent: the
                                role-appropriate User Agreement AND the
                                Privacy Policy, each with a "View document"
                                viewer. Lifts the AND of the two checkboxes
                                into `agreeTerms` (gated in handleRegister
                                and sent as `agreeTerms: true`). The wizard
                                only offers CUSTOMER / AGENCY_OWNER. */}
                            <LegalConsentBlock
                              role={role as 'CUSTOMER' | 'AGENCY_OWNER'}
                              checked={agreeTerms}
                              onCheckedChange={setAgreeTerms}
                              className="mt-2"
                            />
                          </>
                        )}
                      </motion.div>
                    </AnimatePresence>
                  </CardContent>

                  <CardFooter className="flex-col gap-3 pt-2 pb-6">
                    {/* Navigation Buttons */}
                    <div className="flex gap-3 w-full">
                      {step > 1 && (
                        <Button
                          variant="outline"
                          className="flex-1 h-12 rounded-xl font-semibold text-base"
                          onClick={() => { setDirection(-1); goToPrev(); }}
                        >
                          <ArrowLeft className="h-4 w-4 me-2 rtl:rotate-180" />
                          {t('back') || 'Back'}
                        </Button>
                      )}
                      <AnimatePresence mode="wait">
                        {registrationSuccess ? (
                          <motion.div
                            key="success"
                            initial={{ opacity: 0, scale: 0.9 }}
                            animate={{ opacity: 1, scale: 1 }}
                            exit={{ opacity: 0, scale: 0.9 }}
                            className="flex-1 h-12 rounded-xl bg-gradient-to-r from-emerald-500 to-teal-500 text-white font-semibold text-base flex items-center justify-center gap-2 relative overflow-hidden"
                          >
                            {/* Pulsing glow effect */}
                            <motion.div
                              animate={{ opacity: [0.3, 0.6, 0.3], scale: [1, 1.2, 1] }}
                              transition={{ duration: 1.5, repeat: Infinity, ease: 'easeInOut' }}
                              className="absolute inset-0 bg-gradient-to-r from-emerald-400/30 to-teal-400/30 blur-sm"
                            />
                            <motion.div
                              initial={{ scale: 0 }}
                              animate={{ scale: [0, 1.3, 1] }}
                              transition={{ duration: 0.6, ease: 'easeOut' }}
                              className="relative z-10"
                            >
                              <Check className="h-5 w-5" />
                            </motion.div>
                            <span className="relative z-10">{t('registerSuccess')}</span>
                          </motion.div>
                        ) : step < 3 ? (
                          <motion.div key="next" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex-1 relative">
                            {/* Gradient glow behind Next button */}
                            <div className="absolute -inset-1 rounded-xl bg-gradient-to-r from-emerald-500/40 via-teal-500/30 to-cyan-500/40 blur-lg opacity-0 hover:opacity-100 transition-opacity duration-500" />
                            <Button
                              className="relative w-full h-12 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white font-semibold text-base rounded-xl shadow-lg shadow-emerald-500/25 hover:shadow-xl hover:shadow-emerald-500/40 transition-all duration-300 hover:scale-[1.02] z-10"
                              onClick={() => { setDirection(1); goToNext(); }}
                            >
                              {t('next') || 'Next'}
                              <ArrowRight className="h-4 w-4 ms-2 rtl:rotate-180" />
                            </Button>
                          </motion.div>
                        ) : (
                          <motion.div key="register" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="flex-1 relative">
                            {/* Gradient glow behind Register button */}
                            <div className="absolute -inset-1 rounded-xl bg-gradient-to-r from-emerald-500/40 via-teal-500/30 to-cyan-500/40 blur-lg opacity-0 hover:opacity-100 transition-opacity duration-500" />
                            <Button
                              className="relative w-full h-12 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-700 hover:to-teal-700 text-white font-semibold text-base rounded-xl shadow-lg shadow-emerald-500/25 hover:shadow-xl hover:shadow-emerald-500/40 transition-all duration-300 hover:scale-[1.02] z-10"
                              onClick={handleRegister}
                              disabled={loading || avatarUpload.uploading}
                            >
                              {loading ? (
                                <motion.div
                                  animate={{ rotate: 360 }}
                                  transition={{ duration: 1.2, repeat: Infinity, ease: 'linear' }}
                                  className="flex items-center gap-2"
                                >
                                  <Loader2 className="h-5 w-5" />
                                  <span className="text-sm opacity-80">{t('loading')}</span>
                                </motion.div>
                              ) : (
                                <>
                                  <Check className="h-5 w-5 me-2" />
                                  {t('register')}
                                </>
                              )}
                            </Button>
                          </motion.div>
                        )}
                      </AnimatePresence>
                    </div>
                    <p className="text-sm text-muted-foreground">
                      {t('hasAccount')}{' '}
                      <button
                        className="text-emerald-600 dark:text-emerald-400 font-semibold hover:underline underline-offset-2 transition-all"
                        onClick={() => setView('login')}
                      >
                        {t('login')}
                      </button>
                    </p>
                  </CardFooter>
                  </>)}
                </Card>

                {/* Success Animation Overlay */}
                <AnimatePresence>
                  {registrationSuccess && (
                    <motion.div
                      initial={{ opacity: 0, scale: 0.8 }}
                      animate={{ opacity: 1, scale: 1 }}
                      exit={{ opacity: 0, scale: 0.8 }}
                      className="absolute inset-0 z-50 flex items-center justify-center bg-white/90 dark:bg-gray-900/90 backdrop-blur-sm rounded-2xl"
                    >
                      <motion.div
                        initial={{ scale: 0 }}
                        animate={{ scale: 1 }}
                        transition={{ type: 'spring', stiffness: 200, damping: 15 }}
                        className="flex flex-col items-center gap-4"
                      >
                        <motion.div
                          animate={{
                            boxShadow: [
                              '0 0 0 0 rgba(16, 185, 129, 0.4)',
                              '0 0 0 20px rgba(16, 185, 129, 0)',
                              '0 0 0 0 rgba(16, 185, 129, 0)',
                            ],
                          }}
                          transition={{ duration: 1.5, repeat: Infinity }}
                          className="h-20 w-20 rounded-full bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center shadow-2xl"
                        >
                          <motion.div
                            initial={{ scale: 0, rotate: -180 }}
                            animate={{ scale: 1, rotate: 0 }}
                            transition={{ delay: 0.2, type: 'spring', stiffness: 200, damping: 15 }}
                          >
                            <Check className="h-10 w-10 text-white" />
                          </motion.div>
                        </motion.div>
                        <motion.div
                          initial={{ opacity: 0, y: 10 }}
                          animate={{ opacity: 1, y: 0 }}
                          transition={{ delay: 0.4 }}
                          className="text-center"
                        >
                          <p className="text-lg font-bold text-foreground">{t('registerSuccess')}</p>
                          {/* Task 31-A: subtitle tailored to the account type being
                              created (staff/super-admin aren't registrable via the
                              UI — customers are the safe default). */}
                          <p className="text-sm text-muted-foreground mt-1">
                            {role === 'AGENCY_OWNER' ? t('welcomeSubtitleOwner') : t('welcomeSubtitleCustomer')}
                          </p>
                        </motion.div>
                      </motion.div>
                    </motion.div>
                  )}
                </AnimatePresence>
              </div>

              {/* Branded Footer */}
              <motion.div
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ delay: 0.4 }}
                className="mt-6 flex flex-col items-center gap-2"
              >
                <div className="flex items-center gap-2">
                  <div className="h-10 w-10 rounded-lg overflow-hidden shadow-sm">
                    <img src="/logo.png" alt="BLASTI" width={48} height={48} className="h-full w-full object-contain" />
                  </div>
                  <span className="text-xs font-semibold bg-gradient-to-r from-emerald-700 to-teal-600 dark:from-emerald-400 dark:to-teal-300 bg-clip-text text-transparent">
                    BLASTI
                  </span>
                </div>
                <p className="text-[10px] text-muted-foreground/50">{t('rightsReserved')} · {t('version').replace('{v}', APP_VERSION)}</p>
              </motion.div>
            </div>
          </div>
        </motion.div>
      </div>
    </div>
  );
}
