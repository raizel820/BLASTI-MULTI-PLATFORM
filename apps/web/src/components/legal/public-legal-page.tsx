'use client'
/**
 * PublicLegalPage — the dedicated PUBLIC pages for the Privacy Policy, the
 * User Agreements (/legal/privacy, /legal/terms) AND the account-deletion
 * instructions (/legal/delete-account), reached from the home page's legal
 * section and footer links.
 *
 * 0.7.03 — DUAL ROUTING MODES. The pages are reachable through:
 *   1. CLEAN PATH URLs (no #): the Next.js App Router filesystem routes
 *      /legal/privacy, /legal/terms, /legal/delete-account render this
 *      component with the `pathKind` prop — shareable direct links that
 *      work for anonymous visitors AND signed-in users alike.
 *   2. HASH TAILS (#/legal/privacy …): the in-SPA deep links kept for the
 *      native shells (Capacitor/Electron) and legacy bookmarks. Without the
 *      prop the component reads the kind from the hash tail exactly as
 *      before.
 *
 * The delete-account page is the exception: it is INTENTIONALLY NOT listed
 * on the home page — its permanent URL is managed and shared from the
 * "Legal & Agreements" console in the admin account (Google Play
 * account-deletion disclosure). Once a visitor lands on any of the three
 * pages, the in-page switcher below exposes all of them (Play guidance:
 * deletion instructions should be reachable from the privacy policy).
 *
 * Public + role-agnostic like category-landing: anonymous visitors AND
 * signed-in users both get the same full-screen reader — no app shell, its
 * own header, sticky footer (min-h-dvh flex flex-col + mt-auto). Every page
 * has its own deep link: in path mode the kind comes from the filesystem
 * route (switching kinds = real URL navigation via the Next router, the
 * browser back button stays in sync); in hash mode the kind rides the hash
 * tail (hashchange listener) so the in-page switcher, the footer links and
 * browser back/forward all stay in sync.
 *
 * Privacy/Terms render the ACTIVE localized versions served by the public
 * GET /api/legal-documents endpoint — exactly the versions recorded in the
 * proof-of-consent ledger. The delete-account page is self-contained static
 * instructions (it mirrors the real in-app danger-zone flow). Failure-
 * tolerant by design: the page degrades to a quiet retry card and NEVER
 * breaks the app.
 */
import { useCallback, useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { APP_VERSION } from '@/lib/version';
import {
  useAppStore,
  updateDocumentDirection,
  parseLegalKindFromHash,
  type PublicLegalKind,
} from '@/store/use-app-store';
import { useLanguage } from '@/hooks/use-language';
import { languageNames, isRTL, type Language, type TranslationKeys } from '@/i18n';
import { markLocalLanguageMutation } from '@/lib/user-store-refresh';
import { apiFetch } from '@/lib/api-fetch';
import { apiErrorText } from '@/lib/api-error-i18n';
import {
  fetchPublicLegalDocs,
  formatLegalDate,
  isArabicContent,
  AGREEMENT_DOC_TYPES,
  DOC_TYPE_FULL_TWIN,
  DOC_TYPE_LABEL_KEY,
  type PublicLegalDocument,
} from './public-legal-data';
import { motion } from 'framer-motion';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Copy,
  FileText,
  LifeBuoy,
  Printer,
  RefreshCw,
  Shield,
  UserX,
} from 'lucide-react';

/** Compact language toggle that also works for ANONYMOUS visitors. */
function PublicLangToggle() {
  const { lang, setLang } = useLanguage();

  const choose = (next: Language) => {
    if (next === lang) return;
    updateDocumentDirection(next);
    setLang(next);
    // Signed-in visitor: mirror the shared LanguageSwitcher — merge the user
    // in place (never setUser, which resets the view) and persist the choice.
    const user = useAppStore.getState().user;
    if (user) {
      markLocalLanguageMutation();
      useAppStore.setState({ user: { ...user, language: next } });
      apiFetch('/api/user/profile', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: user.id, language: next }),
      }).catch(() => { /* silent — the guard keeps the local choice until retry */ });
    }
  };

  return (
    <div role="group" className="flex items-center rounded-full border bg-muted/40 p-0.5" aria-label={String(languageNames[lang])}>
      {(Object.entries(languageNames) as [Language, string][]).map(([code, name]) => (
        <button
          key={code}
          onClick={() => choose(code)}
          aria-pressed={lang === code}
          className={`px-2.5 h-7 rounded-full text-xs font-medium transition-colors ${
            lang === code
              ? 'bg-background shadow-sm text-emerald-700 dark:text-emerald-300'
              : 'text-muted-foreground hover:text-foreground'
          }`}
        >
          <span className="sr-only">{name}</span>
          {code === 'ar' ? 'ع' : code === 'fr' ? 'FR' : 'EN'}
        </button>
      ))}
    </div>
  );
}

