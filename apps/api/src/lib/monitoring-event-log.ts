/**
 * monitoring-event-log.ts — Unified MONITORING EVENT STREAM (0.7.25)
 * ─────────────────────────────────────────────────────────────────────────────
 * ONE canonical NDJSON stream for everything the Performance Monitoring
 * Engine considers noteworthy-enough-to-keep. The live console (realtime
 * rings, PerfSample aggregates) answers "what is happening NOW"; this stream
 * answers "what HAPPENED" — durable, queryable from the Logs Manager, and
 * included in the unified export:
 *
 *   maintenance  — an admin declared/cleared a planned-outage window
 *                  (connection-monitor classifies every disconnect during it
 *                  as expected → these are the "outages" excluded from alerting)
 *   connection   — UNEXPECTED transport-level disconnects only (client crash,
 *                  network drop, ping timeout outside a maintenance window)
 *   loadtest     — k6/builtin run lifecycle: started → finished → cleanup
 *                  verdict (the automatic residue-removal is auditable here)
 *   backup       — backup job completed/failed (manual AND scheduled auto
 *                  runs — before this stream an auto failure was console-only)
 *   restore      — restore job completed/failed (+ verification mismatches)
 *   push         — backup push to an external target completed/failed
 *   e2e          — realtime E2E latency breach: an event passed its ACK
 *                  timeout without any client acknowledging delivery
 *
 * DESIGN — same shape as tx-log.ts (0.6.81): server-side writes through ONE
 * append function called at each authoritative point; storage under
 * ${BLASTI_LOG_DIR:-<repo>/logs}/_monitoring/<YYYY-MM-DD>.ndjson (the `_`
 * prefix keeps the folder out of the per-account vault listings). Never
 * throws — a monitoring write must never break the thing it monitors.
 */

import fs from 'node:fs'
import path from 'node:path'

// ─── Event kinds (the stream's discriminator) ────────────────────────────────

export const MONITORING_KINDS = [
  'maintenance',
  'connection',
  'loadtest',
  'backup',
  'restore',
  'push',
  'e2e',
] as const
export type MonitoringKind = (typeof MONITORING_KINDS)[number]

// ─── Event shape ─────────────────────────────────────────────────────────────

export interface MonitoringEventInput {
  kind: MonitoringKind
  /** stable sub-stage, e.g. backup_started / backup_failed / run_finished */
  stage: string
  message: string
  level?: 'info' | 'warn' | 'error'
  /** Structured extras — kept small; the whole line is capped. */
  data?: Record<string, unknown>
}

/** The canonical NDJSON line. */
export interface MonitoringEventRecord {
  ts: string
  level: string
  tag: 'mon'
  channel: 'monitoring'
  kind: string
  stage: string
  message: string
  data?: Record<string, unknown>
}

// ─── Storage ─────────────────────────────────────────────────────────────────

const MAX_LINE_CHARS = 8_000
const MAX_DATA_KEYS = 24
const DAY_FILE_TRIM_BYTES = 20 * 1024 * 1024 // trim oldest half past 20 MB

export function monitoringLogRoot(): string {
  return path.join(
    process.env.BLASTI_LOG_DIR || path.join(process.cwd(), 'logs'),
    '_monitoring',
  )
}

function dayStamp(d = new Date()): string {
  return d.toISOString().slice(0, 10)
}

export function monitoringDayFile(date = dayStamp()): string {
  return path.join(monitoringLogRoot(), `${date}.ndjson`)
}

function sanitizeData(raw: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, unknown> = {}
  let n = 0
  for (const [k, v] of Object.entries(raw)) {
    if (n >= MAX_DATA_KEYS) break
    const key = k.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 40)
    if (!key) continue
    if (v === undefined) continue
    if (typeof v === 'string') { out[key] = v.slice(0, 300); n++ }
    else if (typeof v === 'number' && Number.isFinite(v)) { out[key] = Math.round(v * 100) / 100; n++ }
    else if (typeof v === 'boolean') { out[key] = v; n++ }
    else if (v === null) { out[key] = null; n++ }
  }
  return n > 0 ? out : undefined
}

/** Keep a day file under the byte cap: trim the oldest half when oversized. */
function trimDayFile(file: string): void {
  try {
    const st = fs.statSync(file)
    if (st.size <= DAY_FILE_TRIM_BYTES) return
    const raw = fs.readFileSync(file, 'utf8').split('\n')
    fs.writeFileSync(file, raw.slice(Math.floor(raw.length / 2)).join('\n'), 'utf8')
  } catch { /* best-effort housekeeping */ }
}

/**
 * Server-side write. NEVER throws — the monitored subsystem keeps working
 * even when its audit line cannot be appended.
 */
