// ─── admin-monitoring — SUPER_ADMIN Performance Monitoring Engine API ────────
//
// All routes require SUPER_ADMIN (requireAdmin). The console renders:
//   GET  /overview        → live snapshot (requests/percentiles/RPS/errors +
//                           saturation + top routes + runtime verdict)
//   GET  /timeseries      → PerfSample history (minutes param, default 240)
//   GET  /traces          → recent slow/failed requests (ring)
//   GET  /logs            → recent API log lines (level filter)
//   GET  /events          → realtime E2E event latency snapshot
//   GET  /connections     → connection stability snapshot + maintenance state
//   POST /maintenance     → declare/clear a maintenance window (planned
//                           outage — disconnects during it are "expected")
//   GET  /loadtest        → run history + fixture state
//   POST /loadtest/run    → start STRESS/LOAD/SPIKE/SOAK (k6 or builtin)
//   GET  /loadtest/runs/:id → run detail (summary + cleanup verification)
//   POST /loadtest/runs/:id/cancel → abort the active run
//   POST /loadtest/cleanup → hard-remove the whole [LOADTEST] fixture island

import { Hono } from 'hono'
import { db } from '@blasti/db'
import { requireAdmin, authErrorResponse } from '../lib/auth'
import {
  getLiveWindow,
  getTopRoutes,
  getTraces,
  getLogLines,
} from '../lib/perf-monitor'
import { getEventLatencySnapshot } from '../lib/event-latency'
import {
  getConnectionSnapshot,
  setMaintenanceState,
  loadMaintenanceState,
} from '../lib/connection-monitor'
import {
  startLoadTest,
  cancelActiveRun,
  getActiveRunId,
  type LoadTestType,
  type LoadTestConfig,
} from '../lib/loadtest/runner'
import { getFixtureSummary, cleanupFixturesAll } from '../lib/loadtest/fixtures'
// 0.7.25 — durable audit of maintenance-window toggles (Logs Manager stream)
import { appendMonitoringEvent } from '../lib/monitoring-event-log'
// 0.7.25 — backup health for the console overview + dashboard widget
import { getState as getBackupState, isBusy as isBackupBusy } from '../lib/backup-engine'

export const adminMonitoringRoutes = new Hono()

// Every route: SUPER_ADMIN only. requireAdmin throws AuthError → mapped below.
adminMonitoringRoutes.use('*', async (c, next) => {
  try {
    await requireAdmin(c)
    await next()
  } catch (error) {
    const mapped = authErrorResponse(error)
    return c.json({ success: false, error: mapped.error }, mapped.status as 401)
  }
})

// ─── Overview: the live "now" panel ─────────────────────────────────────────

adminMonitoringRoutes.get('/overview', async (c) => {
  try {
    await loadMaintenanceState()
    const window = getLiveWindow()
    const routes = getTopRoutes(8)
    const events = getEventLatencySnapshot()
    const connections = getConnectionSnapshot()
    // 24h totals from the persisted samples (cheap count over an indexed range)
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000)
    const day = await db.perfSample.aggregate({
      where: { at: { gte: since } },
      _sum: { requests: true, errors4xx: true, errors5xx: true },
      _avg: { avgMs: true, p95Ms: true, p99Ms: true, rps: true, cpuPct: true, ramUsedMb: true, eventLoopLagMs: true, dbLatencyMs: true },
    })
    // 0.7.25 — backup health for the dashboard backup widget: the last
    // completed snapshot (state.json keeps backups[] newest-first), the
    // live job mutex, the next scheduled auto run, and push-target count.
    // A monitoring failure here must never break the overview.
    let backup: Record<string, unknown> | null = null
    try {
      const bs = getBackupState()
      const last = bs.backups[0] ?? null
      backup = {
        lastBackup: last
          ? {
              id: last.id,
              label: last.label,
              type: last.type,
              createdAt: last.createdAt,
              durationMs: last.durationMs,
              rowCount: last.rowCount,
              dataBytes: last.dataBytes,
              includeFiles: last.includeFiles,
              appVersion: last.appVersion,
            }
          : null,
        busy: isBackupBusy(),
        runningJob: bs.runningJob,
        nextRunAt: bs.nextRunAt,
        autoEnabled: bs.settings.enabled,
        autoPush: bs.settings.autoPush,
        targetCount: bs.targets.length,
      }
    } catch (backupError) {
      console.warn('[ADMIN-MONITORING] backup snapshot failed:', backupError instanceof Error ? backupError.message : backupError)
      backup = null
    }
    return c.json({
      success: true,
      window,
      routes,
      events,
      connections,
      backup,
      day24h: {
        requests: day._sum.requests ?? 0,
        errors4xx: day._sum.errors4xx ?? 0,
        errors5xx: day._sum.errors5xx ?? 0,
        avgMs: Math.round((day._avg.avgMs ?? 0) * 10) / 10,
        p95Ms: Math.round((day._avg.p95Ms ?? 0) * 10) / 10,
        p99Ms: Math.round((day._avg.p99Ms ?? 0) * 10) / 10,
        rps: Math.round((day._avg.rps ?? 0) * 100) / 100,
        cpuPct: Math.round((day._avg.cpuPct ?? 0) * 10) / 10,
        ramUsedMb: Math.round((day._avg.ramUsedMb ?? 0) * 10) / 10,
        eventLoopLagMs: Math.round((day._avg.eventLoopLagMs ?? 0) * 10) / 10,
        dbLatencyMs: Math.round((day._avg.dbLatencyMs ?? 0) * 10) / 10,
      },
      serverAt: new Date().toISOString(),
    })
  } catch (error) {
    console.error('[ADMIN-MONITORING] overview failed:', error)
    return c.json({ success: false, error: 'Failed to build overview' }, 500)
  }
})

