/**
 * Backup Orchestrator (spec 1.3): the central layer that owns scheduling,
 * snapshot building, encryption sealing, provider fan-out, restore drills
 * and garbage collection. Every data flow goes through it - sources and
 * providers are pluggable behind the interfaces in core/types.ts.
 *
 * Guarantees implemented here:
 *  - upload happens only AFTER encryption (spec 10.1);
 *  - create-time verification gates the COMPLETE status (spec 3.6);
 *  - a failing logs component never fails the snapshot (spec 5.8);
 *  - failed pushes keep local copies + pending upload history that a later
 *    push job completes when the network returns (spec 11.8/11.9);
 *  - restore prechecks verify ALL components before touching live data
 *    (spec 12.2), with a pre-restore safety snapshot (12.5) and atomic db
 *    swap (12.7);
 *  - measured RPO/RTO from every restore drill is recorded (spec 16).
 */
import fs from 'node:fs'
import path from 'node:path'
import type { Clock } from '../core/clock'
import { EventBus } from '../core/events'
import { newSnapshotId } from '../core/ids'
import type {
  BlobRefEntry,
  CollectContext,
  JobRecord,
  ManifestComponent,
  ResumeSession,
  SealFn,
  SnapshotManifest,
  StorageProvider,
  VaultPaths,
  VaultSettings,
} from '../core/types'
import { humanBytes, mkdirp, atomicWriteJson, removeDir, sha256File, sha256Stream } from '../core/util'
import type { MetaStore } from '../meta/store'
import { CipherEngine } from '../crypto/cipher'
import type { KeyStore } from '../crypto/keys'
import { ProviderRegistry } from '../providers/registry'
import type { AdapterRegistry } from '../adapters/registry'
import type { SourceRegistry } from '../sources/registry'
import { JobQueue } from './queue'
import { RetentionEngine } from './retention'

export interface OrchestratorOptions {
  paths: VaultPaths
  store: MetaStore
  keys: KeyStore
  cipher: CipherEngine
  providers: ProviderRegistry
  adapters: AdapterRegistry
  sources: SourceRegistry
  clock: Clock
  bus: EventBus
  settings: () => VaultSettings
  repoRoot: string
}

const OBJECT_BLOB_KEY = (hash: string) => `blobs/${hash.slice(0, 2)}/${hash}.be1`

export class Orchestrator {
  readonly queue: JobQueue
  readonly retention: RetentionEngine
  private opts: OrchestratorOptions
  private stopped = false
  private timer: ReturnType<typeof setInterval> | null = null

  constructor(opts: OrchestratorOptions) {
    this.opts = opts
    this.retention = new RetentionEngine(opts.store, opts.providers, opts.clock, opts.bus)
    this.queue = new JobQueue(opts.store, opts.clock, opts.bus, opts.settings)
    this.queue.register('backup', (job, hb, prog) => this.runBackupJob(job, hb, prog))
    this.queue.register('push', (job, hb, prog) => this.runPushJob(job, hb, prog))
    this.queue.register('restore', (job, hb, prog) => this.runRestoreJob(job, hb, prog))
    this.queue.register('gc', (job, hb, prog) => this.runGcJob(job, hb, prog))
    this.queue.register('verify-provider', (job, hb, prog) => this.runVerifyProviderJob(job, hb, prog))
    this.queue.register('prune', (job, hb, prog) => this.runGcJob(job, hb, prog))
  }

