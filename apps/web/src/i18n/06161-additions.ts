import type { TranslationKeys } from './ar';

/**
 * 0.6.161 — PUBLIC legal section on the home page.
 *
 * The classic homepage gets a public "Privacy Policy & User Agreements"
 * section above the footer (fed by the public /api/legal-documents endpoint)
 * plus a Legal column in its footer that opens the same document viewer.
 *
 * Same standalone-additions pattern as 06160 (see i18n/index.ts):
 * `ar|fr|en` pipe format, merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06161 = {
  // ─── Section heading ──
  publicLegalTitle: 'سياسة الخصوصية واتفاقيات الاستخدام|Politique de confidentialité et contrats d’utilisation|Privacy Policy & User Agreements',
  publicLegalSubtitle: 'اطّلع على الوثائق الرسمية التي تحكم استخدامك لمنصة BLASTI — الإصدارات المعتمدة فعليًا هي نفسها المسجلة في سجل الموافقات.|Consultez les documents officiels qui régissent votre utilisation de BLASTI — les versions actives sont celles enregistrées dans le registre de consentement.|Read the official documents that govern your use of BLASTI — the active versions are the exact ones recorded in the consent ledger.',

  // ─── Cards ──
  publicLegalPrivacyDesc: 'كيف نجمع بياناتك ونستخدمها ونحميها — وبأي حقوق تتحكم بها.|Comment nous collectons, utilisons et protégeons vos données — et quels droits vous avez.|How we collect, use and protect your data — and the rights you have over it.',
  publicLegalAgreementsDesc: 'الشروط التي تحكم حسابك واستخدامك للخدمة، حسب نوع حسابك.|Les conditions qui régissent votre compte et votre utilisation du service, selon votre type de compte.|The terms that govern your account and use of the service, depending on your account type.',

  // ─── Actions / states ──
  publicLegalRead: 'قراءة الوثيقة|Lire le document|Read document',
  publicLegalLoadError: 'تعذر تحميل الوثائق القانونية الآن.|Impossible de charger les documents juridiques pour le moment.|Could not load the legal documents right now.',
  publicLegalNoDocs: 'لا توجد وثائق منشورة بعد.|Aucun document publié pour le moment.|No documents published yet.',
  publicLegalSectionLabel: 'الوثائق القانونية|Documents légaux|Legal documents',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06161ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06161ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06161)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
