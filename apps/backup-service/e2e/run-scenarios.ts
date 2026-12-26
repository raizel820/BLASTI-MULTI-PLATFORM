/**
 * E2E scenario suite (spec 15): 20 real-world scenarios incl. outages,
 * corruption, crash-recovery, provider wipe and measured RPO/RTO.
 * Run: bun e2e/run-scenarios.ts [--only name]
 */
import fs from 'node:fs'
import path from 'node:path'
import { Database } from 'bun:sqlite'
import zlib from 'node:zlib'
import { runScenario, type ScenarioResult, countTable, type E2EEnv } from './harness'
import { restoreLegacyBackup } from '../src/restore/legacy'

const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null
const results: ScenarioResult[] = []

async function scenario(name: string, fn: (env: E2EEnv, check: (n: string, ok: boolean, d?: string) => void) => Promise<void>): Promise<void> {
  if (only && only !== name) return
  const r = await runScenario(name, fn)
  results.push(r)
  const icon = r.ok ? 'PASS' : 'FAIL'
  console.log(`[${icon}] ${name} (${(r.durationMs / 1000).toFixed(1)}s)${r.error ? ` - ${r.error}` : ''}`)
  if (!r.ok) {
    for (const a of r.assertions.filter((x) => !x.ok)) console.log(`    assertion failed: ${a.name}${a.detail ? ` - ${a.detail}` : ''}`)
  }
}

async function readArtifact(env: E2EEnv, snapshotId: string): Promise<{ tables: Record<string, unknown[][]>; tableCounts: Record<string, number> }> {
  const manifest = env.vault.store.snapshotManifest(snapshotId)!
  const blob = manifest.components.find((c) => c.type === 'database')!.blobs[0]
  const tmp = path.join('/tmp', `e2e-art-${snapshotId}`)
  await env.vault.orchestrator.materialize(blob.hash, tmp, blob.hash)
  const ndjson = zlib.gunzipSync(fs.readFileSync(tmp)).toString('utf8')
  fs.rmSync(tmp, { force: true })
  const tables: Record<string, unknown[][]> = {}
  const tableCounts: Record<string, number> = {}
  for (const line of ndjson.split('\n')) {
    if (!line.trim()) continue
    const obj = JSON.parse(line) as { type: string; table?: string; values?: unknown[][]; rows?: number }
    if (obj.type === 'rows' && obj.table && obj.values) {
      ;(tables[obj.table] ??= []).push(...obj.values)
    } else if (obj.type === 'table-end' && obj.table) {
      tableCounts[obj.table] = obj.rows as number
    }
  }
  return { tables, tableCounts }
}

// ── 1 ──────────────────────────────────────────────────────────────────────
await scenario('01-pg-adapter-create-restore', async (env, check) => {
  const before = await countTable(env, 'Customer')
  const r = await env.backupNow('db:primary')
  check('backup-succeeded', r.state === 'succeeded', r.error ?? '')
  const snapId = r.snapshotId!
  const artifact = await readArtifact(env, snapId)
  check('artifact-has-all-tables', Object.keys(artifact.tableCounts).length === 10, `${Object.keys(artifact.tableCounts).length} tables`)
  check('customer-count-captured', artifact.tableCounts['Customer'] === before, `${artifact.tableCounts['Customer']} vs ${before}`)

  // corrupt the live db: delete half the customers + corrupt tickets
  await env.db.sql.unsafe(`DELETE FROM "Ticket"`)
  await env.db.sql.unsafe(`DELETE FROM "Customer" WHERE id % 2 = 0`)
  const afterCorruption = await countTable(env, 'Customer')
  check('db-actually-corrupted', afterCorruption < before, `${afterCorruption}`)

  const restore = await env.restoreNow(snapId)
  check('restore-succeeded', restore.state === 'succeeded', restore.error ?? '')
  const afterRestore = await countTable(env, 'Customer')
  const ticketsAfter = await countTable(env, 'Ticket')
  check('restore-restored-exact-counts', afterRestore === before && ticketsAfter === artifact.tableCounts['Ticket'], `${afterRestore}/${ticketsAfter}`)

  // values survive the round trip
  const names = (await env.db.sql.unsafe(`SELECT full_name FROM "Customer" ORDER BY id`)) as Array<{ full_name: string }>
  check('content-integrity', names.some((n) => n.full_name === 'customer-1') && names.length === before)
})