  private get store(): MetaStore {
    return this.opts.store
  }
  private get bus(): EventBus {
    return this.opts.bus
  }
  private get clockNow(): Date {
    return this.opts.clock.now()
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  start(intervalMs = 15_000): void {
    this.timer = setInterval(() => {
      void this.tick().catch((e) => this.bus.error('orchestrator', 'tick.error', String(e)))
    }, intervalMs)
    void this.tick()
  }

  stop(): void {
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.queue.stop()
  }

  /** scheduler evaluation + queue pump + watchdog (one consistent tick) */
  async tick(): Promise<void> {
    if (this.stopped) return
    this.queue.reapStuck()
    this.evaluateSchedules()
    await this.queue.pump()
  }

  // ── scheduler (spec 11.1: per-source independent schedules) ─────────────

  evaluateSchedules(): void {
    const now = this.clockNow
    for (const sched of this.store.listSchedules()) {
      if (!sched.enabled) continue
      const source = this.opts.sources.all().find((s) => s.name === sched.source)
      if (!source || !source.enabled) continue
      if (this.isScheduleDue(sched.kind, sched.value, sched.lastRunAt, now)) {
        this.store.markScheduleRun(sched.id)
        const hasPending = this.store
          .listJobs({ state: 'queued', limit: 200 })
          .some((j) => j.kind === 'backup' && (j.payload as { source?: string }).source === sched.source)
        if (!hasPending) {
          this.queue.enqueue({
            kind: 'backup',
            payload: { source: sched.source, trigger: 'scheduled', scheduleId: sched.id },
            createdFrom: 'scheduler',
          })
          this.bus.info('scheduler', 'backup.due', `scheduled backup for ${sched.source}`, { source: sched.source })
        }
      }
    }
  }

  /** due = a scheduled instant crossed within (lastRun, now]. Handles clock
   *  jumps of any size (VPS downtime, virtual clocks) instead of comparing
   *  wall-clock fields, so an hourly job skipped during downtime fires once
   *  when the VPS comes back (spec 11). */
  private isScheduleDue(kind: string, value: string, lastRunAt: string | null, now: Date): boolean {
    const lastMs = lastRunAt ? Date.parse(lastRunAt) : 0
    const nowMs = now.getTime()
    const pad = (n: number) => String(n).padStart(2, '0')

    const crossed = (instants: number[]): boolean =>
      instants.some((t) => t <= nowMs && t > lastMs)

    switch (kind) {
      case 'hourly': {
        const minute = Number(value)
        const instants: number[] = []
        for (let h = 0; h <= 26; h++) {
          const d = new Date(nowMs - h * 3600_000)
          instants.push(new Date(d.getFullYear(), d.getMonth(), d.getDate(), d.getHours(), minute, 0, 0).getTime())
        }
        return crossed(instants)
      }
      case 'daily': {
        const [hh, mm] = value.split(':').map(Number)
        const instants: number[] = []
        for (let d = 0; d <= 32; d++) {
          const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - d, hh, mm, 0, 0)
          instants.push(day.getTime())
        }
        return crossed(instants)
      }
      case 'weekly': {
        const [day, time] = value.split(' ')
        const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
        const target = days.indexOf(day)
        if (target < 0) return false
        const [hh, mm] = time.split(':').map(Number)
        const instants: number[] = []
        for (let d = 0; d <= 70; d++) {
          const dayDate = new Date(now.getFullYear(), now.getMonth(), now.getDate() - d)
          if (dayDate.getDay() !== target) continue
          instants.push(new Date(dayDate.getFullYear(), dayDate.getMonth(), dayDate.getDate(), hh, mm, 0, 0).getTime())
        }
        return crossed(instants)
      }
      case 'monthly': {
        const [dom, time] = value.split(' ')
        const [hh, mm] = time.split(':').map(Number)
        const instants: number[] = []
        for (let m = 0; m <= 13; m++) {
          const d = new Date(now.getFullYear(), now.getMonth() - m, Number(dom), hh, mm, 0, 0)
          if (d.getDate() !== Number(dom)) continue // month without that day
          instants.push(d.getTime())
        }
        return crossed(instants)
      }
      default:
        return false
    }
  }

  // ── sealing: hash -> dedup -> encrypt -> local provider (spec 10.1) ──────

  private sealFn(snapshotId: string): SealFn {
    return async (file, opts) => {
      const plainSha256 = await sha256File(file)
      const local = this.opts.providers.byName('local') ?? this.opts.providers.enabled().find((p) => p.kind === 'local')
      if (!local) throw new Error('no local storage provider configured - refusing to leave data unencrypted on staging')
      const existing = this.store.blob(plainSha256)

      // DEDUP only when the content is actually still recoverable: at least
      // one healthy local copy must exist (a vanished/corrupted copy must
      // never silently skip re-upload - the audited shared-file class of bug)
      let localCopyHealthy = false
      if (existing) {
        const localCopy = this.store.blobCopies(plainSha256).find((c) => c.provider === local.name)
        localCopyHealthy = localCopy ? await local.has(localCopy.key) : false
      }

      if (existing && localCopyHealthy) {
        this.store.addBlobRef({
          hash: plainSha256,
          size: existing.size,
          ctSize: existing.ctSize,
          keyId: existing.keyId,
          contentKind: opts.contentKind,
          snapshotId,
          componentId: opts.componentId,
          logicalPath: opts.logicalPath,
          mtimeMs: opts.mtimeMs,
        })
        if (opts.logicalPath) {
          this.store.addMediaHistory({
            logicalPath: opts.logicalPath,
            hash: plainSha256,
            snapshotId,
            op: 'ref',
            at: this.clockNow.toISOString(),
          })
        }
        return { hash: plainSha256, bytes: existing.size, ctBytes: existing.ctSize, keyId: existing.keyId, deduped: true, logicalPath: opts.logicalPath, mtimeMs: opts.mtimeMs }
      }

      // new content OR lost local copy: encrypt locally, then store locally
      const sealed = await this.opts.cipher.sealFile(file, path.join(this.opts.paths.stagingDir, `seal-${snapshotId}`, path.basename(file)))
      const objectKey = OBJECT_BLOB_KEY(plainSha256)
      const ctFile = `${path.join(this.opts.paths.stagingDir, `seal-${snapshotId}`, path.basename(file))}.be1`
      await local.put(objectKey, fs.createReadStream(ctFile) as unknown as ReadableStream<Uint8Array>, {
        size: sealed.ctBytes,
        sourceFile: ctFile,
        contentType: 'application/octet-stream',
      })
      this.store.registerBlobCopy(plainSha256, local.name, objectKey, this.clockNow.toISOString(), sealed.ctSha256)
      this.store.addProviderUsage(local.name, sealed.ctBytes)
      this.store.addBlobRef({
        hash: plainSha256,
        size: sealed.plainBytes,
        ctSize: sealed.ctBytes,
        keyId: sealed.keyId,
        contentKind: opts.contentKind,
        snapshotId,
        componentId: opts.componentId,
        logicalPath: opts.logicalPath,
        mtimeMs: opts.mtimeMs,
      })
      if (opts.logicalPath) {
        this.store.addMediaHistory({
          logicalPath: opts.logicalPath,
          hash: plainSha256,
          snapshotId,
          op: 'add',
          at: this.clockNow.toISOString(),
        })
      }
      try {
        fs.rmSync(path.dirname(ctFile), { recursive: true, force: true })
      } catch {
        /* cleanup best-effort */
      }
      return { hash: plainSha256, bytes: sealed.plainBytes, ctBytes: sealed.ctBytes, keyId: sealed.keyId, deduped: false, objectKey, logicalPath: opts.logicalPath, mtimeMs: opts.mtimeMs }
    }
  }

