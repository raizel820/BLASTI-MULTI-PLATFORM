/**
 * 0.7.04 — Trilingual notification copy (single source of truth).
 *
 * WHY: every notification row the server creates used to hardcode English
 * title/message text, so the bell dropdown always showed English regardless
 * of the user's UI language (user report 0.7.04).
 *
 * HOW: template notifications are stored as pipe-delimited `ar|fr|en`
 * strings — the SAME convention the web i18n additions files use
 * (apps/web/src/i18n/*-additions.ts). The web client picks the segment
 * matching the active UI language at RENDER time (so switching language
 * re-renders old notifications too), and falls back to raw text when the
 * stored string is not a 3-segment pattern (e.g. free-text admin replies,
 * legacy rows — those are additionally translated client-side via a legacy
 * dictionary, see apps/web/src/lib/notification-copy.ts).
 *
 * The `|` character cannot appear inside a segment: dynamic free text
 * (ticket subjects, replies) is embedded as-is and a stray pipe simply
 * breaks the 3-segment pattern → client falls back to the raw string.
 * No data loss, no misparse.
 */

/** Build a pipe-delimited trilingual string: `ar|fr|en`. */
export function tri(ar: string, fr: string, en: string): string {
  return `${ar}|${fr}|${en}`
}

// ─── Queue / reservation events ─────────────────────────────────────────────

/** QUEUE_CALLED — agency called the ticket (direct route). */
export function queueCalledCopy(agencyName: string, serviceName: string, displayNumber: string, counterLabel: string | null): { title: string; message: string } {
  const counterAr = counterLabel ? ` اذهب إلى الشباك: ${counterLabel}` : ''
  const counterFr = counterLabel ? ` Allez au guichet : ${counterLabel}` : ''
  const counterEn = counterLabel ? ` Go to counter: ${counterLabel}` : ''
  return {
    title: tri('دورك الآن!', 'C\u2019est votre tour !', 'Your Turn!'),
    message: tri(
      `توجّه إلى ${agencyName} - ${serviceName}. تذكرتك: ${displayNumber}${counterAr}`,
      `Rendez-vous à ${agencyName} - ${serviceName}. Votre ticket : ${displayNumber}${counterFr}`,
      `Please proceed to ${agencyName} - ${serviceName}. Your ticket: ${displayNumber}${counterEn}`,
    ),
  }
}

/** QUEUE_CALLED — sync push parity copy (no service name available). */
export function queueCalledSyncCopy(displayNumber: string): { title: string; message: string } {
  return {
    title: tri('تمّ نداء تذكرتك', 'Votre ticket est appelé', 'Queue Called'),
    message: tri(
      `رقمك ${displayNumber} تمّ نداؤه. توجّه الآن.`,
      `Votre numéro ${displayNumber} a été appelé. Veuillez avancer.`,
      `Your number ${displayNumber} has been called. Please proceed.`,
    ),
  }
}

/** QUEUE_COMPLETED — visit finished (direct route variant). */
export function queueCompletedCopy(agencyName: string): { title: string; message: string } {
  return {
    title: tri('تمّت خدمتك', 'Service terminé', 'Service Completed'),
    message: tri(
      `تمّت زيارتك في ${agencyName}.`,
      `Votre visite à ${agencyName} est terminée.`,
      `Your visit at ${agencyName} has been completed.`,
    ),
  }
}

/** COMPLETED — agency marked the reservation complete (sync parity variant). */
export function reservationCompletedCopy(displayNumber: string, agencyName: string): { title: string; message: string } {
  return {
    title: tri('تمّت خدمتك', 'Service terminé', 'Service Completed'),
    message: tri(
      `تمّ وضع حجزك #${displayNumber} في ${agencyName} كـ"تمّ". شكراً لزيارتك!`,
      `Votre réservation n°${displayNumber} à ${agencyName} a été marquée comme terminée. Merci de votre visite !`,
      `Your reservation #${displayNumber} at ${agencyName} has been marked as completed. Thank you for your visit!`,
    ),
  }
}

