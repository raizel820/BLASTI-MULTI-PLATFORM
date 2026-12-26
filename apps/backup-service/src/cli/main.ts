/**
 * blasti-vault CLI (spec 1.7: independent ops tools). Every operational
 * action works WITHOUT the BLASTI API and without the BLASTI database.
 *
 *   bun src/cli/main.ts init                        first boot (keys + defaults)
 *   bun src/cli/main.ts status                      health overview
 *   bun src/cli/main.ts backup [source]             backup now (default all)
 *   bun src/cli/main.ts restore <snapshotId> [opts] restore (dry-run default)
 *   bun src/cli/main.ts restore-legacy <dir>        restore an OLD-engine backup
 *   bun src/cli/main.ts snapshots | jobs | events | drills
 *   bun src/cli/main.ts gc | verify [provider]
 *   bun src/cli/main.ts provider add|list|remove    manage storage providers
 *   bun src/cli/main.ts key rotate                  new key (old retained)
 *   bun src/cli/main.ts bootstrap --kit <file> --code <code>   fresh VPS DR
 *   bun src/cli/main.ts serve                       run the service (same as index)
 */
import { createVault as buildVault, initializeVaultKeys, defaultPaths } from '../vault'
import { bootstrapVault } from '../restore/bootstrap'
import { restoreLegacyBackup } from '../restore/legacy'
import { VaultApiServer } from '../api/server'
import fs from 'node:fs'

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

function flag(name: string): boolean {
  return process.argv.includes(`--${name}`)
}

