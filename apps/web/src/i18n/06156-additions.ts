import type { TranslationKeys } from './ar';

/**
 * 0.6.156 — AI SERVICES MANAGER upgrades + ENVIRONMENT MANAGER page.
 *
 * AI manager: provider-specific credential fields (Cloudflare needs the API
 * token AND the Account ID — not all providers use the same credentials) +
 * model-specialty filter chips (LLM / image / embedding / audio / video).
 *
 * Environment manager: super-admin-only secure configuration service under
 * Platform Settings — masked secrets, password confirmation, automatic
 * backups, audit trail, connectivity tests, controlled restarts.
 *
 * Same standalone-additions pattern as 06152/06153 (see i18n/index.ts):
 * `ar|fr|en` pipe format, merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06156 = {
  // ─── AI manager: provider-specific credential fields ──
  aiManagerCredentialAccountId: 'معرّف الحساب|ID de compte|Account ID',

  // ─── AI manager: model specialty filters ──
  aiManagerSpecialtyAll: 'الكل|Tous|All',
  aiManagerModelSearch: 'ابحث في النماذج…|Rechercher un modèle…|Search models…',
  aiManagerModelNoMatch: 'لا توجد نماذج مطابقة للفلتر|Aucun modèle ne correspond au filtre|No models match the filter',
  aiManagerSpecialtyLlm: 'نماذج محادثة|LLM (chat)|LLM (chat)',
  aiManagerSpecialtyImage: 'صور|Image|Image',
  aiManagerSpecialtyEmbedding: 'تضمين|Embedding|Embedding',
  aiManagerSpecialtyAudio: 'صوت|Audio|Audio',
  aiManagerSpecialtyVideo: 'فيديو|Vidéo|Video',
  aiManagerSpecialtyOther: 'أخرى|Autre|Other',

  // ─── Environment Manager: page + scope + file banner ──
  settingsEnvSub: 'مدير البيئة|Gestionnaire d’environnement|Environment Manager',
  settingsEnvSubDesc: 'إدارة آمنة لمتغيرات البيئة: أسرار مقنّعة، تأكيد بكلمة المرور، نسخ احتياطية، سجل تدقيق|Gestion sécurisée des variables d’environnement : secrets masqués, confirmation par mot de passe, sauvegardes, journal d’audit|Secure environment configuration: masked secrets, password confirmation, backups, audit trail',
  envManagerScopeApi: 'بيئة API (تشغيل)|Env API (exécution)|API env (runtime)',
  envManagerScopeWeb: 'بيئة الويب (بناء)|Env web (build)|Web env (build)',
  envManagerFileLabel: 'الملف المُدار|Fichier géré|Managed file',
  envManagerFileMissing: 'الملف غير موجود — سيُنشأ عند أول حفظ|Fichier absent — créé à la première sauvegarde|File missing — created on first save',
  envManagerRebuildBadge: 'يُطبَّق عند إعادة البناء|Appliqué au build|baked at build time',
  envManagerSecurityNote: 'الأسرار تُعرض مقنّعة فقط ولا تُعاد أبداً بالقيمة الكاملة؛ كل حفظ يتطلب تأكيد كلمة المرور ويُنشئ نسخة احتياطية وسجل تدقيق|Les secrets sont masqués et jamais renvoyés en clair ; chaque sauvegarde exige le mot de passe, une sauvegarde et une entrée d’audit|Secrets are masked and never returned in full; every save requires password confirmation, creates a backup and an audit entry',

  // ─── Environment Manager: variable rows ──
  envManagerRequiredBadge: 'أساسي|Requis|required',
  envManagerLockedBadge: 'مُقفل|Verrouillé|locked',
  envManagerLockedHint: 'متغير حسّاس أمنياً — يُدار على الخادم عبر SSH فقط ولا يُقرأ أو يُعدّل من هنا|Variable sensible — gérée sur le serveur via SSH uniquement, jamais lue ni modifiée ici|Security-sensitive — managed on the server via SSH only, never read or edited here',
  envManagerNotSet: 'غير مضبوط|Non défini|not set',
  envManagerEdit: 'تعديل|Modifier|Edit',
  envManagerDelete: 'حذف|Supprimer|Delete',
  envManagerAddVariable: 'متغير جديد|Nouvelle variable|Add variable',
  envManagerNewValue: 'القيمة الجديدة|Nouvelle valeur|New value',
  envManagerKeepBlank: 'اتركه فارغاً للإبقاء على القيمة الحالية|Laissez vide pour conserver la valeur actuelle|Leave empty to keep the current value',
  envManagerSecretNote: 'القيمة الحالية مقنّعة — اكتب القيمة الجديدة لتستبدلها بالكامل|La valeur actuelle est masquée — saisissez la nouvelle pour la remplacer|The current value is masked — type the new one to replace it',
  envManagerMultilineNote: 'قيم JSON طويلة تُكتب في سطر واحد|Les longues valeurs JSON tiennent sur une seule ligne|Long JSON values go on a single line',
  envManagerInvalidValue: 'القيمة غير صالحة|Valeur invalide|Invalid value',
  envManagerQueueChange: 'إضافة للتغييرات المعلّقة|Ajouter aux changements en attente|Queue change',

  // ─── Environment Manager: add variable dialog ──
  envManagerAddKeyLabel: 'اسم المتغير (أحرف كبيرة و _)|Nom de la variable (MAJUSCULES et _)|Variable name (UPPERCASE and _)',
  envManagerAddValueLabel: 'القيمة|Valeur|Value',
  envManagerMarkSecret: 'قيمة سرية (تُعرض مقنّعة)|Valeur secrète (masquée)|Secret value (masked)',
  envManagerAddNote: 'يُضاف المتغير الجديد إلى نهاية الملف عند الحفظ|La nouvelle variable est ajoutée en fin de fichier à la sauvegarde|The new variable is appended at the end of the file on save',
  envManagerInvalidKeyFormat: 'اسم المتغير يجب أن يبدأ بحرف ويحتوي أحرفاً كبيرة وأرقام و _ فقط|Le nom doit commencer par une lettre (MAJUSCULES, chiffres et _ uniquement)|Name must start with a letter (UPPERCASE, digits and _ only)',
  envManagerKeyExists: 'المتغير موجود بالفعل|La variable existe déjà|Variable already exists',

  // ─── Environment Manager: pending changes + save ──
  envManagerPendingCount: '{n} تغيير معلّق|{n} changement(s) en attente|{n} pending change(s)',
  envManagerSaveChanges: 'حفظ التغييرات|Enregistrer|Save changes',
  envManagerDiscard: 'إلغاء|Annuler|Discard',
  envManagerSaveTitle: 'تأكيد حفظ التغييرات|Confirmer la sauvegarde|Confirm save',
  envManagerSaveNote: 'يُنشئ نسخة احتياطية تلقائياً للملف الحالي قبل الكتابة، ثم يسجَّل الإجراء في سجل التدقيق|Une sauvegarde du fichier actuel est créée avant écriture, puis l’action est journalisée|The current file is backed up before writing, then the action is audited',
  envManagerPasswordLabel: 'تأكيد كلمة المرور|Confirmation du mot de passe|Password confirmation',
  envManagerPasswordNote: 'أدخل كلمة مرور حساب المدير الأعلى الحالي للتأكيد|Saisissez le mot de passe du compte super admin actuel|Enter the current super admin account password',
  envManagerReasonLabel: 'السبب (اختياري)|Motif (optionnel)|Reason (optional)',
  envManagerReasonPlaceholder: 'مثال: تدوير مفتاح البريد|Ex. : rotation de la clé e-mail|e.g. rotating the email key',
  envManagerConfirmSave: 'حفظ|Enregistrer|Save',
  envManagerSaved: 'تم حفظ التغييرات|Changements enregistrés|Changes saved',
  envManagerSaveFailed: 'فشل الحفظ|Échec de la sauvegarde|Save failed',

  // ─── Environment Manager: restart ──
  envManagerRestartNeeded: 'بعض التغييرات تتطلب إعادة تشغيل الخدمات لتطبيقها|Certaines modifications exigent un redémarrage des services|Some changes require a service restart to apply',
  envManagerRebuildNote: 'قيم بيئة الويب تُخبز عند البناء — أعد بناء التصدير الثابت وأعد النشر لتطبيقها|Les variables web sont figées au build — reconstruisez l’export statique et redéployez|Web env values are baked at build time — rebuild the static export and redeploy',
  envManagerRestartApi: 'إعادة تشغيل API|Redémarrer l’API|Restart API',
  envManagerRestartTitle: 'إعادة تشغيل متحكم بها|Redémarrage contrôlé|Controlled restart',
  envManagerRestartNote: 'يُعاد تشغيل عملية API بواسطة مشرف العمليات لتحميل البيئة الجديدة — يُسجَّل في سجل التدقيق|Le processus API redémarre via le superviseur pour charger la nouvelle configuration — action journalisée|The API process restarts via its supervisor to load the new environment — audited',
  envManagerRestartScheduled: 'أُعيد تشغيل API — سيحمَّل تلقائياً|API en cours de redémarrage — il reviendra automatiquement|API restarting — it will come back automatically',
  envManagerRestartFailed: 'تعذرت إعادة التشغيل|Redémarrage impossible|Restart failed',

  // ─── Environment Manager: tests ──
  envManagerTestsTitle: 'اختبارات الاتصال|Tests de connectivité|Connectivity tests',
  envManagerTestDb: 'اختبار قاعدة البيانات|Tester la base de données|Test database',
  envManagerTestEmail: 'اختبار البريد|Tester l’e-mail|Test email',
  envManagerTestPayments: 'اختبار الدفعات|Tester les paiements|Test payments',

  // ─── Environment Manager: backups ──
  envManagerBackupsTitle: 'النسخ الاحتياطية السابقة|Sauvegardes précédentes|Previous backups',
  envManagerBackupsEmpty: 'لا نسخ احتياطية بعد — تُنشأ تلقائياً عند كل حفظ|Aucune sauvegarde — créée automatiquement à chaque enregistrement|No backups yet — created automatically on every save',
  envManagerDiff: 'مقارنة|Comparer|Diff',
  envManagerDiffTitle: 'التغييرات في {file} مقارنة بالحالي|Différences de {file} vs actuel|{file} vs current',
  envManagerDiffEmpty: 'لا فرق بين النسخة الاحتياطية والملف الحالي|Aucune différence avec le fichier actuel|No difference with the current file',
  envManagerRestore: 'استعادة|Restaurer|Restore',
  envManagerRestoreConfirmTitle: 'استعادة هذه النسخة الاحتياطية؟|Restaurer cette sauvegarde ?|Restore this backup?',
  envManagerRestoreConfirmText: 'سيُستبدل الملف الحالي بمحتوى النسخة الاحتياطية (يُحفظ الوضع الحالي أولاً تلقائياً).|Le fichier actuel sera remplacé par la sauvegarde (l’état actuel est sauvegardé d’abord).|The current file will be replaced by the backup (the current state is backed up first).',
  envManagerRestored: 'تمت الاستعادة|Restauré|Restored',
  envManagerRestoreFailed: 'فشلت الاستعادة|Échec de la restauration|Restore failed',

  // ─── Environment Manager: audit ──
  envManagerAuditTitle: 'سجل التدقيق|Journal d’audit|Audit trail',
  envManagerAuditEmpty: 'لا إجراءات مسجلة بعد|Aucune action enregistrée|No recorded actions yet',

  // ─── Environment Manager: toasts ──
  envManagerLoadFailed: 'تعذر تحميل التهيئة|Impossible de charger la configuration|Failed to load configuration',
  envManagerActionFailed: 'فشلت العملية|L’opération a échoué|Operation failed',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06156ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06156ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06156)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
