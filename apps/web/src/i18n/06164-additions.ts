import type { TranslationKeys } from './ar';

/**
 * 0.6.164 — Fraud Guard + per-account-type verification matrix + plan
 * dormant-operations allowance.
 *
 * Standalone-additions pattern (see i18n/index.ts): `ar|fr|en` pipe format,
 * merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06164 = {
  // ─── Fraud Guard settings page ──
  fraudGuardTitle: 'إعدادات مكافحة الاحتيال|Paramètres anti-fraude|Fraud Guard Settings',
  fraudGuardDesc: 'خمسة دروع مستقلة ضد إساءة استخدام الحسابات المجانية والتسجيل المتكرر — السجل الدائم لأرقام الهواتف، تطبيع البريد، حجب البريد المؤقت، بصمة الجهاز، وتثبيت رموز QR.|Cinq défenses indépendantes contre l\u2019abus des comptes gratuits et les réinscriptions — registre téléphonique permanent, normalisation e-mail, blocage des e-mails jetables, empreinte d\u2019appareil et liaison des codes QR.|Five independent defenses against free-plan abuse and re-registration — the permanent phone registry, email normalization, disposable-email blocking, device fingerprinting, and QR-code binding.',
  fraudGuardPhoneRegistry: 'سجل هhash الهاتف الدائم (المحاولات المستهلكة)|Registre téléphonique permanent (essais consommés)|Persistent Phone Hash Registry (consumed free trials)',
  fraudGuardPhoneRegistryDesc: 'يخزّن بصمة SHA-256 لرقم الهاتف المُتحقق منه نهائياً — حتى بعد حذف الحساب — لمنع الرقم نفسه من المطالبة بخطة مجانية أو تجربة ثانية. يُحذف فقط عند إعادة تعيين التطبيق من حساب المدير، ويُصدَّر من مدير البيانات.|Stocke un hash SHA-256 du numéro vérifié de façon permanente — même après suppression du compte — pour empêcher le même numéro de réclamer un second plan gratuit. Effacé uniquement lors de la réinitialisation par un admin, exportable depuis le gestionnaire de données.|Stores a SHA-256 hash of the verified phone number permanently — even after account deletion — blocking the same number from claiming a second free plan or trial. Deleted only when the app is reset from the admin account, and exportable from the data manager.',
  fraudGuardEmailNormalization: 'تطبيع عناوين Gmail|Normalisation des adresses Gmail|Email Normalization',
  fraudGuardEmailNormalizationDesc: 'يوحّد عناوين Gmail قبل فحص التفرد بحذف النقاط والمعرّفات (+alias) — مثلاً a.b+1@gmail.com تصبح ab@gmail.com — فلا يمكن لصندوق واحد التسجيل مرتين.|Canonise les adresses Gmail avant l\u2019unicité en supprimant points et alias (+) — ex. a.b+1@gmail.com devient ab@gmail.com — pour qu\u2019une seule boîte ne s\u2019inscrive pas deux fois.|Canonicalizes Gmail addresses before uniqueness checks by stripping dots and + aliases (e.g., a.b+1@gmail.com becomes ab@gmail.com) so one inbox cannot register twice.',
  fraudGuardDisposableEmail: 'حجب البريد المؤقت|Blocage des e-mails jetables|Disposable Email Blocking',
  fraudGuardDisposableEmailDesc: 'يرفض التسجيل بنطاقات البريد المؤقت المعروفة — يُطبَّق على جميع أنواع الحسابات (عميل، مالك مؤسسة، موظف).|Refuse l\u2019inscription avec des domaines jetables connus — appliqué à TOUS les types de comptes (client, propriétaire, personnel).|Rejects registrations using known disposable email domains — applied to ALL account types (customer, agency owner, staff).',
  fraudGuardDeviceFingerprint: 'بصمة الجهاز (تطبيق وويب)|Empreinte d\u2019appareil (mobile et web)|Device Fingerprinting (mobile & web)',
  fraudGuardDeviceFingerprintDesc: 'يتتبع معرّف أندرويد (APK) وبصمة المتصفح مع تحديد المعدل حسب IP على نقاط إنشاء المؤسسات — يمنع حصانة إعادة التسجيل من نفس الجهاز أو الشبكة.|Suit l\u2019Android ID (APK) et l\u2019empreinte navigateur avec un rate-limit IP sur les points de création d\u2019agences — bloque la réinscription depuis le même appareil/réseau.|Tracks the Android ID (APK) and browser fingerprint hashes alongside IP rate-limiting on agency creation endpoints — blocks re-registration from the same device or network.',
  fraudGuardQrBinding: 'تثبيت رمز QR والرابط العام|Liaison fixe QR et lien public|Fixed QR & Public Link Binding',
  fraudGuardQrBindingDesc: 'يربط ملصق الباب المطبوع (QR) ورابط الحجز نهائياً بالحساب الأصلي — حذف الحساب وإنشاء آخر جديد لا يسرق لوحتك المطبوعة ولا عناوين عملائك المحفوظة.|Lie le QR de porte imprimé et l\u2019URL de réservation au compte d\u2019origine — supprimer le compte et en créer un autre ne détourne pas votre signalétique ni les favoris de vos clients.|Ties the printed door-poster QR code and booking URL permanently to the original account — deleting and recreating an account cannot hijack your printed signage or saved customer bookmarks.',
  fraudGuardRegistryTitle: 'سجل المكافحة الدائم|Registres permanents|Permanent registries',
  fraudGuardRegistryCount: 'أرقام هاتفي مستهلكة|Téléphones consommés|Consumed phone hashes',
  fraudGuardRetiredCount: 'رموز مُقرضة|Codes retirés|Retired codes',
  fraudGuardExport: 'تصدير CSV|Exporter CSV|Export CSV',
  fraudGuardExportDone: 'تم تصدير السجل.|Registre exporté.|Registry exported.',
  fraudGuardExportFailed: 'فشل التصدير.|Échec de l\u2019export.|Export failed.',
  fraudGuardSaved: 'تم الحفظ.|Enregistré.|Saved.',
  fraudGuardSaveFailed: 'تعذر الحفظ.|Échec de l\u2019enregistrement.|Could not save.',
  fraudGuardLoadFailed: 'تعذر تحميل إعدادات مكافحة الاحتيال.|Impossible de charger les paramètres anti-fraude.|Could not load Fraud Guard settings.',
  fraudGuardFooterNote: 'الدفاعات تُطبَّق فوراً عند التبديل. كل تحقق يفشل فتح بدلاً من حجب التسجيل عند وجود خطأ تخزين. السجل الدائم يُحذف فقط عبر إعادة تعيين النظام (قسم سجل مكافحة الاحتيال).|Les défenses s\u2019appliquent immédiatement. Tout échec de stockage ouvre au lieu de bloquer. Le registre permanent n\u2019est vidé que par la réinitialisation système (section registre anti-fraude).|Defenses apply immediately on toggle. Storage failures fail open rather than blocking signups. The permanent registry is wiped only via the system reset (fraud registry section).',

  // ─── Reset section ──
  resetSectionFraudRegistry: 'سجل مكافحة الاحتيال (هاش الهواتف + الرموز المقرضة)|Registre anti-fraude (hachs téléphoniques + codes retirés)|Fraud Guard registry (phone hashes + retired codes)',

  // ─── Plans editor — dormant operations ──
  adminSubDormantOperations: 'السماح بالعمل أثناء عدم التفعيل|Opérations en mode dormant|Dormant operations allowance',
  adminSubDormantOperationsHint: 'حسابات هذه الخطة غير المفعّلة تبقى قادرة على تشغيل الطابور كاملاً ضمن حدود هذه الخطة (مثال: خطة مجانية بعُدودة شهرية).|Les abonnements non actifs de ce plan continuent à gérer la file dans les limites du plan (ex. plan gratuit avec quota mensuel).|Inactive subscriptions on this plan keep running the full queue workflow within this plan\u2019s limits (e.g. a free tier with a monthly ticket allowance).',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06164ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06164ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06164)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
