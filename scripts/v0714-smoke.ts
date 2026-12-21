/**
 * 0.7.14 smoke test — device registry model/OS flow + trilingual builders.
 * Run: bun run scripts/v0714-smoke.ts
 */
import { tri, queueJoinedCopy, reclaimSuccessCopy, queuePostponedCopy, smsPurchaseApprovedCopy, smsPurchaseRejectedCopy, queueStatusUpdatedCopy, paymentOutcomeCopy, reviewReplyCopy, queueCalledClaimCopy, missedTurnRealtimeCopy } from '../apps/api/src/lib/notification-copy.ts'

const BASE = 'http://localhost:3003'

function assert(cond: boolean, label: string) {
  console.log(`${cond ? 'OK  ' : 'FAIL'} ${label}`)
  if (!cond) process.exitCode = 1
}

// ── 1. Server-side trilingual builders produce ar|fr|en rows ──
const b1 = queueJoinedCopy('وكالة الأمانة', 'تجديد الوثائق', 'A-12', ' (2026-12-25)', 25)
assert(b1.title.split('|').length === 3, `queueJoinedCopy.title trilingual: ${b1.title}`)
assert(b1.message.includes('الانتظار المقدّر: 25 دقيقة') && b1.message.split('|').length === 3, 'queueJoinedCopy.message ar|fr|en')

const b2 = queueCalledClaimCopy('B-3', 'شباك 2')
assert(b2.message.split('|').length === 3 && b2.message.includes('اذهب إلى الشباك: شباك 2'), 'queueCalledClaimCopy with counter')

const b3 = paymentOutcomeCopy(true, false, '1500 DA', 'Monthly')
assert(b3.message.split('|').length === 3 && b3.message.includes('اشتراكك أصبح نشطاً الآن'), 'paymentOutcomeCopy subscription')

const b4 = paymentOutcomeCopy(false, true, '9000 DA', 'Hardware')
assert(b4.message.split('|').length === 3 && b4.message.includes('لم يتم خصم أي مبلغ'), 'paymentOutcomeCopy hardware failure')

const b5 = smsPurchaseApprovedCopy(50)
assert(b5.title === tri('تمّت الموافقة على رصيد SMS', 'Crédits SMS approuvés', 'SMS Credits Approved'), 'smsPurchaseApprovedCopy title')

const others = [reclaimSuccessCopy('C-1', 'وكالة', true), queuePostponedCopy(2, 'D-9'), smsPurchaseRejectedCopy(100), queueStatusUpdatedCopy('7', 'وكالة'), reviewReplyCopy(), missedTurnRealtimeCopy('E-5')]
assert(others.every(x => x.title.split('|').length === 3 && x.message.split('|').length === 3), 'remaining builders all trilingual')

// ── 2. Device register → DB → admin fetch shows model + OS, no private ID ──
const fingerprint = 'fp07014abcd1234567890ef' // >= 8 chars
const reg = await fetch(`${BASE}/api/app-installs/register`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    platform: 'android',
    fingerprint,
    deviceId: 'install-uuid-07014-test',
    version: '0.7.14',
    label: 'Poco X6 Pro',
    osName: 'Android',
    osVersion: '14',
  }),
}).then(r => r.json())
assert(reg?.success === true, `register accepted (event=${reg?.event})`)

// heartbeat refresh path (existing device, sends model/os again)
const hb = await fetch(`${BASE}/api/app-installs/heartbeat`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    platform: 'android',
    fingerprint,
    version: '0.7.14',
    label: 'Poco X6 Pro',
    osName: 'Android',
    osVersion: '14',
  }),
}).then(r => r.json())
assert(hb?.success === true, `heartbeat accepted (event=${hb?.event})`)

// admin session → devices list
const login = await fetch(`${BASE}/api/auth/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'admin', password: 'admin123' }),
})
const cookie = (login.headers.get('set-cookie') || '').split(';')[0]
assert(login.status === 200 && cookie, 'admin login session')

const list = await fetch(`${BASE}/api/app-installs/devices?platform=android&activeWithin=1`, {
  headers: { cookie },
}).then(r => r.json())
const row = (list?.devices || []).find((d: any) => d.fingerprint === fingerprint)
assert(!!row, 'device row returned for admin')
if (row) {
  assert(row.label === 'Poco X6 Pro', `model label stored: ${row.label}`)
  assert(row.osName === 'Android' && row.osVersion === '14', `OS stored: ${row.osName} ${row.osVersion}`)
}

// unseen-device heartbeat (synthetic hb- id) also carries the model now
const fp2 = 'fp07014heartbeat99aa22'
const hb2 = await fetch(`${BASE}/api/app-installs/heartbeat`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    platform: 'android',
    fingerprint: fp2,
    version: '0.7.14',
    label: 'realme 7',
    osName: 'Android',
    osVersion: '13',
  }),
}).then(r => r.json())
assert(hb2?.success === true, 'unseen-device heartbeat accepted')

const list2 = await fetch(`${BASE}/api/app-installs/devices?platform=android&activeWithin=1`, {
  headers: { cookie },
}).then(r => r.json())
const row2 = (list2?.devices || []).find((d: any) => d.fingerprint === fp2)
assert(!!row2 && row2.label === 'realme 7' && row2.osVersion === '13', `hb-created row keeps model/os: ${row2?.label} ${row2?.osName} ${row2?.osVersion}`)

console.log('SMOKE DONE')
