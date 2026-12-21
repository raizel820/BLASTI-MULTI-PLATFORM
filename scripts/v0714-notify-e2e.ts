/**
 * 0.7.14 E2E — real QUEUE_JOINED notification through POST /api/reservations,
 * then read back via GET /api/notifications (trilingual row) + check the
 * client-side legacy localizer translates the OLD English shapes.
 * Run: bun run scripts/v0714-notify-e2e.ts
 */
import { PrismaClient } from '@blasti/db'
import { hashPassword } from '../apps/api/src/lib/password.ts'
import {
  localizeNotificationTitle,
  localizeNotificationBody,
} from '../apps/web/src/lib/notification-copy.ts'

const DATABASE_URL = 'postgresql://blasti:blasti@127.0.0.1:5432/blasti?schema=public'
const db = new PrismaClient({ datasources: { db: { url: DATABASE_URL } } })
const BASE = 'http://localhost:3003'

function assert(cond: boolean, label: string) {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}`)
  if (!cond) process.exitCode = 1
}

const stamp = Date.now().toString(36)

// ── setup: active agency + service + queue settings + customer (unique username!) ──
const owner = await db.user.findFirst({ where: { role: 'AGENCY_OWNER' } })
assert(!!owner, 'seeded owner found')

const agency = await db.agency.create({
  data: {
    name: 'وكالة اختبار الإشعارات',
    customCode: `NT${stamp.slice(-5).toUpperCase()}`,
    category: 'GENERAL',
    ownerId: owner!.id,
    isActive: true,
    queueSettings: { create: { lastIssuedNumber: 0 } },
  },
  include: { queueSettings: true },
})
const service = await db.service.create({
  data: { agencyId: agency.id, name: 'تجديد الوثائق', nameFr: 'Renouvellement', nameAr: 'تجديد الوثائق', durationMinutes: 10 } as any,
})

const customer = await db.user.create({
  data: {
    username: `nptest_${stamp}`,
    passwordHash: await hashPassword('password123'),
    role: 'CUSTOMER',
    fullName: 'عميل اختبار',
    email: `nptest_${stamp}@example.com`,
    phoneNumber: '0555' + stamp.slice(-8) + '0',
    emailVerified: true,
    phoneVerified: true,
  },
})

// ── 1. customer login + join queue (real API path → notification created) ──
const login = await fetch(`${BASE}/api/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: `nptest_${stamp}`, password: 'password123' }),
})
const loginBody = await login.json().catch(() => null)
console.log('LOGIN DEBUG: status=', login.status, 'success=', loginBody?.success, 'hasToken=', !!loginBody?.token, 'hasSetCookie=', !!login.headers.get('set-cookie'), 'keys=', loginBody ? Object.keys(loginBody).join(',') : String(loginBody).slice(0,120))
const setCookie = login.headers.get('set-cookie') || ''
const token = loginBody?.token || ''
const cookie = setCookie ? setCookie.split(';')[0] : `Bearer=${token}`
assert(login.status === 200 && !!(cookie || token), 'customer login')

const join = await fetch(`${BASE}/api/reservations`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', cookie, authorization: `Bearer ${token}` },
  body: JSON.stringify({ agencyId: agency.id, serviceId: service.id }),
})
const joinBody = await join.json().catch(() => null)
assert(join.status === 200 || join.status === 201, `queue join accepted (${join.status}) ${joinBody?.error || ''}`)

// ── 2. read the bell → QUEUE_JOINED row must be trilingual ──
const notifs = await fetch(`${BASE}/api/notifications?take=10`, { headers: { cookie, authorization: `Bearer ${token}` } }).then(r => r.json())
const joined = (notifs?.notifications || []).find((n: any) => n.type === 'QUEUE_JOINED')
assert(!!joined, 'QUEUE_JOINED notification row exists')
if (joined) {
  const segs = joined.title.split('|')
  assert(segs.length === 3, `title trilingual in DB: ${joined.title}`)
  assert(segs[0].includes('تمّ تأكيد الحجز'), `Arabic segment first: ${segs[0]}`)
  const arTitle = localizeNotificationTitle(joined.title, 'ar')
  const arBody = localizeNotificationBody(joined.message, 'ar')
  assert(arTitle === 'تمّ تأكيد الحجز', `rendered ar title: ${arTitle}`)
  assert(arBody.includes('الانتظار المقدّر'), `rendered ar body: ${arBody}`)
  const frBody = localizeNotificationBody(joined.message, 'fr')
  assert(frBody.includes('Attente estimée'), `rendered fr body: ${frBody}`)
}

// ── 3. legacy English row (as stored pre-0.7.14) renders in Arabic ──
const legacy = localizeNotificationTitle('Reservation Confirmed', 'ar')
assert(legacy === 'تمّ تأكيد الحجز', `legacy title translated: ${legacy}`)
const legacyBody = localizeNotificationBody('Your ticket A-12 for وكالة الأمانة - تجديد الوثائق. Estimated wait: 30 minutes.', 'ar')
assert(legacyBody.includes('الانتظار المقدّر: 30 دقيقة'), `legacy body translated: ${legacyBody}`)
const legacyChargily = localizeNotificationBody(
  "Votre paiement de 1500 DA (plan Monthly) n'a pas abouti — aucun montant n'a été débité. / Your payment of 1500 DA for the Monthly plan did not complete — no amount was charged.",
  'ar',
)
assert(legacyChargily.includes('لم تكتمل عملية دفع 1500 DA'), `legacy chargily translated: ${legacyChargily}`)

// ── cleanup ──
await db.notification.deleteMany({ where: { userId: customer.id } })
await db.reservation.deleteMany({ where: { agencyId: agency.id } })
await db.service.delete({ where: { id: service.id } })
await db.queueSettings.deleteMany({ where: { agencyId: agency.id } })
await db.agency.delete({ where: { id: agency.id } })
await db.user.delete({ where: { id: customer.id } })
await db.$disconnect()
console.log('E2E DONE')