  // ── backup job ───────────────────────────────────────────────────────────

  private async runBackupJob(
    job: Pick<JobRecord, 'payload'>,
    heartbeat: () => void,
    reportProgress: (retryState: Record<string, unknown>) => void,
  ): Promise<void> {
    void reportProgress
    const payload = job.payload as { source?: string; trigger?: SnapshotManifest['trigger']; label?: string }
    const sourceFilter = payload.source ?? 'all'
    const snapshotId = newSnapshotId()
    const staging = path.join(this.opts.paths.stagingDir, snapshotId)
    mkdirp(staging)
    const startedAt = this.clockNow
    this.bus.info('backup', 'snapshot.start', `snapshot ${snapshotId} for ${sourceFilter} starting`, { snapshotId, source: sourceFilter })

    const manifest: SnapshotManifest = {
      manifestVersion: 1,
      id: snapshotId,
      createdAt: startedAt.toISOString(),
      trigger: payload.trigger ?? 'manual',
      status: 'creating',
      label: payload.label ?? `Backup ${sourceFilter}`,
      appVersion: this.appVersion(),
      host: this.hostInfo(),
      encryption: { alg: 'AES-256-GCM', keyId: this.opts.keys.currentKeyId() ?? 'none', frameFormat: 'BLASTI-ENC-1' },
      components: [],
      totals: { blobs: 0, plainBytes: 0, ctBytes: 0 },
      dependsOn: [],
      providers: this.opts.providers.enabled().map((p) => ({ name: p.name, kind: p.kind })),
    }

    const seal = this.sealFn(snapshotId)
    const log = (level: 'info' | 'warn' | 'error', message: string, data?: Record<string, unknown>) =>
      this.bus.emit(level, 'backup', level === 'error' ? 'source.error' : 'source.log', message, { snapshotId, ...data })

    const enabledSources = this.opts.sources.all().filter((s) => s.enabled && (sourceFilter === 'all' || s.name === sourceFilter))
    if (enabledSources.length === 0) throw new Error(`no enabled source matches filter: ${sourceFilter}`)

    for (const source of enabledSources) {
      heartbeat()
      try {
        if (source.kind === 'database') {
          const adapterKind = (source.options as { adapter?: string }).adapter ?? 'postgresql'
          const adapter = this.opts.adapters.get(adapterKind)
          if (!adapter) throw new Error(`adapter not found: ${adapterKind}`)
          const artifact = await adapter.snapshot(staging)
          const verify = await adapter.verifyArtifact(artifact, { tableCounts: (artifact.meta.tableCounts as Record<string, number>) ?? {} })
          const ref = await seal(artifact.file, { componentId: source.name, contentKind: 'db' })
          const component: ManifestComponent = {
            id: source.name,
            type: 'database',
            source: source.name,
            status: verify.ok ? 'complete' : 'failed',
            critical: true,
            blobs: [ref],
            meta: {
              format: artifact.format,
              dbKind: adapter.kind,
              dbVersion: artifact.meta.dbVersion,
              tableCounts: artifact.meta.tableCounts,
              schemaFingerprint: artifact.meta.schemaFingerprint,
              pitr: artifact.meta.pitr,
              verify,
            },
          }
          if (!verify.ok) component.error = `verification failed: ${verify.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join('; ')}`
          manifest.components.push(component)
        } else {
          const collector = this.opts.sources.collector(source.name)
          if (!collector) throw new Error(`no collector for source ${source.name}`)
          const ctx: CollectContext = {
            snapshotId,
            stagingDir: staging,
            clockNow: this.clockNow,
            seal,
            log,
          }
          const component = await collector.collect(ctx)
          manifest.components.push(component)
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err)
        this.bus.error('backup', 'source.failed', `source ${source.name} failed: ${message}`, { snapshotId })
        manifest.components.push({
          id: source.name,
          type: source.kind,
          source: source.name,
          status: 'failed',
          critical: source.kind !== 'logs',
          blobs: [],
          meta: {},
          error: message,
        })
      }
    }

    // status gate (spec 3.6): COMPLETE only when every CRITICAL component
    // collected + verified; partial is usable but flagged; failed is dead
    const criticalFailed = manifest.components.filter((c) => c.critical && c.status !== 'complete')
    manifest.status = criticalFailed.length > 0 ? (manifest.components.every((c) => c.status === 'failed') ? 'failed' : 'partial') : 'complete'
    for (const c of manifest.components) {
      manifest.totals.blobs += c.blobs.length
      manifest.totals.plainBytes += c.blobs.reduce((a, b) => a + b.bytes, 0)
      manifest.totals.ctBytes += c.blobs.reduce((a, b) => a + b.ctBytes, 0)
    }

    if (manifest.status === 'failed') {
      this.store.insertSnapshot(manifest, null)
      this.store.updateSnapshotStatus(snapshotId, 'failed', manifest)
      this.bus.error('backup', 'snapshot.failed', `snapshot ${snapshotId} FAILED - no component usable`, { snapshotId })
      throw new Error(`snapshot ${snapshotId} failed: ${criticalFailed.map((c) => c.error ?? c.id).join('; ')}`)
    }

    // register + persist manifest (meta db = authoritative, file = portable)
    this.store.insertSnapshot(manifest, null)
    atomicWriteJson(path.join(this.opts.paths.manifestDir, `${snapshotId}.json`), manifest)
    this.store.updateSnapshotStatus(snapshotId, manifest.status, manifest)
    const durationMs = this.clockNow.getTime() - startedAt.getTime()
    this.bus.info(
      'backup',
      'snapshot.sealed',
      `snapshot ${snapshotId} ${manifest.status}: ${manifest.totals.blobs} blobs, ${humanBytes(manifest.totals.plainBytes)} plain / ${humanBytes(manifest.totals.ctBytes)} encrypted, ${durationMs}ms`,
      { snapshotId, status: manifest.status, totals: manifest.totals },
    )

    // remote push jobs (local provider already has every blob) (spec 11.9).
    // A misconfigured/remote-broken provider NEVER fails a locally-complete
    // backup - the local copy is safe and the push retries when fixed.
    for (const p of this.remoteProvidersSafe()) {
      this.queue.enqueue({
        kind: 'push',
        payload: { snapshotId, provider: p.name },
        createdFrom: 'scheduler',
        maxAttempts: 8,
      })
    }

    // portable encrypted vault state (bootstrap source of truth)
    await this.pushVaultState()

    removeDir(staging)
  }

