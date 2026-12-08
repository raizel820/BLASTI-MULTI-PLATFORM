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
