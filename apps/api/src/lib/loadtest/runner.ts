// ─── loadtest/runner — k6-driven STRESS/LOAD/SPIKE/SOAK with auto-cleanup ────
//
// One active run at a time. Flow of startLoadTest():
//   1. Guard: no RUNNING run, sane config caps (duration ≤ 60 min, VUs ≤ 500)
//   2. LoadTestRun row (status RUNNING) + a per-run bypass token — requests
//      carrying x-blasti-loadtest: <token> skip the global rate limiter for
//      the duration of the run (a load test against a 300 req/min/IP limiter
//      would measure the limiter, not the server).
//   3. Fixture island ensured ([LOADTEST] agency/users/services — see
//      fixtures.ts; every byte of run data lives there).
//   4. Engine: the k6 binary is preferred (bundled apps/api/bin/k6 or $PATH);
//      when it cannot run, the builtin generator produces the same scenario
//      shapes and summary structure. Scenario stages:
//        LOAD   — ramp to target load, hold, ramp down
//        STRESS — escalating steps until beyond target (find the breaking point)
//        SPIKE  — short baseline, sudden spike, back to baseline
//        SOAK   — sustained moderate load for the whole window
//   5. Parse the end-of-test summary → LoadTestRun.summary
//   6. AUTOMATIC CLEANUP: cleanupRunData() deletes every reservation /
//      notification / sync-change / data-usage row the run created and
//      VERIFIES the tables are clean → cleanupStatus DONE (or FAILED with
//      details). The verification rides the same row the console renders.
//
// Everything runs detached from the HTTP request (the POST returns the run
// id immediately); progress is the LoadTestRun row + /runs/:id polling.