/** QUEUE_CANCELLED / CANCELLED — agency cancelled (sync parity variant). */
export function reservationCancelledByAgencyCopy(displayNumber: string, agencyName: string): { title: string; message: string } {
  return {
    title: tri('ألغت الوكالة حجزك', 'Réservation annulée par l\u2019agence', 'Reservation Cancelled by Agency'),
    message: tri(
      `ألغت الوكالة حجزك #${displayNumber} في ${agencyName}.`,
      `Votre réservation n°${displayNumber} à ${agencyName} a été annulée par l\u2019agence.`,
      `Your reservation #${displayNumber} at ${agencyName} has been cancelled by the agency.`,
    ),
  }
}

/** CANCELLED — customer self-cancel. */
export function queueCancelledSelfCopy(displayNumber: string): { title: string; message: string } {
  return {
    title: tri('تمّ إلغاء الدور', 'File annulée', 'Queue Cancelled'),
    message: tri(
      `تمّ إلغاء حجزك ${displayNumber}.`,
      `Votre réservation ${displayNumber} a été annulée.`,
      `Your reservation ${displayNumber} has been cancelled.`,
    ),
  }
}

/** QUEUE_CANCELLED — agency cancelled (direct route variant). */
export function queueCancelledAgencyCopy(displayNumber: string, agencyName: string): { title: string; message: string } {
  return {
    title: tri('تمّ إلغاء الحجز', 'Réservation annulée', 'Reservation Cancelled'),
    message: tri(
      `تمّ إلغاء حجزك ${displayNumber} في ${agencyName}.`,
      `Votre réservation ${displayNumber} à ${agencyName} a été annulée.`,
      `Your reservation ${displayNumber} at ${agencyName} has been cancelled.`,
    ),
  }
}

/** QUEUE_NO_SHOW — customer missed their turn (direct route variant). */
export function queueNoShowCopy(displayNumber: string, agencyName: string): { title: string; message: string } {
  return {
    title: tri('فوّتَ دورك', 'Vous avez raté votre tour', 'Missed Your Turn'),
    message: tri(
      `فوّتَ تذكرتك ${displayNumber} في ${agencyName}.`,
      `Vous avez raté votre tour pour le ticket ${displayNumber} à ${agencyName}.`,
      `You missed your turn for ticket ${displayNumber} at ${agencyName}.`,
    ),
  }
}

/** NO_SHOW — agency marked no-show (sync parity variant). */
export function reservationNoShowCopy(displayNumber: string, agencyName: string): { title: string; message: string } {
  return {
    title: tri('تمّ وضعك كـ"لم يحضر"', 'Marqué comme absent', 'Marked as No-Show'),
    message: tri(
      `تمّ وضع حجزك #${displayNumber} في ${agencyName} كـ"لم يحضر". تواصل مع الوكالة إن كان هذا خطأً.`,
      `Votre réservation n°${displayNumber} à ${agencyName} a été marquée comme absente. Contactez l\u2019agence s\u2019il s\u2019agit d\u2019une erreur.`,
      `Your reservation #${displayNumber} at ${agencyName} has been marked as no-show. Please contact the agency if this is an error.`,
    ),
  }
}

/** QUEUE_SERVING — customer is currently being served. */
export function queueServingCopy(agencyName: string, serviceName: string): { title: string; message: string } {
  return {
    title: tri('قيد الخدمة الآن', 'En cours de service', 'Being Served'),
    message: tri(
      `جارٍ تقديم الخدمة لك الآن في ${agencyName} - ${serviceName}.`,
      `Vous êtes en cours de service à ${agencyName} - ${serviceName}.`,
      `You are now being served at ${agencyName} - ${serviceName}.`,
    ),
  }
}

/** QUEUE_TIME_TOGGLE — fixed time enabled/disabled. */
export function queueTimeToggleCopy(enabled: boolean, preferredTime?: string | null): { title: string; message: string } {
  if (enabled) {
    const t = preferredTime || ''
    return {
      title: tri('تمّ تفعيل الوقت المحدّد', 'Heure fixe activée', 'Fixed Time Enabled'),
      message: tri(
        `لن يأتي دورك قبل ${t}.`,
        `Votre tour n\u2019arrivera pas avant ${t}.`,
        `Your turn will not come before ${t}`,
      ),
    }
  }
  return {
    title: tri('تمّ تعطيل الوقت المحدّد', 'Heure fixe désactivée', 'Fixed Time Disabled'),
    message: tri(
      'سيعود حجزك إلى الترتيب الطبيعي للدور.',
      'Votre réservation suivra à nouveau l\u2019ordre normal de la file.',
      'Your reservation will follow normal queue order',
    ),
  }
}

