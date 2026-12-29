import type { TranslationKeys } from './ar';

/**
 * 0.7.18 — STRICT Google Play payment stripping (UI strings).
 *
 * Product requirement + Play policy: the Play AAB must carry NO payment
 * wording at all — no "payments unavailable in this version" notices, no
 * steering to another distribution. The two 0.6.171-era phrases
 * (paymentsUnavailablePlay / playPaymentsNote) are deleted entirely; the
 * subscriptions page on Play renders ONLY the subscription status and the
 * features it already includes.
 *
 * The ONE payment-related sentence that is ALLOWED to exist lives on the
 * DIRECT editions only (web / desktop / website APK): playStorePaymentNote —
 * explaining that payment is not supported on the Google Play version.
 * The Play AAB never renders it.
 *
 * Standalone-additions pattern: `ar|fr|en` pipe format, merged into EVERY
 * dictionary at load time (see i18n/index.ts).
 */
const IS_PLAY_EDITION = process.env.NEXT_PUBLIC_BLASTI_EDITION === 'play';

const I18N_ADDITIONS_07180 = {
  // ─── Direct editions only: the Play-version clarification ──
  // 0.8.00 — constant-folded to empty string in play builds so NO steering
  // wording ever exists inside the Google Play AAB JS bundle.
  playStorePaymentNote: IS_PLAY_EDITION
    ? '||'
    : 'ملاحظة: الدفع غير مدعوم في نسخة متجر Google Play من التطبيق — للاشتراك أو التجديد استخدم تطبيق الويب أو تطبيق سطح المكتب أو التطبيق المنشور على الموقع.|Remarque : le paiement n\u2019est pas pris en charge dans la version Google Play de l\u2019application — pour vous abonner ou renouveler, utilisez l\u2019application web, l\u2019application de bureau ou l\u2019APK publié sur le site.|Note: payment is not supported on the Google Play version of the app — to subscribe or renew, use the web app, the desktop app, or the APK published on the website.',

  // ─── Play edition: neutral subscription-status copy (no renewal steering) ──
  subscriptionExpiredNeutral:
    'انتهى اشتراكك|Votre abonnement a expiré|Your subscription has expired',

  // ─── Play edition: neutral page subtitle (direct copy mentions payments &
  // invoices — forbidden wording in the AAB) ──
  subscriptionsSubNeutral:
    'حالة اشتراك الوكالة والميزات المتاحة حالياً|Statut de l\'abonnement et fonctionnalités disponibles|Agency subscription status and currently available features',

  // ─── Play edition: neutral free-plan caption (direct copy ends with "you
  // can upgrade anytime" = an upgrade/payment hint) ──
  freePlanIncludedNeutral:
    'خطة مجانية دائمة — تشمل حدودها المفعّلة حالياً|Forfait gratuit permanent — limites incluses activées|Permanent free plan — its built-in allowances are active',

  // ─── Play edition: neutral chat-locked copy (direct copy instructs to
  // upgrade — forbidden steering in the AAB) ──
  chatLockedNeutral:
    'المحادثات الداخلية غير مفعلة في باقتك الحالية|La messagerie interne n\'est pas incluse dans votre offre actuelle|Internal chat is not included in your current plan',

  // ─── Play edition: read-only "features currently available" card ──
  planFeaturesTitle:
    'الميزات المتاحة في باقتك|Fonctionnalités disponibles de votre offre|Features available on your plan',
  planFeaturesDesc:
    'كل ما يشمله اشتراك الوكالة الحالي|Tout ce que comprend votre abonnement actuel|Everything included in your current subscription',
} as const;

/** Split the `ar|fr|en` pipe strings into per-language partial dictionaries. */
export function splitAdditions07180ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const ar: Partial<Record<TranslationKeys, string>> = {};
  const fr: Partial<Record<TranslationKeys, string>> = {};
  const en: Partial<Record<TranslationKeys, string>> = {};
  for (const [key, value] of Object.entries(I18N_ADDITIONS_07180)) {
    const parts = String(value).split('|');
    ar[key as TranslationKeys] = parts[0];
    fr[key as TranslationKeys] = parts[1] ?? parts[0];
    en[key as TranslationKeys] = parts[2] ?? parts[0];
  }
  return { ar, fr, en };
}
