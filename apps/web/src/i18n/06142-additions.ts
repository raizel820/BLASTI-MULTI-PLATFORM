import type { TranslationKeys } from './ar';

/**
 * 0.6.142 — SUBSCRIPTION BENEFITS ENGINE + ADMIN BILLING ACTIONS strings.
 *
 * Context: the subscription system is rebuilt into a per-plan benefits
 * engine (branches, counters/branch, active queues/branch, monthly ticket
 * cap, tiered analytics NONE/BASIC/ADVANCED/FULL, online + walk-in
 * reservation options, kiosk/printer device allowances, search priority,
 * dormant login posture) with multi-month discounts extended to 36 months.
 * The admin gains extend / change-plan actions that can attach a billed
 * amount and a note — documented as an ADMIN_ADJUSTMENT invoice the agency
 * sees in its invoice section. Agencies get a dormant-mode banner.
 *
 * Same standalone-additions pattern as 06128/06129/06133/06134/06136/06137
 * (see i18n/index.ts): Arabic carries the source strings, French and English
 * carry their translations, merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06142 = {
  // ─── Admin → Subscription plans: catalog + editor ──
  adminSubNewPlan: 'خطة جديدة|Nouveau plan|New plan',
  adminSubFreePaidSummary: '{free} مجانية · {paid} مدفوعة|{free} gratuites · {paid} payantes|{free} free · {paid} paid',
  adminSubLoadFailed: 'تعذّر تحميل خطط الاشتراك|Impossible de charger les plans|Failed to load subscription plans',
  adminSubEditorDesc: 'حدّد هوية الخطة والسعر والمزايا وخصومات الأشهر المتعددة.|Définissez l\u2019identité du plan, le prix, les avantages et les remises multi-mois.|Define the plan identity, pricing, benefits and multi-month discounts.',
  adminSubIdentity: 'الهوية|Identité|Identity',
  adminSubNameKeyHint: 'مفتاح النظام — أحرف كبيرة وأرقام بدون مسافات|Clé système — majuscules et chiffres, sans espaces|System plan key — uppercase letters and numbers, no spaces',
  adminSubEnterprisePlan: 'خطة مؤسسية|Plan entreprise|Enterprise plan',
  adminSubCurrency: 'العملة|Devise|Currency',
  adminSubBlocked: 'ممنوع|Bloqué|Blocked',
  adminSubMaxCountersPerBranch: 'الشبابيك لكل فرع|Guichets par succursale|Counters per Branch',
  adminSubMaxQueuesPerBranch: 'الطوابير النشطة لكل فرع|Files actives par succursale|Queues per Branch',
  adminSubMonthlyTicketsCap: 'سقف التذاكر الشهري|Plafond de tickets mensuels|Monthly Tickets Cap',
  adminSubMaxKiosks: 'أقصى عدد أجهزة الكشك|Nombre max de kiosques|Max Kiosks',
  adminSubMaxPrinters: 'أقصى عدد الطابعات|Nombre max d\u2019imprimantes|Max Printers',
  adminSubOnlineReservation: 'الحجز عبر الإنترنت|Réservation en ligne|Online reservations',
  adminSubWalkInReservation: 'حجز الحضور المباشر|Réservation sans rendez-vous|Walk-in reservations',
  adminSubDormantLoginAllowed: 'السماح بالدخول في وضع السكون|Connexion autorisée en mode dormant|Dormant login allowed',
  adminSubAnalyticsLevel: 'مستوى التحليلات|Niveau d\u2019analyse|Analytics level',
  adminSubAnalyticsNone: 'بلا تحليلات|Aucune analyse|None',
  adminSubAnalyticsNoneDesc: 'لا وصول للإحصائيات.|Aucun accès aux statistiques.|No analytics access.',
  adminSubAnalyticsBasic: 'أساسية|Basique|Basic',
  adminSubAnalyticsBasicDesc: 'عدّادات وإجماليات يومية.|Compteurs et totaux quotidiens.|Basic counters and daily totals.',
  adminSubAnalyticsAdvanced: 'متقدمة|Avancée|Advanced',
  adminSubAnalyticsAdvancedDesc: 'تقارير واتجاهات وتصدير.|Rapports, tendances et exports.|Advanced reports, trends and exports.',
  adminSubAnalyticsFull: 'كاملة|Complète|Full',
  adminSubAnalyticsFullDesc: 'كل التحليلات مع البيانات الفورية وتصدير API.|Analyse complète, données temps réel et export API.|Full analytics incl. real-time data and API export.',
  adminSubDiscounts: 'خصومات الأشهر المتعددة|Remises multi-mois|Multi-month discounts',
  adminSubDiscount3Months: 'خصم 3 أشهر|Remise 3 mois|3-month discount',
  adminSubDiscount6Months: 'خصم 6 أشهر|Remise 6 mois|6-month discount',
  adminSubDiscount12Months: 'خصم 12 شهرًا|Remise 12 mois|12-month discount',
  adminSubDiscount24Months: 'خصم 24 شهرًا|Remise 24 mois|24-month discount',
  adminSubDiscount36Months: 'خصم 36 شهرًا|Remise 36 mois|36-month discount',
  adminSubEffectiveMonthly: 'السعر الشهري الفعلي بخصم {d}% :|Prix mensuel effectif à {d}% de remise :|Effective monthly price at {d}% off:',
  adminSubCountersShort: 'شبابيك|Guichets|Counters',
  adminSubQueuesShort: 'طوابير|Files|Queues',
  adminSubTicketsShort: 'تذكرة/شهر|Tickets/mois|Tickets/mo',
  adminSubAnalyticsShort: 'تحليلات|Analyses|Analytics',
  adminSubOnlineShort: 'أونلاين|En ligne|Online',
  adminSubWalkInShort: 'حضور مباشر|Sur place|Walk-in',
  adminSubKiosksShort: 'أكشاك|Kiosques|Kiosks',
  adminSubPrintersShort: 'طابعات|Imprimantes|Printers',
  adminSubPriorityShort: 'أولوية|Priorité|Priority',

  // ─── Admin → Agency card: extend / change-plan actions ──
  adminSubExtendDesc: 'مدّد بالأشهر (1/3/6/12/24/36) أو بعدد أيام مخصص.|Prolongez par mois (1/3/6/12/24/36) ou un nombre de jours personnalisé.|Extend by months (1/3/6/12/24/36) or a custom number of days.',
  adminSubStartDate: 'البداية|Début|Start',
  adminSubDormantNotice: 'الاشتراك غير نشط: يمكن للحساب تسجيل الدخول لكن الإعدادات فقط تعمل.|Abonnement inactif : le compte peut se connecter mais seuls les réglages fonctionnent.|Subscription not active: the account can log in, but only settings work.',
  adminSubChangePlan: 'تغيير الخطة|Changer de plan|Change Plan',
  adminSubChangePlanDesc: 'حوّل اشتراك هذه الوكالة إلى خطة أخرى.|Basculer l\u2019abonnement de cette agence vers un autre plan.|Switch this agency\u2019s subscription to another plan.',
  adminSubSelectPlan: 'اختر خطة|Sélectionner un plan|Select a plan',
  adminSubDuration: 'المدة|Durée|Duration',
  adminSubAmount: 'المبلغ (دج)|Montant (DZD)|Amount (DZD)',
  adminSubAmountHint: '0 = مجاني بدون تحصيل|0 = gracieux — aucun paiement|0 = complimentary — no charge',
  adminSubNote: 'ملاحظة|Note|Note',
  adminSubNoteHint: 'نص حر يظهر على الفاتورة|Texte libre affiché sur la facture|Free text shown on the invoice',
  adminSubNoBillWarning: 'المبلغ 0 والملاحظة فارغة — لن تُصدر فاتورة.|Montant 0 et note vide — aucune facture ne sera émise.|Amount is 0 and the note is empty — no bill will be issued.',
  adminSubPlanChanged: 'تم تغيير خطة الاشتراك بنجاح|Plan d\u2019abonnement modifié avec succès|Subscription plan changed successfully',
  adminSubSamePlan: 'نفس الخطة|Même plan|Same plan',
  adminSubInvoiceCreated: 'تم إنشاء الفاتورة {number}|Facture {number} créée|Invoice {number} created',

  // ─── Shared billing: ADMIN_ADJUSTMENT invoice rendering ──
  invoiceAdminAdjustment: 'تسوية إدارية|Ajustement administratif|Admin adjustment',
  invoiceAdminActionExtend: 'تمديد|Prolongation|Extension',
  invoiceAdminActionPlanChange: 'تغيير الخطة|Changement de plan|Plan change',

  // ─── Agency → Subscription page: dormant banner ──
  agencySubDormantTitle: 'الحساب في وضع الصيانة|Compte en mode maintenance|Account in maintenance mode',
  agencySubDormantBody: 'اشتراكك غير نشط. يمكنك مع ذلك تسجيل الدخول من الويب والجوال وسطح المكتب وتحديث الإعدادات — أما عمليات الطوابير والحجز والتحليلات فمتوقفة حتى تجديد الاشتراك.|Votre abonnement est inactif. Vous pouvez toujours vous connecter sur le web, le mobile et le bureau et mettre à jour vos réglages — les opérations de file, réservations et analyses sont en pause jusqu\u2019au renouvellement.|Your subscription is inactive. You can still log in on web, mobile and desktop and update your settings — queue operations, reservations and analytics are paused until the subscription is renewed.',
  agencySubDormantRenew: 'تجديد|Renouveler|Renew',
  agencySubDormantDismiss: 'إخفاء التنبيه|Masquer la bannière|Dismiss banner',

  // ─── Agency → plan benefits labels ──
  planBenefitCountersPerBranch: 'شبابيك لكل فرع|Guichets / succursale|Counters / branch',
  planBenefitQueuesPerBranch: 'طوابير نشطة لكل فرع|Files actives / succursale|Active queues / branch',
  planBenefitMonthlyTickets: 'تذاكر شهرية|Tickets mensuels|Monthly tickets',
  planBenefitAnalyticsLevel: 'الوصول للتحليلات|Accès aux analyses|Analysis access',
  planBenefitAnalyticsNone: 'بلا تحليلات|Aucune analyse|No analytics',
  planBenefitAnalyticsBasic: 'تحليلات أساسية|Analyses de base|Basic analytics',
  planBenefitAnalyticsAdvanced: 'تحليلات متقدمة|Analyses avancées|Advanced analytics',
  planBenefitAnalyticsFull: 'تحليلات كاملة|Analyses complètes|Full analytics',
  planBenefitOnlineReservation: 'الحجز عبر الإنترنت|Réservation en ligne|Online reservation',
  planBenefitWalkInReservation: 'حجز الحضور المباشر|Réservation sur place|Walk-in reservation',
  planBenefitKioskDevices: 'أجهزة الكشك|Bornes kiosque|Kiosk devices',
  planBenefitPrinterDevices: 'الطابعات|Imprimantes|Printer devices',
  planBenefitSearchPriority: 'أولوية البحث|Priorité de recherche|Search priority',
  planBenefitNotIncluded: 'غير متضمن|Non inclus|Not included',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06142ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06142ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06142)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