/** NO_SHOW_WARNING — auto-skip cron. */
export function noShowWarningCopy(displayNumber: string, agencyName: string, minutes: number): { title: string; message: string } {
  return {
    title: tri('تمّ تخطّي تذكرتك', 'Votre ticket a été passé', 'You Were Skipped'),
    message: tri(
      `تمّ تخطّي تذكرتك ${displayNumber} في ${agencyName} لأنك لم تستجب خلال ${minutes} دقيقة. يمكنك استعادة موقعك إن وصلت قريباً.`,
      `Votre ticket ${displayNumber} à ${agencyName} a été passé car vous n\u2019avez pas répondu dans les ${minutes} minutes. Vous pouvez toujours reprendre votre place si vous arrivez bientôt.`,
      `Your ticket ${displayNumber} at ${agencyName} was skipped because you did not respond within ${minutes} minutes. You can still reclaim your position if you arrive soon.`,
    ),
  }
}

/** TURN_APPROACHING — reminder cron. */
export function turnApproachingCopy(displayNumber: string, agencyName: string, peopleAhead: number): { title: string; message: string } {
  const nextAr = peopleAhead === 0 ? 'أنت التالي!' : `يوجد قرابة ${peopleAhead} أمامك.`
  const nextFr = peopleAhead === 0 ? 'Vous êtes le suivant !' : `Environ ${peopleAhead} personne(s) devant vous.`
  const nextEn = peopleAhead === 0 ? 'You are next!' : `Approximately ${peopleAhead} ahead of you.`
  return {
    title: tri('دورك يقترب', 'Votre tour approche', 'Your Turn is Approaching'),
    message: tri(
      `تذكرتك ${displayNumber} في ${agencyName} تقترب. ${nextAr}`,
      `Votre ticket ${displayNumber} à ${agencyName} arrive bientôt. ${nextFr}`,
      `Your ticket ${displayNumber} at ${agencyName} is coming up soon. ${nextEn}`,
    ),
  }
}

/** RESERVATION_CANCELLED — offline reservation expired (cron). */
export function offlineReservationExpiredCopy(agencyName: string): { title: string; message: string } {
  return {
    title: tri('انتهت صلاحية الحجز دون اتصال', 'Réservation hors ligne expirée', 'Offline Reservation Expired'),
    message: tri(
      `تعذّرت مزامنة حجزك دون اتصال في ${agencyName} خلال 24 ساعة وتمّ إلغاؤه. أعد المحاولة عند توفّر الإنترنت.`,
      `Votre réservation hors ligne à ${agencyName} n\u2019a pas pu être synchronisée dans les 24 heures et a été annulée. Réessayez dès que vous avez accès à Internet.`,
      `Your offline reservation at ${agencyName} could not be synced within 24 hours and has been cancelled. Please try booking again when you have internet access.`,
    ),
  }
}

// ─── SMS credits ────────────────────────────────────────────────────────────

/** SMS_PURCHASE_PENDING — manual pack purchase awaiting approval. */
export function smsPurchasePendingCopy(quantity: number, price: number): { title: string; message: string } {
  return {
    title: tri('طلب شراء رصيد SMS قيد المراجعة', 'Achat de crédits SMS en attente', 'SMS Purchase Pending'),
    message: tri(
      `طلبك بقيمة ${quantity} رصيد SMS (${price} دج) قيد التحقق من الدفع. ستُضاف الأرصدة بعد الموافقة.`,
      `Votre achat de ${quantity} crédits SMS (${price} DA) est en attente de vérification du paiement. Les crédits seront ajoutés une fois approuvés.`,
      `Your purchase of ${quantity} SMS credits (${price} DA) is pending payment verification. Credits will be added once approved.`,
    ),
  }
}

