import type { TranslationKeys } from './ar';

/**
 * 0.6.137 — UPDATE MESSAGES + SIGNING SECURITY + JDK 21 strings.
 *
 * Context: (1) Public Apps Settings gains the "Update Messages" tab — the
 * admin writes the message shown for EVERY kind of update (app / delta /
 * push) in EN/AR/FR, replacing the CI's hardcoded "Automated build from
 * commit xxx (run #N)". (2) The uploaded signing key's storage is hardened
 * (AES-256-GCM encrypted passwords, keystore outside the repo, 0600/0700
 * permissions) and the App Signing page shows the audit state. (3) JDK 21
 * is the VPS standard (Gradle 8.14 runs 17–24; keytool ships inside the JDK).
 *
 * Same standalone-additions pattern as 06128/06129/06133/06134/06136 (see
 * i18n/index.ts): Arabic carries the source strings, French and English
 * carry their translations, merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06137 = {
  // ─── Public Apps Settings → Update Messages tab ──
  publicAppTabUpdateMessages: 'رسائل التحديث|Messages de mise à jour|Update Messages',

  updateMsgTitle: 'رسائل التحديث لكل الأنواع|Messages de mise à jour pour tous les types|Update messages for every kind',
  updateMsgDesc: 'اكتب الرسالة التي تظهر للمستخدمين عند كل نوع تحديث — بدلاً من رسالة GitHub الافتراضية «Automated build from commit …». الإنجليزية والعربية والفرنسية، مع متغيرات تُستبدل تلقائياً.|Rédigez le message affiché aux utilisateurs pour chaque type de mise à jour — au lieu du message GitHub par défaut « Automated build from commit … ». EN/AR/FR, avec variables remplacées automatiquement.|Write the message users see for EVERY kind of update — instead of the GitHub default "Automated build from commit …". EN/AR/FR, with placeholders replaced automatically.',
  updateMsgConfiguredCount: 'أنواع مُهيّأة: {count}|Types configurés : {count}|Configured kinds: {count}',
  updateMsgConfigured: 'مُهيّأ|Configuré|Configured',
  updateMsgNotConfigured: 'افتراضي|Par défaut|Default',
  updateMsgPlaceholdersTitle: 'المتغيرات المدعومة|Variables prises en charge|Supported placeholders',
  updateMsgPlaceholdersHint: 'تُستبدل تلقائياً عند النشر: الإصدار، كود commit ورقم run من CI، المنصة، والتاريخ. ترك النوع فارغاً = إبقاء السلوك السابق.|Remplacées automatiquement à la publication : version, commit et run de CI, plateforme, date. Laisser un type vide = comportement précédent.|Replaced automatically at publish time: version, CI commit and run number, platform, date. Leaving a kind empty = previous behaviour.',
  updateMsgKindApp: 'رسالة تحديث التطبيق (المثبّت)|Message de mise à jour (installeur)|App update message (installer)',
  updateMsgKindAppDesc: 'تُستخدم كملاحظات الإصدار عند نشر/رفع/بناء أي نسخة — تظهر في نافذة التحديث على كل الأجهزة.|Utilisée comme notes de version à la publication/upload/build — affichée dans la fenêtre de mise à jour sur tous les appareils.|Used as the release notes when a version is published/uploaded/built — rendered in the update dialog on every device.',
  updateMsgKindDelta: 'رسالة تحديث دلتا (الفرق المضغوط)|Message de mise à jour delta|Delta update message',
  updateMsgKindDeltaDesc: 'تُعرض عندما يصل التحديث كترقيع فرعي صغير (delta) بدلاً من المثبّت الكامل.|Affichée lorsque la mise à jour arrive sous forme de correctif différentiel plutôt que l\u2019installeur complet.|Shown when the update arrives as a small differential patch instead of the full installer.',
  updateMsgKindPush: 'رسالة التحديث المُرسل (الافتراضي)|Message par défaut de la poussée|Default push-update message',
  updateMsgKindPushDesc: 'تُستخدم عند إرسال تحديث للأجهزة دون كتابة رسالة — ويمكن إدراجها بزر واحد في تبويب المُرسِل.|Utilisée lorsqu\u2019une poussée est envoyée sans message saisi — insérable en un clic dans l\u2019onglet Pusher.|Used when an update is pushed without typing a message — one-click insert in the Pusher tab.',
  updateMsgPlaceholderEn: 'Update message in English — e.g. "BLASTI {version} is ready: faster queue, fixed notifications."',
  updateMsgPlaceholderAr: 'رسالة التحديث بالعربية — مثال: «BLASTI {version} جاهز: طابور أسرع وإشعارات مُصلّحة.»',
  updateMsgPlaceholderFr: 'Message de mise à jour en français — ex. « BLASTI {version} est prêt : file plus rapide, notifications corrigées. »',
  updateMsgPreview: 'معاينة (بقيم افتراضية)|Aperçu (valeurs d\u2019exemple)|Preview (sample values)',
  updateMsgSave: 'حفظ الرسائل|Enregistrer|Save messages',
  updateMsgSaved: 'تم حفظ رسائل التحديث|Messages de mise à jour enregistrés|Update messages saved',
  showPassword: 'إظهار كلمة المرور|Afficher le mot de passe|Show password',
  hideQR: 'إخفاء رمز QR|Masquer le code QR|Hide QR code',
  updateMsgSaveHint: 'الأنواع الفارغة تُبقي السلوك الحالي (رسائل CI تُمرَّر كما هي).|Les types vides conservent le comportement actuel (les notes CI passent telles quelles).|Empty kinds keep the current behaviour (CI notes pass through unchanged).',
  updateMsgReset: 'تفريغ الكل|Tout vider|Clear all',
  updateMsgResetHint: 'تم التفريغ — اضغط «حفظ الرسائل» لتطبيق العودة إلى الرسائل الافتراضية.|Vidé — cliquez sur « Enregistrer » pour revenir aux messages par défaut.|Cleared — press "Save messages" to switch back to the default messages.',
  updateMsgLoadFailed: 'تعذّر تحميل رسائل التحديث|Impossible de charger les messages|Failed to load update messages',
  updateMsgSaveFailed: 'تعذّر حفظ رسائل التحديث|Impossible d\u2019enregistrer les messages|Failed to save update messages',

  // ─── Pusher tab: default push message hint ──
  publicAppPushDefaultHint: 'يوجد رسالة افتراضية مُهيّأة في تبويب «رسائل التحديث» — اترك الحقل فارغاً لاستخدامها تلقائياً.|Un message par défaut est configuré dans l\u2019onglet « Messages de mise à jour » — laissez le champ vide pour l\u2019utiliser automatiquement.|A default message is configured in the Update Messages tab — leave the field empty to use it automatically.',
  publicAppPushDefaultInsert: 'إدراج الرسالة الافتراضية|Insérer le message par défaut|Insert default message',

  // ─── App Signing: security audit panel (hardened key storage) ──
  signingSecTitle: 'حماية المفتاح المخزّن (تدقيق أمني)|Protection de la clé enregistrée (audit)|Stored-key security (audit)',
  signingSecEncrypted: 'كلمات السر مشفّرة على القرص (AES-256-GCM)|Mots de passe chiffrés sur disque (AES-256-GCM)|Passwords encrypted at rest (AES-256-GCM)',
  signingSecNotEncrypted: 'تحذير: كلمات السر غير مشفّرة — أعد حفظ المفتاح لتشفيرها|Avertissement : mots de passe non chiffrés — réenregistrez la clé|Warning: passwords not encrypted — re-save the key to encrypt them',
  signingSecOutsideRepo: 'ملف المفتاح محفوظ خارج مستودع الكود (لا يُرفع مع النسخ الاحتياطية)|Fichier de clé stocké hors du dépôt (exclu des sauvegardes)|Keystore stored outside the repo (excluded from backups)',
  signingSecMasterKey: 'مفتاح التشفير الرئيسي|Clé maître de chiffrement|Encryption master key',
  signingSecMasterKeyFile: 'محفوظ في ~/.blasti (صلاحيات 0600)|Stocké dans ~/.blasti (0600)|Stored in ~/.blasti (0600)',
  signingSecMasterKeyEnv: 'من متغير البيئة BLASTI_SIGNING_MASTER_KEY|Depuis la variable BLASTI_SIGNING_MASTER_KEY|From BLASTI_SIGNING_MASTER_KEY env',
  signingSecMasterKeyMissing: 'غير متوفر — التحقق سيفشل حتى يُعاد حفظ المفتاح|Absent — la vérification échouera jusqu\u2019à réenregistrement|Missing — verification will fail until the key is re-saved',
  signingSecPermissions: 'الصلاحيات: مجلد 0700 · ملفات 0600|Permissions : dossier 0700 · fichiers 0600|Permissions: dir 0700 · files 0600',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06137ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06137ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06137)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