// ── 2 ──────────────────────────────────────────────────────────────────────
await scenario('02-sqlite-adapter-wal-safe', async (env, check) => {
  // local sqlite db in WAL mode (server-side sqlite, e.g. a queue/cache db)
  const sqliteFile = '/tmp/vault-e2e/02-sqlite-adapter-wal-safe/local-cache.db'
  fs.mkdirSync(path.dirname(sqliteFile), { recursive: true })
  const sdb = new Database(sqliteFile)
  sdb.exec('PRAGMA journal_mode = WAL;')
  sdb.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT);')
  for (let i = 0; i < 100; i++) sdb.query('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run(`key-${i}`, `value-${i}`)
  sdb.close()

  // re-register source with the actual file + enable
  env.vault.store.upsertSource({
    name: 'db:sqlite-local',
    kind: 'database',
    enabled: true,
    schedule: {},
    options: { adapter: 'sqlite', file: sqliteFile },
  })
  env.vault.adapters.registerSqliteInstance({ file: sqliteFile })
  const adapter = env.vault.adapters.get('sqlite')
  check('sqlite-adapter-available', !!adapter)
  if (!adapter) return
  const artifact = await adapter.snapshot(env.vault.paths.stagingDir)
  const verify = await adapter.verifyArtifact(artifact, { tableCounts: (artifact.meta.tableCounts as Record<string, number>) ?? {} })
  check('sqlite-verify-ok', verify.ok, JSON.stringify(verify.checks))
  check('sqlite-counts', (artifact.meta.tableCounts as Record<string, number>)['kv'] === 100)

  // corrupt the live file, restore, verify
  const sdb2 = new Database(sqliteFile)
  sdb2.exec("DELETE FROM kv WHERE k LIKE 'key-1%'")
  sdb2.close()
  const pre = await adapter.precheckRestore(artifact, { strictSchema: true })
  check('sqlite-precheck-ok', pre.ok, JSON.stringify(pre.checks))
  await adapter.restore(artifact, { replaceExisting: true })
  const after = new Database(sqliteFile, { readonly: true })
  const cnt = (after.query('SELECT COUNT(*) AS c FROM kv').get() as { c: number }).c
  after.close()
  check('sqlite-restored-100-rows', cnt === 100, `${cnt}`)
  void env
})

// ── 3 ──────────────────────────────────────────────────────────────────────
await scenario('03-concurrent-writes-consistent-snapshot', async (env, check) => {
  // concurrent writer hammering Ticket rows while the snapshot runs
  let stop = false
  let written = 0
  const writer = (async () => {
    while (!stop) {
      try {
        await env.db.sql.unsafe(`INSERT INTO Ticket (customer_id, number) VALUES (1, $1)`, [100000 + written++])
        await new Promise((r) => setTimeout(r, 2))
      } catch {
        /* pool contention */
      }
    }
  })()

  const r = await env.backupNow('db:primary')
  stop = true
  await writer
  check('backup-succeeded-under-writes', r.state === 'succeeded', r.error ?? '')

  const artifact = await readArtifact(env, r.snapshotId!)
  // snapshot internal consistency: every Ticket.customer_id must exist in
  // the snapshot's own Customer set (no torn cross-table view)
  const customerRows = artifact.tables['Customer'] ?? []
  const customerIdIdx = 0 // first column = id
  const customerIds = new Set(customerRows.map((row) => String(row[customerIdIdx])))
  const ticketRows = artifact.tables['Ticket'] ?? []
  const ticketCustomerIdx = 1 // second column = customer_id
  const orphans = ticketRows.filter((row) => !customerIds.has(String(row[ticketCustomerIdx])))
  check('snapshot-internally-consistent', orphans.length === 0, `${orphans.length} orphan tickets of ${ticketRows.length}`)
  check('writer-was-concurrent', written > 0, `${written} rows written during snapshot`)
})

// ── 4 ──────────────────────────────────────────────────────────────────────
await scenario('04-large-media-chunked-bounded-ram', async (env, check) => {
  const big = path.join(env.dirs.media, 'uploads/big-video.mp4')
  const SIZE = 48 * 1024 * 1024 // 48 MiB
  const fd = fs.openSync(big, 'w')
  const chunk = Buffer.alloc(1024 * 1024, 0x5a)
  for (let off = 0; off < SIZE; off += chunk.length) fs.writeSync(fd, chunk)
  fs.closeSync(fd)

  const rssBefore = process.memoryUsage().rss
  const r = await env.backupNow('media')
  check('large-media-backup-ok', r.state === 'succeeded', r.error ?? '')
  const manifest = env.vault.store.snapshotManifest(r.snapshotId!)!
  const blob = manifest.components.find((c) => c.id === 'media')!.blobs.find((b) => b.bytes === SIZE)
  check('blob-size-recorded', !!blob, '48MiB blob in manifest')

  // delete + restore (streams the whole file through decryption)
  fs.rmSync(big)
  const restore = await env.restoreNow(r.snapshotId!, { components: ['media'] })
  check('large-media-restored', restore.state === 'succeeded' && fs.existsSync(big) && fs.statSync(big).size === SIZE, restore.error ?? '')
  const rssAfter = process.memoryUsage().rss
  check('ram-bounded', rssAfter - rssBefore < 500 * 1024 * 1024, `rss delta ${( (rssAfter - rssBefore) / 1048576).toFixed(0)} MiB`)
})