/**
 * Static self-contained instructions for #/legal/delete-account — mirrors
 * the REAL in-app deletion flow (Profile/Settings → Danger Zone → typed
 * confirmation) so the page stays accurate without any API dependency.
 * Same card anatomy as the document readers above, with a red accent to
 * match the in-app Danger Zone semantics.
 */
function DeleteAccountHowPanel({
  lang,
  t,
  onOpenPrivacy,
}: {
  lang: Language;
  t: (key: TranslationKeys) => string;
  onOpenPrivacy: () => void;
}) {
  const steps = [
    t('deleteAccountHowStep1'),
    t('deleteAccountHowStep2'),
    t('deleteAccountHowStep3'),
    t('deleteAccountHowStep4'),
    t('deleteAccountHowStep5'),
  ];
  const outcomes = [
    t('deleteAccountWhat1'),
    t('deleteAccountWhat2'),
    t('deleteAccountWhat3'),
    t('deleteAccountWhat4'),
  ];
  const arabic = lang === 'ar';

  return (
    <motion.article
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, ease: 'easeOut' }}
      className="rounded-2xl border bg-card shadow-sm overflow-hidden"
    >
      {/* ── Header ── */}
      <div className="px-5 md:px-7 py-5 border-b bg-muted/30">
        <div className="flex items-start gap-3.5">
          <div className="h-11 w-11 shrink-0 rounded-xl bg-gradient-to-br from-red-500 to-rose-600 flex items-center justify-center shadow-lg shadow-red-500/25">
            <UserX className="h-5 w-5 text-white" />
          </div>
          <div className="min-w-0 flex-1">
            <h1 className="text-lg md:text-xl font-bold leading-tight">{t('deleteAccountHowTitle')}</h1>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1.5 text-xs text-muted-foreground">
              <Badge variant="secondary" className="text-[10px] font-medium text-red-600 dark:text-red-400">
                {t('deleteAccountWarning')}
              </Badge>
            </div>
          </div>
        </div>
        <p className="text-xs text-muted-foreground mt-3 leading-relaxed">
          {t('deleteAccountHowIntro')}
        </p>
      </div>

      <div className="px-5 md:px-7 py-6 space-y-7" lang={arabic ? 'ar' : lang}>
        {/* ── Steps ── */}
        <section aria-label={t('deleteAccountHowStepsTitle')}>
          <h2 className="text-sm font-bold mb-3 flex items-center gap-2">
            <span className="h-6 w-6 rounded-full bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300 flex items-center justify-center">
              <FileText className="h-3.5 w-3.5" />
            </span>
            {t('deleteAccountHowStepsTitle')}
          </h2>
          <ol className="space-y-3">
            {steps.map((step, i) => (
              <li key={i} className="flex items-start gap-3">
                <span
                  aria-hidden="true"
                  className="mt-0.5 h-6 w-6 shrink-0 rounded-full bg-emerald-600 text-white text-xs font-bold flex items-center justify-center"
                >
                  {i + 1}
                </span>
                <p className="text-sm leading-7 text-foreground/90 flex-1">{step}</p>
              </li>
            ))}
          </ol>
        </section>

        {/* ── What happens ── */}
        <section aria-label={t('deleteAccountWhatTitle')}>
          <h2 className="text-sm font-bold mb-3 flex items-center gap-2">
            <span className="h-6 w-6 rounded-full bg-red-100 dark:bg-red-900/40 text-red-600 dark:text-red-400 flex items-center justify-center">
              <AlertTriangle className="h-3.5 w-3.5" />
            </span>
            {t('deleteAccountWhatTitle')}
          </h2>
          <ul className="space-y-2.5">
            {outcomes.map((item, i) => (
              <li key={i} className="flex items-start gap-2.5">
                <span aria-hidden="true" className="mt-[9px] h-1.5 w-1.5 shrink-0 rounded-full bg-red-500" />
                <p className="text-sm leading-7 text-foreground/90 flex-1">{item}</p>
              </li>
            ))}
          </ul>
        </section>

        {/* ── Can't sign in? ── */}
        <section
          aria-label={t('deleteAccountNoAccessTitle')}
          className="rounded-xl border bg-muted/40 p-4 flex items-start gap-3"
        >
          <LifeBuoy className="h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400 mt-0.5" />
          <div className="min-w-0 flex-1">
            <p className="text-sm font-bold mb-1">{t('deleteAccountNoAccessTitle')}</p>
            <p className="text-xs leading-6 text-muted-foreground">{t('deleteAccountNoAccessDesc')}</p>
          </div>
        </section>

        {/* ── Retention cross-link ── */}
        <section className="rounded-xl border border-emerald-200/60 dark:border-emerald-900/50 bg-emerald-50/60 dark:bg-emerald-950/30 p-4">
          <p className="text-xs leading-6 text-muted-foreground mb-3">{t('deleteAccountRetentionNote')}</p>
          <Button variant="outline" size="sm" onClick={onOpenPrivacy} className="gap-2">
            <Shield className="h-4 w-4" />
            {t('privacyPolicy')}
          </Button>
        </section>
      </div>
    </motion.article>
  );
}