  /** remote providers that actually build; broken configs are isolated with
   *  a clear error - the backup itself is already safe locally */
  private remoteProvidersSafe(): StorageProvider[] {
    const out: StorageProvider[] = []
    for (const row of this.store.allProviders()) {
      if (!row.enabled || row.kind === 'local') continue
      try {
        out.push(this.opts.providers.build(row))
      } catch (err) {
        this.bus.error('backup', 'provider.unusable', `provider ${row.name} unusable: ${err instanceof Error ? err.message : String(err)} - local copies stay safe; fix the provider config to resume pushes`, { provider: row.name })
      }
    }
    return out
  }

  // ── push job (per snapshot per provider, resumable, spec 7.7/11.9) ──────

  private async runPushJob(
    job: Pick<JobRecord, 'id' | 'payload' | 'retryState'>,
    heartbeat: () => void,
    reportProgress: (retryState: Record<string, unknown>) => void,
  ): Promise<void> {
    const payload = job.payload as { snapshotId: string; provider: string }
    const provider = this.opts.providers.byName(payload.provider)
    if (!provider) throw new Error(`provider ${payload.provider} not available/enabled`)
    const manifest = this.store.snapshotManifest(payload.snapshotId)
    if (!manifest) throw new Error(`snapshot ${payload.snapshotId} not found`)
    const local = this.opts.providers.byName('local') ?? this.opts.providers.enabled().find((p) => p.kind === 'local')
    if (!local) throw new Error('no local provider to read ciphertext from')

    const retryState = (job.retryState ?? {}) as { uploads?: Record<string, { key: string; resume?: unknown }> }
    retryState.uploads ??= {}
    const quota = (await this.retention.checkQuotas()).find((q) => q.provider === provider.name)
    if (quota?.exceeded) throw new Error(`provider ${provider.name} quota exceeded - push deferred`)

    let uploaded = 0
    const allBlobs = manifest.components.flatMap((c) => c.blobs)
    for (const blob of allBlobs) {
      heartbeat()
      const objectKey = OBJECT_BLOB_KEY(blob.hash)
      const already = this.store.blobCopies(blob.hash).some((c) => c.provider === provider.name)
      if (already) continue
      // pull ciphertext from local provider to a temp file (providers re-read
      // ranges from it for resumable retries - spec 7.7)
      const ctStream = await local.get(objectKey)
      const tmpFile = path.join(this.opts.paths.stagingDir, `push-${job.id}`, `${blob.hash}.be1`)
      await streamToFileWithProgress(ctStream, tmpFile)
      // verify the local ciphertext before propagating it (never replicate a
      // corrupt copy - spec 13.3)
      const localCopy = this.store.blobCopies(blob.hash).find((c) => c.provider === local.name)
      if (localCopy?.ctSha256) {
        const actual = await sha256File(tmpFile)
        if (actual !== localCopy.ctSha256) {
          throw new Error(`local ciphertext of ${blob.hash.slice(0, 12)}… failed integrity check - NOT propagating corruption`)
        }
      }
      const res = await provider.put(objectKey, fs.createReadStream(tmpFile) as unknown as ReadableStream<Uint8Array>, {
        size: blob.ctBytes,
        sourceFile: tmpFile,
        contentType: 'application/octet-stream',
        resume: (retryState.uploads[blob.hash]?.resume as ResumeSession | undefined) ?? undefined,
        onProgress: (done, total) => {
          if (done % (8 * 1024 * 1024) < 8 * 1024 * 1024) heartbeat()
          void total
        },
      })
      // verify then register (spec 7.5)
      const stat = await provider.stat(objectKey)
      if (!stat || stat.size !== blob.ctBytes) {
        throw new Error(`provider ${provider.name} upload verification failed for ${blob.hash.slice(0, 12)} (stat ${stat?.size ?? 'null'} != ${blob.ctBytes})`)
      }
      this.store.registerBlobCopy(blob.hash, provider.name, objectKey, this.clockNow.toISOString(), await sha256File(tmpFile))
      this.store.addProviderUsage(provider.name, blob.ctBytes)
      retryState.uploads[blob.hash] = { key: objectKey, resume: res.resume ?? null }
      reportProgress(retryState)
      uploaded++
      try {
        fs.rmSync(path.dirname(tmpFile), { recursive: true, force: true })
      } catch {
        /* best effort */
      }
    }

    // snapshot manifest (encrypted) + vault state (encrypted)
    await this.uploadManifestTo(provider, manifest)
    await this.uploadVaultStateTo(provider)
    this.store.setSnapshotProviderStatus(payload.snapshotId, provider.name, 'uploaded')
    manifest.providers = manifest.providers.map((p) =>
      p.name === provider.name ? { ...p, uploadedAt: this.clockNow.toISOString(), verified: true } : p,
    )
    this.store.updateSnapshotStatus(payload.snapshotId, manifest.status, manifest)
    this.bus.info('push', 'push.done', `pushed ${uploaded} new blobs of ${payload.snapshotId} to ${provider.name}`, {
      snapshotId: payload.snapshotId,
      provider: provider.name,
      uploaded,
    })
  }