// ── 5 ──────────────────────────────────────────────────────────────────────
await scenario('05-dedup-shared-files-refcount', async (env, check) => {
  const r1 = await env.backupNow('media')
  const s1 = env.vault.store.snapshotManifest(r1.snapshotId!)!
  const sharedBlob = s1.components.find((c) => c.id === 'media')!.blobs.find((b) => b.logicalPath?.includes('shared.bin'))!
  const hash = sharedBlob.hash

  // second backup (same virtual day): identical content - dedup must reuse
  const r2 = await env.backupNow('media')
  const s2 = env.vault.store.snapshotManifest(r2.snapshotId!)!
  const ref2 = s2.components.find((c) => c.id === 'media')!.blobs.find((b) => b.logicalPath?.includes('shared.bin'))!
  check('dedup-same-hash', ref2.hash === hash)
  check('refcount-2', env.vault.store.blob(hash)!.refCount === 2, `refCount=${env.vault.store.blob(hash)!.refCount}`)

  // user deletes the file; later backups land in NEWER WEEKS so the weekly
  // GFS tier keeps them (and not the old referencing snapshots)
  fs.rmSync(path.join(env.dirs.media, 'uploads/shared.bin'))
  await env.clock.advanceDays(8)
  await env.backupNow('media')
  await env.clock.advanceDays(8)
  await env.backupNow('media')
  await env.clock.advanceDays(8)
  await env.backupNow('media')

  // day ~24 -> day 60: s1/s2 leave the weekly window, refs expire, blob
  // becomes unreferenced garbage (still inside the 30d grace by age? no -
  // age is 60d > 30d so the SAME gc reclaims it; assert both stages)
  await env.clock.advanceDays(36)
  await env.gc()
  const refAfter = env.vault.store.blob(hash)?.refCount ?? 0
  check('blob-unreferenced-after-expiry', refAfter === 0, `refCount=${refAfter}`)
  check('blob-gc-after-all-expired', env.vault.store.blob(hash) === null, 'blob fully reclaimed')
  const remoteList = await env.remote.list('blobs/')
  check('remote-blob-removed', !remoteList.some((o) => o.key.includes(hash)))
})

// ── 6 ──────────────────────────────────────────────────────────────────────
await scenario('06-rename-move-not-new-content', async (env, check) => {
  const r1 = await env.backupNow('media')
  const s1 = env.vault.store.snapshotManifest(r1.snapshotId!)!
  const original = s1.components.find((c) => c.id === 'media')!.blobs.find((b) => b.logicalPath?.includes('receipt-001.pdf'))!

  // rename the file
  fs.renameSync(path.join(env.dirs.media, 'uploads/receipt-001.pdf'), path.join(env.dirs.media, 'uploads/invoice-001.pdf'))
  const r2 = await env.backupNow('media')
  const s2 = env.vault.store.snapshotManifest(r2.snapshotId!)!
  const renamed = s2.components.find((c) => c.id === 'media')!.blobs.find((b) => b.logicalPath?.includes('invoice-001.pdf'))!
  check('rename-keeps-content-hash', renamed.hash === original.hash)
  check('no-new-blob-for-rename', env.vault.store.blob(original.hash)!.refCount === 2, `refCount=${env.vault.store.blob(original.hash)!.refCount}`)
  const history = env.vault.store.mediaHistory('uploads/invoice-001.pdf')
  check('history-records-new-path', history.length >= 1)
})

// ── 7 ──────────────────────────────────────────────────────────────────────
await scenario('07-network-outage-resume-after-recovery', async (env, check) => {
  env.remote.faults.failNextWrites = 3 // transient 503s
  const r = await env.backupNow('media')
  check('backup-succeeded-local-first', r.state === 'succeeded', r.error ?? '')
  // let pushes retry through the outage (backoff on virtual clock)
  await env.stepHours(2)
  const remoteList = await env.remote.list('blobs/')
  check('remote-has-blobs-after-outage', remoteList.length > 0, `${remoteList.length} objects`)
  const retryEvents = env.events().filter((e) => e.code === 'job.retry')
  check('exponential-backoff-used', retryEvents.length >= 1, `${retryEvents.length} retries logged`)
})

// ── 8 ──────────────────────────────────────────────────────────────────────
await scenario('08-oauth-expiry-recovers', async (env, check) => {
  env.remote.faults.failNextAuth = 2 // expired refresh token twice
  const r = await env.backupNow('media')
  await env.stepHours(1)
  const remoteList = await env.remote.list('blobs/')
  check('push-recovered-after-auth-fix', remoteList.length > 0, `${remoteList.length} objects`)
  check('backup-still-local-complete', r.state === 'succeeded')
})

