import type { TranslationKeys } from './ar';

/**
 * 0.6.134 — SERVER-SIDE RELEASE BUILD (App Signing → "Build on server")
 * string additions.
 *
 * Same standalone-additions pattern as 06128/06129/06133 (see i18n/index.ts):
 * Arabic carries the source strings, French and English carry their
 * translations, merged into EVERY dictionary at load time. The keys are ALSO
 * part of TranslationKeys (extended in i18n/index.ts) so every t('...')
 * call type-checks.
 */
const I18N_ADDITIONS_06134 = {
  // ─── Build card header ──
  buildTitle: 'بناء إصدار موقّع على الخادم|Build signé sur le serveur|Build signed release on server',
  buildDesc: 'يبني الخادم ملف AAB (لـ Google Play) وإصدار APK (للتثبيت الجانبي) في عملية واحدة، ويوقّع الاثنين بنفس المفتاح المُحمَّل. يحدث البناء على الخادم (VPS) — لا على GitHub — ولا يخرج مفتاح التوقيع ولا كلمات السر من الخادم أبداً.|Le serveur génère l\u2019AAB (pour Google Play) et l\u2019APK release (sideload) en une seule passe, signés avec la même clé téléchargée. La compilation se fait sur le VPS — jamais sur GitHub — et la clé comme les mots de passe ne quittent jamais le serveur.|The server builds the AAB (for Google Play) and the release APK (for sideloading) in one pass, signing BOTH with the same uploaded key. Building happens on the VPS — never on GitHub — and the signing key and passwords never leave the server.',

  // ─── Prechecks ──
  buildPrecheckTitle: 'جاهزية الخادم|Préparation du serveur|Server readiness',
  buildPrecheckSigning: 'مفتاح التوقيع|Clé de signature|Signing key',
  buildPrecheckJava: 'Java (JDK)|Java (JDK)|Java (JDK)',
  buildPrecheckSdk: 'Android SDK|Android SDK|Android SDK',
  buildPrecheckGradle: 'Gradle wrapper|Gradle wrapper|Gradle wrapper',
  buildPrecheckOk: 'متوفر|Disponible|Available',
  buildPrecheckMissing: 'غير متوفر|Absent|Missing',
  buildPrecheckBuildVersion: 'إصدار التطبيق|Version de l\u2019application|App version',

  // ─── Actions ──
  buildBtn: 'بناء AAB + APK release|Compiler AAB + APK release|Build AAB + release APK',
  buildBtnRunning: 'جارٍ البناء على الخادم…|Compilation en cours sur le serveur…|Building on the server…',
  buildCancelBtn: 'إلغاء البناء|Annuler la compilation|Cancel build',
  buildStarted: 'بدأ البناء على الخادم — تابع التقدم أدناه.|Compilation démarrée sur le serveur — suivez la progression ci-dessous.|Build started on the server — follow the progress below.',
  buildConflict: 'هناك بناء قيد التنفيذ بالفعل — انتظر انتهاءه أو ألغِه أولاً.|Une compilation est déjà en cours — attendez la fin ou annulez-la d\u2019abord.|A build is already running — wait for it to finish or cancel it first.',
  buildFailed: 'فشل البناء|Échec de la compilation|Build failed',
  buildSucceeded: 'تم بناء الملفات وتسجيلها كمسودات|Artefacts compilés et enregistrés comme brouillons|Artifacts built and registered as drafts',
  buildCancelled: 'تم إلغاء البناء|Compilation annulée|Build cancelled',

  // ─── Steps ──
  buildStepQueued: 'في قائمة الانتظار|En attente|Queued',
  buildStepPrecheck: 'فحص ما قبل البناء|Vérifications|Precheck',
  buildStepWebExport: 'تصدير واجهة الويب|Export web|Web export',
  buildStepCapSync: 'مزامنة Capacitor|Synchronisation Capacitor|Capacitor sync',
  buildStepGradle: 'بناء Gradle (AAB + APK)|Compilation Gradle (AAB + APK)|Gradle build (AAB + APK)',
  buildStepRegister: 'تسجيل الملفات|Enregistrement des artefacts|Registering artifacts',
  buildStepDone: 'انتهى|Terminé|Done',

  // ─── Log + results ──
  buildLogTitle: 'سجل البناء (آخر الأسطر)|Journal de compilation (fin)|Build log (tail)',
  buildArtifactsTitle: 'الملفات الناتجة — مسودات في تبويب المثبّتات|Artefacts résultants — brouillons dans l\u2019onglet Installateurs|Resulting artifacts — drafts in the Installers tab',
  buildDraftNote: 'الملفات تُسجَّل كمسودات؛ فعّل الإصدار من تبويب المثبّتات لنشره.|Les fichiers sont enregistrés comme brouillons ; activez la version depuis l\u2019onglet Installateurs pour la publier.|Artifacts register as drafts; activate the version from the Installers tab to publish it.',
  buildAabNote: 'AAB — يُرفع على Google Play فقط؛ لا يحتاج تحديثات دلتا (Play يولّدها بنفسه) ولا يظهر في قسم التنزيل العام.|AAB — téléversement Google Play uniquement ; pas de mises à jour delta (Play les génère lui-même) et absent du téléchargement public.|AAB — Google Play upload only; needs no delta updates (Play generates its own) and never appears in the public download section.',
  buildApkNote: 'APK release — للتثبيت الجانبي؛ يدعم تحديثات الدلتا للإصدارات القديمة بعد التنشيط.|APK release — pour le sideload ; prend en charge les mises à jour delta après activation.|Release APK — for sideloading; supports delta updates for older installs once activated.',
  buildSameKeyNote: 'الملفان موقّعان بنفس المفتاح — التحديث من APK إلى APK يعمل بدون إزالة التطبيق.|Les deux fichiers sont signés avec la même clé — la mise à jour APK→APK s\u2019installe sans désinstallation.|Both artifacts are signed with the SAME key — APK→APK updates install in place, no uninstall needed.',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06134ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06134ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06134)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