// ─── Timeseries history (PerfSample rows) ───────────────────────────────────

adminMonitoringRoutes.get('/timeseries', async (c) => {
  try {
    const minutes = Math.max(5, Math.min(4320, parseInt(c.req.query('minutes') ?? '240', 10) || 240))
    const since = new Date(Date.now() - minutes * 60 * 1000)
    const rows = await db.perfSample.findMany({
      where: { at: { gte: since } },
      orderBy: { at: 'asc' },
      select: {
        at: true, requests: true, errors4xx: true, errors5xx: true,
        avgMs: true, p50Ms: true, p95Ms: true, p99Ms: true, rps: true, errorRatePct: true,
        cpuPct: true, ramUsedMb: true, eventLoopLagMs: true, dbLatencyMs: true,
        inflight: true, socketsActive: true,
        connConnects: true, connDisconnects: true, connUnexpected: true,
        eventLatency: true, connByKind: true,
      },
    })
    return c.json({ success: true, minutes, count: rows.length, points: rows })
  } catch (error) {
    console.error('[ADMIN-MONITORING] timeseries failed:', error)
    return c.json({ success: false, error: 'Failed to load timeseries' }, 500)
  }
})

// ─── Traces / Logs ───────────────────────────────────────────────────────────

adminMonitoringRoutes.get('/traces', async (c) => {
  try {
    const limit = Math.max(10, Math.min(300, parseInt(c.req.query('limit') ?? '80', 10) || 80))
    return c.json({ success: true, traces: getTraces(limit) })
  } catch (error) {
    console.error('[ADMIN-MONITORING] traces failed:', error)
    return c.json({ success: false, error: 'Failed to load traces' }, 500)
  }
})

adminMonitoringRoutes.get('/logs', async (c) => {
  try {
    const limit = Math.max(20, Math.min(500, parseInt(c.req.query('limit') ?? '150', 10) || 150))
    const levelRaw = c.req.query('level') ?? 'all'
    const level = (['all', 'info', 'warn', 'error'].includes(levelRaw) ? levelRaw : 'all') as 'all' | 'info' | 'warn' | 'error'
    return c.json({ success: true, logs: getLogLines(level, limit) })
  } catch (error) {
    console.error('[ADMIN-MONITORING] logs failed:', error)
    return c.json({ success: false, error: 'Failed to load logs' }, 500)
  }
})

// ─── Realtime events / connections ──────────────────────────────────────────

adminMonitoringRoutes.get('/events', (c) => {
  return c.json({ success: true, ...getEventLatencySnapshot() })
})

adminMonitoringRoutes.get('/connections', async (c) => {
  try {
    await loadMaintenanceState()
    return c.json({ success: true, ...getConnectionSnapshot() })
  } catch (error) {
    console.error('[ADMIN-MONITORING] connections failed:', error)
    return c.json({ success: false, error: 'Failed to load connections' }, 500)
  }
})