/** SMS_PURCHASED — Chargily payment confirmed. */
export function smsPurchaseConfirmedCopy(quantity: number): { title: string; message: string } {
  return {
    title: tri('تمّت إضافة أرصدة SMS', 'Crédits SMS ajoutés', 'SMS Credits Added'),
    message: tri(
      `تمّ تأكيد شرائك لـ ${quantity} رصيد SMS عبر شارجي وإضافتها إلى حسابك.`,
      `Votre achat de ${quantity} crédits SMS a été confirmé par Chargily et ajouté à votre compte.`,
      `Your purchase of ${quantity} SMS credits was confirmed by Chargily and added to your account.`,
    ),
  }
}

/** SMS_PURCHASE_FAILED — Chargily payment failed. */
export function smsPurchaseFailedCopy(price: number, quantity: number): { title: string; message: string } {
  return {
    title: tri('فشل شراء رصيد SMS', 'Échec de l\u2019achat de crédits SMS', 'SMS Purchase Failed'),
    message: tri(
      `لم تكتمل عملية دفع ${price} دج مقابل ${quantity} رصيد SMS. لم يتم خصم أي مبلغ.`,
      `Votre paiement de ${price} DA pour ${quantity} crédits SMS n\u2019a pas été finalisé. Aucun montant n\u2019a été débité.`,
      `Your payment of ${price} DA for ${quantity} SMS credits was not completed. No charges were made.`,
    ),
  }
}

// ─── Support tickets ────────────────────────────────────────────────────────

/** TICKET_NEW — notify every super admin (subject/name are free text).
 *  category is the uppercase enum (COMPLAINT | SUGGESTION | QUESTION | NOTE). */
const TICKET_CATEGORY_LABEL: Record<string, { ar: string; fr: string; en: string }> = {
  COMPLAINT: { ar: 'شكوى', fr: 'réclamation', en: 'complaint' },
  SUGGESTION: { ar: 'اقتراح', fr: 'suggestion', en: 'suggestion' },
  QUESTION: { ar: 'سؤال', fr: 'question', en: 'question' },
  NOTE: { ar: 'ملاحظة', fr: 'note', en: 'note' },
}
export function ticketNewCopy(category: string, requesterName: string, subject: string): { title: string; message: string } {
  const label = TICKET_CATEGORY_LABEL[(category || '').toUpperCase()] || { ar: category, fr: category, en: category }
  return {
    title: tri(
      `تذكرة ${label.ar} جديدة`,
      `Nouveau ticket ${label.fr}`,
      `New ${label.en} ticket`,
    ),
    message: `${requesterName}: ${subject}`,
  }
}

/** TICKET_REPLY — support answered (reply text is free text). */
export function ticketRepliedCopy(replyPreview: string): { title: string; message: string } {
  return {
    title: tri('ردّ الدعم على تذكرتك', 'Le support a répondu à votre ticket', 'Support replied to your ticket'),
    message: replyPreview,
  }
}

/** TICKET_STATUS — status changed. */
export function ticketStatusCopy(subject: string, status: string): { title: string; message: string } {
  const statusLabel: Record<string, { ar: string; fr: string; en: string }> = {
    OPEN: { ar: 'مفتوحة', fr: 'ouverte', en: 'OPEN' },
    IN_PROGRESS: { ar: 'قيد المعالجة', fr: 'en cours', en: 'IN_PROGRESS' },
    RESOLVED: { ar: 'تمّ حلّها', fr: 'résolue', en: 'RESOLVED' },
    CLOSED: { ar: 'مغلقة', fr: 'fermée', en: 'CLOSED' },
  }
  const s = statusLabel[status] || { ar: status, fr: status, en: status }
  return {
    title: tri('تمّ تحديث حالة تذكرتك', 'Statut du ticket mis à jour', 'Ticket status updated'),
    message: tri(
      `تذكرتك "${subject}" أصبحت الآن ${s.ar}`,
      `Votre ticket « ${subject} » est maintenant ${s.fr}`,
      `Your ticket "${subject}" is now ${s.en}`,
    ),
  }
}