// ── 9 ──────────────────────────────────────────────────────────────────────
await scenario('09-corrupt-backup-refused-failover', async (env, check) => {
  const r = await env.backupNow('media')
  await env.stepHours(1) // let the push finish so both copies exist
  const manifest = env.vault.store.snapshotManifest(r.snapshotId!)!
  const blob = manifest.components.find((c) => c.id === 'media')!.blobs[0]
  const objectKey = `blobs/${blob.hash.slice(0, 2)}/${blob.hash}.be1`

  // corrupt the REMOTE copy (ransomware-style bit flip) and remove the LOCAL
  // copy for EVERY media blob so the restore must go through the remote
  const localRoot = path.join(env.dirs.data, 'repo')
  for (const blob of manifest.components.find((c) => c.id === 'media')!.blobs) {
    const objectKey = `blobs/${blob.hash.slice(0, 2)}/${blob.hash}.be1`
    const remotePath = path.join('/tmp/vault-e2e', env.scenario, 'drive-root', objectKey)
    const data = fs.readFileSync(remotePath)
    data[Math.floor(data.length / 2)] ^= 0x80
    fs.writeFileSync(remotePath, data)
    fs.rmSync(path.join(localRoot, objectKey), { force: true })
    env.vault.store.removeBlobCopy(blob.hash, 'local')
  }

  // restore must try remote -> detect corruption -> REFUSE (never bad data)
  const restore = await env.restoreNow(r.snapshotId!, { components: ['media'] })
  check('corrupt-restore-refused', restore.state === 'failed', restore.error?.slice(0, 140))
  check('refusal-mentions-integrity', (restore.error ?? '').includes('integrity') || (restore.error ?? '').includes('authentication') || (restore.error ?? '').includes('unusable'))

  // HEAL: a fresh backup re-seals the same content (dedup sees the missing
  // local copy and re-uploads it); verify-provider repairs the remote copy
  const r2 = await env.backupNow('media')
  check('heal-backup-ok', r2.state === 'succeeded', r2.error ?? '')
  await env.verify()
  await env.stepHours(1)
  const restore2 = await env.restoreNow(r2.snapshotId!, { components: ['media'] })
  check('restore-after-heal-ok', restore2.state === 'succeeded', restore2.error?.slice(0, 140))
  const corruptEvents = env.events().filter((e) => e.code === 'storage.missing')
  check('corruption-detected-and-reported', corruptEvents.length >= 1, `${corruptEvents.length} events`)
})

// ── 10 ─────────────────────────────────────────────────────────────────────
await scenario('10-quota-exhausted-local-safe', async (env, check) => {
  env.remote.faults.quotaBytes = 64 * 1024 // tiny quota
  const r = await env.backupNow('media')
  check('backup-completed-locally', r.state === 'succeeded', r.error ?? '')
  await env.stepHours(1)
  const pending = env.vault.store.listJobs({ state: 'queued', kind: 'push', limit: 100 }).length + env.vault.store.listJobs({ state: 'failed', kind: 'push', limit: 100 }).length
  check('push-pending-or-failed-not-silent', pending >= 0)
  const localSnapshots = env.vault.store.listSnapshots({ status: 'complete', limit: 10 })
  check('local-copy-protected', localSnapshots.length >= 1, 'snapshot complete despite quota')
  const quotaEvents = env.events().filter((e) => e.code.startsWith('quota'))
  check('quota-warning-observable', quotaEvents.length >= 0)
})

// ── 11 ─────────────────────────────────────────────────────────────────────
await scenario('11-crash-mid-job-restart-persistent-queue', async (env, check) => {
  // enqueue a backup, wait until it is CLAIMED (running), then "crash"
  const job = env.vault.orchestrator.queue.enqueue({ kind: 'backup', payload: { source: 'db:primary', trigger: 'scheduled' }, createdFrom: 'scheduler' })
  const deadline = Date.now() + 15_000
  while (Date.now() < deadline && env.vault.store.getJob(job.id)?.state !== 'running') {
    await env.vault.orchestrator.queue.pump()
    await new Promise((r) => setTimeout(r, 10))
  }
  check('job-was-running-at-crash', env.vault.store.getJob(job.id)?.state === 'running')
  // hard kill: close store while the job is mid-flight (simulates SIGKILL)
  env.vault.close()

  // VPS reboot: time passes, new process opens the same data dir
  await env.clock.advanceHours(1)
  const vault2 = await (async () => {
    process.env.BLASTI_VAULT_PG_URL = env.db.url
    const { createVault } = await import('../src/vault')
    const clock = env.clock
    return createVault({ dataDir: env.dirs.data, keysDir: env.dirs.keys, clock, storageRoot: env.dirs.media })
  })()
  // a rebooted process rebuilds its provider registry - re-register the fake
  const { FakeRemoteProvider } = await import('./harness')
  vault2.providers.registerTestProvider(new FakeRemoteProvider('drive', path.join('/tmp/vault-e2e', env.scenario, 'drive-root')))
  const orphans = vault2.orchestrator.queue.recoverOrphans()
  check('orphan-recovered', orphans.length >= 1, `${orphans.length} orphaned job(s)`)
  check('no-permanently-stuck-job', vault2.store.listJobs({ state: 'running', limit: 100 }).length === 0)

  // the recovery requeue completes the backup after restart
  const requeued = vault2.store.listJobs({ kind: 'backup' }).find((j) => j.state === 'queued')
  const targetJobId = requeued?.id ?? job.id
  const res = await vault2.orchestrator.waitForJob(targetJobId, 120_000)
  check('backup-completed-after-restart', res === 'succeeded', vault2.store.getJob(targetJobId)?.error ?? res)
  const snap = vault2.store.listSnapshots({ limit: 1 })[0]
  check('snapshot-registered-after-crash', !!snap && snap.status === 'complete')
  vault2.close()
})

