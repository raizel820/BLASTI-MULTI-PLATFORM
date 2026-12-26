/**
 * BLASTI Vault - core type contracts.
 *
 * Architecture (spec 1): three separated layers.
 *
 *   Data Sources  ->  Backup Orchestrator  ->  Storage Providers
 *   (db adapters,       (scheduling, job        (local, google drive,
 *   media, logs,        queue, manifests,       s3/r2/s3-compatible,
 *   apps, configs)      encryption, retention)  azure blob, future)
 *
 * Nothing in this file may import from @blasti/* or from apps/api: the vault
 * must keep running (and restore!) when the BLASTI API is down (spec 12).
 *
 * Scope (user decision, 2026-12-24): server-side data on the VPS only.
 * Desktop/mobile client devices are OUT of scope - they keep their own data.
 */

// ─── Storage provider layer ────────────────────────────────────────────────

export type ProviderKind = 'local' | 'gdrive' | 's3' | 'azure'
// 's3' covers AWS S3, Cloudflare R2 and every S3-compatible endpoint
// (Backblaze B2, Minio, Wasabi, Scaleway, DO Spaces...) via endpoint+region.

export interface ProviderStat {
  size: number
  modifiedAt?: string
}

export interface ProviderInfo {
  kind: ProviderKind
  name: string
  usedBytes: number | null
  quotaBytes: number | null
  healthy: boolean
  detail: string
}

export interface PutOptions {
  size?: number
  contentType?: string
  /** local source file - lets providers re-read byte ranges for resumable
   *  and multipart retries without the caller re-opening a stream */
  sourceFile?: string
  /** resume state saved in the job retryState; providers that support
   *  resumable/multipart uploads read+rewrite this across attempts */
  resume?: ResumeSession
  onProgress?: (uploadedBytes: number, totalBytes: number) => void
  signal?: AbortSignal
}

export interface ResumeSession {
  kind: string
  /** provider opaque state (Drive session URI, S3 uploadId+parts, ...) */
  state: Record<string, unknown>
  /** bytes already accepted by the provider */
  uploadedBytes: number
}

export interface PutResult {
  bytes: number
  resume?: ResumeSession | null
}

export interface ProviderCaps {
  resumableUpload: boolean
  byteRange: boolean
  listing: boolean
  hardDelete: boolean
}

export interface StorageProvider {
  readonly kind: ProviderKind
  readonly name: string
  readonly caps: ProviderCaps
  /** auth + quota probe; throws with a readable message when credentials fail */
  info(): Promise<ProviderInfo>
  has(key: string): Promise<boolean>
  stat(key: string): Promise<ProviderStat | null>
  /** full-object stream */
  get(key: string): Promise<ReadableStream<Uint8Array>>
  /** byte range [start, end) inclusive-exclusive; requires caps.byteRange */
  getRange?(key: string, start: number, end: number): Promise<Uint8Array>
  put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, opts?: PutOptions): Promise<PutResult>
  del(key: string): Promise<void>
  list(prefix: string): Promise<Array<{ key: string; size: number; modifiedAt?: string }>>
}

// ─── Database adapter layer ────────────────────────────────────────────────

export type DbKind =
  | 'postgresql'
  | 'sqlite'
  | 'mysql'
  | 'mariadb'
  | 'mongodb'
  | 'redis'
  | 'mssql'

/** Registered capability per adapter (spec 2.7). 'no' values are honest
 *  registration - they are listed in the UI, never attempted blindly. */
export interface DbCapabilities {
  hotBackup: 'yes' | 'limited' | 'no'
  consistentSnapshot: 'yes' | 'limited' | 'no'
  incremental: 'yes' | 'wal-based' | 'no'
  pitr: 'yes' | 'requires-archiving' | 'no'
  nativeTool: string | null // e.g. 'pg_dump/pg_restore'
  firstBatch: boolean // true only for the two implemented engines
}

export interface DbInstanceInfo {
  kind: DbKind
  version: string
  serverString: string
  sizeBytes: number | null
  detail?: Record<string, unknown>
}

export interface DbVerifyExpectation {
  /** table -> row count recorded at backup time (postgres/sqlite logical) */
  tableCounts?: Record<string, number>
  /** file set that must exist (sqlite: db+wal+shm fingerprints) */
  fileFingerprints?: Array<{ path: string; sha256: string; size: number }>
  integrity?: boolean
}

