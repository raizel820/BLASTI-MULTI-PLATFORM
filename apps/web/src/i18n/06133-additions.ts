import type { TranslationKeys } from './ar';

/**
 * 0.6.133 — APP SIGNING (Public Apps Settings → App Signing) string additions.
 *
 * Shipped as a standalone additions module (the 0.6.128 pattern — see
 * 06128-additions.ts) so the three ~300KB dictionary files stay untouched.
 * These keys are merged into EVERY dictionary at load time (see i18n/index.ts):
 * Arabic carries the source strings, French and English carry their
 * translations, and the lazy en/fr chunk loader re-merges them on arrival so
 * a late dictionary can never drop them.
 *
 * The keys are ALSO part of TranslationKeys (extended in i18n/index.ts) so
 * every t('...') call type-checks.
 */
const I18N_ADDITIONS_06133 = {
  // ─── Tab + section headers ──
  publicAppTabSigning: 'توقيع التطبيق|Signature de l\u2019application|App Signing',
  signingTitle: 'مفتاح توقيع التطبيق|Clé de signature de l\u2019application|App Signing Key',
  signingDesc: 'حمّل ملف مفتاح التوقيع المستخدم لتوقيع حزمة AAB وإصدار APK للموبايل.|Téléchargez le fichier de clé utilisé pour signer l\u2019AAB et l\u2019APK release de l\u2019application mobile.|Upload the keystore file used to sign the mobile AAB and the release APK.',
  signingStatusTitle: 'حالة التوقيع|État de la signature|Signing status',

  // ─── Status card ──
  signingNotConfigured: 'لم يتم تحميل مفتاح توقيع مخصص|Aucune clé de signature personnalisée|No custom signing key uploaded',
  signingNotConfiguredDesc: 'تُوقَّع إصدارات AAB و APK حالياً بمفتاح التوزيع المدمج في BLASTI. حمّل مفتاحك الخاص أدناه للتوقيع به.|Les versions (AAB + APK) sont actuellement signées avec la clé de distribution BLASTI intégrée. Téléchargez votre propre keystore ci-dessous pour signer avec votre clé.|Release builds (AAB + APK) are currently signed with the built-in BLASTI distribution key. Upload your own keystore below to sign with your key.',
  signingConfigured: 'مفتاح التوقيع مُعد|Clé de signature configurée|Signing key configured',
  signingNextBuildNote: 'سيتم توقيع ملفات AAB و APK القادمة بهذا المفتاح.|Le prochain AAB et l\u2019APK release seront signés avec cette clé.|The next generated AAB and release APK will be signed with this key.',
  signingVerified: 'تم التحقق|Vérifiée|Verified',
  signingNotVerified: 'لم يتم التحقق من المفتاح (أداة keytool غير متوفرة على الخادم)|Clé non vérifiée (keytool indisponible sur le serveur)|Key not verified (keytool not available on the server)',
  signingUpdated: 'آخر تحديث|Dernière mise à jour|Updated',
  signingFingerprint: 'بصمة الشهادة (SHA-256)|Empreinte du certificat (SHA-256)|Certificate fingerprint (SHA-256)',
  signingBuildSource: 'مصدر التوقيع النشط|Source de signature active|Active signing source',
  signingBuildSourceUploaded: 'المفتاح المُحمَّل|Clé téléchargée|Uploaded key',
  signingBuildSourceEnv: 'متغيرات بيئة CI|Environnement CI|CI environment',
  signingBuildSourceStable: 'مفتاح التوزيع المدمج|Clé de distribution intégrée|Built-in distribution key',

  // ─── Upload / edit form ──
  signingFileLabel: 'ملف المفتاح|Fichier de clé|Key file',
  signingFileAccept: 'jks أو keystore أو p12|jks, keystore ou p12|.jks, .keystore or .p12',
  signingAliasLabel: 'اسم المفتاح (Key alias)|Alias de la clé|Key alias',
  signingStoreTypeLabel: 'نوع المخزن|Type de keystore|Keystore type',
  signingStoreTypeAuto: 'كشف تلقائي|Détection automatique|Auto-detect',
  signingStorePassLabel: 'كلمة سر المخزن|Mot de passe du keystore|Keystore password',
  signingKeyPassLabel: 'كلمة سر المفتاح (اختياري)|Mot de passe de la clé (optionnel)|Key password (optional)',
  signingKeyPassHint: 'اتركها فارغة لاستخدام كلمة سر المخزن|Laissez vide pour réutiliser le mot de passe du keystore|Leave empty to reuse the keystore password',
  signingUploadBtn: 'حفظ مفتاح التوقيع|Enregistrer la clé de signature|Save Signing Key',
  signingReplaceBtn: 'استبدال المفتاح|Remplacer la clé|Replace Key',
  signingRemoveBtn: 'إزالة المفتاح|Supprimer la clé|Remove Key',
  signingMissingFields: 'اختر ملف المفتاح وأدخل كلمة سر المخزن واسم المفتاح|Sélectionnez le fichier de clé et renseignez le mot de passe du keystore et l\u2019alias|Select a key file and fill in the keystore password and key alias',
  signingUploadDone: 'تم حفظ مفتاح التوقيع|Clé de signature enregistrée|Signing key saved',
  signingUploadFailed: 'فشل حفظ مفتاح التوقيع|Échec de l\u2019enregistrement de la clé de signature|Failed to save the signing key',
  signingVerifying: 'جارٍ التحقق من صحة المفتاح وكلمات السر…|Vérification de la clé et des mots de passe…|Verifying the key and passwords…',
  signingKeytoolHint: 'يُتحقق من المفتاح وكلمات السر على الخادم قبل الحفظ حتى لا يفشل البناء لاحقاً بسبب كلمة سر خاطئة.|La clé et les mots de passe sont vérifiés sur le serveur avant l\u2019enregistrement, pour qu\u2019un mot de passe erroné ne fasse jamais échouer un build.|The key and passwords are verified on the server before saving, so a wrong password can never fail a later build.',

  // ─── Remove confirmation ──
  signingRemoveConfirmTitle: 'إزالة مفتاح التوقيع؟|Supprimer la clé de signature ?|Remove signing key?',
  signingRemoveConfirmDesc: 'ستعود إصدارات الإطلاق إلى مفتاح التوزيع المدمج. الأجهزة التي ثبّتت إصدارات موقعة بالمفتاح المزال لن تقبل التحديثات الموقعة بمفتاح مختلف دون إزالة التطبيق أولاً.|Les versions release utiliseront à nouveau la clé de distribution intégrée. Les appareils ayant installé une version signée avec la clé supprimée refuseront les mises à jour signées avec une autre clé sans désinstaller d\u2019abord l\u2019application.|Release builds fall back to the built-in distribution key. Devices that installed a build signed with the removed key will refuse updates signed by a different key unless the old app is uninstalled first.',
  signingRemoveConfirmAction: 'إزالة|Supprimer|Remove',
  signingRemoved: 'تمت إزالة مفتاح التوقيع|Clé de signature supprimée|Signing key removed',

  // ─── How-to + warnings ──
  signingHowToTitle: 'توليد ملف AAB الموقّع|Générer l\u2019AAB signé|Generate the signed AAB',
  signingHowToCmd: 'bun run mobile:aab:release',
  signingHowToDesc: 'يبني حزمة Android App Bundle ويحفظها في جذر المشروع باسم BLASTI-v<الإصدار>-release.aab موقّعة بهذا المفتاح.|Compile l\u2019Android App Bundle et l\u2019enregistre à la racine du projet sous BLASTI-v<version>-release.aab, signé avec cette clé.|Builds the Android App Bundle and saves it to the project root as BLASTI-v<version>-release.aab — signed with this key.',
  signingHowToPublishDesc: 'يمكن إرفاق ملف AAB المولَّد بالإصدار المطابق من تبويب المثبّتات.|L\u2019AAB généré peut être joint à la version correspondante depuis l\u2019onglet Installateurs.|Attach the generated AAB to the matching version from the Installers tab.',
  signingWarnTitle: 'تحذير تغيير التوقيع|Avertissement de changement de signature|Signature change warning',
  signingWarnDesc: 'الأجهزة التي عليها إصدار سابق موقع بمفتاح مختلف لن تقبل هذا التحديث فوق التثبيت الحالي — يجب إزالة التطبيق القديم أولاً.|Les appareils avec une version précédente signée par une autre clé refuseront cette mise à jour par-dessus l\u2019installation existante — l\u2019ancienne application doit d\u2019abord être désinstallée.|Devices with a previously installed build signed by a different key will not accept this update over the existing installation — the old app must be uninstalled first.',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06133ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06133ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06133)) {
    const [arVal, frVal, enVal] = piped.split('|');
    (result.ar as Record<string, string>)[key] = arVal;
    (result.fr as Record<string, string>)[key] = frVal;
    (result.en as Record<string, string>)[key] = enVal;
  }
  return result;
}