async function main(): Promise<void> {
  const cmd = process.argv[2] ?? 'status'
  const vault = buildVault()

  switch (cmd) {
    case 'init': {
      const init = initializeVaultKeys(defaultPaths().keysDir)
      console.log(`keys ${init.created ? 'created' : 'already present'} (${init.keyId})`)
      if (init.created && init.recoveryCode) console.log(`RECOVERY CODE (store OFF the VPS, shown once): ${init.recoveryCode}`)
      console.log(`sources: ${vault.sources.all().map((s) => s.name).join(', ')}`)
      console.log(`providers: ${vault.store.allProviders().map((p) => `${p.name}(${p.kind})`).join(', ')}`)
      vault.close()
      return
    }
    case 'status': {
      console.log(JSON.stringify(vault.orchestrator.health(), null, 2))
      vault.close()
      return
    }
    case 'backup': {
      const source = process.argv[3] ?? 'all'
      const jobId = await vault.orchestrator.backupNow(source, `CLI backup ${new Date().toISOString()}`)
      const job = vault.store.getJob(jobId)
      console.log(`backup job ${jobId}: ${job?.state}${job?.error ? ` - ${job.error}` : ''}`)
      const snaps = vault.store.listSnapshots({ limit: 1 })
      if (snaps[0]) console.log(`snapshot ${snaps[0].id} ${snaps[0].status} blobs=${snaps[0].totals.blobs} plain=${snaps[0].totals.plainBytes}`)
      vault.close()
      process.exit(job?.state === 'succeeded' ? 0 : 1)
      return
    }
    case 'restore': {
      const snapshotId = process.argv[3]
      if (!snapshotId) throw new Error('usage: restore <snapshotId> [--dry-run] [--components a,b] [--media-root dir]')
      const components = arg('components') ? arg('components')!.split(',') : 'all'
      const payload: Record<string, unknown> = {
        snapshotId,
        components,
        dryRun: flag('dry-run') ?? false,
        skipSafetySnapshot: flag('skip-safety'),
        mediaRoot: arg('media-root'),
        configsRoot: arg('configs-root'),
      }
      const jobId = await vault.orchestrator.restoreNow(payload)
      const job = vault.store.getJob(jobId)
      console.log(`restore job ${jobId}: ${job?.state}${job?.error ? ` - ${job.error}` : ''}`)
      vault.close()
      process.exit(job?.state === 'succeeded' ? 0 : 1)
      return
    }
    case 'restore-legacy': {
      const dir = process.argv[3]
      if (!dir || !fs.existsSync(dir)) throw new Error('usage: restore-legacy <old-backup-dir>')
      const adapter = vault.adapters.get('postgresql')
      if (!adapter) throw new Error('PostgreSQL adapter not configured')
      console.log('restoring legacy backup (atomic; precheck runs first)...')
      const res = await restoreLegacyBackup(dir, adapter, vault.paths.stagingDir)
      console.log(`legacy restore done: ${JSON.stringify(res.restoredTables)} files=${res.filesRestored ?? 0}`)
      vault.close()
      return
    }
    case 'snapshots': {
      for (const m of vault.store.listSnapshots({ limit: Number(arg('limit') ?? 30) })) {
        console.log(`${m.createdAt} ${m.id} ${m.status} ${m.components.map((c) => `${c.id}:${c.status}`).join(' ')} plain=${m.totals.plainBytes}`)
      }
      vault.close()
      return
    }
    case 'jobs': {
      for (const j of vault.store.listJobs({ limit: Number(arg('limit') ?? 30) })) {
        console.log(`${j.createdAt} ${j.kind} ${j.state} attempts=${j.attempts} ${j.error ?? ''}`)
      }
      vault.close()
      return
    }
    case 'events': {
      for (const e of vault.store.listEvents(Number(arg('limit') ?? 50))) {
        console.log(`[${e.level}] ${e.at} ${e.scope}/${e.code} ${e.message}`)
      }
      vault.close()
      return
    }
    case 'drills': {
      for (const d of vault.store.listDrills(Number(arg('limit') ?? 30))) {
        console.log(`${d.ran_at} ${d.scenario} rpo=${d.rpo_seconds ?? '-'}s rto=${d.rto_seconds ?? '-'}s ${d.result}`)
      }
      vault.close()
      return
    }
    case 'gc': {
      const jobId = await vault.orchestrator.gcNow()
      const job = vault.store.getJob(jobId)
      console.log(`gc job ${jobId}: ${job?.state}${job?.error ? ` - ${job.error}` : ''}`)
      vault.close()
      return
    }
    case 'verify': {
      const job = vault.orchestrator.queue.enqueue({ kind: 'verify-provider', payload: { provider: process.argv[3] }, createdFrom: 'manual' })
      await vault.orchestrator.waitForJob(job.id)
      console.log(`verify job ${job.id}: ${job.state}${job.error ? ` - ${job.error}` : ''}`)
      vault.close()
      return
    }
    case 'provider': {
      const sub = process.argv[3]
      if (sub === 'add') {
        const name = arg('name')!
        const kind = arg('kind')!
        const configJson = arg('config')
        if (!name || !kind || !configJson) throw new Error('usage: provider add --name x --kind gdrive|s3|azure|local --config \'{"...": "..."}\'')
        const config = JSON.parse(configJson) as Record<string, unknown>
        const sealed = vault.keys.sealJson(config)
        vault.store.upsertProvider({ id: `prov-${name}`, kind, name, configEnc: JSON.stringify(sealed) })
        vault.providers.invalidateCache(name)
        console.log(`provider ${name} (${kind}) stored (credentials sealed)`)
      } else if (sub === 'list') {
        for (const p of vault.store.allProviders()) console.log(`${p.name} ${p.kind} enabled=${p.enabled} usage=${p.usageBytes}`)
      } else if (sub === 'remove') {
        const name = process.argv[4]
        if (!name || name === 'local') throw new Error('refusing to remove missing/local provider')
        vault.store.deleteProvider(name)
        vault.providers.invalidateCache(name)
        console.log(`provider ${name} removed`)
      } else {
        throw new Error('usage: provider add|list|remove')
      }
      vault.close()
      return
    }
    case 'key': {
      const sub = process.argv[3]
      if (sub === 'rotate') {
        const res = vault.keys.rotate()
        console.log(`new key ${res.keyId}`)
        console.log(`RECOVERY CODE (store OFF the VPS): ${res.recoveryCode}`)
      } else {
        throw new Error('usage: key rotate')
      }
      vault.close()
      return
    }
    case 'bootstrap': {
      const kitFile = arg('kit')
      const code = arg('code')
      const providerJson = arg('providers')
      if (!providerJson) throw new Error('usage: bootstrap --providers \'[{"name":"drive","kind":"gdrive","config":{...}}]\' [--kit recovery-kit.json --code XXXX-...]')
      const providers = JSON.parse(providerJson) as Array<{ name: string; kind: string; config: Record<string, unknown> }>
      const kit = kitFile ? (JSON.parse(fs.readFileSync(kitFile, 'utf8')) as never) : null
      const result = await bootstrapVault({
        dataDir: defaultPaths().dataDir,
        keysDir: defaultPaths().keysDir,
        repoRoot: defaultPaths().repoRoot,
        storageRoot: process.env.BLASTI_STORAGE_DIR ?? '',
        providers: providers as never,
        recoveryKit: kit,
        recoveryCode: code ?? null,
        buildOrchestrator: (store) => {
          const v = buildVault({ dataDir: defaultPaths().dataDir, keysDir: defaultPaths().keysDir })
          return v.orchestrator
        },
      })
      console.log(`bootstrap done: keyId=${result.keyId} snapshots=${result.snapshots} blobs=${result.blobsIndexed} samplesVerified=${result.verifiedSamples}`)
      vault.close()
      return
    }
    case 'serve': {
      const init = initializeVaultKeys(defaultPaths().keysDir)
      if (init.created && init.recoveryCode) console.log(`RECOVERY CODE (store OFF the VPS): ${init.recoveryCode}`)
      vault.orchestrator.queue.recoverOrphans()
      vault.orchestrator.start(15_000)
      const port = Number(process.env.BLASTI_VAULT_PORT ?? vault.settings().apiPort ?? 3010)
      const api = new VaultApiServer(vault, { port, token: process.env.BLASTI_VAULT_TOKEN ?? null })
      await api.listen()
      console.log(`[vault] serving on 127.0.0.1:${port} (panel: /api/panel)`)
      return // keeps running
    }
    default:
      throw new Error(`unknown command: ${cmd}`)
  }
}

void main().catch((err) => {
  console.error('error:', err instanceof Error ? err.message : err)
  process.exit(1)
})
