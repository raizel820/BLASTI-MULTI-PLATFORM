import type { TranslationKeys } from './ar';

/**
 * 0.6.129 — FIRST-SESSION WELCOME DIALOG string additions.
 *
 * Shipped as a standalone additions module (the 0.6.128 pattern — see
 * 06128-additions.ts) so the release can be pushed through the GitHub
 * contents API, which replaces whole files only — the three ~300KB
 * dictionary files are far too large to round-trip. These keys are merged
 * into EVERY dictionary at load time (see i18n/index.ts): Arabic carries
 * the source strings, French and English carry their translations, and the
 * lazy en/fr chunk loader re-merges them on arrival so a late dictionary
 * can never drop them.
 *
 * The keys are ALSO part of TranslationKeys (extended in i18n/index.ts) so
 * every t('...') call below type-checks.
 */
const I18N_ADDITIONS_06129 = {
  // ─── First-session welcome dialog: role-customized settings ──
  onboardingChannelTitle: 'كيف نصل إليك؟|Comment vous joindre ?|How should we reach you?',
  onboardingChannelDesc: 'اختر كيف تريد استقبال إشعارات دورك|Choisissez comment recevoir vos notifications de tour|Choose how you want to receive your turn notifications',
  notifChannelAppOnly: 'التطبيق فقط|Application uniquement|App only',
  notifChannelAppOnlyDesc: 'إشعارات داخل التطبيق فقط — مجاني|Notifications dans l\'application uniquement — gratuit|In-app notifications only — free',
  notifChannelSms: 'رسائل SMS|SMS|SMS',
  notifChannelSmsDesc: 'تنبيهات برسائل نصية عند اقتراب دورك|Alertes par SMS à l\'approche de votre tour|Text message alerts when your turn is near',
  notifChannelWhatsapp: 'واتساب|WhatsApp|WhatsApp',
  notifChannelWhatsappDesc: 'تنبيهات عبر واتساب عند اقتراب دورك|Alertes WhatsApp à l\'approche de votre tour|WhatsApp message alerts when your turn is near',
  notifChannelBoth: 'SMS + واتساب|SMS + WhatsApp|SMS + WhatsApp',
  notifChannelBothDesc: 'رسائل نصية وواتساب معاً|SMS et WhatsApp combinés|Text messages and WhatsApp combined',
  onboardingAlertsTitle: 'تذكيرات الدور|Rappels de tour|Turn reminders',
  onboardingAlertsDesc: 'اختر متى وكيف نذكّرك قبل دورك|Choisissez quand et comment vous rappeler avant votre tour|Choose when and how we remind you before your turn',
  queueEventsTitle: 'أحداث الطابور|Événements de file|Queue events',
  ownerAccountPrefsTitle: 'تفضيلات الحساب|Préférences du compte|Account preferences',
  ownerAccountPrefsDesc: 'اللغة والإشعارات وتذكيرات الدور لحسابك الشخصي — إعدادات طابور المؤسسة في الأقسام أدناه|Langue, notifications et rappels de tour pour VOTRE compte — les réglages de la file d\'attente sont dans les sections ci-dessous|Language, notifications and turn alerts for YOUR account — agency queue settings live in the sections below',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06129ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06129ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06129)) {
    const [arVal, frVal, enVal] = piped.split('|');
    (result.ar as Record<string, string>)[key] = arVal;
    (result.fr as Record<string, string>)[key] = frVal;
    (result.en as Record<string, string>)[key] = enVal;
  }
  return result;
}
