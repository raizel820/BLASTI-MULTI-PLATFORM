import type { TranslationKeys } from './ar';

/**
 * 0.6.154 — RELEASES BUILT BY GITHUB ACTIONS, SIGNED (RESOURCE-LIMITED) ON
 * THE VPS.
 *
 * User request: "generating release apk and aab files on the vps server put a
 * big load on the server and might damage the build when cpu usage is maxed".
 * The release APK + Play AAB + the converted "Google Play APK version" are
 * now built UNSIGNED by CI (build-installers.yml → job mobile-release) and
 * the server only SIGNS the incoming artifacts (lib/release-signing.ts) under
 * strict CPU/IO limits. The old "Build on server" card in App Signing became
 * the CI-build + signing-queue panel below.
 *
 * Same standalone-additions pattern as 06128/…/06153 (see i18n/index.ts):
 * `ar|fr|en` pipe format, merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06154 = {
  // ─── App Signing → release builds & server signing card ──
  ciBuildTitle: 'إصدارات التطبيق: بناء GitHub Actions + توقيع الخادم|Publications : build GitHub Actions + signature serveur|Release builds (GitHub Actions) + server signing',
  ciBuildDesc: 'تُبنى ملفات الإصدار (APK الكامل + حزمة Google Play AAB + نسخة Google Play APK) عبر GitHub Actions بشكل غير موقّع، ثم يستقبلها هذا الخادم ويوقّعها بمفتاح الإصدار ضمن حدود موارد صارمة — مفتاح التوقيع لا يغادر الخادم أبداً.|Les fichiers de release (APK complet + AAB Google Play + APK « Google Play ») sont construits par GitHub Actions sans signature, puis ce serveur les signe avec votre clé de publication sous des limites de ressources strictes — la clé ne quitte jamais le serveur.|The release files (full APK + Google Play AAB + the Google Play APK version) are built UNSIGNED by GitHub Actions; this server then signs them with your release key under strict resource limits. The signing key never leaves the server.',
  ciSigningReadinessTitle: 'جاهزية التوقيع على الخادم|Préparation de la signature sur le serveur|Signing readiness on this server',
  ciTriggerTitle: 'كيف تبدأ دورة الإصدار؟|Comment lancer un cycle de release ?|How to trigger a release cycle',
  ciTriggerDesc: 'شغّل سير العمل «Build Installers» في GitHub Actions (أو ادفع إلى master). عند انتهاء البناء تُرفع الملفات غير الموقّعة تلقائياً إلى صندوق التوقيع هنا وتبدأ قائمة التوقيع بالترتيب.|Lancez le workflow « Build Installers » dans GitHub Actions (ou poussez sur master). Les fichiers non signés sont téléversés automatiquement dans la boîte de réception de signature et la file démarre.|Run the "Build Installers" workflow in GitHub Actions (or push to master). The unsigned artifacts are uploaded automatically to the signing inbox here and the signing queue starts.',
  ciLimitsNote: 'يُنفَّذ التوقيع بحدود موارد تمنع أي إثقال للخادم|La signature s\u2019exécute avec des limites de ressources qui empêchent toute saturation du serveur|Signing runs under resource limits that can never saturate the server',
  ciInboxPending: '{n} ملف في صندوق التوقيع بانتظار المعالجة (بعد إعادة تشغيل الخادم أو فشل سابق)|{n} fichier(s) dans la boîte de signature en attente (après un redémarrage ou un échec)|{n} file(s) waiting in the signing inbox (left by a restart or a failed attempt)',
  ciProcessInboxBtn: 'معالجة الصندوق|Traiter la boîte|Process inbox',
  ciInboxProcessed: 'أُضيفت ملفات الصندوق إلى قائمة التوقيع|Fichiers de la boîte ajoutés à la file de signature|Inbox files queued for signing',
  ciQueueTitle: 'قائمة التوقيع|File de signature|Signing queue',
  ciQueueEmpty: 'لا توجد مهام توقيع حالياً — تنطلق تلقائياً عند وصول ملفات GitHub Actions.|Aucune tâche de signature pour le moment — elle démarre automatiquement à l\u2019arrivée des artefacts GitHub Actions.|No signing jobs right now — they start automatically when the GitHub Actions artifacts arrive.',
  ciQueuedBadge: 'في الانتظار|En attente|Queued',
  ciCancelJobBtn: 'إلغاء|Annuler|Cancel',
  ciJobCancelled: 'أُلغيت مهمة التوقيع|Tâche de signature annulée|Signing job cancelled',
  ciSignStepResolve: 'فحص المفتاح والأدوات|Clé et outils|Key & tools',
  ciSignStepSign: 'التوقيع|Signature|Signing',
  ciSignStepVerify: 'التحقق من التوقيع|Vérification|Verification',
  ciSignStepRegister: 'التسجيل كمسودة|Enregistrement (brouillon)|Registering (draft)',
  ciSignStepDone: 'اكتمل|Terminé|Done',
  ciPrecheckApksigner: 'أداة apksigner (حزمة تطوير أندرويد)|Outil apksigner (SDK Android)|apksigner tool (Android SDK)',
  ciPrecheckJarsigner: 'أداة jarsigner (JDK)|Outil jarsigner (JDK)|jarsigner tool (JDK)',
  ciPrecheckKeytool: 'أداة keytool (JDK)|Outil keytool (JDK)|keytool tool (JDK)',
  ciKindReleaseApk: 'APK release (النسخة الكاملة)|APK release (édition complète)|Release APK (full edition)',
  ciKindReleaseAab: 'حزمة Play (AAB)|Bundle Play (AAB)|Play bundle (AAB)',
  ciKindGooglePlayApk: 'نسخة Google Play APK|Version Google Play APK|Google Play APK version',
  ciGooglePlayNote: 'نسخة Google Play APK مبنية من حزمة Play نفسها (الدفع داخل التطبيق مُستبعد حسب سياسة Google Play) — ملف اختبار غير مرتبط بسجل إصدار: ثبّته جانبياً لاختبار ميزة الدفع، أو فعّله صراحةً من تبويب المثبّتات إذا أردت توزيعه.|APK « Google Play » construit depuis le bundle Play lui-même (paiements in-app exclus par la politique Google Play) — artefact de test non lié à une version : installez-le en sideload pour tester les paiements, ou activez-le explicitement depuis l\u2019onglet Installateurs.|The Google Play APK version is built FROM the Play bundle itself (in-app payments excluded per Google Play policy) — a TEST artifact not linked to a version row: sideload it to test payments, or activate it explicitly from the Installers tab.',
  ciFlowNote: 'المسار: GitHub Actions يبني → يرفع الملفات غير الموقّعة إلى الخادم → الخادم يوقّعها بالترتيب وحدود موارد → تظهر المسودات في تبويب المثبّتات للتنشيط.|Flux : GitHub Actions construit → téléverse les fichiers non signés → le serveur les signe en file avec limites de ressources → les brouillons apparaissent dans l\u2019onglet Installateurs pour activation.|Flow: GitHub Actions builds → uploads unsigned → the server signs them sequentially under resource limits → drafts appear in the Installers tab for activation.',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06154ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06154ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06154)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