adminMonitoringRoutes.post('/maintenance', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({})) as { enabled?: unknown; note?: unknown }
    const enabled = body.enabled === true
    const note = typeof body.note === 'string' ? body.note : ''
    const state = await setMaintenanceState(enabled, note)
    // 0.7.25 — the planned-outage declaration is an audit-worthy event: while
    // this window is active every disconnect is classified expected (the
    // "outages" exclusion the connection monitor applies).
    appendMonitoringEvent({
      kind: 'maintenance',
      stage: enabled ? 'maintenance_enabled' : 'maintenance_cleared',
      level: enabled ? 'warn' : 'info',
      message: enabled
        ? `Maintenance window DECLARED — disconnects excluded until cleared${note ? ` (${note.slice(0, 120)})` : ''}`
        : 'Maintenance window cleared — unexpected-disconnect alerting resumed',
      data: { enabled, note: note.slice(0, 200), updatedAt: state.updatedAt },
    })
    return c.json({ success: true, maintenance: state })
  } catch (error) {
    console.error('[ADMIN-MONITORING] maintenance failed:', error)
    return c.json({ success: false, error: 'Failed to update maintenance window' }, 500)
  }
})

// ─── Load testing ────────────────────────────────────────────────────────────

const LOADTEST_TYPES: LoadTestType[] = ['STRESS', 'LOAD', 'SPIKE', 'SOAK']

adminMonitoringRoutes.get('/loadtest', async (c) => {
  try {
    const runs = await db.loadTestRun.findMany({ orderBy: { createdAt: 'desc' }, take: 20 })
    const fixtures = await getFixtureSummary()
    return c.json({
      success: true,
      activeRunId: getActiveRunId(),
      fixtures,
      runs: runs.map((r) => ({
        id: r.id,
        type: r.type,
        engine: r.engine,
        status: r.status,
        config: r.config,
        startedAt: r.startedAt,
        finishedAt: r.finishedAt,
        durationSec: r.durationSec,
        summary: r.summary,
        cleanupStatus: r.cleanupStatus,
        cleanupDetails: r.cleanupDetails,
        error: r.error,
        triggeredBy: r.triggeredBy,
      })),
    })
  } catch (error) {
    console.error('[ADMIN-MONITORING] loadtest list failed:', error)
    return c.json({ success: false, error: 'Failed to load load-test runs' }, 500)
  }
})

adminMonitoringRoutes.post('/loadtest/run', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({})) as { type?: unknown; vus?: unknown; durationSec?: unknown; rpsTarget?: unknown }
    const type = String(body.type ?? '').toUpperCase() as LoadTestType
    if (!LOADTEST_TYPES.includes(type)) {
      return c.json({ success: false, error: `type must be one of ${LOADTEST_TYPES.join(', ')}` }, 400)
    }
    if (getActiveRunId()) {
      return c.json({ success: false, error: 'A load test is already running' }, 409)
    }
    const config: LoadTestConfig = {
      vus: Number(body.vus) || 20,
      durationSec: Number(body.durationSec) || 120,
      rpsTarget: Number(body.rpsTarget) || 50,
    }
    const user = await requireAdmin(c)
    const result = await startLoadTest({ type, config, triggeredBy: user.username })
    return c.json({ success: true, ...result })
  } catch (error) {
    const mapped = authErrorResponse(error)
    if (mapped.status === 401 || mapped.status === 403) {
      return c.json({ success: false, error: mapped.error }, mapped.status as 401)
    }
    console.error('[ADMIN-MONITORING] loadtest run failed:', error)
    return c.json({ success: false, error: error instanceof Error ? error.message : 'Failed to start load test' }, 500)
  }
})

adminMonitoringRoutes.get('/loadtest/runs/:id', async (c) => {
  try {
    const id = c.req.param('id')
    const run = await db.loadTestRun.findUnique({ where: { id } })
    if (!run) return c.json({ success: false, error: 'Run not found' }, 404)
    return c.json({ success: true, run })
  } catch (error) {
    console.error('[ADMIN-MONITORING] run detail failed:', error)
    return c.json({ success: false, error: 'Failed to load run' }, 500)
  }
})

adminMonitoringRoutes.post('/loadtest/runs/:id/cancel', async (c) => {
  try {
    const id = c.req.param('id')
    const activeId = getActiveRunId()
    if (!activeId || activeId !== id) {
      return c.json({ success: false, error: 'Run is not active (already finished?)' }, 409)
    }
    const cancelled = await cancelActiveRun('cancelled by admin')
    return c.json({ success: cancelled })
  } catch (error) {
    console.error('[ADMIN-MONITORING] cancel failed:', error)
    return c.json({ success: false, error: 'Failed to cancel run' }, 500)
  }
})

adminMonitoringRoutes.post('/loadtest/cleanup', async (c) => {
  try {
    const result = await cleanupFixturesAll()
    return c.json({ success: true, result })
  } catch (error) {
    console.error('[ADMIN-MONITORING] fixture cleanup failed:', error)
    return c.json({ success: false, error: 'Failed to clean fixtures' }, 500)
  }
})
