/**
 * Vault factory: wires paths, meta store, keys, cipher, providers, adapters,
 * sources and the orchestrator into one running system. Used by the service
 * entrypoint (index.ts), the CLI and the e2e harness - one wiring, no drift.
 */
import fs from 'node:fs'
import path from 'node:path'
import { detectRepoRoot } from './sources/registry'
import { EventBus } from './core/events'
import { RealClock, type Clock } from './core/clock'
import type { VaultPaths, VaultSettings } from './core/types'
import { MetaStore } from './meta/store'
import { KeyStore } from './crypto/keys'
import { CipherEngine } from './crypto/cipher'
import { ProviderRegistry } from './providers/registry'
import { AdapterRegistry } from './adapters/registry'
import { SourceRegistry, STORAGE_ROOT } from './sources/registry'
import { Orchestrator } from './orchestrator/orchestrator'
import { mkdirp } from './core/util'

export interface VaultOptions {
  dataDir?: string
  keysDir?: string
  clock?: Clock
  repoRoot?: string
  storageRoot?: string
  sqliteInstances?: Array<{ file: string }>
  bootstrapRestoreMode?: boolean
}

export interface Vault {
  paths: VaultPaths
  clock: Clock
  bus: EventBus
  store: MetaStore
  keys: KeyStore
  cipher: CipherEngine
  providers: ProviderRegistry
  adapters: AdapterRegistry
  sources: SourceRegistry
  orchestrator: Orchestrator
  settings(): VaultSettings
  queueCancel(id: string): void
  queuePause(id: string): void
  queueResume(id: string): void
  close(): void
}

export function defaultPaths(dataDir?: string, keysDir?: string): { dataDir: string; keysDir: string; repoRoot: string } {
  const repoRoot = detectRepoRoot()
  const data = dataDir ?? process.env.BLASTI_VAULT_DIR ?? path.join(repoRoot, 'vault-data')
  const keys = keysDir ?? process.env.BLASTI_VAULT_KEYS_DIR ?? path.join(repoRoot, '.vault-keys')
  return { dataDir: path.resolve(data), keysDir: path.resolve(keys), repoRoot }
}

export function createVault(opts: VaultOptions = {}): Vault {
  const { dataDir, keysDir, repoRoot } = defaultPaths(opts.dataDir, opts.keysDir)
  const clock = opts.clock ?? new RealClock()
  mkdirp(dataDir)
  mkdirp(keysDir)
  // key dir must never live inside the backup dir (spec 10.5)
  if (path.resolve(keysDir).startsWith(path.resolve(dataDir) + path.sep)) {
    throw new Error('BLASTI_VAULT_KEYS_DIR must be OUTSIDE the vault data dir (keys are never backed up)')
  }

  const paths: VaultPaths = {
    dataDir,
    keysDir,
    stagingDir: path.join(dataDir, 'staging'),
    manifestDir: path.join(dataDir, 'manifests'),
  }
  mkdirp(paths.stagingDir)
  mkdirp(paths.manifestDir)

  const bus = new EventBus(clock, path.join(dataDir, 'events.jsonl'))
  const store = new MetaStore(path.join(dataDir, 'vault.db'), clock)
  // persist events into the meta store (panel/API/audit queries read them)
  bus.on((e) => {
    try {
      store.appendEvent(e)
    } catch {
      /* event persistence must never break the flow */
    }
  })

  const keys = new KeyStore(keysDir)
  // auto-initialize on first boot (the service entrypoint surfaces the
  // one-time recovery code; library users can call initializeVaultKeys too)
  keys.initialize()
  const cipher = new CipherEngine(keys)

  const providers = new ProviderRegistry(store, keys)
  const adapters = new AdapterRegistry({ sqliteInstances: opts.sqliteInstances })
  const sources = new SourceRegistry(store, {
    repoRoot: opts.repoRoot ?? repoRoot,
    storageRoot: opts.storageRoot ?? process.env.BLASTI_STORAGE_DIR ?? STORAGE_ROOT,
    apiLogDir: process.env.BLASTI_API_LOG_DIR ?? null,
  })

  const orchestrator = new Orchestrator({
    paths,
    store,
    keys,
    cipher,
    providers,
    adapters,
    sources,
    clock,
    bus,
    settings: () => store.getSettings(),
    repoRoot: opts.repoRoot ?? repoRoot,
  })

  // default local provider (first independent copy) on first boot
  if (!store.providerByName('local')) {
    const sealed = keys.sealJson({ root: path.join(dataDir, 'repo') })
    store.upsertProvider({ id: 'prov-local', kind: 'local', name: 'local', configEnc: JSON.stringify(sealed) })
    bus.info('vault', 'provider.local', 'default local provider created at vault data repo', { root: path.join(dataDir, 'repo') })
  }

  // seed default retention policies + schedules from source config (spec 9, 11)
  orchestrator.retention.seedDefaults()
  seedDefaultSchedules(store)

  // optional admin-notification webhook from the environment (first boot)
  if (process.env.BLASTI_VAULT_NOTIFY_WEBHOOK) {
    const s = store.getSettings()
    if (!s.notificationWebhookUrl) {
      s.notificationWebhookUrl = process.env.BLASTI_VAULT_NOTIFY_WEBHOOK
      store.setSettings(s)
    }
  }

  const vault: Vault = {
    paths,
    clock,
    bus,
    store,
    keys,
    cipher,
    providers,
    adapters,
    sources,
    orchestrator,
    settings: () => store.getSettings(),
    queueCancel(id: string) {
      orchestrator.queue.cancel(id)
    },
    queuePause(id: string) {
      orchestrator.queue.pause(id)
    },
    queueResume(id: string) {
      orchestrator.queue.resume(id)
    },
    close() {
      orchestrator.stop()
      store.close()
    },
  }
  return vault
}

/** first-boot initialization: keys + recovery kit; returns the one-time code */
export function initializeVaultKeys(keysDir: string): { keyId: string; recoveryCode: string; created: boolean } {
  if (!fs.existsSync(keysDir)) mkdirp(keysDir)
  const keys = new KeyStore(keysDir)
  return keys.initialize()
}

/** derive schedule rows from each source's editable schedule config */
function seedDefaultSchedules(store: MetaStore): void {
  for (const src of store.allSources()) {
    const s = src.schedule ?? {}
    if (s.hourlyMinute != null) {
      store.upsertSchedule({ id: `sched-${src.name}-hourly`, source: src.name, kind: 'hourly', value: String(s.hourlyMinute) })
    }
    if (s.dailyAt) {
      store.upsertSchedule({ id: `sched-${src.name}-daily`, source: src.name, kind: 'daily', value: s.dailyAt })
    }
    if (s.weeklyOn) {
      store.upsertSchedule({ id: `sched-${src.name}-weekly`, source: src.name, kind: 'weekly', value: s.weeklyOn })
    }
    if (s.monthlyOn) {
      store.upsertSchedule({ id: `sched-${src.name}-monthly`, source: src.name, kind: 'monthly', value: s.monthlyOn })
    }
  }
}