export function appendMonitoringEvent(input: MonitoringEventInput): void {
  try {
    const stage = String(input.stage ?? 'unknown').replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 40) || 'unknown'
    let message = typeof input.message === 'string' ? input.message : String(input.message ?? '')
    if (message.length > 400) message = message.slice(0, 400) + '…'
    const record: MonitoringEventRecord = {
      ts: new Date().toISOString(),
      level: input.level || 'info',
      tag: 'mon',
      channel: 'monitoring',
      kind: MONITORING_KINDS.includes(input.kind as MonitoringKind) ? input.kind : 'e2e',
      stage,
      message,
      ...(sanitizeData(input.data) ? { data: sanitizeData(input.data) } : {}),
    }
    let line = JSON.stringify(record)
    if (line.length > MAX_LINE_CHARS) line = line.slice(0, MAX_LINE_CHARS) // hard ceiling
    const file = monitoringDayFile()
    fs.mkdirSync(monitoringLogRoot(), { recursive: true })
    fs.appendFileSync(file, line + '\n', { encoding: 'utf8' })
    trimDayFile(file)
  } catch (err) {
    console.warn('[monitoring-log] append failed:', err)
  }
}

// ─── Reading (Logs Manager "Monitoring" tab + unified export) ────────────────

export interface MonitoringFilters {
  q?: string
  kind?: string
  stage?: string
  level?: string
  from?: string // YYYY-MM-DD inclusive
  to?: string   // YYYY-MM-DD inclusive
  limit?: number
}

export interface MonitoringReadResult {
  entries: MonitoringEventRecord[]
  scanned: number
  files: number
  truncated: boolean
}

const MON_SCAN_TOTAL_BYTES = 64 * 1024 * 1024
const MON_LIMIT_MAX = 5_000

function matchFilters(r: MonitoringEventRecord, f: MonitoringFilters): boolean {
  if (f.kind && r.kind !== f.kind) return false
  if (f.stage && r.stage !== f.stage) return false
  if (f.level && r.level !== f.level) return false
  if (f.q) {
    const hay = `${r.message} ${r.stage} ${r.kind} ${JSON.stringify(r.data ?? {})}`.toLowerCase()
    if (!hay.includes(f.q.toLowerCase())) return false
  }
  return true
}

/**
 * Read the monitoring stream, NEWEST first. Day files are walked backwards
 * (today → oldest) and lines within a file backwards, bounded by the byte
 * budget + row limit — the admin sees the live tail immediately.
 */
export function readMonitoringEntries(f: MonitoringFilters): MonitoringReadResult {
  const out: MonitoringEventRecord[] = []
  let scanned = 0
  let filesSeen = 0
  let totalBytes = 0
  let truncated = false
  const limit = Math.max(1, Math.min(f.limit ?? 500, MON_LIMIT_MAX))

  let names: string[] = []
  try {
    names = fs.readdirSync(monitoringLogRoot()).filter((n) => /^\d{4}-\d{2}-\d{2}\.ndjson$/.test(n)).sort()
  } catch {
    return { entries: out, scanned, files: 0, truncated }
  }
  if (f.from) names = names.filter((n) => n.slice(0, 10) >= f.from!)
  if (f.to) names = names.filter((n) => n.slice(0, 10) <= f.to!)

  outer:
  for (let i = names.length - 1; i >= 0; i--) {
    const name = names[i]
    const full = path.join(monitoringLogRoot(), name)
    filesSeen++
    let bytes = 0
    try { bytes = fs.statSync(full).size } catch { continue }
    if (totalBytes + bytes > MON_SCAN_TOTAL_BYTES) { truncated = true; break }
    totalBytes += bytes
    let content = ''
    try { content = fs.readFileSync(full, 'utf8') } catch { continue }
    const lines = content.split('\n').filter((l) => l.trim())
    for (let j = lines.length - 1; j >= 0; j--) {
      scanned++
      let obj: MonitoringEventRecord
      try { obj = JSON.parse(lines[j]) as MonitoringEventRecord } catch { continue }
      if (!obj || typeof obj !== 'object' || !obj.ts) continue
      if (!matchFilters(obj, f)) continue
      out.push(obj)
      if (out.length >= limit) { truncated = true; break outer }
    }
  }
  return { entries: out, scanned, files: filesSeen, truncated }
}

// ─── Aggregation (KPI tiles for the Logs Manager tab) ────────────────────────

export interface MonitoringSummary {
  total: number
  last24h: number
  byKind: Record<string, number>
  byLevel: Record<string, number>
  errors24h: number
  warnings24h: number
  lastEventTs: string | null
}

export function summarizeMonitoringEntries(entries: MonitoringEventRecord[]): MonitoringSummary {
  const byKind: Record<string, number> = {}
  const byLevel: Record<string, number> = {}
  let last24h = 0
  let errors24h = 0
  let warnings24h = 0
  const dayAgo = Date.now() - 24 * 3_600_000
  let lastEventTs: string | null = null
  for (const e of entries) { // newest-first input
    byKind[e.kind] = (byKind[e.kind] ?? 0) + 1
    byLevel[e.level] = (byLevel[e.level] ?? 0) + 1
    const ts = Date.parse(e.ts)
    if (Number.isFinite(ts) && ts >= dayAgo) {
      last24h++
      if (e.level === 'error') errors24h++
      else if (e.level === 'warn') warnings24h++
    }
    if (!lastEventTs || e.ts > lastEventTs) lastEventTs = e.ts
  }
  return { total: entries.length, last24h, byKind, byLevel, errors24h, warnings24h, lastEventTs }
}
