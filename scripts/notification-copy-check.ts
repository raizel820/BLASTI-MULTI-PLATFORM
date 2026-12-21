/**
 * 0.7.14 verification — localize every legacy (pre-trilingual) notification
 * row shape against the added dictionary entries. Run: bun run scripts/notification-copy-check.ts
 */
import {
  localizeNotificationTitle,
  localizeNotificationBody,
} from '../apps/web/src/lib/notification-copy.ts'

const cases: Array<{ title: string; body: string; en?: string }> = [
  // 1. QUEUE_JOINED (old hardcoded English rows)
  { title: 'Reservation Confirmed', body: 'Your ticket A-12 for وكالة الجزيرة - تجديد الوثائق. Estimated wait: 25 minutes.' },
  { title: 'Reservation Confirmed', body: 'Your ticket A-12 for وكالة الجزيرة - تجديد الوثائق (2026-12-25). Estimated wait: 25 minutes.' },
  // 2. RECLAIM_SUCCESS
  { title: 'Position Reclaimed', body: 'Your ticket B-03 at وكالة الأمانة has been reclaimed. You have been placed back in the queue.' },
  { title: 'Position Reclaimed', body: 'Your ticket B-03 at وكالة الأمانة has been reclaimed. You are now being served. Please proceed to the counter.' },
  // 3. QUEUE_POSTPONED
  { title: 'Turn Postponed', body: 'Your reservation has been postponed by 2 position(s). New queue number: C-45' },
  // 4. SMS manual approve / reject
  { title: 'SMS Credits Approved', body: 'Your purchase of 50 SMS credits has been approved and added to your account.' },
  { title: 'SMS Purchase Rejected', body: 'Your purchase of 100 SMS credits was not approved. Please contact support.' },
  // 5. STATUS_UPDATED / Queue Updated
  { title: 'Queue Updated', body: 'Your reservation #12 at وكالة الأمانة has been updated.' },
  // realtime shapes (legacy payloads)
  { title: '', body: 'Your reservation #12 at وكالة الأمانة has been completed.' },
  { title: '', body: 'Your reservation #12 at وكالة الأمانة was marked as no-show.' },
  { title: '', body: 'Your reservation #12 has been updated.' },
  { title: '', body: 'You missed your turn for ticket D-77' },
  { title: '', body: 'You missed your turn for ticket D-77 at وكالة الأمانة.' },
  // 6. queue-called with legacy Arabic counter suffix
  { title: 'Queue Called', body: 'Your number E-9 has been called. Please proceed. اذهب إلى الشباك: شباك 2' },
  // 7. Chargily FR/EN dual strings
  { title: 'Paiement confirmé — Payment confirmed', body: 'Paiement de 1500 DA confirmé (plan Monthly) — votre abonnement est désormais actif. / Your payment of 1500 DA for the Monthly plan was confirmed and your subscription is now active.' },
  { title: 'Paiement échoué — Payment failed', body: "Votre paiement de 1500 DA (commande d'équipement) n'a pas abouti — aucun montant n'a été débité. / Your hardware payment of 1500 DA did not complete — no amount was charged." },
  // 8. trilingual rows still pipe-split correctly (regression guard)
  { title: 'دورك الآن!|C’est votre tour !|Your Turn!', body: 'توجّه إلى وكالة - خدمة. تذكرتك: A1|votre ticket|your ticket' },
];

let fail = 0;
for (const c of cases) {
  const arT = localizeNotificationTitle(c.title, 'ar');
  const arB = localizeNotificationBody(c.body, 'ar');
  const frB = localizeNotificationBody(c.body, 'fr');
  const enB = localizeNotificationBody(c.body, 'en');
  const arOk = /[؀-ۿ]/.test(arB) || c.body.length === arB.length; // arabic produced, or passthrough intentional
  const arChanged = arB !== c.body;
  if (!arChanged) {
    fail++;
    console.log(`FAIL  title="${c.title}"\n      body was NOT arabized: "${c.body}"`);
  } else {
    console.log(`OK    [ar] ${arT || ''} :: ${arB}\n      [fr] ${frB}`);
  }
}
console.log(fail === 0 ? '\nALL LEGACY SHAPES LOCALIZED ✔' : `\n${fail} FAILURES ✘`);
process.exit(fail === 0 ? 0 : 1);
