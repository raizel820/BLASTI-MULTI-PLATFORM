/**
 * download-engine-tests.ts — functional validation of the 0.7.20 download
 * engine BEFORE wiring it into a running server. Simulates concurrent
 * download sessions against the REAL engine instance and asserts:
 *   T1  quiet mode: single session streams with ZERO pacing (full speed).
 *   T2  governed mode kicks in at steadySessions and every session gets a
 *       weighted fair share (mandatory > delta > installer ordering).
 *   T3  a session joining mid-transfer throttles incumbents within one chunk.
 *   T4  session leaves → survivors return to full speed immediately.
 *   T5  overload: beyond maxSessions/Streams admission refuses with 429 hint.
 *   T6  janitor: dead streams are reaped, counters never leak.
 *   T7  snapshot/metrics shape (what /download-metrics returns).
 * Run: bun scripts/download-engine-tests.ts
 */

import { downloadEngine, downloadClientKey } from '../apps/api/src/lib/download-engine'

const engine = downloadEngine()
engine.cfg.steadySessions = 3
engine.cfg.forcedGovern = false
engine.cfg.totalMbps = 120 // 15 MB/s
engine.cfg.floorMbps = 1.5
engine.cfg.capMbps = 0

let pass = 0
let fail = 0
function check(name: string, ok: boolean, extra = '') {
  if (ok) { pass += 1; console.log(`  PASS  ${name}${extra ? ` — ${extra}` : ''}`) }
  else { fail += 1; console.error(`  FAIL  ${name}${extra ? ` — ${extra}` : ''}`) }
}

async function pump(admission: { pacing?: (bytes: number) => Promise<number> }, bytes: number, chunks = 8): Promise<number> {
  const t0 = Date.now()
  for (let i = 0; i < chunks; i++) {
    await admission.pacing?.(Math.ceil(bytes / chunks))
  }
  return Date.now() - t0
}

