import type { TranslationKeys } from './ar';

/**
 * 0.6.153 — AI SERVICES MANAGER → "Platform Keys" tab + the API-key
 * unification across the admin area.
 *
 * ONE place for every API key on the platform:
 *   1. Legacy AI keys (translation agent) import into the unified registry.
 *   2. Messaging channels (SMS / Email / WhatsApp) keys moved from the
 *      Notifications & Providers hub.
 *   3. Maps (Google Maps + Geocoding) keys moved from the Maps settings.
 *   4. Payment gateway (Chargily) keys moved from the payment pages.
 *
 * Same standalone-additions pattern as 06128/…/06152 (see i18n/index.ts):
 * `ar|fr|en` pipe format, merged into EVERY dictionary at load time.
 */
const IS_PLAY_EDITION = process.env.NEXT_PUBLIC_BLASTI_EDITION === 'play';

const I18N_ADDITIONS_06153 = {
  // ─── Tab ──
  aiManagerTabPlatform: 'مفاتيح المنصة|Clés de la plateforme|Platform Keys',

  // ─── Section 1: legacy AI keys import ──
  aiManagerPlatformLegacyTitle: 'مفاتيح الذكاء الاصطناعي القديمة (وكيل الترجمة)|Anciennes clés IA (agent de traduction)|Legacy AI keys (translation agent)',
  aiManagerPlatformLegacyDesc: 'المفاتيح التي كانت تُدار في صفحة وكيل الترجمة. الاستيراد ينقلها إلى سجل المفاتيح المشفر أعلاه ويحذف الصف القديم.|Les clés autrefois gérées dans la page de l’agent de traduction. L’import les déplace vers le registre chiffré ci-dessus et supprime la ligne héritée.|Keys previously managed on the translation-agent page. Importing moves them into the encrypted registry above and deletes the legacy row.',
  aiManagerPlatformLegacyEmpty: 'لا مفاتيح قديمة — كل مفاتيح الذكاء الاصطناعي موحّدة في سجل المفاتيح.|Aucune clé héritée — toutes les clés IA sont déjà unifiées dans le registre.|No legacy keys — all AI keys are already unified in the registry.',
  aiManagerPlatformImportHint: 'يُنسخ المفتاح مشفراً إلى سجل المفاتيح الموحّد ثم يُحذف من القائمة القديمة؛ وعندما لا يملك وكيل الترجمة مفتاحاً افتراضياً يُربط أول مفتاح مستورد تلقائياً.|La clé est copiée chiffrée dans le registre unifié puis retirée de l’ancienne liste ; si l’agent de traduction n’a pas de clé par défaut, la première clé importée y est liée automatiquement.|The key is copied encrypted into the unified registry and removed from the legacy list; when the translation agent has no default key yet, the first imported key is auto-bound as its default.',
  aiManagerPlatformImport: 'استيراد|Importer|Import',
  aiManagerPlatformImportAll: 'استيراد الكل|Tout importer|Import all',
  aiManagerPlatformImported: 'تم استيراد المفتاح وحذف الصف القديم|Clé importée et ligne héritée supprimée|Key imported and legacy row deleted',
  aiManagerPlatformAutoBound: 'مربوط تلقائياً كافتراضي لوكيل الترجمة|lié automatiquement par défaut à l’agent de traduction|auto-bound as the translation-agent default',

  // ─── Section 2: messaging channels ──
  aiManagerPlatformChannelsTitle: 'قنوات المراسلة: SMS / بريد / واتساب|Canaux de messagerie : SMS / e-mail / WhatsApp|Messaging channels: SMS / Email / WhatsApp',
  aiManagerPlatformChannelsDesc: 'مفاتيح مزودي الإشعارات (eSMS Africa، Resend، Meta WhatsApp Cloud) — نُقلت من مركز المزودين. الحفظ مع إبقاء القناع يترك المفتاح المخزن دون تغيير.|Clés des fournisseurs de notifications (eSMS Africa, Resend, Meta WhatsApp Cloud) — déplacées depuis le hub fournisseurs. Enregistrer avec le masque conserve le secret stocké.|Notification provider keys (eSMS Africa, Resend, Meta WhatsApp Cloud) — moved from the Providers hub. Saving with the mask keeps the stored secret untouched.',
  aiManagerPlatformChannelSms: 'قناة SMS|Canal SMS|SMS channel',
  aiManagerPlatformChannelEmail: 'قناة البريد الإلكتروني|Canal e-mail|Email channel',
  aiManagerPlatformChannelWhatsapp: 'قناة واتساب|Canal WhatsApp|WhatsApp channel',
  aiManagerPlatformEnabled: 'مُمكّن|Activé|Enabled',
  aiManagerPlatformEnabledHint: 'تعطيل القناة يوقف إرسالها دون حذف المفاتيح.|Désactiver le canal suspend l’envoi sans supprimer les clés.|Disabling a channel pauses its sending without deleting keys.',

  // ─── Shared ──
  aiManagerPlatformSave: 'حفظ|Enregistrer|Save',
  aiManagerPlatformSaved: 'تم الحفظ|Enregistré|Saved',
  aiManagerPlatformTestConn: 'اختبار الاتصال|Tester la connexion|Test connection',
  aiManagerPlatformTestOk: 'الاتصال يعمل|Connexion OK|Connection OK',
  aiManagerPlatformTestFail: 'فشل الاتصال|Échec de la connexion|Connection failed',
  aiManagerPlatformKeyExists: 'مفتاح محفوظ سابقاً|Clé déjà enregistrée|Key already saved',
  aiManagerPlatformNoKey: 'لا مفتاح|Aucune clé|No key',
  aiManagerPlatformNeverTested: 'لم يُختبر بعد|Jamais testé|Never tested',
  aiManagerPlatformLoadFailed: 'تعذر إكمال العملية|Impossible de terminer l’opération|Operation failed',
  aiManagerPlatformRetry: 'إعادة المحاولة|Réessayer|Retry',

  // ─── Section 3: maps keys ──
  aiManagerPlatformMapsTitle: 'مفاتيح الخرائط والتحديد الجغرافي|Clés Maps et géocodage|Maps & geocoding keys',
  aiManagerPlatformMapsDesc: 'مفتاح Google Maps ومفتاح خدمة التحديد الجغرافي — نُقلا من إعدادات الخرائط. القيم الكاملة لا تعود للعرض أبداً؛ استبدال القناع يحفظ المفتاح المخزن.|Clé Google Maps et clé de géocodage — déplacées des réglages Maps. Les valeurs complètes ne sont jamais renvoyées ; remplacer le masque conserve la clé stockée.|Google Maps key and geocoding key — moved from the Maps settings. Full values never round-trip; replacing the mask keeps the stored key.',
  aiManagerPlatformConfigured: 'مضبوط|Configuré|Configured',
  aiManagerPlatformNotSet: 'غير مضبوط|Non définie|Not set',
  aiManagerPlatformSource: 'المصدر|Source|Source',
  aiManagerPlatformReplace: 'استبدال|Remplacer|Replace',
  aiManagerPlatformRemove: 'إزالة|Retirer|Remove',
  aiManagerPlatformRemoved: 'تمت إزالة المفتاح|Clé retirée|Key removed',
  aiManagerPlatformKeySaved: 'تم حفظ المفتاح|Clé enregistrée|Key saved',
  aiManagerPlatformNeedFullKey: 'أدخل المفتاح الكامل — القيم المقنّعة لا تُحفظ من جديد|Saisissez la clé complète — une valeur masquée n’est pas réenregistrée|Enter the full key — masked values are never saved again',

  // ─── Section 4: Chargily ──
  aiManagerPlatformChargilyTitle: IS_PLAY_EDITION ? '||' : 'مفاتيح بوابة الدفع (Chargily)|Clés de la passerelle de paiement (Chargily)|Payment gateway keys (Chargily)',
  aiManagerPlatformChargilyDesc: IS_PLAY_EDITION ? '||' : 'مفتاح API والمفتاح السري ووضع التشغيل — نُقلت من مركز الدفع والمحرك المالي. تُحفظ المفاتيح مشفرة ولا تعود للعرض أبداً.|Clé API, clé secrète et mode — déplacés du centre de paiement et du moteur financier. Les clés sont chiffrées et jamais renvoyées.|API key, secret key and mode — moved from the payment center and financial engine. Keys are stored encrypted and never displayed again.',
  aiManagerPlatformApiKey: 'مفتاح API (عام)|Clé API (publique)|API key (public)',
  aiManagerPlatformSecretKey: 'المفتاح السري|Clé secrète|Secret key',
  aiManagerPlatformChargilyKeyHint: IS_PLAY_EDITION ? '||' : 'المفتاح العام (test_pk_… في الاختبار / pk_… في الحقيقي).|La clé publique (test_pk_… en sandbox / pk_… en live).|The public key (test_pk_… in sandbox / pk_… in live).',
  aiManagerPlatformChargilySecretHint: IS_PLAY_EDITION ? '||' : 'المفتاح السري (test_sk_… في الاختبار / sk_… في الحقيقي) — هو الصالح على الخادم.|La clé secrète (test_sk_… en sandbox / sk_… en live) — la seule valide côté serveur.|The secret key (test_sk_… in sandbox / sk_… in live) — the only one valid server-side.',
  aiManagerPlatformMode: 'وضع التشغيل|Mode|Mode',
  aiManagerPlatformSandbox: 'اختباري|Sandbox|Sandbox',
  aiManagerPlatformLive: 'حقيقي|Live|Live',
  aiManagerPlatformTestCheckout: IS_PLAY_EDITION ? '||' : 'اختبار إنشاء دفعة|Tester la création de paiement|Test checkout',
  aiManagerPlatformCheckoutOk: IS_PLAY_EDITION ? '||' : 'إنشاء الدفعة يعمل|Création de paiement OK|Checkout creation OK',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06153ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06153ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06153)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
