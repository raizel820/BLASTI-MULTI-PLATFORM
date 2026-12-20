/**
 * Smoke-test: desktop offline ETA engine (eta-local.js) against the rebuilt
 * eta-core bundle with an in-memory SQLite-like mock db. Verifies:
 *   1. recordLocalCompletion persists stats (the learning loop)
 *   2. computeLocalEta runs (the old `priority` select bug crashed it)
 *   3. predictions appear and sampleCount/confidence progress
 */
process.env.NODE_ENV = 'test'
const path = require('path')

const rows = new Map() // key -> snapshot row
const reservations = []
const services = []
const counters = []
let agency = null
let queueSettings = null

function makeDb() {
  const keyToId = new Map() // 'agency|service|staff' -> generated row id
  return {
    $queryRawUnsafe: async (sql, ...params) => {
      // eta-local uses `staffId IS ?` in the recorder (3 params) and a literal
      // `staffId IS NULL` in the reader (2 params) — normalize both.
      const staffId = sql.includes('IS NULL') ? null : params[2]
      if (sql.startsWith('SELECT id FROM')) {
        const key = `${params[0]}|${params[1]}|${staffId}`
        return keyToId.has(key) ? [{ id: keyToId.get(key) }] : []
      }
      if (sql.includes('FROM "ServiceDurationStats"') && sql.startsWith('SELECT')) {
        const key = `${params[0]}|${params[1]}|${staffId}`
        return rows.has(key) ? [rows.get(key)] : []
      }
      return []
    },
    $executeRawUnsafe: async (sql, ...params) => {
      if (sql.startsWith('UPDATE')) {
        const id = params[params.length - 1]
        if (![...keyToId.values()].includes(id)) throw new Error('UPDATE for unknown id ' + id)
        const key = [...keyToId.entries()].find(([, v]) => v === id)[0]
        rows.set(key, {
          ewmaMeanMinutes: params[0], logMean: params[1], logStd: params[2],
          sampleCount: params[3], excludedCount: params[4],
          ringBuffer: params[5], slotStats: params[6],
        })
      } else if (sql.startsWith('INSERT')) {
        const [id, agencyId, serviceId, staffId, ewma, logMean, logStd, sampleCount, excluded, ring, slots] = params
        const key = `${agencyId}|${serviceId}|${staffId}`
        keyToId.set(key, id)
        rows.set(key, {
          ewmaMeanMinutes: ewma, logMean, logStd, sampleCount, excludedCount: excluded,
          ringBuffer: ring, slotStats: slots,
        })
      }
      return 1
    },
    agency: { findUnique: async () => agency },
    service: { findMany: async () => services },
    counter: { findMany: async () => counters },
    counterService: { findMany: async () => [] },
    queueSettings: { findFirst: async () => queueSettings },
    reservation: {
      findMany: async (args) => {
        const status = args?.where?.status
        if (status === 'WAITING') return reservations.filter((r) => r.status === 'WAITING')
        return reservations.filter((r) => ['CALLED', 'SERVING'].includes(r.status) && r.calledAt)
      },
      // E14 — honest truncation signal.
      count: async (args) => {
        const status = args?.where?.status
        if (status === 'WAITING') return reservations.filter((r) => r.status === 'WAITING').length
        return reservations.length
      },
    },
  }
}

