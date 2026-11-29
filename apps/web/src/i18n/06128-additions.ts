import type { TranslationKeys } from './ar';

/**
 * 0.6.128 — RESERVATION REDESIGN + LANGUAGE CONTROLS string additions.
 *
 * Shipped as a standalone additions module (instead of growing the three
 * ~300KB dictionary files) so the release can be pushed through the GitHub
 * contents API, which replaces whole files only — the dictionaries are far
 * too large to round-trip. These keys are merged into EVERY dictionary at
 * load time (see i18n/index.ts): Arabic carries the source strings, French
 * and English carry their translations, and the lazy en/fr chunk loader
 * re-merges them on arrival so a late dictionary can never drop them.
 *
 * The keys are ALSO part of TranslationKeys (extended in i18n/index.ts) so
 * every t('...') call below type-checks.
 */
export interface I18nAdditions06128 {
  // ─── Customer reservation redesign (dedicated reservation page + cards) ──
  reserveNow: string;
  reservationTitle: string;
  moreSettings: string;
  reserveScheduled: string;
  noTimeNote: string;
  reservationPinNote: string;
  timeInPastNote: string;
  branchQueueNote: string;
  closedToday: string;
  loginRequired: string;
  // ─── Kiosk printed ticket language (label lines on the receipt) ──
  kioskPrintCustomer: string;
  kioskPrintWait: string;
  // ─── Invoice document language selector ──
  billingDocumentLanguage: string;
  // ─── Map tap-for-directions hint (customer profile surfaces) ──
  'maps.tapForDirections': string;
}

export const I18N_ADDITIONS_06128: I18nAdditions06128 = {
  // ─── Customer reservation redesign (dedicated reservation page + cards) ──
  reserveNow: 'احجز الآن|Réserver|Reserve now',
  reservationTitle: 'حجز جديد|Nouvelle réservation|New reservation',
  moreSettings: 'إعدادات إضافية|Plus d\'options|More settings',
  reserveScheduled: 'تأكيد الحجز المجدول|Confirmer la réservation|Confirm reservation',
  noTimeNote: 'بدون موعد محدد — ستُخدم حسب ترتيب الطابور الحالي|Aucun horaire choisi — vous serez servi(e) selon l\'ordre de la file|No time selected — you\'ll be served in normal queue order',
  reservationPinNote: 'سيتم خدمتك في أقرب وقت ممكن إلى الموعد المحدد. الحجوزات الجديدة قد تُخدم قبلك، لكنها لن تؤخر موعدك المحدد.|Vous serez servi(e) au plus près de l\'horaire choisi. Les nouvelles réservations peuvent passer devant vous, mais elles ne peuvent jamais décaler votre créneau.|You\'ll be served as close as possible to your selected time. New reservations may be served before you, but they can never push you off your selected slot.',
  timeInPastNote: 'الوقت المحدد قد مضى اليوم — ستدخل الطابور الحالي مباشرة.|L\'horaire choisi est déjà passé aujourd\'hui — vous rejoindrez la file actuelle directement.|The selected time has already passed today — you\'ll join the current queue directly.',
  branchQueueNote: 'الحجز عبر طابور الوكالة الرئيسية {agency}|Réservation via la file de l\'agence principale ({agency})|Reservation via the main agency queue ({agency})',
  closedToday: 'مغلق اليوم|Fermé aujourd\'hui|Closed today',
  loginRequired: 'يرجى تسجيل الدخول أولاً|Veuillez d\'abord vous connecter|Please sign in first',
  // ─── Kiosk printed ticket language (label lines on the receipt) ──
  kioskPrintCustomer: 'العميل|Client|Customer',
  kioskPrintWait: 'الانتظار: ~{min} دقيقة|Attente : ~{min} min|Wait: ~{min} min',
  // ─── Invoice document language selector ──
  billingDocumentLanguage: 'لغة المستند|Langue du document|Document language',
  // ─── Map tap-for-directions hint (customer profile surfaces) ──
  'maps.tapForDirections': 'اضغط الخريطة للاتجاهات|Toucher la carte pour l\'itinéraire|Tap map for directions',
} as const;

/** The 0.6.128 keys as a type list (mirrors the object above). */
export type I18nAdditions06128Keys =
  | 'reserveNow' | 'reservationTitle' | 'moreSettings' | 'reserveScheduled'
  | 'noTimeNote' | 'reservationPinNote' | 'timeInPastNote' | 'branchQueueNote'
  | 'closedToday' | 'loginRequired' | 'kioskPrintCustomer' | 'kioskPrintWait'
  | 'billingDocumentLanguage' | 'maps.tapForDirections';

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditionsByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditionsByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06128)) {
    const [arVal, frVal, enVal] = piped.split('|');
    (result.ar as Record<string, string>)[key] = arVal;
    (result.fr as Record<string, string>)[key] = frVal;
    (result.en as Record<string, string>)[key] = enVal;
  }
  return result;
}
