/**
 * 0.7.04 — Client-side notification localization (single rendering source).
 *
 * The server (apps/api/src/lib/notification-copy.ts) now writes every
 * template notification as a pipe-delimited `ar|fr|en` string — the same
 * convention as the i18n additions files. This module picks the segment
 * matching the ACTIVE UI LANGUAGE at RENDER time, so:
 *   - switching the UI language instantly re-renders stored notifications
 *     in the chosen language (no refetch needed),
 *   - rows created before 0.7.04 (plain English) still localize via the
 *     LEGACY dictionary below — regex templates for every English string
 *     the server shipped before the trilingual format,
 *   - anything unrecognized (free-text admin replies, ticket subjects,
 *     user-created notifications) falls through to the raw stored text.
 *
 * Used by BOTH bell surfaces: the agency/admin slide-out panel
 * (NotificationCenter.tsx) and the customer notification center
 * (customer-notifications.tsx).
 */

type Lang3 = 'ar' | 'fr' | 'en';

function pickLang(lang: string): Lang3 {
  return lang === 'fr' ? 'fr' : lang === 'ar' ? 'ar' : 'en';
}

/** Pick the matching `ar|fr|en` segment; pass anything else through raw. */
function pipeSplit(text: string, lang: string): string {
  if (!text) return text;
  const parts = text.split('|');
  if (parts.length === 3) {
    const l = pickLang(lang);
    const seg = parts[l === 'ar' ? 0 : l === 'fr' ? 1 : 2];
    if (seg && seg.trim()) return seg;
    // chosen segment empty → fall back to the English (last) segment
    return parts[2] || text;
  }
  return text;
}

// ─── Legacy (pre-0.7.04) English rows ──────────────────────────────────────

/** Exact-match titles the old server code shipped (en = the raw stored title). */
const LEGACY_TITLES: Record<string, { ar: string; fr: string; en: string }> = {
  'Your Turn!': { ar: 'دورك الآن!', fr: 'C\u2019est votre tour !', en: 'Your Turn!' },
  'Service Completed': { ar: 'تمّت خدمتك', fr: 'Service terminé', en: 'Service Completed' },
  'Reservation Cancelled': { ar: 'تمّ إلغاء الحجز', fr: 'Réservation annulée', en: 'Reservation Cancelled' },
  'Missed Your Turn': { ar: 'فوّتَ دورك', fr: 'Vous avez raté votre tour', en: 'Missed Your Turn' },
  'Being Served': { ar: 'قيد الخدمة الآن', fr: 'En cours de service', en: 'Being Served' },
  'Reservation Update': { ar: 'تحديث الحجز', fr: 'Mise à jour de la réservation', en: 'Reservation Update' },
  'Queue Cancelled': { ar: 'تمّ إلغاء الدور', fr: 'File annulée', en: 'Queue Cancelled' },
  'Reservation Cancelled by Agency': { ar: 'ألغت الوكالة حجزك', fr: 'Réservation annulée par l\u2019agence', en: 'Reservation Cancelled by Agency' },
  'Marked as No-Show': { ar: 'تمّ وضعك كـ"لم يحضر"', fr: 'Marqué comme absent', en: 'Marked as No-Show' },
  'Queue Called': { ar: 'تمّ نداء تذكرتك', fr: 'Votre ticket est appelé', en: 'Queue Called' },
  'Fixed Time Enabled': { ar: 'تمّ تفعيل الوقت المحدّد', fr: 'Heure fixe activée', en: 'Fixed Time Enabled' },
  'Fixed Time Disabled': { ar: 'تمّ تعطيل الوقت المحدّد', fr: 'Heure fixe désactivée', en: 'Fixed Time Disabled' },
  'You Were Skipped': { ar: 'تمّ تخطّي تذكرتك', fr: 'Votre ticket a été passé', en: 'You Were Skipped' },
  'Your Turn is Approaching': { ar: 'دورك يقترب', fr: 'Votre tour approche', en: 'Your Turn is Approaching' },
  'Offline Reservation Expired': { ar: 'انتهت صلاحية الحجز دون اتصال', fr: 'Réservation hors ligne expirée', en: 'Offline Reservation Expired' },
  'SMS Purchase Pending': { ar: 'طلب شراء رصيد SMS قيد المراجعة', fr: 'Achat de crédits SMS en attente', en: 'SMS Purchase Pending' },
  'SMS Credits Added': { ar: 'تمّت إضافة أرصدة SMS', fr: 'Crédits SMS ajoutés', en: 'SMS Credits Added' },
  'SMS Purchase Failed': { ar: 'فشل شراء رصيد SMS', fr: 'Échec de l\u2019achat de crédits SMS', en: 'SMS Purchase Failed' },
  'Support replied to your ticket': { ar: 'ردّ الدعم على تذكرتك', fr: 'Le support a répondu à votre ticket', en: 'Support replied to your ticket' },
  'Ticket status updated': { ar: 'تمّ تحديث حالة تذكرتك', fr: 'Statut du ticket mis à jour', en: 'Ticket status updated' },
  // 0.7.14 — rows the server wrote in plain English before the trilingual
  // conversion of every remaining call site.
  'Reservation Confirmed': { ar: 'تمّ تأكيد الحجز', fr: 'Réservation confirmée', en: 'Reservation Confirmed' },
  'Position Reclaimed': { ar: 'تمّ استعادة موقعك', fr: 'Position récupérée', en: 'Position Reclaimed' },
  'Turn Postponed': { ar: 'تمّ تأجيل دورك', fr: 'Votre tour a été reporté', en: 'Turn Postponed' },
  'SMS Credits Approved': { ar: 'تمّت الموافقة على رصيد SMS', fr: 'Crédits SMS approuvés', en: 'SMS Credits Approved' },
  'SMS Purchase Rejected': { ar: 'تمّ رفض طلب رصيد SMS', fr: 'Achat de crédits SMS rejeté', en: 'SMS Purchase Rejected' },
  'Queue Updated': { ar: 'تمّ تحديث حجزك', fr: 'Réservation mise à jour', en: 'Queue Updated' },
  'Payment Confirmed': { ar: 'تمّ تأكيد الدفع', fr: 'Paiement confirmé', en: 'Payment Confirmed' },
  'Payment Failed': { ar: 'فشل الدفع', fr: 'Paiement échoué', en: 'Payment Failed' },
  'Review Reply': { ar: 'ردّ الوكالة على تقييمك', fr: 'L\u2019agence a répondu à votre avis', en: 'Review Reply' },
};