async function main() {
  const etaLocal = require(path.join(__dirname, '..', 'apps', 'desktop', 'local-api', 'lib', 'eta-local.js'))

  agency = { id: 'ag1', averageServiceTime: 10, workingHoursEnd: '17:00' }
  services.push(
    { id: 'svc-consult', durationMinutes: 12, priority: 0, isActive: true },
    { id: 'svc-followup', durationMinutes: 6, priority: 0, isActive: true },
  )
  counters.push({ id: 'ctr-1', isActive: true, staffId: null, occupiedAt: new Date(), controlHeartbeatAt: new Date(), currentReservationId: null, updatedAt: new Date() })

  // 1) Learn 40 completions of ~10 minutes
  const db = makeDb()
  const t0 = new Date('2026-12-15T09:00:00+01:00')
  for (let i = 0; i < 40; i++) {
    await etaLocal.recordLocalCompletion(db, {
      agencyId: 'ag1', serviceId: 'svc-consult', staffId: null,
      businessDefaultMinutes: 10,
      durationMinutes: 9 + (i % 5) * 0.5,
      completedAt: new Date(t0.getTime() + i * 3600_000),
    })
  }
  const key = 'ag1|svc-consult|null'
  const stored = rows.get(key)
  if (!stored) throw new Error('FAIL: no stats stored')
  console.log('stored sampleCount =', stored.sampleCount, 'ewma =', Number(stored.ewmaMeanMinutes).toFixed(2))
  if (Number(stored.sampleCount) !== 40) throw new Error('FAIL: sampleCount wrong')

  // 2) Queue with 3 waiting + 1 future appointment + 1 active
  const now = new Date('2026-12-15T09:30:00+01:00') // 09:30 Algiers
  reservations.push(
    { id: 'r1', status: 'WAITING', serviceId: 'svc-consult', queueNumber: 1, joinedAt: new Date(now.getTime() - 10 * 60000), reservedDate: '2026-12-15', skippedForNoShow: false, fixedTimeEnabled: false },
    { id: 'r2', status: 'WAITING', serviceId: 'svc-consult', queueNumber: 2, joinedAt: new Date(now.getTime() - 8 * 60000), reservedDate: '2026-12-15', skippedForNoShow: false, fixedTimeEnabled: false },
    { id: 'r3', status: 'WAITING', serviceId: 'svc-followup', queueNumber: 1, joinedAt: new Date(now.getTime() - 5 * 60000), reservedDate: '2026-12-15', skippedForNoShow: false, fixedTimeEnabled: false },
    { id: 'r4', status: 'WAITING', serviceId: 'svc-consult', queueNumber: 3, joinedAt: now, reservedDate: '2026-12-15', skippedForNoShow: false, fixedTimeEnabled: true, preferredTime: '15:00' },
    { id: 'r5', status: 'SERVING', serviceId: 'svc-consult', queueNumber: 0, calledAt: new Date(now.getTime() - 3 * 60000), counterId: 'ctr-1', reservedDate: '2026-12-15' },
  )

  const result = await etaLocal.computeLocalEta(makeDb(), 'ag1', {})
  if (!result.available) throw new Error('FAIL: engine unavailable (old priority-select bug path?)')
  console.log('predictionSource =', result.predictionSource, '| services =', result.services.length, '| tickets =', Object.keys(result.tickets).length)
  for (const s of result.services) console.log(`  ${s.serviceId}: p10=${s.p10} p50=${s.p50} p90=${s.p90} (${s.estimatedWaitRange.confidence}, n=${s.sampleCount})`)
  if (result.services.length !== 2) throw new Error('FAIL: expected 2 service predictions')
  const consult = result.services.find((s) => s.serviceId === 'svc-consult')
  if (!consult || consult.p50 <= 0) throw new Error('FAIL: consult prediction missing')

  // 3) Appointment booking sanity: the 15:00 fixed-time ticket must NOT
  //    inflate the 09:30 walk-in predictions (regression for the phase fix)
  const r4pred = result.tickets.r4
  const r1pred = result.tickets.r1
  console.log('r1 (walk-in now) p50 wait =', r1pred && r1pred.estimatedWaitMin.p50, '| r4 (15:00 appt) start p50 =', r4pred && r4pred.estimatedStartAtMin.p50)
  if (!r4pred || r4pred.estimatedStartAtMin.p50 < 850) throw new Error('FAIL: appointment not booked in its window')
  if (!r1pred || r1pred.estimatedWaitMin.p50 > 45) throw new Error('FAIL: walk-in wait inflated by future appointment')

  // 4) Paused queue → paused flag, no services
  queueSettings = { isPaused: true }
  const paused = await etaLocal.computeLocalEta(makeDb(), 'ag1', {})
  if (!paused.paused || paused.services.length !== 0) throw new Error('FAIL: paused handling')
  console.log('paused handling OK')

  console.log('SMOKE OK')
}

main().catch((e) => { console.error('SMOKE FAILED:', e.message); process.exit(1) })
