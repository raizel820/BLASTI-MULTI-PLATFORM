/**
 * Vault meta store - SQLite (bun:sqlite), deliberately OUTSIDE the BLASTI
 * PostgreSQL so backup metadata survives business-db loss/corruption and the
 * vault keeps operating while BLASTI is down (spec 1, 12).
 *
 * Owns: settings, providers (credential ciphertexts), snapshots, components,
 * blob index + reference counts + per-provider copies, blob_refs (media tree),
 * media history, job queue, schedules, retention policies, drill results,
 * events. WAL mode + busy timeout for safe concurrent readers.
 */
import { Database } from 'bun:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import { mkdirp } from '../core/util'
import type { Clock } from '../core/clock'
import { RealClock } from '../core/clock'
import type {
  JobKind,
  JobRecord,
  JobState,
  RetentionPolicy,
  SnapshotManifest,
  SourceConfig,
  VaultEvent,
  VaultSettings,
} from '../core/types'
import { newJobId } from '../core/ids'

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS providers (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  name TEXT NOT NULL UNIQUE,
  config_enc TEXT NOT NULL,          -- AES-256-GCM sealed config (spec 10.6)
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  last_check_at TEXT,
  last_check_ok INTEGER,
  last_error TEXT,
  quota_max_bytes INTEGER,
  usage_bytes INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS snapshots (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  trigger TEXT NOT NULL,
  kind TEXT NOT NULL,                -- full | incremental
  status TEXT NOT NULL,              -- creating | complete | partial | failed
  label TEXT NOT NULL DEFAULT '',
  app_version TEXT NOT NULL DEFAULT '',
  manifest_json TEXT NOT NULL,       -- authoritative manifest copy
  plain_bytes INTEGER NOT NULL DEFAULT 0,
  ct_bytes INTEGER NOT NULL DEFAULT 0,
  blob_count INTEGER NOT NULL DEFAULT 0,
  protected_tag TEXT,
  note TEXT
);
CREATE INDEX IF NOT EXISTS idx_snapshots_created ON snapshots(created_at DESC);
CREATE TABLE IF NOT EXISTS snapshot_providers (
  snapshot_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  uploaded_at TEXT,
  error TEXT,
  PRIMARY KEY (snapshot_id, provider)
);
CREATE TABLE IF NOT EXISTS components (
  snapshot_id TEXT NOT NULL,
  component_id TEXT NOT NULL,
  type TEXT NOT NULL,
  source TEXT NOT NULL,
  status TEXT NOT NULL,
  critical INTEGER NOT NULL DEFAULT 1,
  meta_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  PRIMARY KEY (snapshot_id, component_id)
);
CREATE TABLE IF NOT EXISTS blobs (
  hash TEXT PRIMARY KEY,             -- plaintext sha256 (content id)
  size INTEGER NOT NULL,
  ct_size INTEGER NOT NULL,
  key_id TEXT NOT NULL,
  content_kind TEXT NOT NULL,        -- db | media | logs | apps | configs
  created_at TEXT NOT NULL,
  ref_count INTEGER NOT NULL DEFAULT 0,
  last_ref_at TEXT,
  deleted_remote INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_blobs_refcount ON blobs(ref_count);
CREATE TABLE IF NOT EXISTS blob_copies (
  hash TEXT NOT NULL,
  provider TEXT NOT NULL,
  key TEXT NOT NULL,                 -- object key on that provider
  verified_at TEXT,
  ct_sha256 TEXT,                    -- ciphertext integrity anchor (spec 13.3)
  PRIMARY KEY (hash, provider)
);
CREATE TABLE IF NOT EXISTS blob_refs (
  hash TEXT NOT NULL,
  snapshot_id TEXT NOT NULL,
  component_id TEXT NOT NULL,
  logical_path TEXT,
  mtime_ms INTEGER,
  PRIMARY KEY (hash, snapshot_id, component_id, logical_path)
);
CREATE INDEX IF NOT EXISTS idx_blob_refs_snap ON blob_refs(snapshot_id);
CREATE TABLE IF NOT EXISTS media_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  logical_path TEXT NOT NULL,
  hash TEXT,
  snapshot_id TEXT NOT NULL,
  op TEXT NOT NULL,                  -- add | modify | delete
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_media_history_path ON media_history(logical_path, at DESC);
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'queued',
  slots TEXT NOT NULL DEFAULT '[]',
  priority INTEGER NOT NULL DEFAULT 5,
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  payload_json TEXT NOT NULL DEFAULT '{}',
  retry_state_json TEXT NOT NULL DEFAULT '{}',
  next_run_at TEXT NOT NULL,
  heartbeat_at TEXT,
  started_at TEXT,
  finished_at TEXT,
  error TEXT,
  created_from TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_jobs_state ON jobs(state, priority, next_run_at);
CREATE TABLE IF NOT EXISTS schedules (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL,
  kind TEXT NOT NULL,                -- hourly | daily | weekly | monthly
  value TEXT NOT NULL,               -- minute | HH:mm | Mon HH:mm | dom HH:mm
  enabled INTEGER NOT NULL DEFAULT 1,
  last_run_at TEXT
);
CREATE TABLE IF NOT EXISTS retention (
  id TEXT PRIMARY KEY,
  source TEXT NOT NULL UNIQUE,
  hourly_keep INTEGER NOT NULL DEFAULT 72,
  hourly_window_days INTEGER NOT NULL DEFAULT 3,
  daily_keep INTEGER NOT NULL DEFAULT 14,
  daily_window_days INTEGER NOT NULL DEFAULT 14,
  weekly_keep INTEGER NOT NULL DEFAULT 8,
  monthly_keep INTEGER NOT NULL DEFAULT 6,
  min_versions INTEGER NOT NULL DEFAULT 3,
  grace_days INTEGER NOT NULL DEFAULT 30,
  protected_tags_json TEXT NOT NULL DEFAULT '[]',
  exempt_json TEXT NOT NULL DEFAULT '[]',
  quota_warn_bytes INTEGER,
  quota_max_bytes INTEGER
);
CREATE TABLE IF NOT EXISTS drills (
  id TEXT PRIMARY KEY,
  ran_at TEXT NOT NULL,
  scenario TEXT NOT NULL,
  snapshot_id TEXT,
  data_types TEXT NOT NULL DEFAULT '[]',
  rpo_seconds INTEGER,
  rto_seconds REAL,
  result TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}'
);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  at TEXT NOT NULL,
  level TEXT NOT NULL,
  scope TEXT NOT NULL,
  code TEXT NOT NULL,
  message TEXT NOT NULL,
  data_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_events_at ON events(at DESC);
CREATE TABLE IF NOT EXISTS sources (
  name TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  config_json TEXT NOT NULL DEFAULT '{}'
);
`

export interface ProviderRow {
  id: string
  kind: string
  name: string
  configEnc: string
  enabled: boolean
  createdAt: string
  lastCheckAt: string | null
  lastCheckOk: boolean | null
  lastError: string | null
  quotaMaxBytes: number | null
  usageBytes: number
}

export class MetaStore {
  readonly db: Database
  private clock: Clock
  constructor(readonly file: string, clock?: Clock) {
    this.clock = clock ?? new RealClock()
    mkdirp(path.dirname(file))
    this.db = new Database(file, { create: true })
    this.db.exec('PRAGMA journal_mode = WAL;')
    this.db.exec('PRAGMA synchronous = NORMAL;')
    this.db.exec('PRAGMA foreign_keys = ON;')
    this.db.exec('PRAGMA busy_timeout = 5000;')
    this.db.exec(SCHEMA)
  }

  /** ALL persisted timestamps flow through the injected clock so the
   *  virtual-clock e2e simulation produces fully consistent histories */
  nowIso(): string {
    return this.clock.now().toISOString()
  }

  nowIsoSafe(): string {
    return this.nowIso()
  }

  close(): void {
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);')
    } catch {
      /* already closed */
    }
    this.db.close()
  }


  // ── settings ──
  getSetting<T>(key: string, fallback: T): T {
    const row = this.db.query('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | null
    if (!row) return fallback
    try {
      return JSON.parse(row.value) as T
    } catch {
      return fallback
    }
  }
  setSetting(key: string, value: unknown): void {
    this.db
      .query(
        'INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run(key, JSON.stringify(value))
  }

  getSettings(): VaultSettings {
    return this.getSetting<VaultSettings>('settings', {
      hostLabel: 'vps',
      apiPort: 3010,
      apiTokenHash: null,
      minIndependentCopies: 2,
      maxParallelBackups: 1,
      stuckTimeoutMs: {
        backup: 10 * 60_000,
        restore: 60 * 60_000,
        push: 30 * 60_000,
        gc: 60 * 60_000,
        verify: 60 * 60_000,
        bootstrap: 4 * 60 * 60_000,
        'verify-provider': 30 * 60_000,
        prune: 30 * 60_000,
      },
      backoffBaseMs: 30_000,
      backoffMaxMs: 60 * 60_000,
      notificationWebhookUrl: null,
      encryption: { enabled: true, keyId: null, escrowEnabled: true },
    })
  }
  setSettings(s: VaultSettings): void {
    this.setSetting('settings', s)
  }

  // ── providers ──

  private mapProvider(r: Record<string, unknown>): ProviderRow {
    return {
      id: r.id as string,
      kind: r.kind as string,
      name: r.name as string,
      configEnc: r.config_enc as string,
      enabled: Number(r.enabled) === 1,
      createdAt: r.created_at as string,
      lastCheckAt: (r.last_check_at as string) ?? null,
      lastCheckOk: r.last_check_ok == null ? null : Number(r.last_check_ok) === 1,
      lastError: (r.last_error as string) ?? null,
      quotaMaxBytes: (r.quota_max_bytes as number) ?? null,
      usageBytes: Number(r.usage_bytes ?? 0),
    }
  }

  allProviders(): ProviderRow[] {
    const rows = this.db.query('SELECT * FROM providers ORDER BY created_at').all() as Array<
      Record<string, unknown>
    >
    return rows.map((r) => this.mapProvider(r))
  }

  providerByName(name: string): ProviderRow | null {
    const r = this.db.query('SELECT * FROM providers WHERE name = ?').get(name) as Record<string, unknown> | null
    return r ? this.mapProvider(r) : null
  }

  upsertProvider(p: {
    id: string
    kind: string
    name: string
    configEnc: string
    enabled?: boolean
    quotaMaxBytes?: number | null
  }): void {
    this.db
      .query(
        `INSERT INTO providers(id, kind, name, config_enc, enabled, created_at, quota_max_bytes)
         VALUES(?,?,?,?,?,?,?)
         ON CONFLICT(name) DO UPDATE SET
           kind=excluded.kind, config_enc=excluded.config_enc, enabled=excluded.enabled,
           quota_max_bytes=excluded.quota_max_bytes`,
      )
      .run(p.id, p.kind, p.name, p.configEnc, p.enabled === false ? 0 : 1, this.nowIso(), p.quotaMaxBytes ?? null)
  }

  deleteProvider(name: string): void {
    this.db.query('DELETE FROM providers WHERE name = ?').run(name)
  }

  setProviderCheck(name: string, ok: boolean, error: string | null): void {
    this.db
      .query('UPDATE providers SET last_check_at = ?, last_check_ok = ?, last_error = ? WHERE name = ?')
      .run(this.nowIso(), ok ? 1 : 0, error, name)
  }

  addProviderUsage(name: string, deltaBytes: number): void {
    this.db
      .query('UPDATE providers SET usage_bytes = MAX(0, usage_bytes + ?) WHERE name = ?')
      .run(deltaBytes, name)
  }

  // ── sources ──
  allSources(): SourceConfig[] {
    const rows = this.db.query('SELECT * FROM sources ORDER BY name').all() as Array<Record<string, unknown>>
    return rows.map((r) => ({
      name: r.name as string,
      kind: r.kind as SourceConfig['kind'],
      enabled: Number(r.enabled) === 1,
      schedule: { ...(JSON.parse(r.config_json as string).schedule ?? {}) },
      options: JSON.parse(r.config_json as string).options ?? {},
    }))
  }

  upsertSource(s: SourceConfig): void {
    this.db
      .query(
        `INSERT INTO sources(name, kind, enabled, config_json) VALUES(?,?,?,?)
         ON CONFLICT(name) DO UPDATE SET kind=excluded.kind, enabled=excluded.enabled, config_json=excluded.config_json`,
      )
      .run(s.name, s.kind, s.enabled ? 1 : 0, JSON.stringify({ schedule: s.schedule, options: s.options }))
  }

  // ── snapshots ──
  insertSnapshot(m: SnapshotManifest, protectedTag: string | null): void {
    this.db.query(
      `INSERT INTO snapshots(id, created_at, trigger, kind, status, label, app_version, manifest_json,
         plain_bytes, ct_bytes, blob_count, protected_tag, note)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      m.id,
      m.createdAt,
      m.trigger,
      m.dependsOn.length > 0 ? 'incremental' : 'full',
      m.status,
      m.label,
      m.appVersion,
      JSON.stringify(m),
      m.totals.plainBytes,
      m.totals.ctBytes,
      m.totals.blobs,
      protectedTag,
      null,
    )
    for (const c of m.components) {
      this.db.query(
        `INSERT INTO components(snapshot_id, component_id, type, source, status, critical, meta_json, error)
         VALUES(?,?,?,?,?,?,?,?)`,
      ).run(
        m.id,
        c.id,
        c.type,
        c.source,
        c.status,
        c.critical ? 1 : 0,
        JSON.stringify(c.meta),
        c.error ?? null,
      )
    }
    for (const p of m.providers) {
      this.db.query(
        `INSERT INTO snapshot_providers(snapshot_id, provider, status) VALUES(?,?,'pending')
         ON CONFLICT(snapshot_id, provider) DO NOTHING`,
      ).run(m.id, p.name)
    }
  }

  updateSnapshotStatus(id: string, status: string, manifest?: SnapshotManifest): void {
    if (manifest) {
      this.db
        .query('UPDATE snapshots SET status = ?, manifest_json = ?, plain_bytes = ?, ct_bytes = ?, blob_count = ? WHERE id = ?')
        .run(status, JSON.stringify(manifest), manifest.totals.plainBytes, manifest.totals.ctBytes, manifest.totals.blobs, id)
    } else {
      this.db.query('UPDATE snapshots SET status = ? WHERE id = ?').run(status, id)
    }
  }

  setSnapshotProviderStatus(snapshotId: string, provider: string, status: string, error?: string): void {
    this.db
      .query(
        `UPDATE snapshot_providers SET status = ?, uploaded_at = ?, error = ? WHERE snapshot_id = ? AND provider = ?`,
      )
      .run(status, this.nowIso(), error ?? null, snapshotId, provider)
  }

  snapshotManifest(id: string): SnapshotManifest | null {
    const row = this.db.query('SELECT manifest_json FROM snapshots WHERE id = ?').get(id) as
      | { manifest_json: string }
      | null
    return row ? (JSON.parse(row.manifest_json) as SnapshotManifest) : null
  }

  /** newest snapshot by INSERTION order (virtual clocks can tie timestamps) */
  latestSnapshotManifest(): SnapshotManifest | null {
    const row = this.db.query('SELECT manifest_json FROM snapshots ORDER BY rowid DESC LIMIT 1').get() as
      | { manifest_json: string }
      | null
    return row ? (JSON.parse(row.manifest_json) as SnapshotManifest) : null
  }

  listSnapshots(opts?: { limit?: number; source?: string; status?: string }): SnapshotManifest[] {
    const limit = opts?.limit ?? 100
    // deterministic order: created_at DESC, then insertion DESC (virtual
    // clocks and same-day backups can tie timestamps)
    const rows = this.db
      .query('SELECT manifest_json FROM snapshots ORDER BY created_at DESC, rowid DESC LIMIT ?')
      .all(limit) as Array<{ manifest_json: string }>
    let out = rows.map((r) => JSON.parse(r.manifest_json) as SnapshotManifest)
    if (opts?.source) out = out.filter((m) => m.components.some((c) => c.source === opts.source))
    if (opts?.status) out = out.filter((m) => m.status === opts.status)
    return out
  }

  setProtectedTag(id: string, tag: string | null): void {
    this.db.query('UPDATE snapshots SET protected_tag = ? WHERE id = ?').run(tag, id)
  }

  // ── blobs + refcount ──
  addBlobRef(ref: {
    hash: string
    size: number
    ctSize: number
    keyId: string
    contentKind: string
    snapshotId: string
    componentId: string
    logicalPath?: string
    mtimeMs?: number
  }): void {
    const now = this.nowIso()
    this.db.query(
      `INSERT INTO blobs(hash, size, ct_size, key_id, content_kind, created_at, ref_count, last_ref_at)
       VALUES(?,?,?,?,?,?,1,?)
       ON CONFLICT(hash) DO UPDATE SET ref_count = ref_count + 1, last_ref_at = excluded.last_ref_at`,
    ).run(ref.hash, ref.size, ref.ctSize, ref.keyId, ref.contentKind, now, now)
    this.db.query(
      `INSERT INTO blob_refs(hash, snapshot_id, component_id, logical_path, mtime_ms) VALUES(?,?,?,?,?)`,
    ).run(ref.hash, ref.snapshotId, ref.componentId, ref.logicalPath ?? null, ref.mtimeMs ?? null)
  }

  blob(hash: string): { hash: string; size: number; ctSize: number; keyId: string; contentKind: string; refCount: number } | null {
    const r = this.db
      .query('SELECT hash, size, ct_size, key_id, content_kind, ref_count FROM blobs WHERE hash = ?')
      .get(hash) as Record<string, unknown> | null
    if (!r) return null
    return {
      hash: r.hash as string,
      size: Number(r.size),
      ctSize: Number(r.ct_size),
      keyId: r.key_id as string,
      contentKind: r.content_kind as string,
      refCount: Number(r.ref_count),
    }
  }

  blobCopies(hash: string): Array<{ provider: string; key: string; verifiedAt: string | null; ctSha256: string | null }> {
    return (
      this.db
        .query('SELECT provider, key, verified_at, ct_sha256 FROM blob_copies WHERE hash = ?')
        .all(hash) as unknown as Array<{ provider: string; key: string; verified_at: string | null; ct_sha256: string | null }>
    ).map((r) => ({ provider: r.provider, key: r.key, verifiedAt: r.verified_at ?? null, ctSha256: r.ct_sha256 ?? null }))
  }

  registerBlobCopy(hash: string, provider: string, key: string, verifiedAt?: string, ctSha256?: string): void {
    this.db
      .query(
        `INSERT INTO blob_copies(hash, provider, key, verified_at, ct_sha256) VALUES(?,?,?,?,?)
         ON CONFLICT(hash, provider) DO UPDATE SET key = excluded.key, verified_at = excluded.verified_at,
           ct_sha256 = COALESCE(excluded.ct_sha256, blob_copies.ct_sha256)`,
      )
      .run(hash, provider, key, verifiedAt ?? null, ctSha256 ?? null)
  }

  removeBlobCopy(hash: string, provider: string): void {
    this.db.query('DELETE FROM blob_copies WHERE hash = ? AND provider = ?').run(hash, provider)
  }

  dropSnapshotBlobRefs(snapshotId: string): Array<{ hash: string; provider: string; key: string }> {
    // remove all refs of a snapshot and decrement refcounts; returns blobs that
    // reached refCount 0 together with one surviving copy key per provider
    const refs = this.db.query('SELECT hash FROM blob_refs WHERE snapshot_id = ?').all(snapshotId) as Array<{ hash: string }>
    const zeroed: Array<{ hash: string; provider: string; key: string }> = []
    this.db.query('DELETE FROM blob_refs WHERE snapshot_id = ?').run(snapshotId)
    for (const { hash } of refs) {
      this.db.query('UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE hash = ?').run(hash)
      const b = this.db.query('SELECT ref_count FROM blobs WHERE hash = ?').get(hash) as { ref_count: number } | null
      if (b && Number(b.ref_count) === 0) {
        const copies = this.db.query('SELECT provider, key FROM blob_copies WHERE hash = ?').all(hash) as Array<{
          provider: string
          key: string
        }>
        for (const c of copies) zeroed.push({ hash, provider: c.provider, key: c.key })
      }
    }
    return zeroed
  }

  /** retention: drop only ONE component's refs of a snapshot (per-source GFS) */
  dropSnapshotBlobRefsForComponent(snapshotId: string, componentId: string): void {
    const refs = this.db
      .query('SELECT DISTINCT hash FROM blob_refs WHERE snapshot_id = ? AND component_id = ?')
      .all(snapshotId, componentId) as Array<{ hash: string }>
    this.db.query('DELETE FROM blob_refs WHERE snapshot_id = ? AND component_id = ?').run(snapshotId, componentId)
    for (const { hash } of refs) {
      this.db.query('UPDATE blobs SET ref_count = MAX(0, ref_count - 1) WHERE hash = ?').run(hash)
    }
    this.db.query('UPDATE components SET status = ? WHERE snapshot_id = ? AND component_id = ?').run('skipped', snapshotId, componentId)
  }

  /** true when every registered component of the snapshot was dropped */
  allComponentsDropped(snapshotId: string): boolean {
    const r = this.db
      .query("SELECT COUNT(*) AS c FROM components WHERE snapshot_id = ? AND status != 'skipped'")
      .get(snapshotId) as { c: number }
    return Number(r.c) === 0
  }

  componentRefCount(snapshotId: string): number {
    const r = this.db.query('SELECT COUNT(*) AS c FROM blob_refs WHERE snapshot_id = ?').get(snapshotId) as { c: number }
    return Number(r.c)
  }

  deleteSnapshotRow(id: string): void {
    this.db.query('DELETE FROM blob_refs WHERE snapshot_id = ?').run(id)
    this.db.query('DELETE FROM snapshot_providers WHERE snapshot_id = ?').run(id)
    this.db.query('DELETE FROM components WHERE snapshot_id = ?').run(id)
    this.db.query('DELETE FROM snapshots WHERE id = ?').run(id)
  }

  protectedSnapshotIds(): Set<string> {
    const rows = this.db.query('SELECT id FROM snapshots WHERE protected_tag IS NOT NULL').all() as Array<{ id: string }>
    return new Set(rows.map((r) => r.id))
  }

  deleteBlobRow(hash: string): void {
    this.db.query('DELETE FROM blobs WHERE hash = ?').run(hash)
    this.db.query('DELETE FROM blob_copies WHERE hash = ?').run(hash)
    this.db.query('DELETE FROM blob_refs WHERE hash = ?').run(hash)
  }

  unreferencedBlobs(): Array<{ hash: string; size: number; ctSize: number; contentKind: string; createdAt: string }> {
    return (
      this.db
        .query('SELECT hash, size, ct_size, content_kind, created_at FROM blobs WHERE ref_count = 0 AND deleted_remote = 0')
        .all() as unknown as Array<{
          hash: string
          size: number
          ct_size: number
          content_kind: string
          created_at: string
        }>
    ).map((r) => ({
      hash: r.hash,
      size: Number(r.size),
      ctSize: Number(r.ct_size),
      contentKind: r.content_kind,
      createdAt: r.created_at,
    }))
  }

  markBlobDeleted(hash: string): void {
    this.db.query('UPDATE blobs SET deleted_remote = 1 WHERE hash = ?').run(hash)
  }

  addMediaHistory(entry: { logicalPath: string; hash: string | null; snapshotId: string; op: string; at: string }): void {
    this.db
      .query('INSERT INTO media_history(logical_path, hash, snapshot_id, op, at) VALUES(?,?,?,?,?)')
      .run(entry.logicalPath, entry.hash, entry.snapshotId, entry.op, entry.at)
  }

  mediaHistory(logicalPath: string, limit = 50): Array<{ hash: string | null; snapshotId: string; op: string; at: string }> {
    return (
      this.db
        .query('SELECT hash, snapshot_id, op, at FROM media_history WHERE logical_path = ? ORDER BY at DESC LIMIT ?')
        .all(logicalPath, limit) as unknown as Array<{ hash: string | null; snapshot_id: string; op: string; at: string }>
    ).map((r) => ({ hash: r.hash, snapshotId: r.snapshot_id, op: r.op, at: r.at }))
  }

  allBlobCopiesFor(provider: string): Array<{ hash: string; key: string }> {
    return this.db.query('SELECT hash, key FROM blob_copies WHERE provider = ? ORDER BY rowid').all(provider) as Array<{
      hash: string
      key: string
    }>
  }

  // ── jobs ──
  enqueueJob(j: {
    kind: JobKind
    slots: string[]
    payload: Record<string, unknown>
    priority?: number
    maxAttempts?: number
    nextRunAt?: string
    createdFrom?: JobRecord['createdFrom']
  }): JobRecord {
    const now = this.nowIso()
    const rec: JobRecord = {
      id: newJobId(),
      kind: j.kind,
      state: 'queued',
      slots: j.slots,
      priority: j.priority ?? (j.kind === 'restore' ? 1 : j.kind === 'backup' ? 5 : 7),
      attempts: 0,
      maxAttempts: j.maxAttempts ?? (j.kind === 'backup' ? 5 : j.kind === 'push' ? 8 : 3),
      payload: j.payload,
      retryState: {},
      nextRunAt: j.nextRunAt ?? now,
      heartbeatAt: null,
      startedAt: null,
      finishedAt: null,
      error: null,
      createdFrom: j.createdFrom ?? 'manual',
      createdAt: now,
    }
    this.db
      .query(
        `INSERT INTO jobs(id, kind, state, slots, priority, attempts, max_attempts, payload_json, retry_state_json,
           next_run_at, created_from, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        rec.id,
        rec.kind,
        rec.state,
        JSON.stringify(rec.slots),
        rec.priority,
        rec.attempts,
        rec.maxAttempts,
        JSON.stringify(rec.payload),
        JSON.stringify(rec.retryState),
        rec.nextRunAt,
        rec.createdFrom,
        rec.createdAt,
      )
    return rec
  }

  private mapJob(r: Record<string, unknown>): JobRecord {
    return {
      id: r.id as string,
      kind: r.kind as JobKind,
      state: r.state as JobState,
      slots: JSON.parse((r.slots as string) || '[]'),
      priority: Number(r.priority),
      attempts: Number(r.attempts),
      maxAttempts: Number(r.max_attempts),
      payload: JSON.parse((r.payload_json as string) || '{}'),
      retryState: JSON.parse((r.retry_state_json as string) || '{}'),
      nextRunAt: r.next_run_at as string,
      heartbeatAt: (r.heartbeat_at as string) ?? null,
      startedAt: (r.started_at as string) ?? null,
      finishedAt: (r.finished_at as string) ?? null,
      error: (r.error as string) ?? null,
      createdFrom: r.created_from as JobRecord['createdFrom'],
      createdAt: r.created_at as string,
    }
  }

  nextRunnableJob(busySlots: Set<string>, nowIso: string): JobRecord | null {
    const rows = this.db
      .query(
        `SELECT * FROM jobs WHERE state IN ('queued','paused') AND next_run_at <= ?
         ORDER BY priority ASC, next_run_at ASC LIMIT 64`,
      )
      .all(nowIso) as Array<Record<string, unknown>>
    for (const r of rows) {
      const job = this.mapJob(r)
      if (job.slots.some((s) => busySlots.has(s))) continue
      if (job.slots.includes('exclusive') && busySlots.size > 0) continue
      return job
    }
    return null
  }

  claimJob(id: string): JobRecord | null {
    const now = this.nowIso()
    const r = this.db
      .query(
        `UPDATE jobs SET state='running', started_at=COALESCE(started_at, ?), heartbeat_at=?, attempts=attempts+1
         WHERE id=? AND state IN ('queued','paused') RETURNING *`,
      )
      .get(now, now, id) as Record<string, unknown> | null
    return r ? this.mapJob(r) : null
  }

  heartbeatJob(id: string): void {
    this.db.query('UPDATE jobs SET heartbeat_at = ? WHERE id = ? AND state = ?').run(
      this.nowIso(),
      id,
      'running',
    )
  }

  saveJobProgress(id: string, patch: { retryState?: Record<string, unknown>; nextRunAt?: string; error?: string | null }): void {
    const j = this.getJob(id)
    if (!j) return
    this.db
      .query('UPDATE jobs SET retry_state_json=?, next_run_at=?, error=? WHERE id=?')
      .run(
        JSON.stringify(patch.retryState ?? j.retryState),
        patch.nextRunAt ?? j.nextRunAt,
        patch.error ?? j.error,
        id,
      )
  }

  finishJob(id: string, state: 'succeeded' | 'failed' | 'cancelled', error?: string | null): void {
    this.db
      .query('UPDATE jobs SET state=?, finished_at=?, error=? WHERE id=?')
      .run(state, this.nowIso(), error ?? null, id)
  }

  /** requeue with an ABSOLUTE next-run instant (caller derives it from the
   *  clock so virtual-time simulations back off correctly) */
  requeueJobAt(id: string, nextRunAtMs: number, error: string | null): void {
    this.db
      .query(
        `UPDATE jobs SET state='queued', next_run_at=?, error=? WHERE id=?`,
      )
      .run(new Date(nextRunAtMs).toISOString(), error, id)
  }

  pauseJob(id: string): void {
    this.db.query("UPDATE jobs SET state='paused' WHERE id=? AND state='running'").run(id)
  }

  resumeJob(id: string): void {
    this.db.query("UPDATE jobs SET state='queued', next_run_at=? WHERE id=? AND state='paused'").run(
      this.nowIso(),
      id,
    )
  }

  cancelJob(id: string): void {
    this.db.query("UPDATE jobs SET state='cancelled', finished_at=? WHERE id=? AND state IN ('queued','paused')").run(
      this.nowIso(),
      id,
    )
  }

  getJob(id: string): JobRecord | null {
    const r = this.db.query('SELECT * FROM jobs WHERE id = ?').get(id) as Record<string, unknown> | null
    return r ? this.mapJob(r) : null
  }

  listJobs(opts?: { limit?: number; state?: string; kind?: string }): JobRecord[] {
    const limit = opts?.limit ?? 50
    const rows = this.db.query('SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?').all(limit) as Array<
      Record<string, unknown>
    >
    let jobs = rows.map((r) => this.mapJob(r))
    if (opts?.state) jobs = jobs.filter((j) => j.state === opts.state)
    if (opts?.kind) jobs = jobs.filter((j) => j.kind === opts.kind)
    return jobs
  }

  /** boot-time recovery + stuck watchdog (spec 11.7): running jobs whose
   *  heartbeat is stale get failed + optionally requeued */
  staleRunningJobs(olderThanMs: Record<string, number>, nowMs: number): JobRecord[] {
    const rows = this.db.query("SELECT * FROM jobs WHERE state='running'").all() as Array<Record<string, unknown>>
    const out: JobRecord[] = []
    for (const r of rows) {
      const job = this.mapJob(r)
      const timeout = olderThanMs[job.kind] ?? 15 * 60_000
      const hb = job.heartbeatAt ? Date.parse(job.heartbeatAt) : job.startedAt ? Date.parse(job.startedAt) : 0
      if (nowMs - hb > timeout) out.push(job)
    }
    return out
  }

  // ── schedules ──
  upsertSchedule(s: { id: string; source: string; kind: string; value: string; enabled?: boolean }): void {
    this.db
      .query(
        `INSERT INTO schedules(id, source, kind, value, enabled) VALUES(?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET source=excluded.source, kind=excluded.kind, value=excluded.value, enabled=excluded.enabled`,
      )
      .run(s.id, s.source, s.kind, s.value, s.enabled === false ? 0 : 1)
  }

  listSchedules(): Array<{ id: string; source: string; kind: string; value: string; enabled: boolean; lastRunAt: string | null }> {
    return (
      this.db.query('SELECT * FROM schedules ORDER BY source, kind').all() as unknown as Array<
        Record<string, unknown>
      >
    ).map((r) => ({
      id: r.id as string,
      source: r.source as string,
      kind: r.kind as string,
      value: r.value as string,
      enabled: Number(r.enabled) === 1,
      lastRunAt: (r.last_run_at as string) ?? null,
    }))
  }

  markScheduleRun(id: string): void {
    this.db.query('UPDATE schedules SET last_run_at = ? WHERE id = ?').run(this.nowIso(), id)
  }

  // ── retention ──
  setRetentionPolicy(p: RetentionPolicy): void {
    this.db
      .query(
        `INSERT INTO retention(id, source, hourly_keep, hourly_window_days, daily_keep, daily_window_days,
           weekly_keep, monthly_keep, min_versions, grace_days, protected_tags_json, exempt_json, quota_warn_bytes, quota_max_bytes)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET source=excluded.source, hourly_keep=excluded.hourly_keep,
           hourly_window_days=excluded.hourly_window_days, daily_keep=excluded.daily_keep,
           daily_window_days=excluded.daily_window_days, weekly_keep=excluded.weekly_keep,
           monthly_keep=excluded.monthly_keep, min_versions=excluded.min_versions,
           grace_days=excluded.grace_days, protected_tags_json=excluded.protected_tags_json,
           exempt_json=excluded.exempt_json, quota_warn_bytes=excluded.quota_warn_bytes,
           quota_max_bytes=excluded.quota_max_bytes`,
      )
      .run(
        p.id,
        p.source,
        p.hourlyKeep,
        p.hourlyWindowDays,
        p.dailyKeep,
        p.dailyWindowDays,
        p.weeklyKeep,
        p.monthlyKeep,
        p.minVersions,
        p.graceDays,
        JSON.stringify(p.protectedTags),
        JSON.stringify(p.exemptSnapshotIds),
        p.quotaWarnBytes,
        p.quotaMaxBytes,
      )
  }

  listRetentionPolicies(): RetentionPolicy[] {
    return (
      this.db.query('SELECT * FROM retention ORDER BY source').all() as unknown as Array<Record<string, unknown>>
    ).map((r) => ({
      id: r.id as string,
      source: r.source as string,
      hourlyKeep: Number(r.hourly_keep),
      hourlyWindowDays: Number(r.hourly_window_days),
      dailyKeep: Number(r.daily_keep),
      dailyWindowDays: Number(r.daily_window_days),
      weeklyKeep: Number(r.weekly_keep),
      monthlyKeep: Number(r.monthly_keep),
      minVersions: Number(r.min_versions),
      graceDays: Number(r.grace_days),
      protectedTags: JSON.parse((r.protected_tags_json as string) || '[]'),
      exemptSnapshotIds: JSON.parse((r.exempt_json as string) || '[]'),
      quotaWarnBytes: (r.quota_warn_bytes as number) ?? null,
      quotaMaxBytes: (r.quota_max_bytes as number) ?? null,
    }))
  }

  retentionForSource(source: string): RetentionPolicy | null {
    return this.listRetentionPolicies().find((p) => p.source === source) ?? null
  }

  // ── drills (measured RPO/RTO, spec 16) ──
  recordDrill(d: {
    id: string
    scenario: string
    snapshotId?: string
    dataTypes?: string[]
    rpoSeconds?: number | null
    rtoSeconds?: number
    result: string
    detail?: Record<string, unknown>
  }): void {
    this.db
      .query(
        `INSERT INTO drills(id, ran_at, scenario, snapshot_id, data_types, rpo_seconds, rto_seconds, result, detail_json)
         VALUES(?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        d.id,
        this.nowIso(),
        d.scenario,
        d.snapshotId ?? null,
        JSON.stringify(d.dataTypes ?? []),
        d.rpoSeconds ?? null,
        d.rtoSeconds ?? null,
        d.result,
        JSON.stringify(d.detail ?? {}),
      )
  }

  listDrills(limit = 100): Array<Record<string, unknown>> {
    return this.db.query('SELECT * FROM drills ORDER BY ran_at DESC LIMIT ?').all(limit) as Array<Record<string, unknown>>
  }

  // ── events ──
  appendEvent(e: VaultEvent): void {
    this.db
      .query('INSERT INTO events(at, level, scope, code, message, data_json) VALUES(?,?,?,?,?,?)')
      .run(e.at, e.level, e.scope, e.code, e.message, e.data ? JSON.stringify(e.data) : null)
  }

  listEvents(limit = 100, level?: string): VaultEvent[] {
    const rows = (
      level
        ? this.db.query('SELECT * FROM events WHERE level = ? ORDER BY seq DESC LIMIT ?').all(level, limit)
        : this.db.query('SELECT * FROM events ORDER BY seq DESC LIMIT ?').all(limit)
    ) as Array<Record<string, unknown>>
    return rows.map((r) => ({
      at: r.at as string,
      level: r.level as EventLevel2,
      scope: r.scope as string,
      code: r.code as string,
      message: r.message as string,
      data: r.data_json ? JSON.parse(r.data_json as string) : undefined,
    }))
  }
}

type EventLevel2 = VaultEvent['level']

/** bun:sqlite transaction helper */
export function withTx<T>(store: MetaStore, fn: () => T): T {
  return store.db.transaction(fn)() as T
}
