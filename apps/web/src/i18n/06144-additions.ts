import type { TranslationKeys } from './ar';

/**
 * 0.6.144 — i18n AUDIT ROUND 2: admin password/username reset page + the
 * auth verification/reset flows.
 *
 * Context (user report): "still a lot of components, labels, text with
 * missing i18n key like in password and username reset page for admin".
 * Fixed here:
 *   • admin-account-card.tsx called t('adminAccountCurrentPassword') etc.
 *     with keys that existed in NO dictionary → the admin security page
 *     rendered the RAW KEY strings as labels.
 *   • agency-fullscreen.tsx walk-in dialog used t('customerName') — key
 *     missing everywhere.
 *   • verification-step.tsx carried a private ar/en-only COPY object
 *     (French users silently got the English copy) — migrated onto these
 *     trilingual keys.
 *   • unified-login.tsx carried private DESKTOP_COPY/MOBILE_COPY objects
 *     (French fell back to ARABIC via the `lang === 'en' ? 'en' : 'ar'`
 *     mapping) — the reset strings moved onto existing dictionary keys and
 *     the login-specific ones onto these new keys.
 *
 * Same standalone-additions pattern as 06128/…/06143 (see i18n/index.ts):
 * `ar|fr|en` pipe format, merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06144 = {
  // ─── Admin account card (Platform Settings → Security) ──
  adminAccountCurrentPassword: 'كلمة المرور الحالية|Mot de passe actuel|Current password',
  adminAccountNewPassword: 'كلمة المرور الجديدة|Nouveau mot de passe|New password',
  adminAccountConfirmPassword: 'تأكيد كلمة المرور الجديدة|Confirmer le nouveau mot de passe|Confirm new password',

  // ─── Agency fullscreen walk-in dialog ──
  customerName: 'اسم العميل|Nom du client|Customer name',

  // ─── Unified login (mobile + web card) ──
  loginWelcomeSub: 'سجّل دخولك للمتابعة إلى حسابك|Connectez-vous pour accéder à votre compte|Sign in to continue to your account',
  loginSendResetCode: 'إرسال رمز الاستعادة|Envoyer le code de récupération|Send reset code',
  loginNewHere: 'جديد على بلاستي؟|Nouveau sur BLASTI ?|New to BLASTI?',
  createAccount: 'إنشاء حساب|Créer un compte|Create account',
  loginSigningIn: 'جارٍ تسجيل الدخول…|Connexion en cours…|Signing in…',

  // ─── Unified login (desktop console side panel) ──
  desktopConsoleTitle: 'بوابة الوكالات|Portail des agences|Agency Portal',
  desktopConsoleSubtitle: 'لوحة تحكم وكالتك في بلاصتي|Votre panneau de contrôle d\u2019agence BLASTI|Your BLASTI agency control panel',
  desktopHeadline: 'أدر طوابير وكالتك باحترافية|Gérez les files d\u2019attente de votre agence comme un pro|Run your agency queues like a pro',
  desktopBullet1: 'إدارة الطوابير والخدمات والموظفين|Gestion des files, des services et du personnel|Queues, services & staff management',
  desktopBullet2: 'يعمل بدون إنترنت — مزامنة تلقائية عند العودة|Fonctionne hors ligne — synchronisation automatique au retour|Works offline — automatic sync on reconnect',
  desktopBullet3: 'شاشات عرض مباشرة وتذاكر فورية|Écrans d\u2019affichage en direct et tickets instantanés|Live display screens & instant tickets',
  desktopAppBadge: 'تطبيق سطح المكتب|Application de bureau|Desktop app',

  // ─── Verification step (OTP email + phone) ──
  vstepTitle: 'تأكيد حسابك|Vérifiez votre compte|Verify your account',
  vstepSubtitle: 'أدخل رمز التحقق المرسل إلى بريدك الإلكتروني وهاتفك|Saisissez les codes envoyés à votre adresse e-mail et à votre téléphone|Enter the codes we sent to your email address and phone',
  vstepEmailLabel: 'رمز البريد الإلكتروني|Code e-mail|Email code',
  vstepPhoneLabel: 'رمز الهاتف|Code SMS|SMS code',
  vstepSentTo: 'أُرسل إلى|Envoyé à|Sent to',
  vstepVerifyButton: 'تأكيد الحساب|Vérifier le compte|Verify account',
  vstepVerifying: 'جارٍ التحقق...|Vérification en cours...|Verifying...',
  vstepResend: 'إعادة إرسال الرمز|Renvoyer le code|Resend code',
  vstepResending: 'جارٍ الإرسال...|Envoi en cours...|Sending...',
  vstepResendIn: 'إعادة الإرسال بعد {seconds} ث|Renvoi dans {seconds}s|Resend in {seconds}s',
  vstepResent: 'تم إرسال رمز جديد|Un nouveau code a été envoyé|A new code has been sent',
  vstepResendFailed: 'تعذّر إعادة إرسال الرمز|Impossible de renvoyer le code|Could not resend the code',
  vstepVerifiedChip: 'تم التحقق|Vérifié|Verified',
  vstepPartialDone: 'تم التحقق من {channel} — بقي رمز آخر|{channel} vérifié — il reste un code|{channel} verified — one code remaining',
  vstepChannelEmail: 'البريد الإلكتروني|E-mail|Email',
  vstepChannelPhone: 'الهاتف|Téléphone|Phone',
  vstepDevChipPrefix: 'وضع التطوير|Mode développement|Dev mode',
  vstepDevChipEmail: 'رمز البريد|Code e-mail|Email code',
  vstepDevChipPhone: 'رمز الهاتف|Code SMS|SMS code',
  vstepBack: 'رجوع|Retour|Back',
  vstepErrInvalidCode: 'الرمز غير صحيح{attempts}|Code invalide{attempts}|Invalid code{attempts}',
  vstepErrCodeExpired: 'انتهت صلاحية الرمز — أعد إرسال رمز جديد|Ce code a expiré — veuillez en renvoyer un nouveau|This code has expired — please resend a new one',
  vstepErrTooManyAttempts: 'تجاوزت عدد المحاولات — أعد إرسال رمز جديد|Trop de tentatives — veuillez renvoyer un nouveau code|Too many attempts — please resend a new code',
  vstepErrNoPendingCode: 'لا يوجد رمز فعّال — أعد إرسال رمز جديد|Aucun code actif — veuillez en renvoyer un nouveau|No active code — please resend a new one',
  vstepErrResendCooldown: 'انتظر {seconds} ثانية قبل إعادة الإرسال|Attendez {seconds}s avant de renvoyer|Wait {seconds}s before resending',
  vstepErrAlreadyVerified: 'تم التحقق من هذا الحساب مسبقاً|Ce compte est déjà vérifié|This account is already verified',
  vstepErrIncomplete: 'أدخل الرمز كاملاً|Saisissez le code complet|Enter the full code',
  vstepErrUsernameConflict: 'اسم المستخدم حُجز من حساب آخر أثناء التحقق — ارجع وغيّره ثم أكّد الرموز مجدداً|Ce nom d\u2019utilisateur a été réservé par un autre compte pendant la vérification — revenez, modifiez-le puis confirmez à nouveau|That username was claimed by another account while you were verifying — go back, change it, and confirm the codes again',
  vstepErrEmailConflict: 'البريد الإلكتروني حُجز من حساب آخر أثناء التحقق — ارجع وغيّره ثم أكّد الرموز مجدداً|Cet e-mail a été réservé par un autre compte pendant la vérification — revenez, modifiez-le puis confirmez à nouveau|That email was claimed by another account while you were verifying — go back, change it, and confirm the codes again',
  vstepErrPhoneConflict: 'رقم الهاتف حُجز من حساب آخر أثناء التحقق — ارجع وغيّره ثم أكّد الرموز مجدداً|Ce numéro de téléphone a été réservé par un autre compte pendant la vérification — revenez, modifiez-le puis confirmez à nouveau|That phone number was claimed by another account while you were verifying — go back, change it, and confirm the codes again',
  vstepErrCloudUnreachable: 'يتطلب تأكيد الحساب اتصالاً بالإنترنت — تحقق من اتصالك ثم أعد المحاولة|La vérification du compte nécessite une connexion Internet — vérifiez votre connexion puis réessayez|Account confirmation requires an internet connection — check your connection and try again',
  vstepErrGeneric: 'حدث خطأ — حاول مجدداً|Une erreur est survenue — veuillez réessayer|Something went wrong — please try again',
  vstepRemainingAttempts: ' · محاولات متبقية: {n}| · {n} tentatives restantes| · {n} attempts left',
  vstepTokenInvalid: 'انتهت صلاحية جلسة التحقق. نرجو إعادة المحاولة.|Votre session de vérification a expiré. Veuillez réessayer.|Your verification session has expired. Please try again.',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06144ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06144ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06144)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