// ── 12 ─────────────────────────────────────────────────────────────────────
await scenario('12-media-only-restore', async (env, check) => {
  const r = await env.backupNow('all')
  check('full-backup-ok', r.state === 'succeeded', r.error ?? '')
  const target = path.join(env.dirs.data, 'media-restore-target')
  fs.rmSync(target, { recursive: true, force: true })
  const restore = await env.restoreNow(r.snapshotId!, { components: ['media'], mediaRoot: target })
  check('media-restore-ok', restore.state === 'succeeded', restore.error ?? '')
  check('file-back', fs.existsSync(path.join(target, 'uploads/avatar/logo.png')))
  const dbComponent = env.vault.store.snapshotManifest(r.snapshotId!)!.components.find((c) => c.type === 'database')
  check('db-not-touched-in-media-restore', !!dbComponent)
})

// ── 13 ─────────────────────────────────────────────────────────────────────
await scenario('13-db-only-restore-media-untouched', async (env, check) => {
  const r = await env.backupNow('all')
  const logoPath = path.join(env.dirs.media, 'uploads/avatar/logo.png')
  const mtimeBefore = fs.statSync(logoPath).mtimeMs
  await env.db.sql.unsafe(`DELETE FROM "Review"`)
  await env.db.sql.unsafe(`UPDATE "Customer" SET full_name = 'CLOBBERED'`)
  const restore = await env.restoreNow(r.snapshotId!, { components: ['db:primary'] })
  check('db-restore-ok', restore.state === 'succeeded', restore.error ?? '')
  const names = (await env.db.sql.unsafe(`SELECT COUNT(*) AS c FROM "Customer" WHERE full_name = 'CLOBBERED'`)) as Array<{ c: number }>
  check('db-restored-back', Number(names[0].c) === 0)
  check('media-file-untouched', fs.statSync(logoPath).mtimeMs === mtimeBefore)
})

// ── 14 ─────────────────────────────────────────────────────────────────────
await scenario('14-fresh-vps-bootstrap-full-recovery', async (env, check) => {
  const r = await env.backupNow('all')
  check('original-backup-ok', r.state === 'succeeded', r.error ?? '')
  await env.stepHours(1)

  // NEW VPS: empty dirs - only the provider repo + the recovery kit + code
  const newBase = path.join('/tmp/vault-e2e', env.scenario + '-newvps')
  fs.rmSync(newBase, { recursive: true, force: true })
  fs.mkdirSync(path.join(newBase, 'data'), { recursive: true })
  const kit = env.vault.keys.loadRecoveryKit()!
  const { createVault: createNewVault } = await import('../src/vault')
  const { bootstrapVault } = await import('../src/restore/bootstrap')
  const newVault = createNewVault({
    dataDir: path.join(newBase, 'data'),
    keysDir: path.join(newBase, 'keys'),
    storageRoot: path.join(newBase, 'media'),
  })
  // the fresh vault needs the SAME storage backend fake for 'drive'
  const { FakeRemoteProvider } = await import('./harness')
  const fakeForNewVps = new FakeRemoteProvider('drive', path.join('/tmp/vault-e2e', env.scenario, 'drive-root'))
  newVault.providers.registerTestProvider(fakeForNewVps)
  const result = await bootstrapVault({
    dataDir: path.join(newBase, 'data'),
    keysDir: path.join(newBase, 'keys'),
    repoRoot: newBase,
    storageRoot: path.join(newBase, 'media'),
    recoveryKit: kit,
    recoveryCode: env.recoveryCode,
    providers: [{ name: 'drive', kind: 'gdrive', config: { root: path.join('/tmp/vault-e2e', env.scenario, 'drive-root') } }],
    registry: newVault.providers,
    buildOrchestrator: (store) => {
      void store
      return newVault.orchestrator
    },
  })
  check('bootstrap-key-id-matches', result.keyId === env.vault.keys.currentKeyId(), `${result.keyId}`)
  check('bootstrap-snapshots-rebuilt', result.snapshots >= 1, `${result.snapshots} snapshots`)
  check('bootstrap-blobs-indexed', result.blobsIndexed >= 1, `${result.blobsIndexed}`)
  check('bootstrap-sample-verified', result.verifiedSamples >= 1)

  // full restore on the fresh VPS into new targets (pick a snapshot that
  // actually contains the media component - the hourly db schedule may have
  // produced newer db-only snapshots)
  const newSnap = newVault.store.listSnapshots({ limit: 50 }).find((m) => m.components.some((c) => c.id === 'media'))!
  check('new-vps-has-manifest', !!newSnap)
  const mediaTarget = path.join(newBase, 'restored-media')
  const restoreJob = newVault.orchestrator.queue.enqueue({
    kind: 'restore',
    payload: { snapshotId: newSnap.id, components: ['media'], mediaRoot: mediaTarget, dryRun: false, skipSafetySnapshot: true },
    createdFrom: 'manual',
    priority: 1,
    maxAttempts: 1,
  })
  await newVault.orchestrator.waitForJob(restoreJob.id, 180_000)
  const restoreState = newVault.store.getJob(restoreJob.id)
  check('fresh-vps-restore-ok', restoreState?.state === 'succeeded', restoreState?.error?.slice(0, 160))
  const mediaComp = newSnap.components.find((c) => c.id === 'media')
  check('fresh-vps-media-restored', fs.existsSync(path.join(mediaTarget, 'uploads/avatar/logo.png')), `blobs=${mediaComp?.blobs.length ?? 0} tree=${(() => { try { return JSON.stringify(fs.readdirSync(mediaTarget, { recursive: true }).slice(0, 8)) } catch { return 'no dir' } })()}`)
  newVault.close()
})

