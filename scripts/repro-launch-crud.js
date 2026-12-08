/**
 * Repro harness: mirrors the desktop launch self-test (test-queue-crud)
 * against a standalone local API with a FRESH test DB.
 * 1. startLocalApi on a test port
 * 2. setSession (owner with agencyId) — like a synced device
 * 3. create Agency + Branch + Service rows via Prisma (like synced data)
 * 4. POST /api/reservations exactly like loading-screen.js does
 */
process.env.BLASTI_LOCAL_DB_DIR = '/tmp/blasti-repro-' + Date.now()
const path = require('path')
const http = require('http')

const entry = path.join('/home/z/my-project/apps/desktop/local-api', 'index.js')
const localApi = require(entry)

function req(method, urlPath, body, token) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null
    const r = http.request({
      hostname: '127.0.0.1', port: 3099, path: urlPath, method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
        ...(data ? { 'Content-Length': Buffer.byteLength(data) } : {}),
      },
    }, (res) => {
      let chunks = ''
      res.on('data', (c) => { chunks += c })
      res.on('end', () => resolve({ status: res.statusCode, text: chunks }))
    })
    r.on('error', reject)
    if (data) r.write(data)
    r.end()
  })
}

async function main() {
  const started = await localApi.startLocalApi(null, 3099)
  console.log('[repro] local API started on port', started.port)

  const AG = 'repro-agency-1'
  const token = 'repro-token-1'
  const user = { id: 'repro-user-1', username: 'repro', role: 'AGENCY_OWNER', agencyId: AG, email: 'repro@test.local' }
  localApi.setSession(token, user)
  console.log('[repro] session set')

  const { localDb } = require('/home/z/my-project/apps/desktop/local-api/lib/db')
  await localDb.user.create({
    data: { id: user.id, username: 'repro', fullName: 'Repro Owner', role: 'AGENCY_OWNER' },
  }).catch((e) => { console.log('[repro] user create note:', e.message.slice(0, 160)) })
  await localDb.agency.create({
    data: {
      id: AG, name: 'Repro Agency', customCode: 'REPRO1',
      subscriptionStatus: 'ACTIVE',
      isQueueOpen: true,
      maxActiveReservations: 50,
      category: 'OTHER',
      ownerId: user.id,
    },
  }).catch((e) => { console.log('[repro] agency create note:', e.message.slice(0, 160)) })
  const svc = await localDb.service.create({
    data: { id: 'repro-svc-1', name: 'خدمة اختبار next', nameAr: 'خدمة اختبار next', nameFr: 'Service test', agencyId: AG, isActive: true, prefix: 'T' },
  }).catch(async (e) => {
    console.log('[repro] service create note:', e.message.slice(0, 200))
    return localDb.service.findFirst({ where: { agencyId: AG } })
  })
  console.log('[repro] service:', svc && svc.id)

  // ── Mirror a SYNCED device (Scenario A): synced plan catalog + agency bound
  // to a plan, synced under 0.6.166 (no plan-seal row, no entitlement.json).
  // REPRO_NO_PLAN=1 skips this → Scenario B (fresh device, no catalog).
  if (!process.env.REPRO_NO_PLAN) {
  const plan = await localDb.subscriptionPlan.create({
    data: {
      id: 'repro-plan-free', name: 'FREE', displayName: 'Free', isActive: true,
      monthlyTicketsCap: 100, maxBranches: 1, maxCountersPerBranch: 1,
      maxActiveQueuesPerBranch: 2, maxActiveReservations: 30,
      walkInReservation: true, dormantOperations: true, price: 0,
    },
  }).catch((e) => { console.log('[repro] plan create note:', e.message.slice(0, 160)); return null })
  if (plan) {
    await localDb.agency.update({ where: { id: AG }, data: { subscriptionPlanId: plan.id } }).catch(() => {})
  }
  console.log('[repro] synced-plan scenario seeded (plan rows present, NO seal, NO entitlement.json)')
  } else {
    console.log('[repro] Scenario B: NO plan catalog (fresh device)')
  }

  // EXACT payload of the launch self-test, then the FULL flow:
  // create → GET list verify → POST /api/queue/cancel/:id → SQLite CANCELLED.
  const res = await req('POST', '/api/reservations?token=' + token, {
    serviceId: svc.id,
    walkInCustomerName: 'next',
    isWalkIn: true,
    customerPhone: '0000000000',
  }, token)
  console.log('[repro] 1. POST /api/reservations →', res.status)
  const j = (() => { try { return JSON.parse(res.text) } catch { return null } })()
  if (!j || !j.success || !j.data || !j.data.id) {
    console.log('[repro]    body:', res.text.slice(0, 400))
    console.log('[repro] RESULT: CREATE FAILED — launch test would FAIL')
    process.exit(1)
  }
  console.log('[repro]    created id=' + j.data.id, 'ticket=' + (j.data.displayNumber || j.data.queueNumber))

  const list = await req('GET', '/api/reservations?token=' + token, null, token)
  const lj = (() => { try { return JSON.parse(list.text) } catch { return null } })()
  const found = lj && lj.success && Array.isArray(lj.data) ? lj.data.find((r) => r.id === j.data.id) : null
  console.log('[repro] 2. GET list →', list.status, 'found:', !!found, found ? 'status=' + found.status : '')

  const cancel = await req('POST', '/api/queue/cancel/' + j.data.id, {}, token)
  console.log('[repro] 3. POST cancel →', cancel.status, cancel.text.slice(0, 200))

  const row = await localDb.reservation.findUnique({ where: { id: j.data.id } })
  console.log('[repro] 4. SQLite status:', row && row.status)
  const ok = row && row.status === 'CANCELLED'
  console.log('[repro] RESULT:', ok ? 'FULL FLOW GREEN — launch test would PASS' : 'FLOW BROKEN')
  process.exit(ok ? 0 : 1)
}

main().catch((e) => { console.error('[repro] FATAL', e); process.exit(1) })
