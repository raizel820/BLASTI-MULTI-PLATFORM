import type { TranslationKeys } from './ar';

/**
 * 0.6.169 — subscriptions rebuild + SMS purchase redesign.
 *
 * Standalone-additions pattern (see i18n/index.ts): `ar|fr|en` pipe format,
 * merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06169 = {
  // ─── Checkout wizard steps ──
  stepPlanPeriod: 'الخطة والمدة|Offre et durée|Plan & Period',
  stepConfirm: 'التأكيد|Confirmation|Confirm',

  // ─── Price breakdown rows ──
  listPrice: 'السعر القياسي|Prix catalogue|List price',
  prorationCredit: 'رصيد الترقية|Crédit de mise à niveau|Upgrade credit',
  dueToday: 'المطلوب اليوم|À payer aujourd\u2019hui|Due today',
  continueToPayment: 'متابعة إلى الدفع|Continuer vers le paiement|Continue to payment',
  receiptAttached: 'تم إرفاق الوصل|Reçu joint|Receipt attached',

  // ─── Current-plan hero ──
  expiresOn: 'ينتهي الاشتراك في {date}|Expire le {date}|Expires on {date}',

  // ─── Page header ──
  subscriptionsSectionTitle: 'الاشتراك والمدفوعات|Abonnement et paiements|Subscription & Payments',
  subscriptionsSectionSub: 'قارن الخطط، فعّل ما يناسبك، وتابع مدفوعاتك وفواتيرك|Comparez les offres, activez celle qui vous convient, suivez paiements et factures|Compare plans, activate the one that fits, and track payments & invoices',

  // ─── SMS purchase ──
  perSmsCost: 'تكلفة الرسالة|Coût par SMS|Cost per message',
  smsInstantNote: 'يُضاف الرصيد فور تأكيد الدفع|Le crédit est ajouté dès confirmation du paiement|Credit is added as soon as the payment confirms',

  // ─── 0.6.170 — free-plan activation + plans-filter empty states ──
  activateFreePlan: 'تفعيل الخطة المجانية|Activer le plan gratuit|Activate free plan',
  freePlanActivated: 'تم تفعيل الخطة المجانية بنجاح|Plan gratuit activé avec succès|Free plan activated successfully',
  freePlanInstantNote: 'الخطة المجانية تُفعَّل فوراً دون أي دفع — ضمن حدود الخطة (فرع واحد، كاونتر واحد، 100 تذكرة شهرياً).|Le plan gratuit est activé instantanément sans paiement — dans la limite des quotas (1 branche, 1 guichet, 100 tickets/mois).|The free plan activates instantly with no payment — within the plan quotas (1 branch, 1 counter, 100 monthly tickets).',
  noUpgradesForPlan: 'لا توجد خطط أعلى من خطتك الحالية.|Aucun plan supérieur à votre plan actuel.|No plans higher than your current plan.',
  noDowngradesForPlan: 'لا توجد خطط أقل من خطتك الحالية.|Aucun plan inférieur à votre plan actuel.|No plans lower than your current plan.',
  noOtherPlans: 'لا توجد خطط أخرى متاحة حالياً.|Aucun autre plan disponible pour le moment.|No other plans are available right now.',

  // ─── 0.6.171 — play edition (Google Play) read-only payment note ──
  playPaymentsNote: 'الاشتراك والدفع غير متاحين في هذه النسخة — استخدم تطبيق الويب أو تطبيق سطح المكتب أو ملف APK من موقع BLASTI.|L\u2019abonnement et le paiement ne sont pas disponibles dans cette version — utilisez l\u2019application web, l\u2019application de bureau ou l\u2019APK du site BLASTI.|Subscription and payment are not available in this version — use the BLASTI web app, desktop app, or the APK from the BLASTI website.',

  // ─── 0.6.171 — dedicated public legal pages (#/legal/privacy, #/legal/terms) ──
  publicLegalPageBackHome: 'العودة إلى الرئيسية|Retour à l\u2019accueil|Back to home',
  publicLegalPageHint: 'الوثيقة أدناه هي النسخة النشطة الرسمية المنشورة — نفس الإصدار المسجل في سجل الموافقات والمرجع لكل عمليات التسجيل.|Le document ci-dessous est la version active officiellement publiée — la même version enregistrée dans le registre de consentement et référencée à chaque inscription.|The document below is the officially published active version — the same one recorded in the consent ledger and referenced at every registration.',
  publicLegalAgreementTabs: 'اختر اتفاقية الاستخدام حسب نوع حسابك|Choisissez le contrat d\u2019utilisation selon votre type de compte|Choose the user agreement for your account type',

  // ─── Public account-deletion instructions page (#/legal/delete-account) ──
  // Public but NOT listed on the home page — the link is managed and shared
  // from Legal & Agreements in the admin console (Google Play disclosure).
  deleteAccountHowTitle: 'كيفية حذف حسابك|Comment supprimer votre compte|How to delete your account',
  deleteAccountHowIntro: 'يمكنك حذف حسابك في BLASTI في أي وقت ومن التطبيق نفسه مباشرة — دون الحاجة لمراسلة الدعم. اتبع الخطوات التالية حسب نوع حسابك.|Vous pouvez supprimer votre compte BLASTI à tout moment, directement depuis l\u2019application — sans contacter le support. Suivez les étapes ci-dessous selon votre type de compte.|You can delete your BLASTI account at any time, directly from the app itself — no need to contact support. Follow the steps below for your account type.',
  deleteAccountHowStepsTitle: 'الخطوات|Étapes|Steps',
  deleteAccountHowStep1: 'سجّل الدخول إلى تطبيق BLASTI على أي منصة — الهاتف أو الويب أو سطح المكتب.|Connectez-vous à l\u2019application BLASTI sur n\u2019importe quelle plateforme — mobile, web ou bureau.|Sign in to the BLASTI app on any platform — mobile, web, or desktop.',
  deleteAccountHowStep2: 'العملاء: افتح الملف الشخصي ثم الإعدادات. أصحاب الوكالات والموظفون: افتح الإعدادات من لوحة الوكالة.|Clients : ouvrez votre Profil puis les Paramètres. Propriétaires et employés d\u2019agence : ouvrez les Paramètres depuis le tableau de bord.|Customers: open your Profile, then Settings. Agency owners & staff: open Settings from the agency dashboard.',
  deleteAccountHowStep3: 'انزل إلى أسفل الصفحة حتى قسم «منطقة الخطر» ذي الإطار الأحمر.|Faites défiler jusqu\u2019en bas jusqu\u2019à la section « Zone de danger » encadrée en rouge.|Scroll to the bottom until you reach the red-outlined “Danger Zone” section.',
  deleteAccountHowStep4: 'اضغط «حذف الحساب»، ثم اكتب كلمة التأكيد المطلوبة في النافذة وأكد.|Appuyez sur « Supprimer le compte », saisissez le mot de confirmation demandé dans la fenêtre, puis confirmez.|Tap “Delete Account”, type the confirmation word requested in the dialog, then confirm.',
  deleteAccountHowStep5: 'سيتم حذف حسابك نهائياً وتسجيل خروجك تلقائياً فوراً.|Votre compte sera définitivement supprimé et vous serez déconnecté immédiatement.|Your account is permanently deleted and you are signed out immediately.',
  deleteAccountWhatTitle: 'ماذا يحدث عند الحذف|Ce qui se passe lors de la suppression|What happens when you delete',
  deleteAccountWhat1: 'يُحذف حسابك وجميع بياناتك الشخصية نهائياً — ولا يمكن التراجع عن هذا الإجراء.|Votre compte et toutes vos données personnelles sont définitivement supprimés — cette action est irréversible.|Your account and all personal data are permanently deleted — this action cannot be undone.',
  deleteAccountWhat2: 'تُحذف حجوزاتك وسجل قوائم انتظارك، ومفضلاتك، وتقييماتك، وإشعاراتك، وتذاكر الدعم، وأجهزتك المسجلة.|Vos réservations et historiques de file d\u2019attente, favoris, avis, notifications, tickets de support et appareils enregistrés sont supprimés.|Your reservations and queue history, favorites, reviews, notifications, support tickets and registered devices are removed.',
  deleteAccountWhat3: 'أصحاب الوكالات: تُحذف الوكالة بأكملها أيضاً — الفروع، الطاقم، الخدمات، إعدادات الطوابير، الإعلانات والمعاملات.|Propriétaires d\u2019agence : toute l\u2019agence est également supprimée — branches, personnel, services, paramètres de file d\u2019attente, annonces et transactions.|Agency owners: your entire agency is deleted too — branches, staff, services, queue settings, announcements and transactions.',
  deleteAccountWhat4: 'تُحذف سجلات الأخطاء التقنية المرتبطة بحسابك تلقائياً خلال فترة قصيرة (حتى 30 يوماً كحد أقصى).|Les journaux d\u2019erreurs techniques liés à votre compte sont supprimés automatiquement sous peu (30 jours maximum).|Technical error logs linked to your account are automatically deleted within a short period (30 days at most).',
  deleteAccountNoAccessTitle: 'لا تستطيع تسجيل الدخول؟|Vous ne pouvez pas vous connecter ?|Can’t sign in?',
  deleteAccountNoAccessDesc: 'إذا فقدت الوصول إلى الحساب المطلوب حذفه، تواصل مع فريق المنصة عبر قناة الدعم الرسمية وأرسل اسم المستخدم أو رقم الهاتف الخاص بالحساب — بعد التحقق من هويتك سنحذفه لك.|Si vous avez perdu l\u2019accès au compte à supprimer, contactez l\u2019équipe de la plateforme via le canal d\u2019assistance officiel et indiquez le nom d\u2019utilisateur ou le numéro de téléphone du compte — après vérification de votre identité, nous le supprimerons pour vous.|If you lost access to the account you want to delete, contact the platform team through the official support channel and provide the account’s username or phone number — after verifying your identity we will delete it for you.',
  deleteAccountRetentionNote: 'لمزيد من التفاصيل حول البيانات التي نحتفظ بها ولماذا، راجع سياسة الخصوصية.|Pour plus de détails sur les données que nous conservons et pourquoi, consultez la Politique de confidentialité.|For details on the data we retain and why, see the Privacy Policy.',
  adminLegalPublicLinksTitle: 'روابط الصفحات العامة|Liens des pages publiques|Public page links',
  adminLegalPublicLinksDesc: 'شارك هذه الروابط العامة الدائمة مباشرة (تعمل دون تسجيل دخول).|Partagez directement ces liens publics permanents (accessibles sans connexion).|Share these permanent public links directly (they work without sign-in).',
  adminLegalPublicLinksCopied: 'تم نسخ الرابط|Lien copié|Link copied',
  adminLegalDeleteLinkNote: 'غير مدرجة في الصفحة الرئيسية — شارك هذا الرابط عند طلب حذف الحساب (متطلب Google Play).|Non répertoriée sur la page d\u2019accueil — partagez ce lien en cas de demande de suppression de compte (exigence Google Play).|Not listed on the home page — share this link when an account-deletion request arrives (Google Play requirement).',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06169ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06169ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06169)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