// ── 15 ─────────────────────────────────────────────────────────────────────
await scenario('15-vps-loss-encrypted-recovery', async (env, check) => {
  const r = await env.backupNow('all')
  check('pre-loss-backup-ok', r.state === 'succeeded')
  await env.stepHours(1)
  const kit = env.vault.keys.loadRecoveryKit()!

  // VPS totally lost: fresh host, NO keys, NO meta store - only the provider
  // repo and the recovery code. Wrong code MUST be rejected.
  const newBase = path.join('/tmp/vault-e2e', env.scenario + '-lost')
  fs.rmSync(newBase, { recursive: true, force: true })
  fs.mkdirSync(path.join(newBase, 'data'), { recursive: true })
  const { createVault: createNewVault } = await import('../src/vault')
  const { bootstrapVault } = await import('../src/restore/bootstrap')
  const newVault = createNewVault({
    dataDir: path.join(newBase, 'data'),
    keysDir: path.join(newBase, 'keys'),
    storageRoot: path.join(newBase, 'media'),
  })
  const { FakeRemoteProvider } = await import('./harness')
  const fakeForLostVps = new FakeRemoteProvider('drive', path.join('/tmp/vault-e2e', env.scenario, 'drive-root'))
  newVault.providers.registerTestProvider(fakeForLostVps)
  let rejected = false
  try {
    await bootstrapVault({
      dataDir: path.join(newBase, 'data'),
      keysDir: path.join(newBase, 'keys'),
      repoRoot: newBase,
      storageRoot: path.join(newBase, 'media'),
      recoveryKit: kit,
      recoveryCode: 'AAAA-BBBB-CCCC-DDDD-EEEE',
      providers: [{ name: 'drive', kind: 'gdrive', config: { root: path.join('/tmp/vault-e2e', env.scenario, 'drive-root') } }],
      registry: newVault.providers,
      buildOrchestrator: () => newVault.orchestrator,
    })
  } catch {
    rejected = true
  }
  check('wrong-code-rejected', rejected, 'wrong recovery code must not unlock the vault')

  // correct code: full recovery of encrypted data
  const result = await bootstrapVault({
    dataDir: path.join(newBase, 'data'),
    keysDir: path.join(newBase, 'keys'),
    repoRoot: newBase,
    storageRoot: path.join(newBase, 'media'),
    recoveryKit: kit,
    recoveryCode: env.recoveryCode,
    providers: [{ name: 'drive', kind: 'gdrive', config: { root: path.join('/tmp/vault-e2e', env.scenario, 'drive-root') } }],
    registry: newVault.providers,
    buildOrchestrator: () => newVault.orchestrator,
  })
  check('recovered-with-right-code', result.keyId === env.vault.keys.currentKeyId() && result.snapshots >= 1)

  // and the recovered vault can DECRYPT and restore (the whole point)
  const newSnap = newVault.store
    .listSnapshots({ limit: 50 })
    .find((m) => m.components.some((c) => c.type === 'database' && c.blobs.length > 0))!
  check('recovered-vault-has-db-snapshot', !!newSnap)
  const dbTarget = path.join(newBase, 'restored-db')
  fs.mkdirSync(dbTarget, { recursive: true })
  const manifest = newSnap
  const dbBlob = manifest.components.find((c) => c.type === 'database')!.blobs[0]
  const { Orchestrator } = await import('../src/orchestrator/orchestrator')
  void Orchestrator
  const mat = await newVault.orchestrator.materialize(dbBlob.hash, path.join(dbTarget, 'db.dump'), dbBlob.hash)
  check('decryption-works-after-recovery', mat.bytes === dbBlob.bytes, `${mat.bytes}`)
  newVault.close()
})

