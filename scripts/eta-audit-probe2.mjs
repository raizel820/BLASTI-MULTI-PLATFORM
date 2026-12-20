/** Follow-up probes: ladder internals + conditional-remaining unit mismatch */
import {
  assembleEngine, recordObservation, slotMultiplier, cleanSamples,
  conditionalRemainingMinutes, estimateMinutes, estimateWithLadder,
  EMPTY_DURATION_STATS, mulberry32,
} from '../packages/eta-core/src/index.ts'

const out = (l, v) => console.log(l.padEnd(58), JSON.stringify(v))

// ── 4b. Ladder internals for the cold-service case ─────────────────────────
const at = new Date(2025, 0, 6, 15, 30)
const counters = [{ id: 'c1', serviceIds: ['s2'], status: 'AVAILABLE', speedFactor: 1 }]
const e3 = assembleEngine(
  [{ id: 's2' }], counters,
  { serviceStats: {}, staffStats: { 's2:st1': { ...EMPTY_DURATION_STATS, ewmaMeanMinutes: 8, sampleCount: 3, ringBuffer: [8, 8, 8] } }, businessDefaultMinutes: 10 },
  at, {},
)
out('4b. tierByService.s2 (name/samples/avg)', e3.tierByService.s2)
const staffTier = { avgMinutes: 8, sampleCount: 3, name: 'staff' }
const parentTier = { avgMinutes: 10, sampleCount: 0, name: 'default' }
out('4c. manual estimateWithLadder([staff8/3, default10])', estimateWithLadder([staffTier, parentTier], {}))

// ── 3b. Conditional remaining unit mismatch: record in SLOW slot (m>1) ─────
// 30 afternoon samples of 15 min + 15 morning samples of 5 min
// → afternoon m = 15 / overall(≈11.7) > 1
let s = EMPTY_DURATION_STATS
for (let i = 0; i < 30; i++) s = recordObservation(s, 15, new Date(2025, 0, 6, 15, 0), {})
for (let i = 0; i < 15; i++) s = recordObservation(s, 5, new Date(2025, 0, 6, 8, 0), {})
const mAfternoon = slotMultiplier(s, new Date(2025, 0, 6, 15, 0))
const buf = cleanSamples(s)
const afternoonBuf = buf.filter((_, i) => i < 30) // first 30 recorded = afternoon norms
out('3b1. m_slot(afternoon)', +mAfternoon.toFixed(3))
out('3b2. afternoon ring norms (15 real min ÷ m)', afternoonBuf.slice(0, 3).map(v => +v.toFixed(2)))
// Active service real elapsed 10 min (started in afternoon). True remaining
// for a 15-min service ≈ 5 real minutes.
const remNorm = conditionalRemainingMinutes(afternoonBuf, 10, 15, {}, mulberry32(2), true)
out('3b3. conditional remaining (norm units, real should be ~5×m)', +remNorm.toFixed(2))
out('3b4. -> engine reports remaining in NORM minutes while dhat path reports SLOT-SCALED minutes')

// ── 5. predictJoiner scale test — cost of per-service full re-runs ─────────
import { runSimulation, makeDurationProvider, attachStatsToProvider } from '../packages/eta-core/src/index.ts'
const N_TICKETS = 400, N_COUNTERS = 12, N_SERVICES = 20
const services = Array.from({ length: N_SERVICES }, (_, i) => ({ id: `svc${i}` }))
const countersBig = Array.from({ length: N_COUNTERS }, (_, i) => ({
  id: `ctr${i}`, serviceIds: [services[(i * 3) % N_SERVICES].id, services[(i * 3 + 1) % N_SERVICES].id],
  status: i % 3 === 0 ? 'BUSY' : 'AVAILABLE', speedFactor: 1, busyUntilMin: i % 3 === 0 ? 600 : undefined,
}))
const statsByService = {}
const estimateByService = {}
for (const svc of services) {
  let st = EMPTY_DURATION_STATS
  for (let i = 0; i < 20; i++) st = recordObservation(st, 8 + Math.random() * 4, new Date(2025, 0, 6, 12, 0), {})
  statsByService[svc.id] = st
  estimateByService[svc.id] = 10
}
const durationOf = attachStatsToProvider(makeDurationProvider(statsByService, estimateByService, {}), statsByService, estimateByService)
const tickets = Array.from({ length: N_TICKETS }, (_, i) => ({
  id: `t${i}`, serviceId: services[i % N_SERVICES].id, queueNumber: i,
  priorityBase: 0, priorityCap: 3, agingRatePerMin: 0.01,
  waitedMinutes: (i % 30) * 2, attendanceProb: 1,
}))
const input = { nowMin: 600, tickets, counters: countersBig, closingAtMin: null, startCutoffMin: null, config: {} }
const t0 = performance.now()
runSimulation(input, durationOf)
const t1 = performance.now()
let t2 = t1
for (const svc of services.slice(0, 5)) {
  const virtual = { id: `__joiner__${svc.id}`, serviceId: svc.id, queueNumber: 999, priorityBase: 0, priorityCap: 3, agingRatePerMin: 0.01, waitedMinutes: 0, attendanceProb: 1 }
  runSimulation({ ...input, tickets: [...input.tickets, virtual] }, durationOf)
  t2 = performance.now()
}
out('5a. full sim (400 tickets, 12 counters, 80 iter) ms', +(t1 - t0).toFixed(1))
out('5b. +5 per-service joiner re-runs ms (per joiner ~)', +((t2 - t1) / 5).toFixed(1))
out('5c. projected 20-service computeAgencyEta ≈ ms', +((t1 - t0) + 20 * (t2 - t1) / 5).toFixed(0))
