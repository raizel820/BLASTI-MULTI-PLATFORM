import type { TranslationKeys } from './ar';

/**
 * 0.6.152 — AI SERVICES MANAGER page (super-admin).
 *
 * ONE surface for everything AI on the platform:
 *   - Tab "API Keys": register/test keys from ZAI GLM / Google Gemini /
 *     Claude / DeepSeek / ChatGPT, discover the models each key is allowed
 *     to use, and pick the model the key uses.
 *   - Tab "AI Services": every platform service that consumes AI
 *     (translation agent, category creation, …) binds a DEFAULT (key+model)
 *     plus a FALLBACK (key+model) that takes over when the default fails.
 *
 * Same standalone-additions pattern as 06128/…/06149 (see i18n/index.ts):
 * `ar|fr|en` pipe format, merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06152 = {
  // ─── Page header + tabs ──
  aiManagerTitle: 'مدير خدمات الذكاء الاصطناعي|Gestionnaire des services IA|AI Services Manager',
  aiManagerDesc: 'سجّل مفاتيح مزودي الذكاء الاصطناعي، اختبرها، اختر النماذج المسموحة، واربط كل خدمة بمفتاح افتراضي وآخر احتياطي|Enregistrez et testez les clés des fournisseurs d’IA, choisissez les modèles autorisés et liez chaque service à une clé par défaut et une clé de secours|Register AI provider keys, test them, pick their allowed models, and bind every service to a default and a fallback key',
  aiManagerTabKeys: 'مفاتيح API|Clés API|API Keys',
  aiManagerTabServices: 'خدمات الذكاء الاصطناعي|Services IA|AI Services',
  aiManagerProvidersRow: 'الموفرون المسجلون|Fournisseurs enregistrés|Registered providers',

  // ─── Keys tab: table + actions ──
  aiManagerAddKey: 'إضافة مفتاح API|Ajouter une clé API|Add API Key',
  aiManagerNoKeys: 'لا مفاتيح مسجلة بعد|Aucune clé enregistrée pour le moment|No keys registered yet',
  aiManagerNoKeysHint: 'أضف مفتاح API من Z.ai أو Gemini أو Claude أو DeepSeek أو ChatGPT أو Cloudflare Workers AI لبدء ربط الخدمات|Ajoutez une clé API (Z.ai, Gemini, Claude, DeepSeek, ChatGPT ou Cloudflare Workers AI) pour commencer à lier les services|Add an API key from Z.ai, Gemini, Claude, DeepSeek, ChatGPT or Cloudflare Workers AI to start binding services',
  aiManagerKeyColumn: 'المفتاح|Clé|Key',
  aiManagerProviderColumn: 'الموفر|Fournisseur|Provider',
  aiManagerModelColumn: 'النموذج|Modèle|Model',
  aiManagerStatusColumn: 'الحالة|Statut|Status',
  aiManagerActionsColumn: 'إجراءات|Actions|Actions',
  aiManagerStatusActive: 'نشط|Actif|Active',
  aiManagerStatusInactive: 'غير نشط|Inactive|Inactive',
  aiManagerLastTest: 'آخر اختبار|Dernier test|Last test',
  aiManagerNeverTested: 'لم يُختبر بعد|Jamais testé|Never tested',
  aiManagerTest: 'اختبار|Tester|Test',
  aiManagerRefreshModels: 'تحديث النماذج|Actualiser les modèles|Refresh models',
  aiManagerEdit: 'تعديل|Modifier|Edit',
  aiManagerDelete: 'حذف|Supprimer|Delete',
  aiManagerDeleteConfirmTitle: 'حذف مفتاح API؟|Supprimer la clé API ?|Delete API key?',
  aiManagerDeleteConfirmText: 'سيتم فك ارتباط هذا المفتاح عن كل الخدمات التي تستخدمه. لا يمكن التراجع.|Ce sera détaché de tous les services qui l’utilisent. Action irréversible.|This key will be unbound from every service using it. This cannot be undone.',
  aiManagerEditTitle: 'تعديل مفتاح API|Modifier la clé API|Edit API key',
  aiManagerEditKeyHint: 'اتركه فارغاً للإبقاء على المفتاح الحالي|Laissez vide pour conserver la clé actuelle|Leave empty to keep the current key',

  // ─── Add/edit key dialog ──
  aiManagerProvider: 'الموفر|Fournisseur|Provider',
  aiManagerKeyLabel: 'التسمية|Libellé|Label',
  aiManagerKeyLabelPlaceholder: 'مثال: مفتاح Gemini الرئيسي|Ex. : clé Gemini principale|e.g. Main Gemini key',
  aiManagerKeyValue: 'مفتاح API|Clé API|API key',
  aiManagerKeyValuePlaceholder: 'الصق مفتاح API هنا|Collez la clé API ici|Paste the API key here',
  aiManagerBaseUrl: 'عنوان URL الأساسي (اختياري)|URL de base (optionnel)|Base URL (optional)',
  aiManagerBaseUrlHint: 'اتركه فارغاً لاستخدام العنوان الرسمي للموفر|Laissez vide pour l’URL officielle du fournisseur|Leave empty to use the provider’s official endpoint',
  aiManagerTestDiscover: 'اختبار واكتشاف النماذج|Tester et découvrir les modèles|Test & discover models',
  aiManagerTestRunning: 'جارٍ الاختبار…|Test en cours…|Testing…',
  aiManagerTestOk: 'المفتاح يعمل|La clé fonctionne|Key works',
  aiManagerTestFailed: 'فشل الاختبار|Échec du test|Test failed',
  aiManagerModel: 'النموذج المستخدم|Modèle utilisé|Model used',
  aiManagerModelPlaceholder: 'اختر نموذجاً من القائمة|Choisir un modèle dans la liste|Select a model from the list',
  aiManagerModelsFound: 'تم اكتشاف {n} نموذاً|{n} modèle(s) découvert(s)|{n} models discovered',
  aiManagerModelsStatic: 'لم يتم اكتشاف القائمة — تُعرض النماذج المعروفة|Liste non détectée — modèles connus affichés|List not discovered — known-good models shown',
  aiManagerKeyHint: 'تلميح: {hint}|Astuce : {hint}|Hint: {hint}',
  aiManagerSaveKey: 'حفظ المفتاح|Enregistrer la clé|Save key',
  aiManagerKeyAdded: 'تمت إضافة المفتاح|Clé ajoutée|Key added',
  aiManagerKeyUpdated: 'تم تحديث المفتاح|Clé mise à jour|Key updated',
  aiManagerKeyDeleted: 'تم حذف المفتاح|Clé supprimée|Key deleted',
  aiManagerModelSaved: 'تم حفظ النموذج|Modèle enregistré|Model saved',
  aiManagerKeySaved: 'تم حفظ المفتاح|Clé enregistrée|Key saved',

  // ─── Services tab ──
  aiServiceDefaultSection: 'الافتراضي|Par défaut|Default',
  aiServiceFallbackSection: 'الاحتياطي|Secours|Fallback',
  aiServiceDefaultKey: 'المفتاح الافتراضي|Clé par défaut|Default key',
  aiServiceDefaultModel: 'النموذج الافتراضي|Modèle par défaut|Default model',
  aiServiceFallbackKey: 'مفتاح الاحتياط|Clé de secours|Fallback key',
  aiServiceFallbackModel: 'نموذج الاحتياط|Modèle de secours|Fallback model',
  aiServiceNoBinding: 'لا شيء — استخدم المسار القديم|Aucune — chemin hérité|None — legacy path',
  aiServiceModelAuto: 'افتراضي المفتاح|Valeur par défaut de la clé|Key default',
  aiServiceTestNow: 'اختبار الآن|Tester maintenant|Test now',
  aiServiceEnabled: 'مفعّل|Activé|Enabled',
  aiServiceDisabled: 'معطّل|Désactivé|Disabled',
  aiServiceLastCall: 'آخر استدعاء|Dernier appel|Last call',
  aiServiceNeverCalled: 'لم يُستدعَ بعد|Jamais appelé|Never called',
  aiServiceNotConfigured: 'غير مربوط — اربط مفتاحاً افتراضياً أولاً|Non lié — liez d’abord une clé par défaut|Not bound — bind a default key first',
  aiServiceUsedDefault: 'نجح عبر الافتراضي|Réussi via la clé par défaut|OK via default',
  aiServiceUsedFallback: 'نجح عبر الاحتياطي|Réussi via la clé de secours|OK via fallback',
  aiServiceTestFailed: 'فشل اختبار الخدمة|Échec du test du service|Service test failed',
  aiServiceSaved: 'تم حفظ إعدادات الخدمة|Paramètres du service enregistrés|Service settings saved',
  aiServiceBindHint: 'عند فشل الافتراضي يُجرَّب الاحتياطي تلقائياً|Si la clé par défaut échoue, la clé de secours est essayée automatiquement|When the default fails, the fallback is tried automatically',

  // ─── Toasts ──
  aiManagerOverviewFailed: 'تعذر تحميل ملخص المزودين|Impossible de charger le résumé des fournisseurs|Failed to load provider summary',
  aiManagerKeysFailed: 'تعذر تحميل المفاتيح|Impossible de charger les clés|Failed to load keys',
  aiManagerServicesFailed: 'تعذر تحميل الخدمات|Impossible de charger les services|Failed to load services',
  aiManagerActionFailed: 'فشلت العملية|L’opération a échoué|Operation failed',
  aiManagerDeleteFailed: 'تعذر حذف المفتاح|Impossible de supprimer la clé|Failed to delete key',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06152ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06152ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06152)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