import { spawn } from 'child_process'
import { existsSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import path from 'path'
import { randomBytes } from 'crypto'
import { db, Prisma } from '@blasti/db'
import { ensureFixtures, cleanupRunData, FIXTURE_CUST, FIXTURE_CUST_PASS } from './fixtures'
import { setLoadTestBypassToken, isLoadTestBypassToken } from './bypass'
// 0.7.25 — run lifecycle is audited into the Logs Manager “Monitoring”
// stream (started → finished → cleanup verdict) so the automatic residue
// removal is provable, not just reported in the console.
import { appendMonitoringEvent } from '../monitoring-event-log'

export type LoadTestType = 'STRESS' | 'LOAD' | 'SPIKE' | 'SOAK'

export interface LoadTestConfig {
  vus: number // max virtual users (builtin engine concurrency)
  durationSec: number // total test duration
  rpsTarget: number // target requests/second at peak
}

// ─── Active-run state ────────────────────────────────────────────────────────

interface ActiveRun {
  runId: string
  token: string
  startedAt: Date
  abort: () => void
}

let active: ActiveRun | null = null

export function getActiveRunId(): string | null {
  return active?.runId ?? null
}

/** True when the request carries the active run's bypass token. */
export function isLoadTestRequest(headerValue: string | undefined): boolean {
  return isLoadTestBypassToken(headerValue)
}

// ─── k6 discovery ────────────────────────────────────────────────────────────

function findK6Binary(): string | null {
  const bundled = path.join(process.cwd(), 'bin', 'k6')
  if (existsSync(bundled)) return bundled
  return null // PATH lookup happens inside spawn('k6') attempt
}

// ─── Scenario stage builder (shared by both engines) ─────────────────────────

export interface Stage { duration: string; target: number } // k6 ramping-vus stage

export function buildStages(type: LoadTestType, cfg: LoadTestConfig): Stage[] {
  const vus = Math.max(1, Math.min(500, Math.round(cfg.vus)))
  const d = Math.max(20, Math.min(3600, Math.round(cfg.durationSec)))
  const rps = Math.max(1, Math.round(cfg.rpsTarget))
  switch (type) {
    case 'LOAD':
      // ramp up 20% → hold 60% → ramp down 20%
      return [
        { duration: `${Math.round(d * 0.2)}s`, target: vus },
        { duration: `${Math.round(d * 0.6)}s`, target: vus },
        { duration: `${Math.round(d * 0.2)}s`, target: 0 },
      ]
    case 'STRESS': {
      // 4 escalating steps (50% → 100% → 200% → 300% of the requested load)
      // then a recovery step. Stage durations shrink to fit the window.
      const step = Math.max(5, Math.round(d / 5))
      return [
        { duration: `${step}s`, target: Math.max(1, Math.round(vus * 0.5)) },
        { duration: `${step}s`, target: vus },
        { duration: `${step}s`, target: Math.min(500, vus * 2) },
        { duration: `${step}s`, target: Math.min(500, vus * 3) },
        { duration: `${step}s`, target: 0 },
      ]
    }
    case 'SPIKE':
      // baseline (rps/5) → sudden spike (3×) → back to baseline → cool down
      return [
        { duration: `${Math.max(5, Math.round(d * 0.3))}s`, target: Math.max(1, Math.round(vus / 5)) },
        { duration: `${Math.max(3, Math.round(d * 0.2))}s`, target: Math.min(500, vus * 3) },
        { duration: `${Math.max(5, Math.round(d * 0.3))}s`, target: Math.max(1, Math.round(vus / 5)) },
        { duration: `${Math.max(3, Math.round(d * 0.2))}s`, target: 0 },
      ]
    case 'SOAK':
      // sustained moderate load the whole window
      return [
        { duration: `${Math.round(d * 0.1)}s`, target: Math.max(1, Math.round(vus / 2)) },
        { duration: `${Math.round(d * 0.85)}s`, target: Math.max(1, Math.round(vus / 2)) },
        { duration: `${Math.round(d * 0.05)}s`, target: 0 },
      ]
  }
}

// ─── Summary shape (both engines produce this) ───────────────────────────────

export interface LoadTestSummary {
  engine: 'k6' | 'builtin'
  requests: number
  failures: number
  failureRatePct: number
  avgMs: number
  p50Ms: number
  p95Ms: number
  p99Ms: number
  maxMs: number
  rpsAvg: number
  durationSec: number
  stages: Stage[]
  statusBreakdown: Record<string, number>
  checksPassed: number
  checksFailed: number
}

function emptySummary(engine: 'k6' | 'builtin', stages: Stage[], durationSec: number): LoadTestSummary {
  return {
    engine, requests: 0, failures: 0, failureRatePct: 0, avgMs: 0, p50Ms: 0,
    p95Ms: 0, p99Ms: 0, maxMs: 0, rpsAvg: 0, durationSec,
    stages, statusBreakdown: {}, checksPassed: 0, checksFailed: 0,
  }
}

// ─── k6 script ───────────────────────────────────────────────────────────────

function buildK6Script(): string {
  // The script is engine-agnostic: env vars carry the scenario + fixtures.
  // Every iteration mixes ~70% read traffic (public directory/profile/queue
  // status — the real production hot paths) with ~30% write traffic (kiosk
  // walk-in join, the heaviest write path: plan checks + ETA + transaction +
  // sync-change + emit). Authenticated customer requests exercise the JWT
  // path (notifications poll). The run id tags the traffic.
  return `
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Counter } from 'k6/metrics';

const BASE = __ENV.TARGET_URL;
const RUN_ID = __ENV.RUN_ID || 'run';
const AGENCY_ID = __ENV.AGENCY_ID;
const SERVICE_IDS = (__ENV.SERVICE_IDS || '').split(',').filter(Boolean);
const CUST_USER = __ENV.CUST_USER;
const CUST_PASS = __ENV.CUST_PASS;
// The bypass token (NOT the run id) — both limiter layers match this value
// against the active run's token (lib/loadtest/bypass.ts).
const LT_TOKEN = __ENV.LT_TOKEN;

// Per-class response counters — they land in data.metrics so the runner can
// report a status breakdown instead of an opaque failure rate.
const c2xx = new Counter('lt_2xx');
const c4xx = new Counter('lt_4xx');
const c5xx = new Counter('lt_5xx');
const cerr = new Counter('lt_error');
function classify(res) {
  if (!res || res.status === 0) { cerr.add(1); return; }
  if (res.status >= 500) c5xx.add(1);
  else if (res.status >= 400) c4xx.add(1);
  else c2xx.add(1);
}

export const options = {
  scenarios: {
    traffic: { executor: 'ramping-vus', stages: JSON.parse(__ENV.STAGES), gracefulRampDown: '10s' },
  },
  thresholds: { http_req_failed: [{ threshold: 'rate<0.99', abortOnFail: false }] },
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(50)', 'p(95)', 'p(99)'],
};

let custToken = null;
// ONE login per RUN (k6 setup() runs once before any VU starts) — BLASTI
// enforces single-device sessions (0.6.145): a login-per-VU minted N session
// ids on one account and every login but the last was invalidated server-side
// → 401s for the whole run. One shared token keeps the run honest.
export function setup() {
  const res = http.post(BASE + '/api/auth/login',
    JSON.stringify({ username: CUST_USER, password: CUST_PASS }),
    { headers: { 'Content-Type': 'application/json', 'x-blasti-loadtest': LT_TOKEN }, timeout: '10s' });
  let token = null;
  try {
    const body = res.json();
    if (body && body.token) { token = body.token; }
  } catch (e) { /* notifications branch degrades to 401s — visible in breakdown */ }
  return { token: token };
}

function pick(arr, fallback) {
  if (!arr || arr.length === 0) return fallback;
  return arr[Math.floor(Math.random() * arr.length)];
}

export default function (data) {
  const h = { 'x-blasti-loadtest': LT_TOKEN };
  const roll = Math.random();
  if (roll < 0.25) {
    // public directory (hot path)
    const r = http.get(BASE + '/api/agencies?page=1&limit=20', { headers: h });
    classify(r);
    check(r, { 'agencies ok': (res) => res.status === 200 });
    sleep(0.2);
  } else if (roll < 0.45 && AGENCY_ID) {
    // agency profile + services (public directory detail)
    const r = http.get(BASE + '/api/agencies/' + AGENCY_ID, { headers: h });
    classify(r);
    check(r, { 'profile ok': (res) => res.status === 200 || res.status === 404 });
    sleep(0.2);
  } else if (roll < 0.6) {
    // public queue-status board path
    const q = AGENCY_ID ? ('?agencyId=' + AGENCY_ID) : '';
    const r = http.get(BASE + '/api/agency-devices/public/queue-status' + q, { headers: h });
    classify(r);
    check(r, { 'queue-status ok': (res) => res.status === 200 || res.status === 404 });
    sleep(0.2);
  } else if (roll < 0.85 && AGENCY_ID && SERVICE_IDS.length > 0) {
    // WRITE path — kiosk walk-in join (heaviest production write flow)
    const sid = pick(SERVICE_IDS, null);
    const r = http.post(BASE + '/api/kiosk/join',
      JSON.stringify({ agencyId: AGENCY_ID, serviceId: sid, customerName: 'LT ' + RUN_ID }),
      { headers: Object.assign({ 'Content-Type': 'application/json' }, h), timeout: '15s' });
    classify(r);
    check(r, { 'join 2xx/queue-full': (res) => res.status === 201 || res.status === 200 || res.status === 400 || res.status === 429 });
    sleep(0.3);
  } else {
    // authenticated customer — notifications poll (token minted ONCE in setup)
    const token = data && data.token ? data.token : null;
    if (token) {
      const r = http.get(BASE + '/api/notifications?page=1&limit=10',
        { headers: Object.assign({ Authorization: 'Bearer ' + token }, h) });
      classify(r);
      check(r, { 'notif ok': (res) => res.status === 200 });
    } else {
      c4xx.add(1);
    }
    sleep(0.3);
  }
}

// Write the end-of-test data object ourselves — the --summary-export flag
// lacks p(50)/p(99) trend stats, while handleSummary's data carries the full
// percentile set. The runner passes the target path via SUMMARY_EXPORT.
export function handleSummary(data) {
  return { [__ENV.SUMMARY_EXPORT]: JSON.stringify(data) };
}
`
}

// ─── Builtin fallback engine ─────────────────────────────────────────────────

async function runBuiltin(runId: string, baseUrl: string, fixtures: { agencyId: string; services: Array<{ id: string }> }, stages: Stage[], summary: LoadTestSummary, shouldAbort: () => boolean, ltToken: string): Promise<void> {
  // Parse ramping-vus stages into a per-second target curve.
  const curve: number[] = []
  for (const st of stages) {
    const sec = parseInt(st.duration, 10) || 5
    const from = curve.length === 0 ? 0 : curve[curve.length - 1]
    for (let i = 1; i <= sec; i++) {
      curve.push(Math.max(0, Math.round(from + ((st.target - from) * i) / sec)))
    }
  }

  let custToken: string | null = null
  async function loginCustomer(): Promise<string | null> {
    if (custToken) return custToken
    try {
      const res = await fetch(`${baseUrl}/api/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-blasti-loadtest': ltToken },
        body: JSON.stringify({ username: FIXTURE_CUST, password: FIXTURE_CUST_PASS }),
        signal: AbortSignal.timeout(10_000),
      })
      const body = (await res.json()) as { token?: string }
      if (body?.token) custToken = body.token
    } catch { /* retry later */ }
    return custToken
  }

  const oneIteration = async (): Promise<void> => {
    const h: Record<string, string> = { 'x-blasti-loadtest': ltToken }
    const roll = Math.random()
    const t0 = Date.now()
    let status = 0
    let failed = false
    try {
      if (roll < 0.25) {
        const res = await fetch(`${baseUrl}/api/agencies?page=1&limit=20`, { headers: h, signal: AbortSignal.timeout(15_000) })
        status = res.status
        void res.body?.cancel().catch(() => undefined)
      } else if (roll < 0.45 && fixtures.agencyId) {
        const res = await fetch(`${baseUrl}/api/agencies/${fixtures.agencyId}`, { headers: h, signal: AbortSignal.timeout(15_000) })
        status = res.status
        void res.body?.cancel().catch(() => undefined)
      } else if (roll < 0.6) {
        const q = fixtures.agencyId ? `?agencyId=${fixtures.agencyId}` : ''
        const res = await fetch(`${baseUrl}/api/agency-devices/public/queue-status${q}`, { headers: h, signal: AbortSignal.timeout(15_000) })
        status = res.status
        void res.body?.cancel().catch(() => undefined)
      } else if (roll < 0.85 && fixtures.agencyId && fixtures.services.length > 0) {
        const sid = fixtures.services[Math.floor(Math.random() * fixtures.services.length)].id
        const res = await fetch(`${baseUrl}/api/kiosk/join`, {
          method: 'POST',
          headers: { ...h, 'content-type': 'application/json' },
          body: JSON.stringify({ agencyId: fixtures.agencyId, serviceId: sid, customerName: `LT ${runId}` }),
          signal: AbortSignal.timeout(15_000),
        })
        status = res.status
        void res.body?.cancel().catch(() => undefined)
      } else {
        const token = await loginCustomer()
        if (token) {
          const res = await fetch(`${baseUrl}/api/notifications?page=1&limit=10`, { headers: { ...h, Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(15_000) })
          status = res.status
          void res.body?.cancel().catch(() => undefined)
        } else {
          status = 401
        }
      }
    } catch {
      status = 0
      failed = true
    }
    const ms = Date.now() - t0
    summary.requests += 1
    const key = String(status || 'ERR')
    summary.statusBreakdown[key] = (summary.statusBreakdown[key] ?? 0) + 1
    if (failed || status >= 500 || status === 0) summary.failures += 1
    summary.stages // keep shape
    pushDuration(summary, ms)
  }

  // Tick loop: per second, spawn target-concurrent iterations (bounded pool).
  const inflight = new Set<Promise<void>>()
  const startedAt = Date.now()
  for (let sec = 0; sec < curve.length; sec++) {
    if (shouldAbort()) break
    const target = curve[sec]
    // A VU performs ~1.5 iterations/sec (sleeps inside) — approximate.
    const launches = Math.min(500, target)
    for (let i = 0; i < launches; i++) {
      const p = oneIteration().catch(() => undefined)
      inflight.add(p)
      p.finally(() => inflight.delete(p))
    }
    const elapsed = (Date.now() - startedAt) / 1000
    const waitMs = Math.max(0, (sec + 1) * 1000 - (Date.now() - startedAt))
    await new Promise((r) => setTimeout(r, waitMs))
    void elapsed
  }
  // Drain (bounded wait so a stuck fetch cannot hang the cleanup forever).
  await Promise.race([Promise.all([...inflight]), new Promise((r) => setTimeout(r, 20_000))])
}

function pushDuration(summary: LoadTestSummary, ms: number): void {
  const d = (summary as unknown as { _durations: number[] })._durations ?? ((summary as unknown as { _durations: number[] })._durations = [])
  if (d.length < 120_000) d.push(ms)
}

function finalizeSummary(summary: LoadTestSummary): LoadTestSummary {
  const d = ((summary as unknown as { _durations: number[] })._durations ?? [])
  if (d.length === 0) {
    // k6 path — the parsed summary already carries avg/percentiles. The
    // builtin engine pushes its own _durations; never zero out k6 results.
    delete (summary as unknown as { _durations?: number[] })._durations
    return summary
  }
  const sorted = [...d].sort((a, b) => a - b)
  const pct = (p: number) => (sorted.length > 0 ? Math.round(sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)] * 10) / 10 : 0)
  summary.avgMs = d.length > 0 ? Math.round((d.reduce((a, b) => a + b, 0) / d.length) * 10) / 10 : 0
  summary.p50Ms = pct(50)
  summary.p95Ms = pct(95)
  summary.p99Ms = pct(99)
  summary.maxMs = d.length > 0 ? d[d.length - 1] : 0
  summary.failureRatePct = summary.requests > 0 ? Math.round((summary.failures / summary.requests) * 1000) / 10 : 0
  summary.rpsAvg = summary.durationSec > 0 ? Math.round((summary.requests / summary.durationSec) * 100) / 100 : 0
  delete (summary as unknown as { _durations?: number[] })._durations
  return summary
}

// ─── k6 summary parsing ──────────────────────────────────────────────────────

interface K6ExportedSummary {
  metrics: Record<string, unknown>
}

/**
 * k6 --summary-export shape changed across versions: modern v0.5x+ exports
 * FLAT nodes ({ count, rate } / { avg, med, p(95)… }) while the documented
 * legacy shape nests under `.values`. Read both. Trend metrics also split
 * into `http_req_duration{expected_response:true}` variants — prefer the
 * aggregate node, fall back to the expected-response slice.
 */
function k6Metric(m: Record<string, unknown>, name: string): Record<string, number> {
  const node = m[name] as { values?: Record<string, number> } | Record<string, number> | undefined
  if (!node) return {}
  if (typeof node === 'object' && node !== null && 'values' in (node as Record<string, unknown>)) {
    const v = (node as { values?: Record<string, number> }).values
    return v && typeof v === 'object' ? v : {}
  }
  return node as Record<string, number>
}

function parseK6Summary(raw: K6ExportedSummary, stages: Stage[], durationSec: number, engine: 'k6' | 'builtin'): LoadTestSummary {
  const s = emptySummary(engine, stages, durationSec)
  const m = raw?.metrics ?? {}
  const httpReqs = k6Metric(m, 'http_reqs')
  const failed = k6Metric(m, 'http_req_failed')
  const checks = k6Metric(m, 'checks')
  const dur =
    (Object.keys(k6Metric(m, 'http_req_duration')).length > 0
      ? k6Metric(m, 'http_req_duration')
      : k6Metric(m, 'http_req_duration{expected_response:true}'))
  s.requests = Math.round(httpReqs['count'] ?? 0)
  s.rpsAvg = Math.round((httpReqs['rate'] ?? 0) * 100) / 100
  s.avgMs = Math.round((dur['avg'] ?? 0) * 10) / 10
  // handleSummary data exposes med (= p50), p(95), p(99); --summary-export
  // legacy files may carry p(50) directly. Read both spellings.
  s.p50Ms = Math.round((dur['p(50)'] ?? dur['med'] ?? 0) * 10) / 10
  s.p95Ms = Math.round((dur['p(95)'] ?? 0) * 10) / 10
  s.p99Ms = Math.round((dur['p(99)'] ?? 0) * 10) / 10
  s.maxMs = Math.round(dur['max'] ?? 0)
  s.failures = Math.round((failed['rate'] ?? 0) * s.requests)
  s.failureRatePct = s.requests > 0 ? Math.round((s.failures / s.requests) * 1000) / 10 : 0
  const checkRate = checks['rate'] ?? 1
  s.checksPassed = Math.round(checkRate * s.requests)
  s.checksFailed = s.requests - s.checksPassed
  // Per-class counters from the script (lt_2xx / lt_4xx / lt_5xx / lt_error)
  const m2 = k6Metric(m, 'lt_2xx'); const m4 = k6Metric(m, 'lt_4xx')
  const m5 = k6Metric(m, 'lt_5xx'); const me = k6Metric(m, 'lt_error')
  s.statusBreakdown = {
    '2xx': Math.round(m2['count'] ?? 0),
    '4xx': Math.round(m4['count'] ?? 0),
    '5xx': Math.round(m5['count'] ?? 0),
    'error': Math.round(me['count'] ?? 0),
  }
  return s
}

// ─── The runner ──────────────────────────────────────────────────────────────

export interface StartLoadTestInput {
  type: LoadTestType
  config: LoadTestConfig
  triggeredBy: string
}

export interface StartLoadTestResult {
  runId: string
  engine: 'k6' | 'builtin'
}

async function runK6(
  runId: string,
  k6Path: string,
  baseUrl: string,
  stages: Stage[],
  cfg: LoadTestConfig,
  fixtures: { agencyId: string; services: Array<{ id: string }> },
  summary: LoadTestSummary,
  shouldAbort: () => boolean,
  ltToken: string,
): Promise<LoadTestSummary> {
  const dir = mkdtempSync(path.join(tmpdir(), 'blasti-k6-'))
  const scriptPath = path.join(dir, 'scenario.js')
  const exportPath = path.join(dir, 'summary.json')
  writeFileSync(scriptPath, buildK6Script())
  try {
    await new Promise<void>((resolve) => {
      const child = spawn(k6Path, ['run', '--quiet', '--no-usage-report', scriptPath], {
        env: {
          ...process.env,
          TARGET_URL: baseUrl,
          RUN_ID: runId,
          STAGES: JSON.stringify(stages),
          SUMMARY_EXPORT: exportPath,
          LT_TOKEN: ltToken,
          AGENCY_ID: fixtures.agencyId,
          SERVICE_IDS: fixtures.services.map((s) => s.id).join(','),
          CUST_USER: FIXTURE_CUST,
          CUST_PASS: FIXTURE_CUST_PASS,
          K6_VUS: String(cfg.vus),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      })
      child.stdout?.on('data', (d: Buffer) => {
        const line = d.toString().trim()
        if (line) console.log(`[LOADTEST k6] ${line.slice(0, 200)}`)
      })
      child.stderr?.on('data', (d: Buffer) => {
        const line = d.toString().trim()
        if (line) console.warn(`[LOADTEST k6!] ${line.slice(0, 200)}`)
      })
      const abortCheck = setInterval(() => {
        if (shouldAbort()) {
          try { child.kill('SIGKILL') } catch { /* already dead */ }
        }
      }, 2000)
      abortCheck.unref?.()
      child.on('exit', () => { clearInterval(abortCheck); resolve() })
      child.on('error', () => { clearInterval(abortCheck); resolve() })
    })
    if (existsSync(exportPath)) {
      try {
        const raw = JSON.parse(readFileSync(exportPath, 'utf8')) as K6ExportedSummary
        const parsed = parseK6Summary(raw, stages, summary.durationSec, 'k6')
        const durNode = (raw?.metrics ?? {})['http_req_duration']
        console.log(`[LOADTEST] k6 summary parsed: req=${parsed.requests} avg=${parsed.avgMs} p95=${parsed.p95Ms} p99=${parsed.p99Ms} (dur node keys: ${durNode ? Object.keys(durNode as Record<string, unknown>).join(',') : 'MISSING'})`)
        return parsed
      } catch (error) {
        console.error('[LOADTEST] k6 summary parse failed:', error instanceof Error ? error.message : error)
      }
    } else {
      console.warn('[LOADTEST] k6 produced no summary export (aborted or crashed)')
    }
    return summary // partial/empty
  } finally {
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* temp best-effort */ }
  }
}

export async function startLoadTest(input: StartLoadTestInput): Promise<StartLoadTestResult> {
  if (active) throw new Error('A load test is already running — cancel it first')

  const type = input.type
  const cfg: LoadTestConfig = {
    vus: Math.max(1, Math.min(500, Math.round(input.config.vus || 20))),
    durationSec: Math.max(20, Math.min(3600, Math.round(input.config.durationSec || 120))),
    rpsTarget: Math.max(1, Math.round(input.config.rpsTarget || 50)),
  }
  const stages = buildStages(type, cfg)

  const run = await db.loadTestRun.create({
    data: {
      type,
      engine: 'k6',
      status: 'RUNNING',
      config: cfg as unknown as Prisma.InputJsonValue,
      triggeredBy: input.triggeredBy,
    },
    select: { id: true },
  })
  const runId = run.id
  const token = `lt-${randomBytes(16).toString('hex')}`
  const runWindowStart = new Date()
  appendMonitoringEvent({
    kind: 'loadtest',
    stage: 'run_started',
    message: `Load test ${type} started (vus=${cfg.vus}, duration=${cfg.durationSec}s, rpsTarget=${cfg.rpsTarget})`,
    data: { runId, type, vus: cfg.vus, durationSec: cfg.durationSec, rpsTarget: cfg.rpsTarget, triggeredBy: input.triggeredBy.slice(0, 60) },
  })

  let cancelled = false
  const abort = () => { cancelled = true }
  active = { runId, token, startedAt: runWindowStart, abort }
  // Publish the shared bypass token so BOTH limiter layers (global middleware
  // in index.ts + per-route enforceRateLimit/checkRateLimit) let it through.
  setLoadTestBypassToken(token)

  // Fire-and-forget execution — the POST answered already.
  void (async () => {
    let summary: LoadTestSummary | null = null
    let engine: 'k6' | 'builtin' = 'builtin'
    let error: string | null = null
    try {
      const fixtures = await ensureFixtures()
      const baseUrl = process.env.LOADTEST_TARGET_URL || `http://127.0.0.1:${process.env.API_PORT || '3003'}`
      summary = emptySummary('k6', stages, cfg.durationSec)
      const k6Path = findK6Binary()
      const shouldAbort = () => cancelled
      if (k6Path) {
        try {
          summary = await runK6(runId, k6Path, baseUrl, stages, cfg, fixtures, summary, shouldAbort, token)
          engine = 'k6'
        } catch (k6Error) {
          console.warn('[LOADTEST] k6 failed — falling back to builtin engine:', k6Error instanceof Error ? k6Error.message : k6Error)
          await runBuiltin(runId, baseUrl, fixtures, stages, summary, shouldAbort, token)
          engine = 'builtin'
        }
      } else {
        await runBuiltin(runId, baseUrl, fixtures, stages, summary, shouldAbort, token)
        engine = 'builtin'
      }
      summary = finalizeSummary(summary)
      summary.engine = engine
    } catch (e) {
      error = e instanceof Error ? e.message : String(e)
      console.error('[LOADTEST] run failed:', error)
    } finally {
      // ── AUTOMATIC CLEANUP + verification (the user's hard requirement) ──
      let cleanup: { deleted: Record<string, number>; remaining: Record<string, number>; ok: boolean; notes: string[] } | null = null
      try {
        cleanup = await cleanupRunData(runWindowStart)
      } catch (cleanupError) {
        console.error('[LOADTEST] cleanup failed:', cleanupError instanceof Error ? cleanupError.message : cleanupError)
      }
      try {
        await db.loadTestRun.update({
          where: { id: runId },
          data: {
            engine,
            status: cancelled ? 'CANCELLED' : error ? 'FAILED' : 'COMPLETED',
            finishedAt: new Date(),
            durationSec: Math.round((Date.now() - runWindowStart.getTime()) / 1000),
            summary: (summary ?? emptySummary(engine, stages, cfg.durationSec)) as unknown as Prisma.InputJsonValue,
            cleanupStatus: cleanup?.ok ? 'DONE' : cleanup ? 'FAILED' : 'FAILED',
            cleanupDetails: (cleanup ?? { ok: false, notes: ['cleanup threw'] }) as unknown as Prisma.InputJsonValue,
            error,
          },
        })
      } catch (rowError) {
        console.error('[LOADTEST] run row update failed:', rowError instanceof Error ? rowError.message : rowError)
      }
      active = null
      setLoadTestBypassToken(null)
      appendMonitoringEvent({
        kind: 'loadtest',
        stage: 'run_finished',
        level: error ? 'error' : cleanup?.ok ? 'info' : 'warn',
        message: error
          ? `Load test ${type} FAILED: ${error.slice(0, 160)}`
          : `Load test ${type} finished (engine=${engine}) — auto-cleanup ${cleanup?.ok ? 'DONE' : 'FAILED'}`,
        data: {
          runId,
          type,
          engine,
          status: cancelled ? 'CANCELLED' : error ? 'FAILED' : 'COMPLETED',
          requests: summary?.requests ?? 0,
          failures: summary?.failures ?? 0,
          p95Ms: summary?.p95Ms ?? 0,
          p99Ms: summary?.p99Ms ?? 0,
          rpsAvg: summary?.rpsAvg ?? 0,
          cleanupStatus: cleanup?.ok ? 'DONE' : 'FAILED',
          deleted: JSON.stringify(cleanup?.deleted ?? {}).slice(0, 200),
          remaining: JSON.stringify(cleanup?.remaining ?? {}).slice(0, 200),
        },
      })
      console.log(`[LOADTEST] run ${runId} (${type}, engine=${engine}) finished — cleanup ${cleanup?.ok ? 'DONE' : 'FAILED'} (${JSON.stringify(cleanup?.deleted ?? {})})`)
    }
  })()

  return { runId, engine: 'k6' }
}

export async function cancelActiveRun(reason: string): Promise<boolean> {
  if (!active) return false
  const runId = active.runId
  active.abort()
  appendMonitoringEvent({
    kind: 'loadtest',
    stage: 'run_cancelled',
    level: 'warn',
    message: `Load test run cancelled: ${reason.slice(0, 140)}`,
    data: { runId },
  })
  await db.loadTestRun.update({
    where: { id: runId },
    data: { error: `cancelled: ${reason.slice(0, 200)}` },
  }).catch(() => undefined)
  return true
}