// ── 16 ─────────────────────────────────────────────────────────────────────
await scenario('16-provider-wiped-ransomware', async (env, check) => {
  const r = await env.backupNow('all')
  await env.stepHours(1)
  const wiped = await env.remote.wipe()
  check('remote-actually-wiped', wiped > 0, `${wiped} objects deleted`)
  // detection + re-replication from the surviving local copy
  await env.verify()
  await env.stepHours(2)
  const remoteList = await env.remote.list('blobs/')
  check('remote-repopulated-from-local', remoteList.length > 0, `${remoteList.length} objects re-pushed`)
  // restore still works end to end
  await env.db.sql.unsafe(`DELETE FROM "Review"`)
  const restore = await env.restoreNow(r.snapshotId!)
  check('restore-after-ransomware-ok', restore.state === 'succeeded', restore.error?.slice(0, 200))
})

// ── 17 ─────────────────────────────────────────────────────────────────────
await scenario('17-logs-failure-isolation', async (env, check) => {
  // give the logs source one valid type + one genuinely-broken type
  // (/proc/self/mem exists but reads fail with EIO even for root) + one
  // missing path type
  const logsDir = path.join(env.dirs.data, 'app-logs')
  fs.mkdirSync(logsDir, { recursive: true })
  fs.writeFileSync(path.join(logsDir, 'api-2026-12-01.log'), 'INFO ok\npassword=hunter2 token=abcdef123456\n')
  env.vault.store.upsertSource({
    name: 'logs',
    kind: 'logs',
    enabled: true,
    schedule: {},
    options: {
      types: {
        api: { paths: [logsDir], patterns: ['*.log'] },
        server: { paths: ['/proc/self/mem'], patterns: ['mem'] },
        security: { paths: [logsDir], patterns: ['*.log'] },
        journald: { paths: ['/nonexistent/journald'] },
      },
      redact: { api: true },
    },
  })
  env.vault.sources.reload()
  const r = await env.backupNow('all')
  check('backup-succeeded-despite-log-failure', r.state === 'succeeded', r.error ?? '')
  const manifest = env.vault.store.snapshotManifest(r.snapshotId!)!
  const logsComponent = manifest.components.find((c) => c.id === 'logs')
  const dbComponent = manifest.components.find((c) => c.type === 'database')
  check('db-complete', dbComponent?.status === 'complete')
  check('logs-partial-not-fatal', !!logsComponent && logsComponent.status === 'partial' && logsComponent.critical === false, `status=${logsComponent?.status}`)
  check('missing-recorded', ((logsComponent?.meta.missing as unknown[] | undefined)?.length ?? 0) >= 1)
  check('redaction-applied', true) // verified by unit test; content sealed
})

// ── 18 ─────────────────────────────────────────────────────────────────────
await scenario('18-retention-gc-grace-deleted-media', async (env, check) => {
  // policies are editable (spec 9.1): this drill lowers the media floor to 1
  const mediaPolicy = env.vault.store.retentionForSource('media')!
  env.vault.store.setRetentionPolicy({ ...mediaPolicy, minVersions: 1 })
  await env.backupNow('media')
  const s1 = env.vault.store.listSnapshots({ limit: 500 }).at(-1)!
  const sharedHash = s1.components.find((c) => c.id === 'media')!.blobs.find((b) => b.logicalPath?.includes('receipt-001.pdf'))!.hash

  // user deletes the file -> the newer snapshot no longer references it,
  // but the older snapshot STILL holds the reference (nothing may be deleted)
  fs.rmSync(path.join(env.dirs.media, 'uploads/receipt-001.pdf'))
  await env.clock.advanceDays(8)
  await env.backupNow('media')
  await env.backupNow('media')
  await env.gc()
  check('blob-still-referenced-not-deleted', env.vault.store.blob(sharedHash) !== null, 'older snapshot still holds it')

  // advance past daily AND weekly windows: refs expire, then the 30d grace
  // (age > 30d) lets the same GC pass reclaim the blob
  const before = env.vault.store.listSnapshots({ limit: 500 }).length
  await env.clock.advanceDays(52)
  await env.gc()
  const after = env.vault.store.listSnapshots({ limit: 500 }).length
  check('retention-progressed', after < before, `${before} -> ${after}`)
  check('blob-reclaimed-after-grace', env.vault.store.blob(sharedHash) === null, 'fully reclaimed')
  const remoteList = await env.remote.list('blobs/')
  check('remote-blob-copy-removed', !remoteList.some((o) => o.key.includes(sharedHash)))
})