async function main() {
  console.log('== T1: quiet mode — zero pacing ==')
  const a = engine.admit({ kind: 'installer', platform: 'windows', mandatory: false, totalBytes: 155 * 1024 * 1024 }, '203.0.113.10', 'sess-a')
  check('admitted', a.admitted === true)
  check('quiet mode active', engine.mode() === 'quiet', engine.mode())
  const quietMs = await pump(a, 8 * 1024 * 1024)
  check('single session unpaced (<80ms for 8MB/8chunks)', quietMs < 80, `${quietMs}ms`)

  console.log('== T2: governed mode — weighted fair shares ==')
  const b = engine.admit({ kind: 'installer', platform: 'linux', mandatory: false, totalBytes: 0 }, '198.51.100.7', 'sess-b')
  const c = engine.admit({ kind: 'delta', platform: 'android', mandatory: false, totalBytes: 0 }, '192.0.2.9', 'sess-c')
  const d = engine.admit({ kind: 'installer', platform: 'windows', mandatory: true, totalBytes: 0 }, '203.0.113.99', 'sess-d')
  check('mode flipped to governed', engine.mode() === 'governed', engine.mode())
  const mb = 1024 * 1024
  const [msA, msB, msC, msD] = await Promise.all([pump(a, 4 * mb), pump(b, 4 * mb), pump(c, 4 * mb), pump(d, 4 * mb)])
  // weights: a=1.0, b=1.0, c=1.5(delta), d=2.0(mandatory) — budget 15MB/s →
  // shares ≈ 3.57 / 3.57 / 5.36 / 7.14 MB/s → 4MB ≈ 1120 / 1120 / 746 / 560 ms
  check('delta session faster than plain installer', msC < msB, `delta ${msC}ms < installer ${msB}ms`)
  check('mandatory session fastest', msD < msC && msD < msA, `mandatory ${msD}ms`)
  const ratioAB = Math.abs(msA - msB) / Math.max(msA, msB)
  check('equal-weight sessions share equally (±20%)', ratioAB < 0.2, `${msA}ms vs ${msB}ms`)

  console.log('== T3: share re-evaluated live (join mid-transfer) ==')
  // keep a,b,c,d active; e joins → every existing share must shrink on the
  // NEXT chunk (rateBps drop visible on the session objects)
  const e = engine.admit({ kind: 'installer', platform: 'windows', mandatory: false, totalBytes: 0 }, '203.0.113.77', 'sess-e')
  const before = engine.snapshot().active.sessions
  await pump(e, 1 * mb, 1)
  check('5 sessions registered', before === 5, String(before))
  const sessA = engine.snapshot().sessions.find((s) => s.sessionId === 'sess-a')
  check('incumbent rate reflects new share', (sessA?.rateMbps ?? 99) < 4.2, `rate ${sessA?.rateMbps}MB/s`)

  console.log('== T4: leaving sessions release the pipe instantly ==')
  engine.endStream(e.sessionKey, e.streamId)
  engine.endStream(d.sessionKey, d.streamId)
  engine.endStream(c.sessionKey, c.streamId)
  engine.endStream(b.sessionKey, b.streamId)
  check('mode back to quiet the instant sessions end', engine.mode() === 'quiet', engine.mode())
  const quiet2 = await pump(a, 4 * mb)
  check('survivor unpaced again (<40ms for 4MB/8chunks)', quiet2 < 40, `${quiet2}ms`)
  engine.endStream(a.sessionKey, a.streamId) // clean the T1 stream before T5 counts parts

  console.log('== T5: parallel Range parts = ONE session (client header) ==')
  const p1 = engine.admit({ kind: 'installer', platform: 'windows', mandatory: false, totalBytes: 0 }, '203.0.113.10', 'sess-a')
  const p2 = engine.admit({ kind: 'installer', platform: 'windows', mandatory: false, totalBytes: 0 }, '203.0.113.10', 'sess-a')
  const p3 = engine.admit({ kind: 'installer', platform: 'windows', mandatory: false, totalBytes: 0 }, '203.0.113.10', 'sess-a')
  const snap3 = engine.snapshot().sessions.find((s) => s.sessionId === 'sess-a')
  check('3 parts merged into 1 session', snap3?.streams === 3, String(snap3?.streams))
  engine.endStream(p1.sessionKey, p1.streamId)
  engine.endStream(p2.sessionKey, p2.streamId)
  engine.endStream(p3.sessionKey, p3.streamId)

  console.log('== T6: overload guard ==')
  engine.cfg.maxSessions = 2
  const f = engine.admit({ kind: 'installer', platform: 'windows', mandatory: false, totalBytes: 0 }, '10.0.0.1', 'sess-f')
  const g = engine.admit({ kind: 'installer', platform: 'windows', mandatory: false, totalBytes: 0 }, '10.0.0.2', 'sess-g')
  const h = engine.admit({ kind: 'installer', platform: 'windows', mandatory: false, totalBytes: 0 }, '10.0.0.3', 'sess-h')
  check('3rd distinct session refused', h.admitted === false && h.engine === 'busy', String(h.admitted))
  check('refusal carries retry hint', (h.retryAfter ?? 0) > 0, String(h.retryAfter))
  engine.endStream(f.sessionKey, f.streamId)
  engine.endStream(g.sessionKey, g.streamId)
  engine.endStream(a.sessionKey, a.streamId)
  engine.cfg.maxSessions = 128

  console.log('== T7: janitor reaps dead streams ==')
  const dead = engine.admit({ kind: 'installer', platform: 'windows', mandatory: false, totalBytes: 0 }, '10.0.0.42', 'sess-dead')
  // simulate a stream that died without endStream(): stale lastByteAt
  const s = engine.sessions.get(dead.sessionKey)
  if (s) for (const st of s.streams.values()) st.lastByteAt = Date.now() - 120_000
  // force-reap (janitor runs every 15s; call the same logic directly)
  ;(engine as unknown as { reap: () => void }).reap()
  check('dead session reaped', !engine.sessions.has(dead.sessionKey))

  console.log('== T8: snapshot shape (what /download-metrics serves) ==')
  const snap = engine.snapshot()
  check('snapshot has config/active/hourly', !!snap.config && !!snap.active && Array.isArray(snap.hourlyMB))
  check('client key from headers', downloadClientKey(new Headers({ 'x-forwarded-for': '1.2.3.4, 10.0.0.1' })) === '1.2.3.4')
  check('client key fallback', downloadClientKey(new Headers()) === 'unknown')

  console.log(`\nRESULT: ${pass} passed, ${fail} failed`)
  process.exit(fail === 0 ? 0 : 1)
}

main().catch((err) => { console.error(err); process.exit(1) })
