import type { TranslationKeys } from './ar';

/**
 * 0.6.148 — CATEGORY LANDING PAGES + header category dropdown.
 *
 * One dedicated, animated marketing landing page per platform category
 * (doctors / clinics / lawyers / barbers / banks) at #/category/<slug>, plus
 * a "Categories" dropdown in the homepage header that links to each page.
 * The per-category copy lives in
 * components/landing/category-content.ts (hero titles, fun pain points,
 * benefits, steps, quotes — already trilingual) — the keys below are only
 * the SHARED UI chrome around it.
 *
 * Same standalone-additions pattern as 06128/…/06147 (see i18n/index.ts):
 * `ar|fr|en` pipe format, merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06148 = {
  // ─── Homepage header dropdown ──
  categoriesNav: 'التصنيفات|Catégories|Categories',
  categoriesNavHint: 'اكتشف كيف يخدم بلاصتي مجالك|Découvrez BLASTI pour votre secteur|See how BLASTI serves your field',
  exploreCategories: 'استكشف بلاصتي حسب مجالك|Explorez BLASTI par secteur|Explore BLASTI by category',

  // ─── Category landing page chrome ──
  categoryBackHome: 'الرئيسية|Accueil|Home',
  categoryOtherCategories: 'تصنيفات أخرى|Autres catégories|Other categories',
  categoryPainTitle: 'هل يبدو هذا مألوفاً؟|Ça vous parle ?|Sound familiar?',
  categoryPainSub: 'المشاكل التي نسمعها من كل مجال — وحل بلاصتي لها|Les problèmes que nous entendons dans chaque secteur — et la réponse BLASTI|The problems we hear from every field — and BLASTI\u2019s answer',
  categoryHowItHelps: 'كيف يغيّر بلاصتي يومك|Comment BLASTI change votre journée|How BLASTI changes your day',
  categoryStepsTitle: 'الانطلاق لا يستغرق سوى دقائق|Démarrage en quelques minutes|Up and running in minutes',
  categoryStepsSub: 'ثلاث خطوات فقط تفصلك عن طوابير أهدأ وعملاء أكثر ارتياحاً|Trois étapes vous séparent de files plus calmes et de clients apaisés|Three steps between you and calmer queues, happier clients',
  categoryFunFactLabel: 'حقيقة ممتعة|Le saviez-vous ?|Fun fact',
  categoryQuoteLabel: 'من عبدة حقيقية|D\u2019un vrai client|From a real user',
  categoryCtaTitle: 'جاهز لتجربته؟|Prêt à l\u2019essayer ?|Ready to try it?',
  categoryCtaSub: 'أنشئ حسابك المجاني أو حمّل التطبيق — وأنتقل إلى طابور يعمل من أجلك|Créez votre compte gratuit ou téléchargez l\u2019application — et laissez la file travailler pour vous|Create your free account or download the app — and let the queue work for you',
  categoryCtaRegister: 'أنشئ حسابك|Créer un compte|Create account',
  categoryCtaTalk: 'تحدث مع الفريق|Parler à l\u2019équipe|Talk to the team',
  categoryStatWait: 'أقل انتظاراً في القاعة|Moins d\u2019attente en salle|Less waiting-room time',
  categoryStatCalls: 'استدعاءات في الوقت المناسب|Appels au bon moment|On-time calls',
  categoryStatShowup: 'عملاء يحضرون في موعدهم|Clients qui arrivent à l\u2019heure|Clients showing up on time',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06148ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06148ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06148)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