export interface DbVerifyResult {
  ok: boolean
  checks: Array<{ name: string; ok: boolean; detail?: string }>
  tableCounts?: Record<string, number>
}

export interface DbRestoreOptions {
  /** prechecks refuse a restore when the live engine major version is older
   *  than the one recorded in the backup, or the schema fingerprint differs
   *  and strictSchema is set (spec 2.8, 12) */
  strictSchema?: boolean
  /** drop existing data before replay (full restore) */
  replaceExisting?: boolean
  /** run inside a temp database / directory first, then swap (spec 12) */
  viaTemp?: boolean
}

export interface DbAdapter {
  readonly kind: DbKind
  readonly label: string
  readonly caps: DbCapabilities
  /** reachability + version probe; returns null when not configured */
  detect(): Promise<DbInstanceInfo | null>
  /** consistent snapshot artifact(s) written under stagingDir */
  snapshot(stagingDir: string): Promise<DbSnapshotArtifact>
  /** verify a snapshot artifact BEFORE marking the snapshot COMPLETE (spec 3) */
  verifyArtifact(artifact: DbSnapshotArtifact, expect: DbVerifyExpectation): Promise<DbVerifyResult>
  /** pre-restore compatibility check against the LIVE engine */
  precheckRestore(artifact: DbSnapshotArtifact, options: DbRestoreOptions): Promise<DbVerifyResult>
  /** restore; must be atomic - a failure leaves the live db untouched */
  restore(artifact: DbSnapshotArtifact, options: DbRestoreOptions): Promise<{ restoredTables?: Record<string, number>; detail?: Record<string, unknown> }>
}

export interface DbSnapshotArtifact {
  /** single logical dump artifact (content-addressed like every blob) */
  file: string // absolute path on staging
  format: 'blasti-logical-json' | 'native-dump' | 'file-copy'
  sha256: string // plaintext sha256
  bytes: number
  /** dbKind/dbVersion/tableCounts/schemaFingerprint/pitr/insertOrder live here */
  meta: Record<string, unknown>
}

// ─── Snapshot / manifest (spec 8) ──────────────────────────────────────────

export type SnapshotTrigger = 'scheduled' | 'manual' | 'pre-restore' | 'bootstrap'
export type SnapshotStatus = 'creating' | 'complete' | 'partial' | 'failed'
export type ComponentStatus = 'complete' | 'partial' | 'failed' | 'skipped'

export interface BlobRefEntry {
  hash: string
  bytes: number // plaintext size
  ctBytes: number // ciphertext size
  keyId: string
  logicalPath?: string // media tree path (files source only)
  mtimeMs?: number
}

export interface ManifestComponent {
  id: string // 'db:primary' | 'media' | 'logs:api' | 'apps' | 'configs'
  type: 'database' | 'files' | 'logs' | 'apps' | 'configs'
  source: string
  status: ComponentStatus
  critical: boolean // critical components must verify or snapshot != COMPLETE
  blobs: BlobRefEntry[]
  meta: Record<string, unknown>
  error?: string
}

export interface SnapshotManifest {
  manifestVersion: 1
  id: string
  createdAt: string // ISO
  trigger: SnapshotTrigger
  status: SnapshotStatus
  label: string
  appVersion: string
  host: { name: string; platform: string }
  encryption: { alg: 'AES-256-GCM'; keyId: string; frameFormat: 'BLASTI-ENC-1' }
  components: ManifestComponent[]
  totals: { blobs: number; plainBytes: number; ctBytes: number }
  /** snapshots this one depends on (incremental lineage; media dedup spans
   *  all snapshots via the refcount index, so lineage stays informational) */
  dependsOn: string[]
  providers: Array<{ name: string; kind: ProviderKind; uploadedAt?: string; verified?: boolean; error?: string }>
  notes?: Record<string, unknown>
}

// ─── Job queue (spec 11) ───────────────────────────────────────────────────

export type JobKind =
  | 'backup'
  | 'restore'
  | 'push'
  | 'gc'
  | 'verify-provider'
  | 'bootstrap'
  | 'prune'
  | 'verify'

export type JobState = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'paused'

/** Slot system: a job holds its slots while running. 'exclusive' conflicts
 *  with everything (restore/gc/prune/bootstrap must never overlap backups). */
