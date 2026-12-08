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