  private async uploadManifestTo(provider: NonNullable<ReturnType<ProviderRegistry['byName']>>, manifest: SnapshotManifest): Promise<void> {
    const bytes = await this.opts.cipher.sealBytes(Buffer.from(JSON.stringify(manifest), 'utf8'))
    await provider.put(`snapshots/${manifest.id}/manifest.json`, new Uint8Array(bytes), {
      contentType: 'application/octet-stream',
    })
    this.store.setSnapshotProviderStatus(manifest.id, provider.name, 'uploaded')
  }

  /** encrypted vault-state: the bootstrap source of truth (spec 12.10) */
  async buildVaultState(): Promise<Record<string, unknown>> {
    const snapshots = this.store.listSnapshots({ limit: 5000 }).map((m) => ({
      id: m.id,
      createdAt: m.createdAt,
      status: m.status,
      components: m.components.map((c) => ({ id: c.id, type: c.type, status: c.status, blobs: c.blobs.length })),
      keyId: m.encryption.keyId,
    }))
    return {
      stateVersion: 1,
      exportedAt: this.clockNow.toISOString(),
      host: this.hostInfo(),
      appVersion: this.appVersion(),
      keyIds: this.opts.keys.listKeyIds(),
      currentKeyId: this.opts.keys.currentKeyId(),
      minIndependentCopies: this.opts.settings().minIndependentCopies,
      snapshots,
    }
  }