/**
 * 0.7.00 — FUNCTIONAL deletion flow (no login needed): identify → OTP →
 * confirm → erase. Sits ABOVE the static instructions panel on
 * #/legal/delete-account. Talks to the public /api/account-deletion flow;
 * every failure is surfaced inline and never leaves the page broken.
 */
function DeleteAccountFlowPanel({
  lang,
  t,
}: {
  lang: Language;
  t: (key: TranslationKeys) => string;
}) {
  const arabic = lang === 'ar';
  const [step, setStep] = useState<1 | 2 | 3 | 4>(1); // 4 = done
  const [identifier, setIdentifier] = useState('');
  const [code, setCode] = useState('');
  const [confirmWord, setConfirmWord] = useState('');
  const [deletionToken, setDeletionToken] = useState('');
  const [sentMeta, setSentMeta] = useState<{ channel: string; target: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  const channelLabel = (channel: string) => channel === 'email' ? 'E-mail' : 'SMS';

  const sendCode = async () => {
    setBusy(true); setError(null); setWarning(null);
    try {
      const res = await apiFetch('/api/account-deletion/request', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier }),
      });
      const data = await res.json();
      if (!data?.success) {
        setError(apiErrorText(data?.error, lang, ['فشل الطلب — حاول مجدداً', 'Échec de la demande — réessayez', 'Request failed — please try again']));
        return;
      }
      if (data.warning) setWarning(t('acctDeleteNotDelivered'));
      setSentMeta({ channel: channelLabel(data.channel || 'email'), target: data.maskedTarget || '' });
      setStep(2);
    } catch {
      setError(apiErrorText('Network error', lang));
    } finally {
      setBusy(false);
    }
  };

  const verifyCode = async () => {
    setBusy(true); setError(null);
    try {
      const res = await apiFetch('/api/account-deletion/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier, code }),
      });
      const data = await res.json();
      if (!data?.success || !data?.deletionToken) {
        setError(apiErrorText(data?.error, lang, ['فشل التحقق من الرمز — تحقق منه وحاول مجدداً', 'Échec de la vérification — vérifiez le code et réessayez', 'Verification failed — check the code and try again']));
        return;
      }
      setDeletionToken(data.deletionToken);
      setStep(3);
    } catch {
      setError(apiErrorText('Network error', lang));
    } finally {
      setBusy(false);
    }
  };

  const confirmDeletion = async () => {
    if (confirmWord.trim().toUpperCase() !== 'DELETE') {
      setError(lang === 'ar' ? 'اكتب DELETE بالضبط للتأكيد' : lang === 'fr' ? 'Tapez exactement DELETE pour confirmer' : 'Type DELETE exactly to confirm');
      return;
    }
    setBusy(true); setError(null);
    try {
      const res = await apiFetch('/api/account-deletion/confirm', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token: deletionToken }),
      });
      const data = await res.json();
      if (!data?.success) {
        setError(data?.code === 'AGENCY_OWNER_DELETE_BLOCKED' ? t('acctDeleteOwnerBlocked') : apiErrorText(data?.error, lang, ['فشل حذف الحساب — حاول مجدداً', 'Échec de la suppression du compte — réessayez', 'Account deletion failed — please try again']));
        return;
      }
      // If the user deleted the account currently signed in on this browser, clear local session state.
      try {
        const cur = useAppStore.getState();
        if (cur.user) {
          useAppStore.getState().setUser(null);
          localStorage.removeItem('blasti-session-token');
        }
      } catch { /* non-fatal */ }
      setStep(4);
    } catch {
      setError(apiErrorText('Network error', lang));
    } finally {
      setBusy(false);
    }
  };

  const inputCls = 'w-full h-11 rounded-lg border bg-background px-3 text-sm outline-none focus:ring-2 focus:ring-red-500/40';

  return (
    <motion.article
      initial={{ opacity: 0, y: 12 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.3, ease: 'easeOut' }}
      className="rounded-2xl border border-red-300/60 dark:border-red-900/60 bg-card shadow-sm overflow-hidden"
    >
      <div className="px-5 md:px-7 py-5 border-b bg-red-500/5">
        <h1 className="text-lg md:text-xl font-bold leading-tight">{t('acctDeleteFlowTitle')}</h1>
        <p className="text-xs text-muted-foreground mt-2 leading-relaxed">{t('acctDeleteFlowIntro')}</p>
      </div>
      <div className="px-5 md:px-7 py-6 space-y-4" lang={arabic ? 'ar' : lang} dir={arabic ? 'rtl' : 'ltr'}>
        {step < 4 && (
          <p className="text-[11px] font-bold text-red-600 dark:text-red-400 uppercase tracking-wide">
            {t('acctDeleteStepOf').replace('{current}', String(Math.min(step, 3))).replace('{total}', '3')}
          </p>
        )}

        {step === 1 && (
          <div className="space-y-3">
            <label className="block text-xs font-bold" htmlFor="acct-delete-identifier">{t('acctDeleteIdentifierLabel')}</label>
            <input
              id="acct-delete-identifier"
              className={inputCls}
              value={identifier}
              onChange={(e) => setIdentifier(e.target.value)}
              placeholder="name@example.com · +213..."
              autoComplete="off"
              dir="ltr"
            />
            <Button
              onClick={sendCode}
              disabled={busy || identifier.trim().length < 5}
              className="w-full sm:w-auto gap-2 bg-red-600 hover:bg-red-700 text-white"
            >
              {busy ? <RefreshCw className="h-4 w-4 animate-spin" /> : <UserX className="h-4 w-4" />}
              {t('acctDeleteSendCode')}
            </Button>
          </div>
        )}

        {step === 2 && (
          <div className="space-y-3">
            <p className="text-xs leading-6 text-muted-foreground">
              {t('acctDeleteCodeSentVia')
                .replace('{channel}', sentMeta?.channel || '')
                .replace('{target}', sentMeta?.target || '')}
            </p>
            <label className="block text-xs font-bold" htmlFor="acct-delete-code">{t('acctDeleteCodeLabel')}</label>
            <input
              id="acct-delete-code"
              className={inputCls}
              value={code}
              onChange={(e) => setCode(e.target.value.replace(/\D/g, '').slice(0, 6))}
              placeholder="000000"
              inputMode="numeric"
              autoComplete="one-time-code"
              dir="ltr"
            />
            <div className="flex flex-wrap gap-2">
              <Button
                onClick={verifyCode}
                disabled={busy || code.length < 4}
                className="w-full sm:w-auto gap-2 bg-red-600 hover:bg-red-700 text-white"
              >
                {busy ? <RefreshCw className="h-4 w-4 animate-spin" /> : <Shield className="h-4 w-4" />}
                {t('acctDeleteVerify')}
              </Button>
              <Button
                variant="outline"
                disabled={busy}
                onClick={() => void sendCode()}
                className="w-full sm:w-auto"
              >
                {lang === 'ar' ? 'إعادة إرسال الرمز' : lang === 'fr' ? 'Renvoyer le code' : 'Resend code'}
              </Button>
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() => { setStep(1); setCode(''); setError(null); setWarning(null); }}
                className="w-full sm:w-auto"
              >
                {lang === 'ar' ? 'تغيير البريد/الهاتف' : lang === 'fr' ? 'Changer identifiant' : 'Change email/phone'}
              </Button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="space-y-3">
            <p className="text-xs leading-6 text-red-600 dark:text-red-400 font-bold">{t('acctDeleteConfirmTitle')}</p>
            <p className="text-xs leading-6 text-muted-foreground flex flex-wrap items-center gap-1.5">
              <span>{t('acctDeleteConfirmHint')}</span>
              <code dir="ltr" className="px-1.5 py-0.5 rounded bg-red-100 dark:bg-red-950/60 text-red-700 dark:text-red-300 font-mono text-xs font-bold">
                DELETE
              </code>
            </p>
            <input
              className={inputCls}
              value={confirmWord}
              onChange={(e) => setConfirmWord(e.target.value)}
              placeholder="DELETE"
              autoComplete="off"
              dir="ltr"
              aria-label={t('acctDeleteConfirmTitle')}
            />
            <Button
              onClick={confirmDeletion}
              disabled={busy || confirmWord.trim().toUpperCase() !== 'DELETE'}
              className="w-full sm:w-auto gap-2 bg-red-600 hover:bg-red-700 text-white"
            >
              {busy ? <RefreshCw className="h-4 w-4 animate-spin" /> : <AlertTriangle className="h-4 w-4" />}
              {t('acctDeleteConfirmButton')}
            </Button>
          </div>
        )}

        {step === 4 && (
          <div className="rounded-xl border border-emerald-200/60 dark:border-emerald-900/50 bg-emerald-50/60 dark:bg-emerald-950/30 p-4 flex items-start gap-3">
            <Shield className="h-5 w-5 shrink-0 text-emerald-600 dark:text-emerald-400 mt-0.5" />
            <p className="text-sm font-bold text-emerald-800 dark:text-emerald-200">{t('acctDeleteSuccess')}</p>
          </div>
        )}

        {warning && <p className="text-xs leading-6 text-amber-600 dark:text-amber-400">{warning}</p>}
        {error && (
          <p className="text-xs leading-6 text-red-600 dark:text-red-400 flex items-center gap-1.5">
            <AlertCircle className="h-3.5 w-3.5 shrink-0" />
            {error}
          </p>
        )}
      </div>
    </motion.article>
  );
}