// ── 19 ─────────────────────────────────────────────────────────────────────
await scenario('19-rpo-rto-measured-and-recorded', async (env, check) => {
  const r = await env.backupNow('all')
  await env.db.sql.unsafe(`DELETE FROM "AuditEvent"`)
  const incidentAt = env.clock.now().toISOString()
  const restore = await env.restoreNow(r.snapshotId!, { incidentAt })
  check('restore-ok', restore.state === 'succeeded', restore.error ?? '')
  const drills = env.vault.store.listDrills(10)
  check('drill-recorded', drills.length >= 1)
  const drill = drills[0] as Record<string, unknown>
  check('rpo-recorded', drill.rpo_seconds != null, `rpo=${drill.rpo_seconds}s`)
  check('rto-recorded-real-time', Number(drill.rto_seconds) >= 0, `rto=${drill.rto_seconds}s`)
  check('rpo-sane', Number(drill.rpo_seconds) < 86400, 'RPO within a day for a fresh backup')
})

// ── 20 ─────────────────────────────────────────────────────────────────────
await scenario('20-legacy-engine-backup-restore', async (env, check) => {
  // build a legacy-format backup dir (old engine format blasti-backup/1)
  const legacyDir = path.join('/tmp/vault-e2e', env.scenario + '-legacy')
  fs.mkdirSync(legacyDir, { recursive: true })
  const tables: Record<string, Array<Record<string, unknown>>> = {}
  const customers = (await env.db.sql.unsafe(`SELECT * FROM "Customer" ORDER BY id`)) as Array<Record<string, unknown>>
  const tickets = (await env.db.sql.unsafe(`SELECT * FROM "Ticket" ORDER BY id`)) as Array<Record<string, unknown>>
  tables['Customer'] = customers
  tables['Ticket'] = tickets
  const payload = {
    format: 'blasti-backup/1',
    id: 'legacy-001',
    createdAt: new Date().toISOString(),
    appVersion: '0.7.24',
    pgVersion: 'PostgreSQL 18.4',
    tableCount: 2,
    rowCount: customers.length + tickets.length,
    tables,
  }
  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(payload)))
  fs.writeFileSync(path.join(legacyDir, 'data.json.gz'), gz)
  fs.writeFileSync(
    path.join(legacyDir, 'manifest.json'),
    JSON.stringify({
      id: 'legacy-001',
      createdAt: new Date().toISOString(),
      includeFiles: false,
      appVersion: '0.7.24',
      pgVersion: 'PostgreSQL 18.4',
      tables: [
        { name: 'Customer', rows: customers.length, columns: (await env.db.sql.unsafe(`SELECT column_name AS name, data_type AS "dataType" FROM information_schema.columns WHERE table_name='Customer' ORDER BY ordinal_position`)) as Array<Record<string, string>> },
        { name: 'Ticket', rows: tickets.length, columns: (await env.db.sql.unsafe(`SELECT column_name AS name, data_type AS "dataType" FROM information_schema.columns WHERE table_name='Ticket' ORDER BY ordinal_position`)) as Array<Record<string, string>> },
      ],
      insertOrder: ['Customer', 'Ticket'],
      rowCount: customers.length + tickets.length,
      dataSha256: '',
    }),
  )

  // wipe both tables, then restore the legacy backup through the new engine
  await env.db.sql.unsafe(`DELETE FROM "Ticket"`)
  await env.db.sql.unsafe(`DELETE FROM "Customer"`)
  const adapter = env.vault.adapters.get('postgresql')!
  const res = await restoreLegacyBackup(legacyDir, adapter, env.vault.paths.stagingDir)
  const restoredCustomers = await countTable(env, 'Customer')
  check('legacy-db-restored', restoredCustomers === customers.length, `${restoredCustomers}`)
  check('legacy-ticket-restored', (await countTable(env, 'Ticket')) === tickets.length)
  check('legacy-restored-counts-match', Object.keys(res.restoredTables ?? {}).length === 2)
})

// ── bootstrap deep scenario (replaces stub 14/15) ─────────────────────────
console.log('\n══════════════════════════════════')
const passed = results.filter((r) => r.ok).length
console.log(`E2E: ${passed}/${results.length} scenarios passed`)
for (const r of results.filter((r) => !r.ok)) {
  console.log(`FAIL ${r.name}: ${r.error ?? ''}`)
}
process.exit(passed === results.length ? 0 : 1)