  async pushVaultState(): Promise<void> {
    const state = await this.buildVaultState()
    atomicWriteJson(path.join(this.opts.paths.dataDir, 'vault-state.json'), state)
    const bytes = await this.opts.cipher.sealBytes(Buffer.from(JSON.stringify(state), 'utf8'))
    const local = this.opts.providers.byName('local') ?? this.opts.providers.enabled().find((p) => p.kind === 'local')
    for (const provider of [local, ...this.remoteProvidersSafe()].filter(Boolean) as NonNullable<ReturnType<ProviderRegistry['byName']>>[]) {
      try {
        await provider.put('state/vault-state.json', new Uint8Array(bytes), { contentType: 'application/octet-stream' })
      } catch (err) {
        this.bus.warn('push', 'state.failed', `vault state push to ${provider.name} deferred`, {
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  }

  private async uploadVaultStateTo(provider: NonNullable<ReturnType<ProviderRegistry['byName']>>): Promise<void> {
    const state = await this.buildVaultState()
    const bytes = await this.opts.cipher.sealBytes(Buffer.from(JSON.stringify(state), 'utf8'))
    await provider.put('state/vault-state.json', new Uint8Array(bytes), { contentType: 'application/octet-stream' })
  }

  // ── materialize: provider copy -> decrypt -> verify (spec 12.2) ─────────

  async materialize(hash: string, dest: string, expectPlainSha256?: string, expectPlainBytes?: number): Promise<{ bytes: number; source: string }> {
    const copies = this.store.blobCopies(hash)
    if (copies.length === 0) throw new Error(`blob ${hash} has no registered copy`)
    const errors: string[] = []
    for (const copy of copies) {
      const provider = this.opts.providers.byName(copy.provider)
      if (!provider) continue
      try {
        const tmp = path.join(this.opts.paths.stagingDir, `mat-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.ct`)
        const stream = await provider.get(copy.key)
        await streamToFileWithProgress(stream, tmp)
        const res = this.opts.cipher.openFile(tmp, dest, { expectPlainSha256: expectPlainSha256 ?? hash, expectPlainBytes })
        fs.rmSync(tmp, { force: true })
        return { bytes: res.plainBytes, source: copy.provider }
      } catch (err) {
        errors.push(`${copy.provider}: ${err instanceof Error ? err.message : String(err)}`)
        // CORRUPTION FAILOVER: try the next provider copy (spec 15.9)
      }
    }
    throw new Error(`blob ${hash.slice(0, 12)}… unusable from all ${copies.length} copies: ${errors.join(' | ')}`)
  }

  // ── restore job (spec 12) ────────────────────────────────────────────────

  private async runRestoreJob(
    job: Pick<JobRecord, 'payload'>,
    heartbeat: () => void,
    _reportProgress: (retryState: Record<string, unknown>) => void,
  ): Promise<void> {
    void _reportProgress
    const startedWall = Date.now()
    const payload = job.payload as {
      snapshotId: string
      components?: string[] | 'all'
      mediaRoot?: string
      configsRoot?: string
      incidentAt?: string
      skipSafetySnapshot?: boolean
      dryRun?: boolean
      filterPath?: string
    }
    const manifest = this.store.snapshotManifest(payload.snapshotId)
    if (!manifest) throw new Error(`snapshot ${payload.snapshotId} not found`)
    if (manifest.status === 'failed') throw new Error('refusing to restore a FAILED snapshot')

    // PRECHECKS (spec 12.2): every requested component verified first
    const wanted = payload.components ?? 'all'
    const components = manifest.components.filter((c) => wanted === 'all' || wanted.includes(c.id))
    const missing: string[] = []
    for (const c of components) {
      for (const blob of c.blobs) {
        const copies = this.store.blobCopies(blob.hash)
        if (copies.length === 0) missing.push(`${c.id}:${blob.hash.slice(0, 12)}`)
        heartbeat()
      }
    }
    if (missing.length > 0) throw new Error(`restore precheck FAILED - missing blob copies: ${missing.join(', ')}`)

    const dbComponents = components.filter((c) => c.type === 'database')
    for (const c of dbComponents) {
      const adapterKind = (c.meta.dbKind as string) ?? 'postgresql'
      const adapter = this.opts.adapters.get(adapterKind)
      if (!adapter) throw new Error(`adapter ${adapterKind} unavailable for restore`)
      const artifact = this.artifactFromManifest(manifest, c)
      const pre = await adapter.precheckRestore(artifact, { strictSchema: true })
      if (!pre.ok) {
        throw new Error(`restore precheck FAILED for ${c.id}: ${pre.checks.filter((x) => !x.ok).map((x) => `${x.name}: ${x.detail}`).join('; ')}`)
      }
    }
    this.bus.audit('restore', 'restore.precheck', `prechecks passed for ${payload.snapshotId}`, { snapshotId: payload.snapshotId, components: components.map((c) => c.id) })

    // SAFETY SNAPSHOT before touching live data (spec 12.5)
    if (!payload.skipSafetySnapshot && !payload.dryRun) {
      const safetyId = newSnapshotId()
      this.bus.info('restore', 'restore.safety', `taking pre-restore safety snapshot ${safetyId}`, { snapshotId: payload.snapshotId })
      await this.runBackupJobDirect({ source: 'all', trigger: 'pre-restore', label: `pre-restore safety ${safetyId}` }, heartbeat)
    }

    const results: Array<{ component: string; ok: boolean; detail: string }> = []
    const staging = path.join(this.opts.paths.stagingDir, `restore-${payload.snapshotId}`)
    mkdirp(staging)

    try {
      for (const c of components) {
        heartbeat()
        if (c.type === 'database') {
          const adapter = this.opts.adapters.get((c.meta.dbKind as string) ?? 'postgresql')
          if (!adapter) throw new Error(`adapter missing for ${c.id}`)
          const artifact = this.artifactFromManifest(manifest, c)
          const materialized = await this.materialize(c.blobs[0].hash, path.join(staging, 'db-artifact'), c.blobs[0].hash, c.blobs[0].bytes)
          artifact.file = materialized.bytes >= 0 ? path.join(staging, 'db-artifact') : artifact.file
          const res = await adapter.restore(artifact, { strictSchema: true, replaceExisting: true, viaTemp: true })
          results.push({ component: c.id, ok: true, detail: `${Object.keys(res.restoredTables ?? {}).length} tables restored atomically` })
          this.bus.audit('restore', 'restore.db', `database ${c.id} restored from ${payload.snapshotId}`, { snapshotId: payload.snapshotId })
        } else {
          const collector = this.opts.sources.collector(c.source)
          if (!collector?.restore) {
            results.push({ component: c.id, ok: false, detail: 'no restore handler for source' })
            continue
          }
          const targetRoot =
            c.type === 'files' ? (payload.mediaRoot ?? this.opts.sources.storageRoot()) : c.type === 'configs' ? (payload.configsRoot ?? this.opts.repoRoot) : this.opts.repoRoot
          const materialized = new Map<string, string>()
          const res = await collector.restore(
            {
              targetRoot,
              dryRun: payload.dryRun ?? false,
              materialize: async (hash, destFile) => {
                const blob = c.blobs.find((b) => b.hash === hash)
                const out = await this.materialize(hash, destFile, hash, blob?.bytes)
                materialized.set(hash, destFile)
                return { bytes: out.bytes }
              },
              log: (level, message, data) => this.bus.emit(level, 'restore', 'restore.log', message, data),
            },
            c,
            payload.filterPath ? (p: string) => p.includes(payload.filterPath as string) : undefined,
          )
          results.push({ component: c.id, ok: res.restored > 0 || (res.restored === 0 && (res.detail?.skipped as string[] | undefined)?.length === 0), detail: `${res.restored} entries, detail: ${JSON.stringify(res.detail ?? {}).slice(0, 200)}` })
        }
      }
    } finally {
      try {
        removeDir(staging)
      } catch {
        /* best effort */
      }
    }

    // RTO + RPO measurement (spec 16): real wall-clock of the drill +
    // data-loss distance between the incident and newest restorable backup
    const rtoSeconds = (Date.now() - startedWall) / 1000
    const newest = this.newestCompleteSnapshotFor(components.map((c) => c.id))
    const rpoSeconds = newest ? Math.round((Date.parse(payload.incidentAt ?? this.clockNow.toISOString()) - Date.parse(newest.createdAt)) / 1000) : null
    this.store.recordDrill({
      id: `drill-${payload.snapshotId}-${startedWall}`,
      scenario: payload.dryRun ? 'restore-dry-run' : 'restore',
      snapshotId: payload.snapshotId,
      dataTypes: components.map((c) => c.id),
      rpoSeconds,
      rtoSeconds,
      result: results.every((r) => r.ok) ? 'success' : 'partial',
      detail: { results },
    })
    const failed = results.filter((r) => !r.ok)
    if (failed.length > 0) {
      throw new Error(`restore finished with failures: ${failed.map((f) => `${f.component}: ${f.detail}`).join('; ')}`)
    }
    this.bus.audit('restore', 'restore.done', `restore of ${payload.snapshotId} completed (RTO ${rtoSeconds.toFixed(1)}s)`, {
      snapshotId: payload.snapshotId,
      rtoSeconds,
      rpoSeconds,
    })
  }

  /** direct-call backup (used for the pre-restore safety snapshot) */
  private async runBackupJobDirect(
    payload: { source: string; trigger: SnapshotManifest['trigger']; label: string },
    heartbeat: () => void,
  ): Promise<void> {
    await this.runBackupJob({ payload: payload as Record<string, unknown> }, heartbeat, () => undefined)
  }

  private artifactFromManifest(manifest: SnapshotManifest, component: ManifestComponent) {
    const blob = component.blobs[0]
    return {
      file: '', // materialize() sets the real path before restore
      format: (component.meta.format as 'blasti-logical-json' | 'native-dump' | 'file-copy') ?? 'blasti-logical-json',
      sha256: blob?.hash ?? '',
      bytes: blob?.bytes ?? 0,
      meta: component.meta,
    }
  }

  private newestCompleteSnapshotFor(componentIds: string[]): SnapshotManifest | null {
    const all = this.store.listSnapshots({ limit: 5000, status: 'complete' })
    return (
      all.find((m) =>
        m.components.some((c) => componentIds.includes(c.id) && c.status === 'complete' && c.critical),
      ) ?? null
    )
  }

  // ── gc job ───────────────────────────────────────────────────────────────

  private async runGcJob(
    _job: Pick<JobRecord, 'payload'>,
    heartbeat: () => void,
    _reportProgress: (retryState: Record<string, unknown>) => void,
  ): Promise<void> {
    void _reportProgress
    const sweep = this.retention.sweep()
    heartbeat()
    const gc = await this.retention.deleteGarbageCopies(sweep.garbageBlobs)
    heartbeat()
    // orphan staging cleanup: seal/restore temp dirs older than 24h
    const cutoff = this.clockNow.getTime() - 24 * 3600_000
    let orphanDirs = 0
    try {
      for (const entry of fs.readdirSync(this.opts.paths.stagingDir)) {
        const p = path.join(this.opts.paths.stagingDir, entry)
        const st = fs.statSync(p)
        if (st.mtimeMs < cutoff) {
          fs.rmSync(p, { recursive: true, force: true })
          orphanDirs++
        }
      }
    } catch {
      /* staging may be empty */
    }
    const quotas = await this.retention.checkQuotas()
    this.bus.audit(
      'gc',
      'gc.done',
      `GC: ${gc.deleted} blobs (${humanBytes(gc.bytes)}) reclaimed, ${sweep.droppedComponents.length} components expired, ${sweep.deletedSnapshots.length} snapshots deleted, ${orphanDirs} staging orphans removed`,
      { ...sweep, gc, quotas },
    )
    await this.pushVaultState()
  }

  // ── verify-provider job (spec 13.3): storage health + INTEGRITY check ────

  private async runVerifyProviderJob(
    job: Pick<JobRecord, 'payload'>,
    heartbeat: () => void,
    _reportProgress: (retryState: Record<string, unknown>) => void,
  ): Promise<void> {
    void _reportProgress
    const payload = job.payload as { provider?: string; sample?: number }
    const providers = payload.provider ? [this.opts.providers.byName(payload.provider)].filter(Boolean) : this.opts.providers.enabled()
    const sampleSize = payload.sample ?? 8
    const report: Array<{ provider: string; checked: number; missing: string[]; corrupt: string[]; healthy: boolean }> = []
    for (const provider of providers) {
      if (!provider) continue
      const info = await provider.info()
      const copies = this.store.allBlobCopiesFor(provider.name)
      const sample = copies.slice(-sampleSize)
      const missing: string[] = []
      const corrupt: string[] = []
      for (const c of sample) {
        heartbeat()
        const stat = await provider.stat(c.key).catch(() => null)
        if (!stat) {
          missing.push(c.hash)
          this.store.removeBlobCopy(c.hash, provider.name)
          continue
        }
        // content integrity: download the object and hash the ciphertext
        const copyRow = this.store.blobCopies(c.hash).find((x) => x.provider === provider.name)
        if (copyRow?.ctSha256 && provider.caps.byteRange) {
          try {
            const stream = await provider.get(c.key)
            const actual = await sha256Stream(stream)
            if (actual !== copyRow.ctSha256) {
              corrupt.push(c.hash)
              this.store.removeBlobCopy(c.hash, provider.name)
            }
          } catch {
            corrupt.push(c.hash)
            this.store.removeBlobCopy(c.hash, provider.name)
          }
        }
      }
      report.push({ provider: provider.name, checked: sample.length, missing, corrupt, healthy: info.healthy && missing.length === 0 && corrupt.length === 0 })
      if (missing.length > 0 || corrupt.length > 0) {
        this.bus.error('monitor', 'storage.missing', `provider ${provider.name} lost/corrupted ${missing.length + corrupt.length} checked blobs - re-push queued`, {
          provider: provider.name,
          missing: missing.slice(0, 5),
          corrupt: corrupt.slice(0, 5),
        })
        // re-replicate affected snapshots from surviving copies (spec 15.15)
        const affected = [...new Set([...missing, ...corrupt])]
        for (const m of this.store.listSnapshots({ limit: 200 })) {
          if (m.components.some((c) => c.blobs.some((b) => affected.includes(b.hash)))) {
            this.queue.enqueue({ kind: 'push', payload: { snapshotId: m.id, provider: provider.name }, createdFrom: 'recovery' })
          }
        }
      }
      this.store.setProviderCheck(provider.name, info.healthy && missing.length === 0 && corrupt.length === 0, info.detail)
    }
    this.bus.info('monitor', 'storage.verified', `provider verification done`, { report })
  }

  // ── health/status snapshot for panel + API (spec 13) ────────────────────

  health(): Record<string, unknown> {
    const sources = this.opts.sources.all()
    const lastSuccess = new Map<string, string>()
    for (const m of this.store.listSnapshots({ limit: 200, status: 'complete' })) {
      for (const c of m.components) {
        if (!lastSuccess.has(c.source)) lastSuccess.set(c.source, m.createdAt)
      }
    }
    return {
      now: this.clockNow.toISOString(),
      host: this.hostInfo(),
      appVersion: this.appVersion(),
      encryption: { keyId: this.opts.keys.currentKeyId(), alg: 'AES-256-GCM' },
      snapshots: this.store.listSnapshots({ limit: 5000 }).length,
      lastSuccessPerSource: Object.fromEntries(lastSuccess),
      sources: sources.map((s) => ({ name: s.name, kind: s.kind, enabled: s.enabled, schedule: s.schedule })),
      pendingPushes: this.store.listJobs({ state: 'queued', kind: 'push', limit: 500 }).length,
      running: this.queue.runningIds(),
      providers: this.store.allProviders().map((p) => ({
        name: p.name,
        kind: p.kind,
        enabled: p.enabled,
        lastCheckOk: p.lastCheckOk,
        lastError: p.lastError,
        usageBytes: p.usageBytes,
        quotaBytes: p.quotaMaxBytes,
      })),
      capabilityMatrix: this.opts.adapters.capabilityMatrix(),
    }
  }

  private hostInfo(): { name: string; platform: string } {
    const s = this.opts.settings()
    return { name: s.hostLabel, platform: `${process.platform}-${process.arch}` }
  }

  private appVersion(): string {
    try {
      return (JSON.parse(fs.readFileSync(path.join(this.opts.repoRoot, 'package.json'), 'utf8')) as { version: string }).version
    } catch {
      return 'unknown'
    }
  }

  /** manual trigger used by API/CLI/e2e: enqueue and wait for completion */
  async backupNow(source: string, label?: string): Promise<string> {
    const job = this.queue.enqueue({ kind: 'backup', payload: { source, trigger: 'manual', label }, createdFrom: 'manual' })
    await this.waitForJob(job.id)
    return job.id
  }

  async restoreNow(payload: Record<string, unknown>): Promise<string> {
    const job = this.queue.enqueue({ kind: 'restore', payload, createdFrom: 'manual', priority: 1, maxAttempts: 1 })
    await this.waitForJob(job.id)
    return job.id
  }

  async gcNow(): Promise<string> {
    const job = this.queue.enqueue({ kind: 'gc', payload: {}, createdFrom: 'manual' })
    await this.waitForJob(job.id)
    return job.id
  }

  async waitForJob(jobId: string, maxMs = 600_000): Promise<'succeeded' | 'failed' | 'timeout'> {
    const deadline = Date.now() + maxMs
    for (;;) {
      await this.queue.pump()
      const job = this.store.getJob(jobId)
      if (job?.state === 'succeeded') return 'succeeded'
      if (job?.state === 'failed') return 'failed'
      if (Date.now() > deadline) return 'timeout'
      await new Promise((r) => setTimeout(r, 25))
    }
  }
}

async function streamToFileWithProgress(stream: ReadableStream<Uint8Array>, dest: string): Promise<number> {
  mkdirp(dest.includes('/') ? dest.slice(0, dest.lastIndexOf('/')) : '.')
  const out = fs.createWriteStream(dest)
  let bytes = 0
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    bytes += value.length
    await new Promise<void>((resolve, reject) => out.write(value, (err) => (err ? reject(err) : resolve())))
  }
  await new Promise<void>((resolve) => out.end(() => resolve()))
  return bytes
}

export type { BlobRefEntry }