export interface JobRecord {
  id: string
  kind: JobKind
  state: JobState
  slots: string[]
  priority: number // lower runs first
  attempts: number
  maxAttempts: number
  payload: Record<string, unknown>
  retryState: Record<string, unknown> // provider resume sessions, offsets...
  nextRunAt: string
  heartbeatAt: string | null
  startedAt: string | null
  finishedAt: string | null
  error: string | null
  createdFrom: 'scheduler' | 'manual' | 'recovery' | 'boot'
  createdAt: string
}

// ─── Retention (spec 9) ────────────────────────────────────────────────────

export interface RetentionPolicy {
  id: string
  source: string // 'db' | 'media' | 'logs:<type>' | 'apps' | 'configs' | '*'
  hourlyKeep: number
  hourlyWindowDays: number
  dailyKeep: number
  dailyWindowDays: number
  weeklyKeep: number
  monthlyKeep: number
  /** never delete while fewer than minVersions snapshots exist */
  minVersions: number
  /** deleted user media: blobs stay referenced at least this long (>=30) */
  graceDays: number
  protectedTags: string[]
  exemptSnapshotIds: string[]
  quotaWarnBytes: number | null
  quotaMaxBytes: number | null
}

// ─── Sources ───────────────────────────────────────────────────────────────

export type SourceKind = 'database' | 'files' | 'logs' | 'apps' | 'configs'

export interface SourceConfig {
  name: string
  kind: SourceKind
  enabled: boolean
  /** per-source editable schedule (spec 9.1, 11.1) */
  schedule: {
    hourlyMinute?: number | null // run at :mm every hour
    dailyAt?: string | null // 'HH:mm'
    weeklyOn?: string | null // 'Mon 03:00' .. 'Sun'
    monthlyOn?: string | null // '01 04:00' (dom hh:mm)
  }
  options: Record<string, unknown> // source specific
}

export interface SourceCollector {
  readonly kind: SourceKind
  readonly name: string
  /** produce component artifacts into staging; returns manifest component
   *  (status may be partial/failed-noncritical - callers isolate failures) */
  collect(ctx: CollectContext): Promise<ManifestComponent>
  /** restore this component from its blobs; filter optionally narrows the
   *  set of logical paths (selective restore, spec 4.13) */
  restore?(ctx: RestoreContext, component: ManifestComponent, filter?: (logicalPath: string) => boolean): Promise<{ restored: number; detail?: Record<string, unknown> }>
}

export interface CollectContext {
  snapshotId: string
  stagingDir: string
  clockNow: Date
  /** encrypt + register a staging artifact as a blob, returns ref entry */
  seal: SealFn
  log: (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void
}

export type SealFn = (
  file: string,
  opts: { componentId: string; contentKind: string; logicalPath?: string; mtimeMs?: number; meta?: Record<string, unknown> },
) => Promise<BlobRefEntry & { deduped?: boolean; objectKey?: string }>

export interface RestoreContext {
  targetRoot: string
  dryRun: boolean
  /** fetch + decrypt a blob by hash; returns plaintext stream to a temp file */
  materialize: (hash: string, destFile: string) => Promise<{ bytes: number }>
  log: (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) => void
}

// ─── Events / audit (spec 10.9, 13) ────────────────────────────────────────

export type EventLevel = 'debug' | 'info' | 'warn' | 'error' | 'audit'

export interface VaultEvent {
  seq?: number
  at: string
  level: EventLevel
  scope: string
  code: string
  message: string
  data?: Record<string, unknown>
}

// ─── Vault configuration ───────────────────────────────────────────────────

export interface VaultPaths {
  dataDir: string // vault.db, staging, manifests, events.jsonl
  keysDir: string // OUTSIDE dataDir (spec 10.5) - never backed up
  stagingDir: string
  manifestDir: string
}

export interface VaultSettings {
  hostLabel: string
  apiPort: number
  apiTokenHash: string | null // sha256 of the admin bearer token
  minIndependentCopies: number
  maxParallelBackups: number
  stuckTimeoutMs: Record<string, number> // per job kind
  backoffBaseMs: number
  backoffMaxMs: number
  notificationWebhookUrl: string | null
  encryption: { enabled: boolean; keyId: string | null; escrowEnabled: boolean }
}