export function PublicLegalPage({ pathKind }: { pathKind?: PublicLegalKind | null } = {}) {
  const { t, lang } = useLanguage();
  const setView = useAppStore((s) => s.setView);
  const router = useRouter();

  // 0.7.03 — path mode (filesystem /legal/<kind> routes) vs hash mode
  // (in-SPA #/legal/<kind> tails kept for the native shells). In path mode
  // the kind is OWNED by the route (remount per navigation), so the
  // hashchange listener must not run — there is no hash to listen to.
  const pathMode = typeof pathKind === 'string';

  // Document kind — hash mode: the single source of truth is the hash tail;
  // the hashchange listener keeps the page in sync with in-page switches,
  // the footer links and browser back/forward alike. Path mode: seeded from
  // the route param once (each /legal/<kind> URL mounts its own instance).
  const [kind, setKind] = useState<PublicLegalKind>(pathKind ?? 'privacy');
  useEffect(() => {
    if (pathMode) return;
    const syncKind = () => setKind(parseLegalKindFromHash(window.location.hash) ?? 'privacy');
    syncKind();
    window.addEventListener('hashchange', syncKind);
    return () => window.removeEventListener('hashchange', syncKind);
  }, [pathMode]);

  // Documents — per-language cache shared with the home page teaser section.
  // Skipped entirely for the delete-account page: its content is static and
  // must render even when the legal-documents API is unreachable.
  const [docs, setDocs] = useState<PublicLegalDocument[]>([]);
  const [loadState, setLoadState] = useState<'loading' | 'ready' | 'error'>('loading');
  const loadDocs = useCallback(async () => {
    if (kind === 'delete-account') {
      setLoadState('ready');
      return;
    }
    setLoadState('loading');
    try {
      const list = await fetchPublicLegalDocs(lang);
      setDocs(list);
      setLoadState('ready');
    } catch {
      setLoadState('error');
    }
  }, [lang, kind]);
  useEffect(() => { loadDocs(); }, [loadDocs]);

  // Terms page: which agreement tab is active (Customer / Owner / Staff).
  const [agreementIdx, setAgreementIdx] = useState(0);

  // ─── 0.7.02 — Legal-pack mode switcher ────────────────────────────────
  // The pack publishes TWO document sets: the Anonymous Guest (Zero-PII)
  // set and the Full Standard Mode set. The platform's CURRENT mode
  // (GET /api/pdp-mode) preselects the set; visitors can still read both.
  const [legalMode, setLegalMode] = useState<'zero-pii' | 'full'>('zero-pii');
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const res = await apiFetch('/api/pdp-mode');
        if (!cancelled && res.ok) {
          const data = await res.json();
          if (data?.success && data.enabled === false) setLegalMode('full');
        }
      } catch { /* default stays Zero-PII */ }
    })();
    return () => { cancelled = true; };
  }, []);

  // Keep the tab title in sync when switching kinds INSIDE the page: the
  // parent title map in page.tsx only re-runs on view changes, so an
  // in-place #/legal/privacy ↔ #/legal/terms switch would leave the old
  // title behind. Derived from the RESOLVED string (not the kind alone) so
  // a late-arriving fr/en dictionary chunk re-runs the effect and fixes the
  // title too — deps on the string, not on t's identity.
  const pageTitle = (kind === 'terms'
    ? t('legalUserAgreement')
    : kind === 'delete-account'
      ? t('deleteAccountHowTitle')
      : t('privacyPolicy')) + ' - BLASTI';
  useEffect(() => {
    document.title = pageTitle;
  }, [pageTitle]);

  // 0.7.02 — mode-aware document resolution with fallback to the Zero-PII
  // twin whenever the Full-mode twin has no active version.
  const pickDoc = (baseType: string): PublicLegalDocument | null => {
    const wanted = legalMode === 'full' ? (DOC_TYPE_FULL_TWIN[baseType] ?? baseType) : baseType;
    return docs.find((d) => d.docType === wanted) ?? docs.find((d) => d.docType === baseType) ?? null;
  };
  const privacyDoc = pickDoc('PRIVACY_POLICY');
  const agreementDocs = AGREEMENT_DOC_TYPES
    .map((type) => pickDoc(type))
    .filter((d): d is PublicLegalDocument => Boolean(d));

  const activeDoc = kind === 'privacy'
    ? privacyDoc
    : (agreementDocs.length ? agreementDocs[Math.min(agreementIdx, agreementDocs.length - 1)] : null);

  const docLabel = (doc: PublicLegalDocument): string => {
    if (doc.title) return doc.title;
    const key = DOC_TYPE_LABEL_KEY[doc.docType];
    return key ? t(key) : doc.docType;
  };

  // Switch document kind. Path mode: navigate the REAL /legal/<kind> URL
  // (clean shareable address, browser history stays in sync, no #).
  // Hash mode: hash FIRST (so the tail survives setView's updateHashForView
  // guard), then the view switch — same pattern as the category landings.
  const openKind = useCallback((next: PublicLegalKind) => {
    if (pathMode) {
      router.push(`/legal/${next}`);
      return;
    }
    window.location.hash = `#/legal/${next}`;
    setKind(next);
    setView('public-legal');
  }, [pathMode, router, setView]);

  // Back to home. Path mode: navigate to '/' — the SPA boots there, restores
  // an open session and lands in the role's own dashboard (so a signed-in
  // visitor reading /legal/privacy returns straight to their app).
  // Hash mode: signed-in visitors return to their role's dashboard; a
  // first-time (anonymous) visitor returns to the marketing landing page.
  // (forbidLandingInNative inside setView reroutes 'landing' to the sign-in
  // screen on the native shells automatically.)
  const goHome = useCallback(() => {
    if (pathMode) {
      router.push('/');
      return;
    }
    const user = useAppStore.getState().user;
    if (user?.role === 'SUPER_ADMIN') return setView('admin-dashboard');
    if (user?.role === 'AGENCY_OWNER' || user?.role === 'AGENCY_STAFF') return setView('agency-dashboard');
    if (user?.role === 'CUSTOMER') return setView('customer-home');
    setView('landing');
  }, [pathMode, router, setView]);

  const BackIcon = isRTL(lang) ? ArrowRight : ArrowLeft;
  const contentArabic = isArabicContent(activeDoc?.content);

  return (
    <div className="min-h-dvh flex flex-col bg-background" dir={isRTL(lang) ? 'rtl' : 'ltr'}>
      {/* ─── Header ─────────────────────────────────────────────── */}
      <header className="sticky top-0 z-40 border-b bg-background/95 backdrop-blur supports-[backdrop-filter]:bg-background/80">
        <div className="max-w-4xl mx-auto px-4 h-14 flex items-center gap-3">
          <Button
            variant="ghost"
            size="sm"
            onClick={goHome}
            className="gap-1.5 shrink-0 text-muted-foreground hover:text-foreground"
            aria-label={t('publicLegalPageBackHome')}
          >
            <BackIcon className="h-4 w-4 rtl:rotate-0" />
            <span className="hidden sm:inline">{t('publicLegalPageBackHome')}</span>
          </Button>
          <div className="flex-1 min-w-0 flex items-center justify-center gap-2">
            <img src="/logo.png" alt="BLASTI" className="h-7 w-7 rounded-md object-contain" />
            <span className="font-bold text-sm md:text-base bg-gradient-to-r from-emerald-700 to-teal-600 dark:from-emerald-400 dark:to-teal-300 bg-clip-text text-transparent">
              BLASTI
            </span>
          </div>
          <div className="shrink-0">
            <PublicLangToggle />
          </div>
        </div>
      </header>

      {/* ─── Document ───────────────────────────────────────────── */}
      <main className="flex-1 w-full px-4 py-8 md:py-12">
        <div className="max-w-4xl mx-auto">
          {/* Privacy ↔ Agreements ↔ Delete-account switcher */}
          <nav aria-label={t('publicLegalSectionLabel')} className="mb-6 flex justify-center">
            <div className="inline-flex flex-wrap justify-center rounded-full border bg-muted/40 p-1 gap-1">
              <button
                onClick={() => openKind('privacy')}
                aria-current={kind === 'privacy' ? 'page' : undefined}
                className={`whitespace-nowrap px-4 h-9 rounded-full text-sm font-medium transition-colors inline-flex items-center gap-2 ${
                  kind === 'privacy'
                    ? 'bg-background shadow-sm text-emerald-700 dark:text-emerald-300'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <Shield className="h-4 w-4" />
                {t('privacyPolicy')}
              </button>
              <button
                onClick={() => openKind('terms')}
                aria-current={kind === 'terms' ? 'page' : undefined}
                className={`whitespace-nowrap px-4 h-9 rounded-full text-sm font-medium transition-colors inline-flex items-center gap-2 ${
                  kind === 'terms'
                    ? 'bg-background shadow-sm text-emerald-700 dark:text-emerald-300'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <FileText className="h-4 w-4" />
                {t('legalUserAgreement')}
              </button>
              <button
                onClick={() => openKind('delete-account')}
                aria-current={kind === 'delete-account' ? 'page' : undefined}
                className={`whitespace-nowrap px-4 h-9 rounded-full text-sm font-medium transition-colors inline-flex items-center gap-2 ${
                  kind === 'delete-account'
                    ? 'bg-background shadow-sm text-emerald-700 dark:text-emerald-300'
                    : 'text-muted-foreground hover:text-foreground'
                }`}
              >
                <UserX className="h-4 w-4" />
                {t('deleteAccount')}
              </button>
            </div>
          </nav>

          {loadState === 'error' ? (
            <div className="rounded-2xl border border-dashed py-12 flex flex-col items-center gap-3 text-center px-6">
              <AlertCircle className="h-7 w-7 text-muted-foreground" />
              <p className="text-sm text-muted-foreground">{t('publicLegalLoadError')}</p>
              <Button variant="outline" size="sm" onClick={loadDocs} className="gap-2">
                <RefreshCw className="h-4 w-4" />
                {t('legalConsentRetry')}
              </Button>
            </div>
          ) : loadState === 'loading' ? (
            <div className="rounded-2xl border overflow-hidden" aria-hidden="true">
              <div className="px-6 py-5 border-b bg-muted/30 space-y-3">
                <div className="h-11 w-11 rounded-xl bg-muted animate-pulse" />
                <div className="h-5 w-2/3 rounded bg-muted animate-pulse" />
                <div className="h-3 w-1/3 rounded bg-muted animate-pulse" />
              </div>
              <div className="px-6 py-6 space-y-2.5">
                {[0, 1, 2, 3, 4, 5, 6, 7].map((i) => (
                  <div key={i} className={`h-3 rounded bg-muted animate-pulse ${i % 3 === 2 ? 'w-4/5' : 'w-full'}`} />
                ))}
              </div>
            </div>
          ) : kind === 'delete-account' ? (
            <div className="space-y-6">
              <DeleteAccountFlowPanel lang={lang} t={t} />
              <DeleteAccountHowPanel
                lang={lang}
                t={t}
                onOpenPrivacy={() => openKind('privacy')}
              />
            </div>
          ) : !activeDoc ? (
            <div className="rounded-2xl border border-dashed py-12 text-center px-6">
              <p className="text-sm text-muted-foreground">{t('publicLegalNoDocs')}</p>
            </div>
          ) : (
            <motion.article
              // Re-keyed per document so every switch re-plays the enter
              // animation (and the RTL direction below is re-evaluated).
              key={`${kind}:${activeDoc.docType}`}
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.3, ease: 'easeOut' }}
              className="rounded-2xl border bg-card shadow-sm overflow-hidden"
            >
              {/* Document header */}
              <div className="px-5 md:px-7 py-5 border-b bg-muted/30">
                <div className="flex items-start gap-3.5">
                  <div className="h-11 w-11 shrink-0 rounded-xl bg-gradient-to-br from-emerald-500 to-teal-600 flex items-center justify-center shadow-lg shadow-emerald-500/25">
                    {kind === 'privacy'
                      ? <Shield className="h-5 w-5 text-white" />
                      : <FileText className="h-5 w-5 text-white" />}
                  </div>
                  <div className="min-w-0 flex-1">
                    <h1 className="text-lg md:text-xl font-bold leading-tight">{docLabel(activeDoc)}</h1>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 mt-1.5 text-xs text-muted-foreground">
                      <Badge variant="secondary" className="text-[10px] font-medium">
                        {t('legalConsentVersion')} {activeDoc.version}
                      </Badge>
                      {activeDoc.effectiveDate && (
                        <span>
                          {t('legalConsentEffective')} {formatLegalDate(activeDoc.effectiveDate, lang)}
                        </span>
                      )}
                      <Badge variant="outline" className="text-[10px] font-mono" dir="ltr">
                        v{APP_VERSION}
                      </Badge>
                    </div>
                  </div>
                  <div className="flex items-center gap-1 shrink-0 print:hidden">
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      title={lang === 'ar' ? 'نسخ الرابط' : lang === 'fr' ? 'Copier le lien' : 'Copy link'}
                      onClick={() => { try { void navigator.clipboard?.writeText(window.location.href); } catch { /* ignore */ } }}
                    >
                      <Copy className="h-4 w-4" />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      className="h-8 w-8"
                      title={lang === 'ar' ? 'طباعة' : lang === 'fr' ? 'Imprimer' : 'Print'}
                      onClick={() => { try { window.print(); } catch { /* ignore */ } }}
                    >
                      <Printer className="h-4 w-4" />
                    </Button>
                  </div>
                </div>
                <p className="text-xs text-muted-foreground mt-3 leading-relaxed">
                  {t('publicLegalPageHint')}
                </p>
              </div>

              {/* ─── 0.7.02 — Mode switcher (Zero-PII ↔ Full) ────────────── */}
              <div className="px-5 md:px-7 pt-5" role="radiogroup" aria-label={t('legalModeSwitchLabel')}>
                <p className="text-xs text-muted-foreground mb-2.5">{t('legalModeSwitchLabel')}</p>
                <div className="flex flex-wrap gap-2">
                  {([
                    { key: 'zero-pii' as const, label: t('legalModeZeroPii') },
                    { key: 'full' as const, label: t('legalModeFull') },
                  ]).map((m) => (
                    <button
                      key={m.key}
                      role="radio"
                      aria-checked={legalMode === m.key}
                      onClick={() => { setLegalMode(m.key); setAgreementIdx(0); }}
                      className={`px-3.5 h-9 rounded-full text-xs font-medium border transition-colors ${
                        legalMode === m.key
                          ? 'bg-teal-600 text-white border-teal-600 hover:bg-teal-700 dark:bg-teal-500 dark:hover:bg-teal-600'
                          : 'bg-background text-muted-foreground hover:text-foreground hover:border-teal-300 dark:hover:border-teal-700'
                      }`}
                    >
                      {m.label}
                    </button>
                  ))}
                </div>
                <p className="text-[11px] text-muted-foreground/80 mt-2">{t('legalModeCurrentHint')}</p>
              </div>

              {/* Agreement tabs (terms page only) */}
              {kind === 'terms' && agreementDocs.length > 1 && (
                <div className="px-5 md:px-7 pt-5" role="tablist" aria-label={t('publicLegalAgreementTabs')} aria-orientation="horizontal">
                  <p className="text-xs text-muted-foreground mb-2.5">{t('publicLegalAgreementTabs')}</p>
                  <div className="flex flex-wrap gap-2">
                    {agreementDocs.map((doc, i) => (
                      <button
                        key={doc.docType}
                        role="tab"
                        aria-selected={i === Math.min(agreementIdx, agreementDocs.length - 1)}
                        onClick={() => setAgreementIdx(i)}
                        className={`px-3.5 h-9 rounded-full text-xs font-medium border transition-colors ${
                          i === Math.min(agreementIdx, agreementDocs.length - 1)
                            ? 'bg-emerald-600 text-white border-emerald-600 hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-600'
                            : 'bg-background text-muted-foreground hover:text-foreground hover:border-emerald-300 dark:hover:border-emerald-700'
                        }`}
                      >
                        {docLabel(doc)}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Document body — flows with the page (no inner scroll): long
                  legal text scrolls the whole page, footer pushed naturally. */}
              <div
                dir={contentArabic ? 'rtl' : 'ltr'}
                lang={contentArabic ? 'ar' : lang}
                className="px-5 md:px-7 py-6 whitespace-pre-wrap text-[15px] leading-8 text-foreground/90 max-w-prose"
              >
                {activeDoc.content}
              </div>
            </motion.article>
          )}
        </div>
      </main>

      {/* ─── Footer (sticky bottom on short documents) ──────────── */}
      <footer className="mt-auto w-full border-t bg-emerald-50/60 dark:bg-emerald-950/30 px-4 py-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        <div className="max-w-4xl mx-auto flex flex-col sm:flex-row items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <img src="/logo.png" alt="BLASTI" className="h-6 w-6 rounded object-contain" />
            <p className="text-xs text-muted-foreground">
              BLASTI © {new Date().getFullYear()} · {t('rightsReserved')}
            </p>
          </div>
          <nav aria-label={t('publicLegalSectionLabel')} className="flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-xs">
            <button
              onClick={() => openKind('privacy')}
              className={`transition-colors hover:text-emerald-600 dark:hover:text-emerald-400 ${kind === 'privacy' ? 'text-emerald-700 dark:text-emerald-300 font-medium' : 'text-muted-foreground'}`}
            >
              {t('privacyPolicy')}
            </button>
            <button
              onClick={() => openKind('terms')}
              className={`transition-colors hover:text-emerald-600 dark:hover:text-emerald-400 ${kind === 'terms' ? 'text-emerald-700 dark:text-emerald-300 font-medium' : 'text-muted-foreground'}`}
            >
              {t('legalUserAgreement')}
            </button>
            <button
              onClick={() => openKind('delete-account')}
              className={`transition-colors hover:text-emerald-600 dark:hover:text-emerald-400 ${kind === 'delete-account' ? 'text-emerald-700 dark:text-emerald-300 font-medium' : 'text-muted-foreground'}`}
            >
              {t('deleteAccount')}
            </button>
          </nav>
        </div>
      </footer>
    </div>
  );
}
