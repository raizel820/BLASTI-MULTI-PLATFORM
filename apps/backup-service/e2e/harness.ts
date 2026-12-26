/**
 * E2E harness (spec 15): real PostgreSQL, real SQLite, real vault code,
 * REAL encryption - with only the remote providers replaced by fault-
 * injecting fakes (a fake "Google Drive" that can go offline mid-upload,
 * lose its OAuth token, get wiped by ransomware, or hit its quota).
 *
 * Time is a VirtualClock: the month simulation advances 30 days of schedules
 * in seconds while every timestamp, retention decision and RPO measurement
 * stays consistent.
 */
import fs from 'node:fs'
import path from 'node:path'
import { SQL } from 'bun'
import { createVault, type Vault } from '../src/vault'
import { VirtualClock } from '../src/core/clock'
import { LocalProvider } from '../src/providers/local'
import type { PutOptions, PutResult, ProviderInfo, ProviderKind, ProviderStat, ResumeSession, StorageProvider } from '../src/core/types'

export const PG_BASE = 'postgresql://blasti:blasti@127.0.0.1:5432'

export interface TestDb {
  name: string
  url: string
  sql: SQL
}

/** dedicated test database per scenario (blasti's own db is never touched) */
export async function createTestDb(name: string): Promise<TestDb> {
  const admin = new SQL(PG_BASE + '/postgres')
  await admin.unsafe(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`).catch(() => undefined)
  await admin.unsafe(`CREATE DATABASE ${name}`)
  await admin.end()
  const sql = new SQL(`${PG_BASE}/${name}`, { max: 4 })
  // identifiers are QUOTED (Prisma-style mixed case) exactly like production
  await sql.unsafe(`CREATE TABLE "Agency" (id serial PRIMARY KEY, name text NOT NULL, subscription_plan_id integer)`)
  await sql.unsafe(`CREATE TABLE "SubscriptionPlan" (id serial PRIMARY KEY, plan_name text NOT NULL, owner_agency_id integer, price numeric(10,2))`)
  await sql.unsafe(`CREATE TABLE "PlanFeature" (id serial PRIMARY KEY, plan_id integer NOT NULL REFERENCES "SubscriptionPlan"(id), feature text)`)
  await sql.unsafe(`CREATE TABLE "Customer" (id serial PRIMARY KEY, agency_id integer NOT NULL REFERENCES "Agency"(id), full_name text, phone text, created_at timestamptz DEFAULT now())`)
  await sql.unsafe(`CREATE TABLE "Ticket" (id serial PRIMARY KEY, customer_id integer NOT NULL REFERENCES "Customer"(id), status text DEFAULT 'waiting', number integer)`)
  await sql.unsafe(`CREATE TABLE "Service" (id serial PRIMARY KEY, agency_id integer NOT NULL REFERENCES "Agency"(id), title text, price numeric(10,2))`)
  await sql.unsafe(`CREATE TABLE "StaffMember" (id serial PRIMARY KEY, agency_id integer NOT NULL REFERENCES "Agency"(id), display_name text)`)
  await sql.unsafe(`CREATE TABLE "Review" (id serial PRIMARY KEY, ticket_id integer REFERENCES "Ticket"(id), rating smallint, comment text)`)
  await sql.unsafe(`CREATE TABLE "Attachment" (id serial PRIMARY KEY, ticket_id integer REFERENCES "Ticket"(id), payload bytea, mime text)`)
  await sql.unsafe(`CREATE TABLE "AuditEvent" (id serial PRIMARY KEY, action text, payload jsonb, at timestamptz DEFAULT now())`)
  // FK cycle on purpose (Agency <-> SubscriptionPlan) - restore must survive it
  await sql.unsafe(`ALTER TABLE "Agency" ADD CONSTRAINT Agency_plan_fk FOREIGN KEY (subscription_plan_id) REFERENCES "SubscriptionPlan"(id)`)
  await sql.unsafe(`ALTER TABLE "SubscriptionPlan" ADD CONSTRAINT SubscriptionPlan_agency_fk FOREIGN KEY (owner_agency_id) REFERENCES "Agency"(id)`)
  return { name, url: `${PG_BASE}/${name}`, sql }
}

export async function seedTestDb(db: TestDb, scale = 1): Promise<void> {
  await db.sql.unsafe(`INSERT INTO "SubscriptionPlan" (plan_name, price) VALUES ('basic', 1000), ('pro', 2500)`)
  for (let i = 1; i <= 3 * scale; i++) {
    await db.sql.unsafe(`INSERT INTO "Agency" (name, subscription_plan_id) VALUES ($1, ($2 % 2) + 1)`, [`agency-${i}`, i])
  }
  for (let i = 1; i <= 10 * scale; i++) {
    await db.sql.unsafe(`INSERT INTO "Customer" (agency_id, full_name, phone, created_at) VALUES (($1 % 3) + 1, $2, $3, now())`, [i, `customer-${i}`, `05${String(50000000 + i)}`])
  }
  for (let i = 1; i <= 20 * scale; i++) {
    await db.sql.unsafe(`INSERT INTO "Ticket" (customer_id, number) VALUES (($1 % 10) + 1, $1)`, [i])
  }
  for (let i = 1; i <= 8 * scale; i++) {
    await db.sql.unsafe(`INSERT INTO "Service" (agency_id, title, price) VALUES (($1 % 3) + 1, $2, $3)`, [i, `service-${i}`, i * 100])
  }
  await db.sql.unsafe(`INSERT INTO "AuditEvent" (action, payload) VALUES ('seed', jsonb_build_object('scale', $1::int))`, [scale])
}

export async function destroyTestDb(db: TestDb): Promise<void> {
  await db.sql.end().catch(() => undefined)
  const admin = new SQL(PG_BASE + '/postgres')
  await admin.unsafe(`DROP DATABASE IF EXISTS ${db.name} WITH (FORCE)`).catch(() => undefined)
  await admin.end()
}

// ── fault-injecting remote provider fake ("google drive") ─────────────────

export interface FakeFaults {
  /** next N write ops (put) throw transiently then succeed */
  failNextWrites: number
  writeErrorFactory: () => Error
  /** all ops fail while downUntilMs > nowMs */
  down: boolean
  /** simulate expired OAuth: next N ops return 401-like error */
  failNextAuth: number
  /** corrupt the stored ciphertext of these hashes */
  corrupt: Set<string>
  quotaBytes: number | null
}

export class FakeRemoteProvider implements StorageProvider {
  readonly kind: ProviderKind = 'gdrive'
  readonly caps = { resumableUpload: true, byteRange: true, listing: true, hardDelete: true }
  readonly name: string
  private inner: LocalProvider
  readonly faults: FakeFaults
  /** callbacks for scenario assertions */
  readonly stats = { puts: 0, putFailures: 0, resumedUploads: 0, deletes: 0, gets: 0 }

  constructor(name: string, root: string, faults?: Partial<FakeFaults>) {
    this.name = name
    this.inner = new LocalProvider(name, { root })
    this.faults = {
      failNextWrites: 0,
      writeErrorFactory: () => new Error('503 google drive fake: backend error'),
      down: false,
      failNextAuth: 0,
      corrupt: new Set(),
      quotaBytes: null,
      ...faults,
    }
  }

  private async gate(op: 'write' | 'any'): Promise<void> {
    if (this.faults.down) throw new Error('503 fake drive offline (network down)')
    if (op === 'write' && this.faults.failNextWrites > 0) {
      this.faults.failNextWrites--
      this.stats.putFailures++
      throw this.faults.writeErrorFactory()
    }
    if (this.faults.failNextAuth > 0) {
      this.faults.failNextAuth--
      const err = new Error('drive token refresh failed HTTP 401: invalid_grant')
      ;(err as Error & { status?: number }).status = 401
      throw err
    }
  }

  async info(): Promise<ProviderInfo> {
    return this.inner.info()
  }
  async has(key: string): Promise<boolean> {
    await this.gate('any')
    return this.inner.has(key)
  }
  async stat(key: string): Promise<ProviderStat | null> {
    await this.gate('any')
    return this.inner.stat(key)
  }
  async get(key: string): Promise<ReadableStream<Uint8Array>> {
    await this.gate('any')
    this.stats.gets++
    return this.inner.get(key)
  }
  async getRange(key: string, start: number, end: number): Promise<Uint8Array> {
    await this.gate('any')
    return this.inner.getRange(key, start, end)
  }
  async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, opts?: PutOptions): Promise<PutResult> {
    await this.gate('write')
    // quota enforcement (spec 9.7): refuse when over quota
    if (this.faults.quotaBytes != null) {
      const info = await this.inner.info()
      if ((info.usedBytes ?? 0) + (opts?.size ?? 0) > this.faults.quotaBytes) {
        throw new Error(`fake drive quota exceeded (${info.usedBytes} + ${opts?.size ?? 0} > ${this.faults.quotaBytes})`)
      }
    }
    const wasResume = !!opts?.resume?.state && Object.keys(opts.resume.state).length > 0
    const res = await this.inner.put(key, body, opts)
    this.stats.puts++
    if (wasResume) this.stats.resumedUploads++
    if (this.faults.corrupt.has(key)) {
      // ransomware-style bit flip INSIDE the stored ciphertext
      const st = await this.inner.stat(key)
      if (st) {
        const data = await this.inner.getRange(key, 0, st.size)
        data[Math.floor(data.length / 2)] ^= 0x80
        await this.inner.put(key, data, { size: data.length })
      }
    }
    return res
  }
  async del(key: string): Promise<void> {
    await this.gate('any')
    this.stats.deletes++
    return this.inner.del(key)
  }
  async list(prefix: string): Promise<Array<{ key: string; size: number; modifiedAt?: string }>> {
    await this.gate('any')
    return this.inner.list(prefix)
  }
  /** ransomware scenario: wipe every object */
  async wipe(): Promise<number> {
    const all = await this.inner.list('')
    for (const item of all) await this.inner.del(item.key)
    return all.length
  }
}

// ── environment ───────────────────────────────────────────────────────────

export interface E2EEnv {
  scenario: string
  vault: Vault
  clock: VirtualClock
  db: TestDb
  remote: FakeRemoteProvider
  dirs: { data: string; keys: string; media: string }
  recoveryCode: string
  /** advance the clock then pump until idle */
  stepHours: (hours: number, opts?: { remoteDown?: boolean }) => Promise<void>
  backupNow: (source?: string) => Promise<{ jobId: string; snapshotId: string | null; state: string; error?: string | null }>
  restoreNow: (snapshotId: string, opts?: Record<string, unknown>) => Promise<{ state: string; error?: string | null }>
  gc: () => Promise<void>
  verify: () => Promise<void>
  destroy: () => Promise<void>
  events: () => Array<{ level: string; scope: string; code: string; message: string; at: string }>
}

export async function setupScenario(scenario: string, opts?: { scale?: number; quotaBytes?: number | null; withMedia?: boolean; sqliteFile?: string }): Promise<E2EEnv> {
  const base = path.join('/tmp/vault-e2e', scenario)
  fs.rmSync(base, { recursive: true, force: true })
  fs.mkdirSync(base, { recursive: true })
  const clock = new VirtualClock('2026-12-01T00:00:00Z')
  const dirs = {
    data: path.join(base, 'vault-data'),
    keys: path.join(base, 'vault-keys'),
    media: path.join(base, 'media'),
  }
  fs.mkdirSync(dirs.media, { recursive: true })

  const db = await createTestDb(`e2e_${scenario.replace(/-/g, '_')}`)
  await seedTestDb(db, opts?.scale ?? 1)
  process.env.BLASTI_VAULT_PG_URL = db.url

  // initialize keys FIRST so the harness keeps the one-time recovery code
  // (needed for the VPS-loss DR drills)
  const { initializeVaultKeys } = await import('../src/vault')
  const keyInit = initializeVaultKeys(dirs.keys)

  const vault = createVault({
    dataDir: dirs.data,
    keysDir: dirs.keys,
    clock,
    storageRoot: dirs.media,
    ...(opts?.sqliteFile ? { sqliteInstances: [{ file: opts.sqliteFile }] } : {}),
  })
  // seed sqlite instance for sqlite scenarios
  vault.store.upsertSource({
    name: 'db:sqlite-local',
    kind: 'database',
    enabled: false,
    schedule: {},
    options: { adapter: 'sqlite' },
  })

  const remote = new FakeRemoteProvider('drive', path.join(base, 'drive-root'), { quotaBytes: opts?.quotaBytes ?? null })
  // register as a non-local provider so the orchestrator pushes to it
  const sealed = vault.keys.sealJson({ root: path.join(base, 'drive-root') })
  vault.store.upsertProvider({ id: 'prov-drive', kind: 'gdrive', name: 'drive', configEnc: JSON.stringify(sealed) })
  vault.providers.registerTestProvider(remote)

  if (opts?.withMedia !== false) {
    // seed some media files (avatars, receipts, a shared file)
    fs.mkdirSync(path.join(dirs.media, 'uploads/avatar'), { recursive: true })
    fs.writeFileSync(path.join(dirs.media, 'uploads/avatar/logo.png'), Buffer.alloc(2048, 7))
    fs.writeFileSync(path.join(dirs.media, 'uploads/receipt-001.pdf'), Buffer.alloc(64 * 1024, 3))
    fs.writeFileSync(path.join(dirs.media, 'uploads/shared.bin'), Buffer.alloc(32 * 1024, 9))
  }

  const env: E2EEnv = {
    scenario,
    vault,
    clock,
    db,
    remote,
    dirs,
    recoveryCode: keyInit.recoveryCode,
    events: () => vault.store.listEvents(2000),
    async stepHours(hours, stepOpts) {
      const endMs = clock.now().getTime() + hours * 3600_000
      let guard = 0
      while (clock.now().getTime() < endMs && guard++ < 4000) {
        clock.advanceMs(15 * 60_000) // 15 virtual minutes per tick
        if (stepOpts?.remoteDown) remote.faults.down = true
        await vault.orchestrator.tick()
        await drain(vault)
      }
      if (stepOpts?.remoteDown) remote.faults.down = false
      await drain(vault)
    },
    async backupNow(source = 'all') {
      const jobId = await vault.orchestrator.backupNow(source, `e2e ${scenario}`)
      const job = vault.store.getJob(jobId)
      const snaps = vault.store.latestSnapshotManifest()
      return { jobId, snapshotId: snaps?.id ?? null, state: job?.state ?? 'unknown', error: job?.error ?? null }
    },
    async restoreNow(snapshotId, restoreOpts) {
      const jobId = await vault.orchestrator.restoreNow({ snapshotId, components: 'all', dryRun: false, skipSafetySnapshot: true, ...restoreOpts })
      const job = vault.store.getJob(jobId)
      return { state: job?.state ?? 'unknown', error: job?.error ?? null }
    },
    async gc() {
      await vault.orchestrator.gcNow()
    },
    async verify() {
      const job = vault.orchestrator.queue.enqueue({ kind: 'verify-provider', payload: {}, createdFrom: 'manual' })
      await vault.orchestrator.waitForJob(job.id)
    },
    async destroy() {
      // let in-flight jobs settle before closing the store (crash-free teardown)
      try {
        await drain(vault, 5_000)
      } catch {
        /* teardown */
      }
      vault.close()
      await destroyTestDb(db)
    },
  }
  return env
}

async function drain(vault: Vault, maxMs = 60_000): Promise<void> {
  const deadline = Date.now() + maxMs
  while (Date.now() < deadline) {
    await vault.orchestrator.queue.pump()
    const running = vault.orchestrator.queue.runningIds().length
    const queued = vault.store.listJobs({ state: 'queued', limit: 500 }).filter(
      (j) => Date.parse(j.nextRunAt) <= vault.clock.now().getTime(),
    ).length
    if (running === 0 && queued === 0) return
    await new Promise((r) => setTimeout(r, 10))
  }
}

// ── scenario runner ───────────────────────────────────────────────────────

export interface ScenarioResult {
  name: string
  ok: boolean
  assertions: Array<{ name: string; ok: boolean; detail?: string }>
  durationMs: number
  error?: string
}

export async function runScenario(name: string, fn: (env: E2EEnv, check: (n: string, ok: boolean, detail?: string) => void) => Promise<void>): Promise<ScenarioResult> {
  const started = Date.now()
  const assertions: ScenarioResult['assertions'] = []
  const check = (n: string, ok: boolean, detail?: string) => assertions.push({ name: n, ok, detail })
  let env: E2EEnv | null = null
  let error: string | undefined
  try {
    env = await setupScenario(name)
    await fn(env, check)
  } catch (e) {
    error = e instanceof Error ? e.message : String(e)
    check('scenario-no-crash', false, error)
  } finally {
    if (env) await env.destroy()
  }
  const ok = assertions.every((a) => a.ok) && !error
  return { name, ok, assertions, durationMs: Date.now() - started, error }
}

export function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(`assertion failed: ${message}`)
}

export function countTable(env: E2EEnv, table: string): Promise<number> {
  return (async () => {
    const rows = (await env.db.sql.unsafe(`SELECT COUNT(*)::bigint AS c FROM "${table}"`)) as Array<{ c: number | string }>
    return Number(rows[0].c)
  })()
}

/** simulated month report shape */
export interface MonthReport {
  scenario: string
  virtualDays: number
  backupsByStatus: Record<string, number>
  pushesSucceeded: number
  pushesFailedPermanently: number
  gcBlobsDeleted: number
  restorableSampleSize: number
  restorableSamplesOk: number
  dbDrills: number
  maxRpoSecondsDb: number | null
  maxRtoSeconds: number
  stuckJobsReaped: number
  quotaWarnings: number
  corruptionDetected: boolean
  finalInvariantOk: boolean
  notes: string[]
}
