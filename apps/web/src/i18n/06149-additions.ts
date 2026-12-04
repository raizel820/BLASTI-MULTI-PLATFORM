import type { TranslationKeys } from './ar';

/**
 * 0.6.149 — MANUAL WALK-IN CUSTOM SLOT (custom date & time).
 *
 * The agency manual "Add walk-in customer" dialogs (owner dashboard +
 * fullscreen console) gain optional custom reservation date/time fields:
 * leave them empty for the historic immediate ticket, or set a future
 * date/time and the ticket becomes a scheduled reservation that the
 * existing callable machinery (FUTURE_DATE / FIXED_TIME_LATER) keeps
 * non-callable until its slot arrives.
 *
 * Same standalone-additions pattern as 06128/…/06148 (see i18n/index.ts):
 * `ar|fr|en` pipe format, merged into EVERY dictionary at load time.
 */
const I18N_ADDITIONS_06149 = {
  // ─── Walk-in dialog: custom slot fields ──
  walkInScheduleSwitch: 'حجز في تاريخ ووقت لاحقين|Réserver à une date et heure ultérieures|Schedule for a later date & time',
  walkInScheduleSwitchHint: 'اترك الخيار مغلقاً لإصدار تذكرة فورية الآن|Laissez désactivé pour un ticket immédiat|Leave off to issue an immediate ticket now',
  walkInReservationDate: 'تاريخ الموعد|Date du rendez-vous|Reservation date',
  walkInReservationTime: 'وقت الموعد|Heure du rendez-vous|Reservation time',
  walkInSlotInvalidDate: 'لا يمكن اختيار تاريخ في الماضي|Impossible de choisir une date passée|A past date cannot be selected',
  walkInSlotNote: 'تذكرة مجدولة — سيتم استدعاء العميل تلقائياً في موعده|Ticket programmé — le client sera appelé à son créneau|Scheduled ticket — the customer will be called at their slot',
} as const;

/**
 * Split the `ar|fr|en` pipe-format value into the three languages.
 * Arabic first (source), then French, then English — same order as above.
 */
export function splitAdditions06149ByLanguage(): {
  ar: Partial<Record<TranslationKeys, string>>;
  fr: Partial<Record<TranslationKeys, string>>;
  en: Partial<Record<TranslationKeys, string>>;
} {
  const result = { ar: {}, fr: {}, en: {} } as ReturnType<typeof splitAdditions06149ByLanguage>;
  for (const [key, piped] of Object.entries(I18N_ADDITIONS_06149)) {
    const parts = String(piped).split('|');
    (result.ar as Record<string, string>)[key] = parts[0] ?? '';
    (result.fr as Record<string, string>)[key] = parts[1] ?? parts[0] ?? '';
    (result.en as Record<string, string>)[key] = parts[2] ?? parts[1] ?? parts[0] ?? '';
  }
  return result;
}