/** Legacy ticket category names inside `New {category} ticket` titles. */
const LEGACY_TICKET_CATEGORY: Record<string, { ar: string; fr: string; en: string }> = {
  complaint: { ar: 'شكوى', fr: 'de réclamation', en: 'complaint' },
  suggestion: { ar: 'اقتراح', fr: 'de suggestion', en: 'suggestion' },
  question: { ar: 'سؤال', fr: 'de question', en: 'question' },
  note: { ar: 'ملاحظة', fr: 'de note', en: 'note' },
};

/** Legacy ticket status words inside `Your ticket "..." is now {status}`. */
const LEGACY_TICKET_STATUS: Record<string, { ar: string; fr: string; en: string }> = {
  OPEN: { ar: 'مفتوحة', fr: 'ouverte', en: 'open' },
  IN_PROGRESS: { ar: 'قيد المعالجة', fr: 'en cours', en: 'in progress' },
  RESOLVED: { ar: 'تمّ حلّها', fr: 'résolue', en: 'resolved' },
  CLOSED: { ar: 'مغلقة', fr: 'fermée', en: 'closed' },
};

interface LegacyBodyRule {
  re: RegExp;
  build: (m: RegExpMatchArray, l: Lang3) => string;
}

/** Legacy English MESSAGE templates (regex-anchored, parameter-preserving). */
const LEGACY_BODIES: LegacyBodyRule[] = [
  {
    // QUEUE_CALLED direct route — optional Arabic counter suffix (r21-7)
    re: /^Please proceed to (.+) - (.+)\. Your ticket: (.+?)(?: اذهب إلى الشباك: (.+))?$/,
    build: (m, l) => {
      const [, agency, service, num, counter] = m;
      if (l === 'ar') {
        return `توجّه إلى ${agency} - ${service}. تذكرتك: ${num}${counter ? ` اذهب إلى الشباك: ${counter}` : ''}`;
      }
      if (l === 'fr') {
        return `Rendez-vous à ${agency} - ${service}. Votre ticket : ${num}${counter ? ` Allez au guichet : ${counter}` : ''}`;
      }
      return `Please proceed to ${agency} - ${service}. Your ticket: ${num}${counter ? ` Counter: ${counter}` : ''}`;
    },
  },
  {
    // QUEUE_COMPLETED direct route
    re: /^Your visit at (.+) has been completed\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `تمّت زيارتك في ${m[1]}.`
        : l === 'fr'
          ? `Votre visite à ${m[1]} est terminée.`
          : `Your visit at ${m[1]} has been completed.`,
  },
  {
    // QUEUE_CANCELLED direct route
    re: /^Your reservation (.+) at (.+) has been cancelled\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `تمّ إلغاء حجزك ${m[1]} في ${m[2]}.`
        : l === 'fr'
          ? `Votre réservation ${m[1]} à ${m[2]} a été annulée.`
          : `Your reservation ${m[1]} at ${m[2]} has been cancelled.`,
  },
  {
    // QUEUE_NO_SHOW direct route
    re: /^You missed your turn for ticket (.+) at (.+)\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `فوّتَ تذكرتك ${m[1]} في ${m[2]}.`
        : l === 'fr'
          ? `Vous avez raté votre tour pour le ticket ${m[1]} à ${m[2]}.`
          : `You missed your turn for ticket ${m[1]} at ${m[2]}.`,
  },
  {
    // QUEUE_SERVING
    re: /^You are now being served at (.+) - (.+)\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `جارٍ تقديم الخدمة لك الآن في ${m[1]} - ${m[2]}.`
        : l === 'fr'
          ? `Vous êtes en cours de service à ${m[1]} - ${m[2]}.`
          : `You are now being served at ${m[1]} - ${m[2]}.`,
  },
  {
    // self-cancel
    re: /^Your reservation (.+) has been cancelled\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `تمّ إلغاء حجزك ${m[1]}.`
        : l === 'fr'
          ? `Votre réservation ${m[1]} a été annulée.`
          : `Your reservation ${m[1]} has been cancelled.`,
  },
  {
    // sync-push agency cancel
    re: /^Your reservation #(.+) at (.+) has been cancelled by the agency\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `ألغت الوكالة حجزك #${m[1]} في ${m[2]}.`
        : l === 'fr'
          ? `Votre réservation n°${m[1]} à ${m[2]} a été annulée par l\u2019agence.`
          : `Your reservation #${m[1]} at ${m[2]} has been cancelled by the agency.`,
  },
  {
    // sync-push complete
    re: /^Your reservation #(.+) at (.+) has been marked as completed\. Thank you for your visit!$/,
    build: (m, l) =>
      l === 'ar'
        ? `تمّ وضع حجزك #${m[1]} في ${m[2]} كـ"تمّ". شكراً لزيارتك!`
        : l === 'fr'
          ? `Votre réservation n°${m[1]} à ${m[2]} a été marquée comme terminée. Merci de votre visite !`
          : `Your reservation #${m[1]} at ${m[2]} has been marked as completed. Thank you for your visit!`,
  },
  {
    // sync-push no-show
    re: /^Your reservation #(.+) at (.+) has been marked as no-show\. Please contact the agency if this is an error\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `تمّ وضع حجزك #${m[1]} في ${m[2]} كـ"لم يحضر". تواصل مع الوكالة إن كان هذا خطأً.`
        : l === 'fr'
          ? `Votre réservation n°${m[1]} à ${m[2]} a été marquée comme absente. Contactez l\u2019agence s\u2019il s\u2019agit d\u2019une erreur.`
          : `Your reservation #${m[1]} at ${m[2]} has been marked as no-show. Please contact the agency if this is an error.`,
  },
  {
    // sync-push call
    re: /^Your number (.+) has been called\. Please proceed\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `رقمك ${m[1]} تمّ نداؤه. توجّه الآن.`
        : l === 'fr'
          ? `Votre numéro ${m[1]} a été appelé. Veuillez avancer.`
          : `Your number ${m[1]} has been called. Please proceed.`,
  },
  {
    // fixed-time enable
    re: /^Your turn will not come before (.+)$/,
    build: (m, l) =>
      l === 'ar'
        ? `لن يأتي دورك قبل ${m[1]}.`
        : l === 'fr'
          ? `Votre tour n\u2019arrivera pas avant ${m[1]}.`
          : `Your turn will not come before ${m[1]}`,
  },
  {
    // fixed-time disable
    re: /^Your reservation will follow normal queue order$/,
    build: (_m, l) =>
      l === 'ar'
        ? 'سيعود حجزك إلى الترتيب الطبيعي للدور.'
        : l === 'fr'
          ? 'Votre réservation suivra à nouveau l\u2019ordre normal de la file.'
          : 'Your reservation will follow normal queue order',
  },
  {
    // auto-skip warning
    re: /^Your ticket (.+) at (.+) was skipped because you did not respond within (.+) minutes\. You can still reclaim your position if you arrive soon\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `تمّ تخطّي تذكرتك ${m[1]} في ${m[2]} لأنك لم تستجب خلال ${m[3]} دقيقة. يمكنك استعادة موقعك إن وصلت قريباً.`
        : l === 'fr'
          ? `Votre ticket ${m[1]} à ${m[2]} a été passé car vous n\u2019avez pas répondu dans les ${m[3]} minutes. Vous pouvez toujours reprendre votre place si vous arrivez bientôt.`
          : `Your ticket ${m[1]} at ${m[2]} was skipped because you did not respond within ${m[3]} minutes. You can still reclaim your position if you arrive soon.`,
  },
  {
    // turn approaching (peopleAhead === 0 variant)
    re: /^Your ticket (.+) at (.+) is coming up soon\. You are next!$/,
    build: (m, l) =>
      l === 'ar'
        ? `تذكرتك ${m[1]} في ${m[2]} تقترب. أنت التالي!`
        : l === 'fr'
          ? `Votre ticket ${m[1]} à ${m[2]} arrive bientôt. Vous êtes le suivant !`
          : `Your ticket ${m[1]} at ${m[2]} is coming up soon. You are next!`,
  },
  {
    // turn approaching (peopleAhead > 0 variant)
    re: /^Your ticket (.+) at (.+) is coming up soon\. Approximately (.+) ahead of you\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `تذكرتك ${m[1]} في ${m[2]} تقترب. يوجد قرابة ${m[3]} أمامك.`
        : l === 'fr'
          ? `Votre ticket ${m[1]} à ${m[2]} arrive bientôt. Environ ${m[3]} personne(s) devant vous.`
          : `Your ticket ${m[1]} at ${m[2]} is coming up soon. Approximately ${m[3]} ahead of you.`,
  },
  {
    // offline reservation expired
    re: /^Your offline reservation at (.+) could not be synced within 24 hours and has been cancelled\. Please try booking again when you have internet access\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `تعذّرت مزامنة حجزك دون اتصال في ${m[1]} خلال 24 ساعة وتمّ إلغاؤه. أعد المحاولة عند توفّر الإنترنت.`
        : l === 'fr'
          ? `Votre réservation hors ligne à ${m[1]} n\u2019a pas pu être synchronisée dans les 24 heures et a été annulée. Réessayez dès que vous avez accès à Internet.`
          : `Your offline reservation at ${m[1]} could not be synced within 24 hours and has been cancelled. Please try booking again when you have internet access.`,
  },
  {
    // SMS purchase pending
    re: /^Your purchase of (.+) SMS credits \((.+) DA\) is pending payment verification\. Credits will be added once approved\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `طلبك بقيمة ${m[1]} رصيد SMS (${m[2]} دج) قيد التحقق من الدفع. ستُضاف الأرصدة بعد الموافقة.`
        : l === 'fr'
          ? `Votre achat de ${m[1]} crédits SMS (${m[2]} DA) est en attente de vérification du paiement. Les crédits seront ajoutés une fois approuvés.`
          : `Your purchase of ${m[1]} SMS credits (${m[2]} DA) is pending payment verification. Credits will be added once approved.`,
  },
  {
    // SMS purchase confirmed
    re: /^Your purchase of (.+) SMS credits was confirmed by Chargily and added to your account\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `تمّ تأكيد شرائك لـ ${m[1]} رصيد SMS عبر شارجي وإضافتها إلى حسابك.`
        : l === 'fr'
          ? `Votre achat de ${m[1]} crédits SMS a été confirmé par Chargily et ajouté à votre compte.`
          : `Your purchase of ${m[1]} SMS credits was confirmed by Chargily and added to your account.`,
  },
  {
    // SMS purchase failed
    re: /^Your payment of (.+) DA for (.+) SMS credits was not completed\. No charges were made\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `لم تكتمل عملية دفع ${m[1]} دج مقابل ${m[2]} رصيد SMS. لم يتم خصم أي مبلغ.`
        : l === 'fr'
          ? `Votre paiement de ${m[1]} DA pour ${m[2]} crédits SMS n\u2019a pas été finalisé. Aucun montant n\u2019a été débité.`
          : `Your payment of ${m[1]} DA for ${m[2]} SMS credits was not completed. No charges were made.`,
  },
  {
    // ticket status changed — subject preserved (may itself contain pipes)
    re: /^Your ticket "(.+)" is now (.+)$/,
    build: (m, l) => {
      const [, subject, status] = m;
      const s = LEGACY_TICKET_STATUS[status];
      if (l === 'ar') return `تذكرتك "${subject}" أصبحت الآن ${s ? s.ar : status}`;
      if (l === 'fr') return `Votre ticket « ${subject} » est maintenant ${s ? s.fr : status}`;
      return `Your ticket "${subject}" is now ${s ? s.en : status}`;
    },
  },
  // ── 0.7.14 additions — rows written before the trilingual conversion ──
  {
    // QUEUE_JOINED (optional " (date)" segment before the wait)
    re: /^Your ticket (.+) for (.+) - (.+?)(?: \((.+)\))?\. Estimated wait: (.+) minutes\.$/,
    build: (m, l) => {
      const [, num, agency, service, date, wait] = m;
      const dateSuffix = date ? ` (${date})` : '';
      if (l === 'ar') return `تذكرتك ${num} لـ ${agency} - ${service}${dateSuffix}. الانتظار المقدّر: ${wait} دقيقة.`;
      if (l === 'fr') return `Votre ticket ${num} pour ${agency} - ${service}${dateSuffix}. Attente estimée : ${wait} minutes.`;
      return `Your ticket ${num} for ${agency} - ${service}${dateSuffix}. Estimated wait: ${wait} minutes.`;
    },
  },
  {
    // RECLAIM_SUCCESS — placed back in the queue
    re: /^Your ticket (.+) at (.+) has been reclaimed\. You have been placed back in the queue\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `تمّت استعادة تذكرتك ${m[1]} في ${m[2]}. تمّت إعادة وضعك في قائمة الانتظار.`
        : l === 'fr'
          ? `Votre ticket ${m[1]} à ${m[2]} a été récupéré. Vous êtes replacé dans la file d\u2019attente.`
          : `Your ticket ${m[1]} at ${m[2]} has been reclaimed. You have been placed back in the queue.`,
  },
  {
    // RECLAIM_SUCCESS — being served
    re: /^Your ticket (.+) at (.+) has been reclaimed\. You are now being served\. Please proceed to the counter\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `تمّت استعادة تذكرتك ${m[1]} في ${m[2]}. أنت قيد الخدمة الآن، توجّه إلى الشباك.`
        : l === 'fr'
          ? `Votre ticket ${m[1]} à ${m[2]} a été récupéré. Vous êtes en cours de service. Veuillez vous présenter au guichet.`
          : `Your ticket ${m[1]} at ${m[2]} has been reclaimed. You are now being served. Please proceed to the counter.`,
  },
  {
    // QUEUE_POSTPONED
    re: /^Your reservation has been postponed by (.+) position\(s\)\. New queue number: (.+)$/,
    build: (m, l) =>
      l === 'ar'
        ? `تمّ تأجيل حجزك بمقدار ${m[1]} مركز. رقمك الجديد في الطابور: ${m[2]}`
        : l === 'fr'
          ? `Votre réservation a été reportée de ${m[1]} position(s). Nouveau numéro : ${m[2]}`
          : `Your reservation has been postponed by ${m[1]} position(s). New queue number: ${m[2]}`,
  },
  {
    // SMS approved (manual admin path)
    re: /^Your purchase of (.+) SMS credits has been approved and added to your account\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `تمّت الموافقة على شرائك ${m[1]} رصيد SMS وإضافتها إلى حسابك.`
        : l === 'fr'
          ? `Votre achat de ${m[1]} crédits SMS a été approuvé et ajouté à votre compte.`
          : `Your purchase of ${m[1]} SMS credits has been approved and added to your account.`,
  },
  {
    // SMS rejected (manual admin path)
    re: /^Your purchase of (.+) SMS credits was not approved\. Please contact support\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `لم تتمّ الموافقة على شرائك ${m[1]} رصيد SMS. تواصل مع الدعم.`
        : l === 'fr'
          ? `Votre achat de ${m[1]} crédits SMS n\u2019a pas été approuvé. Veuillez contacter le support.`
          : `Your purchase of ${m[1]} SMS credits was not approved. Please contact support.`,
  },
  {
    // STATUS_UPDATED ("Queue Updated")
    re: /^Your reservation #(.+) at (.+) has been updated\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `تمّ تحديث حجزك #${m[1]} في ${m[2]}.`
        : l === 'fr'
          ? `Votre réservation n°${m[1]} à ${m[2]} a été mise à jour.`
          : `Your reservation #${m[1]} at ${m[2]} has been updated.`,
  },
  {
    // realtime dispatched complete
    re: /^Your reservation #(.+) at (.+) has been completed\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `تمّت خدمة حجزك #${m[1]} في ${m[2]}.`
        : l === 'fr'
          ? `Votre réservation n°${m[1]} à ${m[2]} a été complétée.`
          : `Your reservation #${m[1]} at ${m[2]} has been completed.`,
  },
  {
    // realtime dispatched no-show
    re: /^Your reservation #(.+) at (.+) was marked as no-show\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `تمّ وضع حجزك #${m[1]} في ${m[2]} كـ"لم يحضر".`
        : l === 'fr'
          ? `Votre réservation n°${m[1]} à ${m[2]} a été marquée comme absente.`
          : `Your reservation #${m[1]} at ${m[2]} was marked as no-show.`,
  },
  {
    // realtime generic update (no agency name)
    re: /^Your reservation #(.+) has been updated\.$/,
    build: (m, l) =>
      l === 'ar'
        ? `تمّ تحديث حجزك #${m[1]}.`
        : l === 'fr'
          ? `Votre réservation n°${m[1]} a été mise à jour.`
          : `Your reservation #${m[1]} has been updated.`,
  },
  {
    // QUEUE_CALLED claim route with the Arabic counter suffix (legacy hybrid)
    re: /^Your number (.+) has been called\. Please proceed\. اذهب إلى الشباك: (.+)$/,
    build: (m, l) =>
      l === 'ar'
        ? `رقمك ${m[1]} تمّ نداؤه. توجّه الآن. اذهب إلى الشباك: ${m[2]}`
        : l === 'fr'
          ? `Votre numéro ${m[1]} a été appelé. Veuillez avancer. Allez au guichet : ${m[2]}`
          : `Your number ${m[1]} has been called. Please proceed. Counter: ${m[2]}`,
  },
  {
    // realtime missed turn (status route — no agency name, no trailing period).
    // [^.]+ keeps it from swallowing the " at <agency>." variant, which the
    // earlier full rule (with agency) already matches first.
    re: /^You missed your turn for ticket ([^.]+)$/,
    build: (m, l) =>
      l === 'ar'
        ? `فوّتَ تذكرتك ${m[1]}.`
        : l === 'fr'
          ? `Vous avez raté votre tour pour le ticket ${m[1]}.`
          : `You missed your turn for ticket ${m[1]}.`,
  },
  {
    // Chargily confirmed — hardware (legacy FR/EN dual string)
    re: /^Paiement de (.+) confirmé pour votre commande d'équipement \((.+)\)\. \/ Your payment of (.+) for your hardware order \((.+)\) was confirmed\.$/,
    build: (m, l) => {
      if (l === 'ar') return `تمّ تأكيد دفع ${m[1]} لطلبك للتجهيزات (${m[2]}).`;
      if (l === 'fr') return `Paiement de ${m[1]} confirmé pour votre commande d'équipement (${m[2]}).`;
      return `Your payment of ${m[3]} for your hardware order (${m[4]}) was confirmed.`;
    },
  },
  {
    // Chargily confirmed — subscription (legacy FR/EN dual string)
    re: /^Paiement de (.+) confirmé \(plan (.+)\) — votre abonnement est désormais actif\. \/ Your payment of (.+) for the (.+) plan was confirmed and your subscription is now active\.$/,
    build: (m, l) => {
      if (l === 'ar') return `تمّ تأكيد دفع ${m[1]} (خطة ${m[2]}) — اشتراكك أصبح نشطاً الآن.`;
      if (l === 'fr') return `Paiement de ${m[1]} confirmé (plan ${m[2]}) — votre abonnement est désormais actif.`;
      return `Your payment of ${m[3]} for the ${m[4]} plan was confirmed and your subscription is now active.`;
    },
  },
  {
    // Chargily failed — hardware (legacy FR/EN dual string)
    re: /^Votre paiement de (.+) \(commande d'équipement\) n'a pas abouti — aucun montant n'a été débité\. \/ Your hardware payment of (.+) did not complete — no amount was charged\.$/,
    build: (m, l) => {
      if (l === 'ar') return `لم تكتمل عملية دفع ${m[1]} (طلب تجهيزات) — لم يتم خصم أي مبلغ.`;
      if (l === 'fr') return `Votre paiement de ${m[1]} (commande d'équipement) n'a pas abouti — aucun montant n'a été débité.`;
      return `Your hardware payment of ${m[2]} did not complete — no amount was charged.`;
    },
  },
  {
    // Chargily failed — subscription (legacy FR/EN dual string)
    re: /^Votre paiement de (.+) \(plan (.+)\) n'a pas abouti — aucun montant n'a été débité\. \/ Your payment of (.+) for the (.+) plan did not complete — no amount was charged\.$/,
    build: (m, l) => {
      if (l === 'ar') return `لم تكتمل عملية دفع ${m[1]} (خطة ${m[2]}) — لم يتم خصم أي مبلغ.`;
      if (l === 'fr') return `Votre paiement de ${m[1]} (plan ${m[2]}) n'a pas abouti — aucun montant n'a été débité.`;
      return `Your payment of ${m[3]} for the ${m[4]} plan did not complete — no amount was charged.`;
    },
  },
];

// ─── Public API ────────────────────────────────────────────────────────────

/**
 * Localize a notification TITLE. Order matters:
 * 1. legacy exact-match / regex dictionary (plain-English pre-0.7.04 rows —
 *    including trilingual strings that END with a legacy-shaped English
 *    segment cannot match because the anchored regexes never span pipes),
 * 2. `ar|fr|en` pipe-split (0.7.04+ rows),
 * 3. raw fallback (free text).
 */
export function localizeNotificationTitle(title: string, lang: string): string {
  if (!title) return title;
  const l = pickLang(lang);
  const exact = LEGACY_TITLES[title];
  if (exact) return l === 'ar' ? exact.ar : l === 'fr' ? exact.fr : exact.en;
  // `New {category} ticket` (TICKET_NEW admin rows)
  const catMatch = title.match(/^New (complaint|suggestion|question|note) ticket$/);
  if (catMatch) {
    const c = LEGACY_TICKET_CATEGORY[catMatch[1]];
    if (c) return l === 'ar' ? `تذكرة ${c.ar} جديدة` : l === 'fr' ? `Nouveau ticket ${c.fr}` : `New ${c.en} ticket`;
  }
  return pipeSplit(title, lang);
}

/**
 * Localize a notification BODY. Legacy regexes run FIRST (they are
 * full-string anchored, so a pipe-delimited trilingual row can never be
 * mistaken for a legacy English row), then pipe-split, then raw.
 * The legacy rules now cover all three languages — they also rescue English
 * users from legacy `French / English` dual rows and Arabic counter suffixes.
 */
export function localizeNotificationBody(message: string, lang: string): string {
  if (!message) return message;
  const l = pickLang(lang);
  for (const rule of LEGACY_BODIES) {
    const m = message.match(rule.re);
    if (m) return rule.build(m, l);
  }
  return pipeSplit(message, lang);
}

/** Generic single-text localization (no legacy handling). */
export function localizeNotificationText(text: string, lang: string): string {
  return pipeSplit(text, lang);
}
