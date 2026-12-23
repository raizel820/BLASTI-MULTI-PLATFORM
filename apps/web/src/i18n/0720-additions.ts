import type { TranslationKeys } from './ar';

/**
 * 0.7.20 — download engine UI strings (public landing download section).
 *
 * Standalone-additions pattern: `ar|fr|en` pipe format, merged into EVERY
 * dictionary at load time (see i18n/index.ts).
 */
const I18N_ADDITIONS_0720 = {
  downloadEngineBusyTitle: 'الخادم يوزع النطاق الترددي الآن|Le serveur répartit la bande passante|The server is sharing its bandwidth',
  downloadEngineBusyDesc: 'توجد {n} عمليات تحميل نشطة حالياً — يقوم محرك التحميل بتوزيع السرعة المتاحة بإنصاف بين جميع المستخدمين، وقد يستغرق تحميلك وقتاً أطول قليلاً.{br}تُمنح تحديثات التطبيق الإلزامية أولوية أعلى تلقائياً.|{n} téléchargements sont actifs — le moteur répartit équitablement la vitesse entre tous les utilisateurs ; votre téléchargement peut être un peu plus long.{br}Les mises à jour obligatoires ont automatiquement la priorité.|{n} downloads are active right now — the download engine shares the available speed fairly across all users, so yours may take a little longer.{br}Mandatory app updates automatically get higher priority.',
} as const;

/** Split the `ar|fr|en` pipe strings into per-language partial dictionaries. */
export function splitAdditions0720ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const ar: Partial<Record<TranslationKeys, string>> = {};
  const fr: Partial<Record<TranslationKeys, string>> = {};
  const en: Partial<Record<TranslationKeys, string>> = {};
  for (const [key, value] of Object.entries(I18N_ADDITIONS_0720)) {
    const parts = String(value).split('|');
    ar[key as TranslationKeys] = parts[0];
    fr[key as TranslationKeys] = parts[1] ?? parts[0];
    en[key as TranslationKeys] = parts[2] ?? parts[0];
  }
  return { ar, fr, en };
}
