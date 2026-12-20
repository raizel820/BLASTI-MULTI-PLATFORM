/**
 * ETA audit probe — verify suspected issues in @blasti/eta-core with real runs.
 * 1. m_slot double-application in assembleEngine ladder (warm tiers)
 * 2. slot stats never decay (multiplier stale vs EWMA)
 * 3. conditional remaining compares raw elapsed vs de-seasonalized buffer
 */
import {
  assembleEngine, recordObservation, slotKeyFor, slotMultiplier,
  cleanSamples, conditionalRemainingMinutes, estimateMinutes,
  EMPTY_DURATION_STATS, mulberry32,
} from '../packages/eta-core/src/index.ts'

const out = (label, v) => console.log(label.padEnd(58), JSON.stringify(v))

// ── 1. Slot multiplier double-application ──────────────────────────────────
// Build a service with 40 samples all in the SAME slot (afternoon) with mean
// 10 min, then predict at an "afternoon" instant where m_slot > 1.
// Make slot stats clearly non-uniform: afternoon durations 15 min, morning 10.
let stats = EMPTY_DURATION_STATS
// 24 afternoon samples at 15 min (2025-01-06 = Monday afternoon)
for (let i = 0; i < 24; i++) {
  stats = recordObservation(stats, 15, new Date(2025, 0, 6, 15, 30), {})
}
// 24 morning samples at 9 min (Monday morning) — makes overallMean < afternoon mean
for (let i = 0; i < 24; i++) {
  stats = recordObservation(stats, 9, new Date(2025, 0, 6, 8, 30), {})
}
const atAfternoon = new Date(2025, 0, 6, 15, 30) // Monday 15:30
const m = slotMultiplier(stats, atAfternoon)
out('1a. m_slot(afternoon) learned', +m.toFixed(3))
out('1b. estimateMinutes (baseline × m_slot)', +estimateMinutes(stats, atAfternoon).toFixed(2))

// Now assemble the engine with ONLY this service tier warm (no staff/owner/agency).
const counters = [{ id: 'c1', serviceIds: ['s1'], status: 'AVAILABLE', speedFactor: 1 }]
const engine = assembleEngine(
  [{ id: 's1' }], counters,
  { serviceStats: { s1: stats }, businessDefaultMinutes: 10 },
  atAfternoon, {},
)
out('1c. estimateByService.s1 (expected ~ 10×m, got)', engine.estimateByService.s1)
out('1d. EXPECTED if single-applied: ewma×m', +(stats.ewmaMeanMinutes * m).toFixed(2))
out('1e. ACTUAL scaling vs slot-free baseline (×m² ?)', +(engine.estimateByService.s1 / stats.ewmaMeanMinutes).toFixed(3))

// Same probe with owner default (10 min) present — heavier parent pull
const engine2 = assembleEngine(
  [{ id: 's1' }], counters,
  { serviceStats: { s1: stats }, businessDefaultMinutes: 10, serviceDefaultMinutes: { s1: 10 } },
  atAfternoon, {},
)
out('1f. with owner-default tier, estimateByService.s1', engine2.estimateByService.s1)

// ── 2. Slot stats never decay ──────────────────────────────────────────────
// A service that historically took 5 min in morning slots, recently slowed to
// 20 min. EWMA baseline adapts; slot multiplier keeps the ancient 5-min mean.
let s2 = EMPTY_DURATION_STATS
for (let i = 0; i < 60; i++) s2 = recordObservation(s2, 5, new Date(2025, 5, 2, 8, 30), {})  // June mornings
for (let i = 0; i < 10; i++) s2 = recordObservation(s2, 20, new Date(2025, 11, 1, 8, 30), {}) // Dec mornings
out('2a. EWMA baseline (adapted toward 20)', +s2.ewmaMeanMinutes.toFixed(2))
out('2b. slot multiplier in Dec morning (1 = neutral ideal)', +slotMultiplier(s2, new Date(2025, 11, 1, 8, 30)).toFixed(3))
out('2c. estimateMinutes → (double-hit if m < 1)', +estimateMinutes(s2, new Date(2025, 11, 1, 8, 30)).toFixed(2))

// ── 3. Conditional remaining: raw elapsed vs de-seasonalized buffer ────────
// Ring stores dNorm = duration / m_slot(at observation). Simulate samples of
// real 20 min recorded in a fast slot (m_slot = 0.5, e.g. quiet morning):
let s3 = EMPTY_DURATION_STATS
for (let i = 0; i < 20; i++) s3 = recordObservation(s3, 20, new Date(2025, 0, 6, 8, 30), {})
const buf = cleanSamples(s3)
out('3a. ring values (20 real min in m_slot<1 slot → deflated)', buf.slice(0, 3).map(v => +v.toFixed(2)))
// Now an active service has really elapsed 15 real minutes. Survivors need
// d_norm > 15 — but the true durations were 20 → conditional should engage.
const rem = conditionalRemainingMinutes(buf, 15, 20, {}, mulberry32(1), true)
out('3b. conditional remaining at elapsed=15 (expect ~5, got)', +rem.toFixed(2))
// If buffer had stored REAL durations, survivors = {20} → remaining 5.
const realBuf = buf.map(v => 20)
out('3c. same call with REAL durations in buffer', +conditionalRemainingMinutes(realBuf, 15, 20, {}, mulberry32(1), true).toFixed(2))

// ── 4. Ladder sanity: cold service w/ owner default + agency tier ─────────
const engine3 = assembleEngine(
  [{ id: 's2' }], counters,
  { serviceStats: {}, staffStats: { 's2:st1': { ...EMPTY_DURATION_STATS, ewmaMeanMinutes: 8, sampleCount: 3, ringBuffer: [8, 8, 8] } }, businessDefaultMinutes: 10 },
  atAfternoon, {},
)
out('4a. cold service estimate (staff 8 shrunk onto default 10)', engine3.estimateByService.s2)
