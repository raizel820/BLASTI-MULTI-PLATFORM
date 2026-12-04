import type { TranslationKeys } from './ar';

/**
 * 0.6.147 — STORAGE REORG + AAB→APK CONVERSION + DOWNLOAD BUTTONS.
 *
 * Three user requests in one release:
 *   1. Storage manager reorganized into a type-aware folder hierarchy
 *      (apps version → desktop/mobile → release/debug/play-store → apk/aab/
 *      patch/ref) — the Installers tab shows the artifact's folder path.
 *   2. AAB → sideload APK conversion (Public Apps Settings): a dialog driving
 *      the server-side bundletool job that merges the Play bundle into ONE
 *      signed universal APK so the admin can sideload it and TEST whether the
 *      payment module survived the Play edition.
 *   3. Download buttons EVERYWHERE: per-file download + multi-select batch
 *      ZIP download in the Installers tab (apk/aab/exe/patch …), per-row
 *      download in the Versions tab, and batch ZIP in the Storage Manager.
 *
 * Also: the 7 accreted Public Apps Settings tabs merged into 5
 * workflow-ordered tabs (new tab labels below).
 *
 * Same standalone-additions pattern as 06128/…/06144 (see i18n/index.ts):
 * `ar|fr|en` pipe format, merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06147 = {
  // ─── Reorganized tab labels (7 → 5) ──
  publicAppTabSigningBuild: 'التوقيع والبناء|Signature et build|Signing & Build',
  publicAppTabRelease: 'الإصدار والدفع|Publication et push|Release & Push',
  publicAppTabInsights: 'البيانات والتوافق|Télémétrie et compatibilité|Insights',

  // ─── Multi-select + per-file download (Installers tab) ──
  publicAppSelectedCount: 'ملف محدد|fichier(s) sélectionné(s)|file(s) selected',
  publicAppSelectAll: 'تحديد كل ملفات هذه المجموعة|Tout sélectionner dans ce groupe|Select all files in this group',
  publicAppSelectForDownload: 'تحميل|Télécharger|Download',
  publicAppDownloadBtn: 'تنزيل|Télécharger|Download',
  publicAppDownloadDone: 'تم التنزيل|Téléchargement terminé|Downloaded',
  publicAppDownloadFailed: 'فشل التنزيل|Échec du téléchargement|Download failed',
  publicAppDownloadSelected: 'تنزيل المحدد (ZIP)|Télécharger la sélection (ZIP)|Download selected (ZIP)',
  publicAppDownloadBatchDone: 'تم تنزيل الملفات المحددة|Sélection téléchargée|Selected files downloaded',
  publicAppDownloadBatchFailed: 'فشل تنزيل الملفات المحددة|Échec du téléchargement de la sélection|Batch download failed',
  publicAppClearSelection: 'مسح التحديد|Effacer la sélection|Clear selection',

  // ─── AAB → universal sideload APK conversion ──
  publicAppConvertAction: 'AAB ← APK|AAB → APK|AAB → APK',
  publicAppConvertTitle: 'تحويل AAB إلى APK للتثبيت الجانبي|Convertir l\u2019AAB en APK à installer directement|Convert AAB to sideload APK',
  publicAppConvertDesc: 'تحويل حزمة Play إلى APK شامل موقّع قابل للتثبيت المباشر|Convertir le bundle Play en un APK universel signé et installable|Convert the Play bundle into a signed, installable universal APK',
  publicAppConvertNote: 'يستخدم هذه العملية أداة Google bundletool لدمج الحزمة في APK واحد موقّع بمفتاح الإصدار نفسه — النتيجة ملف اختبار غير مرتبط بسجل إصدار: ثبّته جانبياً للتأكد مما إذا كانت ميزة (مثل الدفع داخل التطبيق) ما زالت موجودة في نسخة Play، أو فعّله صراحةً لتوزيعه.|Cet outil utilise bundletool (Google) pour fusionner le bundle en un APK signé avec la même clé de publication — le résultat est un artefact de test non lié à une version : installez-le en sideload pour vérifier si une fonctionnalité (ex. les paiements in-app) existe toujours dans l\u2019édition Play, ou activez-le explicitement pour le distribuer.|This runs Google\u2019s bundletool to merge the bundle into one APK signed with the same release key — the result is a TEST artifact not linked to a version row: sideload it to check whether a feature (e.g. in-app payments) is still present in the Play edition, or activate it explicitly to distribute it.',
  publicAppConvertRunning: 'جارٍ التحويل…|Conversion en cours…|Converting…',
  publicAppConvertStep_queued: 'في قائمة الانتظار|En attente|Queued',
  publicAppConvertStep_resolve: 'التحقق من الأدوات ومفتاح التوقيع|Résolution des outils et de la clé|Resolving tools & signing key',
  publicAppConvertStep_bundletool: 'بناء APK الشامل عبر bundletool|Construction de l\u2019APK universel (bundletool)|Building universal APK (bundletool)',
  publicAppConvertStep_extract: 'استخراج APK من الأرشيف|Extraction de l\u2019APK de l\u2019archive|Extracting APK from archive',
  publicAppConvertStep_register: 'حفظ الملف في مستودع التطبيقات|Enregistrement dans le magasin d\u2019artefacts|Registering into the artifact store',
  publicAppConvertSuccess: 'اكتمل التحويل — APK جاهز للتنزيل|Conversion terminée — APK prêt à télécharger|Conversion finished — APK ready to download',
  publicAppConvertFailed: 'فشل التحويل|Échec de la conversion|Conversion failed',
  publicAppConvertCancel: 'إلغاء|Annuler|Cancel',
  publicAppConvertDownload: 'تنزيل APK|Télécharger l\u2019APK|Download APK',
  publicAppConvertActivate: 'تفعيل هذا الملف|Activer ce fichier|Activate this file',
  publicAppConvertSignature: 'فحص التوقيع|Vérification de la signature|Signature check',

  // ─── Storage Manager — batch ZIP download ──
  storageDownloadBatch: 'تنزيل المحدد (ZIP)|Télécharger la sélection (ZIP)|Download selected (ZIP)',
  storageDownloadBatchStarted: 'جارٍ تنزيل {count} ملفاً كأرشيف ZIP|Téléchargement de {count} fichier(s) en ZIP|Downloading {count} file(s) as a ZIP archive',
  storageDownloadBatchFailed: 'فشل تنزيل الأرشيف|Échec du téléchargement de l\u2019archive|Archive download failed',
  storageDownloadBatchNoFiles: 'حدد ملفاً واحداً على الأقل (المجلدات لا تُضمن في أرشيف التنزيل)|Sélectionnez au moins un fichier (les dossiers ne sont pas inclus dans l\u2019archive)|Select at least one file (folders are not included in the archive)',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06147ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06147ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06147)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
