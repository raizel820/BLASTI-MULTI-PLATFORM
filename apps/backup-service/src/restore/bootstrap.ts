/**
 * DR Bootstrap (spec 12.10): rebuild a working vault on a FRESH VPS from the
 * provider repository alone - no BLASTI API, no old meta store, no old key
 * files required. Works while BLASTI is down.
 *
 * Flow: init keys (from recovery kit + code if the VPS was lost) ->
 * register providers -> rebuild the blob index from provider listings ->
 * download + decrypt the portable vault-state and per-snapshot manifests ->
 * verify sample blobs are materializable. Afterwards the vault can restore
 * anything exactly like on the original host.
 */
import fs from 'node:fs'
import path from 'node:path'
import { mkdirp } from '../core/util'
import { EventBus } from '../core/events'
import { RealClock } from '../core/clock'
import type { ProviderKind, StorageProvider } from '../core/types'
import { KeyStore } from '../crypto/keys'
import { CipherEngine } from '../crypto/cipher'
import type { RecoveryKit } from '../crypto/keys'
import { MetaStore } from '../meta/store'
import { ProviderRegistry } from '../providers/registry'
import type { Orchestrator } from '../orchestrator/orchestrator'

export interface BootstrapOptions {
  dataDir: string
  keysDir: string
  repoRoot: string
  storageRoot: string
  /** providers to register on the fresh host (kind + plaintext config) */
  providers: Array<{ name: string; kind: ProviderKind; config: Record<string, unknown> }>
  /** optional pre-built registry (lets tests inject provider fakes); built
   *  from the provider rows when omitted */
  registry?: ProviderRegistry
  /** when the VPS was lost: recover the key from an escrow kit + code */
  recoveryKit?: RecoveryKit | null
  recoveryCode?: string | null
  /** orchestrator used for materialize/verify + push re-replication */
  buildOrchestrator: (store: MetaStore) => Orchestrator
  bus?: EventBus
}

export interface BootstrapResult {
  keyId: string
  snapshots: number
  blobsIndexed: number
  verifiedSamples: number
  providers: Array<{ name: string; objects: number }>
}

export async function bootstrapVault(opts: BootstrapOptions): Promise<BootstrapResult> {
  const bus = opts.bus ?? new EventBus(new RealClock(), path.join(opts.dataDir, 'events.jsonl'))
  mkdirp(opts.dataDir)
  mkdirp(opts.keysDir)

  // 1. keys: recovery kit (VPS lost) or fresh init (old keysDir intact)
  const keys = new KeyStore(opts.keysDir)
  let keyId: string
  if (opts.recoveryKit && opts.recoveryCode) {
    keyId = keys.recoverFromKit(opts.recoveryKit, opts.recoveryCode)
    bus.audit('bootstrap', 'keys.recovered', `key ${keyId} recovered from escrow kit`, { keyId })
  } else {
    const init = keys.initialize()
    keyId = init.keyId
    if (init.created) {
      bus.warn('bootstrap', 'keys.fresh', 'fresh key created - blobs encrypted under OTHER key ids will need their key files', { keyId })
    }
  }
  const cipher = new CipherEngine(keys)

  // 2. fresh meta store + provider registration
  const store = new MetaStore(path.join(opts.dataDir, 'vault.db'))
  const settings = store.getSettings()
  settings.encryption.keyId = keyId
  store.setSettings(settings)
  for (const p of opts.providers) {
    const sealed = keys.sealJson(p.config)
    store.upsertProvider({ id: `prov-${p.name}`, kind: p.kind, name: p.name, configEnc: JSON.stringify(sealed) })
  }
  const providers = opts.registry ?? new ProviderRegistry(store, keys)

  // 3. rebuild the blob index from provider listings (fresh VPS: no local copy)
  let blobsIndexed = 0
  const providerObjects: Array<{ name: string; objects: number }> = []
  for (const row of store.allProviders()) {
    const provider = providers.build(row)
    let objects = 0
    try {
      const listing = await provider.list('blobs/')
      for (const item of listing) {
        // key: blobs/<h2>/<hash>.be1
        const m = item.key.match(/blobs\/([0-9a-f]{2})\/([0-9a-f]{64})\.be1$/)
        if (!m) continue
        const hash = m[2]
        store.registerBlobCopy(hash, row.name, item.key)
        objects++
      }
      providerObjects.push({ name: row.name, objects })
    } catch (err) {
      bus.warn('bootstrap', 'index.failed', `listing ${row.name} failed: ${err instanceof Error ? err.message : String(err)}`, {})
      providerObjects.push({ name: row.name, objects: 0 })
    }
  }
  blobsIndexed = providerObjects.reduce((a, p) => Math.max(a, p.objects), 0)

  // 4. portable state + per-snapshot manifests - try EVERY provider until
  // one yields the state (a fresh VPS local repo is always empty)
  let stateProvider: StorageProvider | null = null
  let stateBytes: Uint8Array | null = null
  for (const row of store.allProviders()) {
    const candidate = providers.build(row)
    const bytes = await candidate.get('state/vault-state.json').then((s) => readAll(s)).catch(() => null)
    if (bytes) {
      stateProvider = candidate
      stateBytes = bytes
      break
    }
  }
  if (!stateProvider) throw new Error('no provider holds state/vault-state.json - cannot bootstrap')
  let snapshots = 0
  let snapshotIds: Array<{ id: string }> = []
  if (stateBytes) {
    try {
      const state = JSON.parse(Buffer.from(cipher.openBytes(stateBytes)).toString('utf8')) as { snapshots: Array<{ id: string }> }
      snapshotIds = state.snapshots
      bus.info('bootstrap', 'state.read', `vault state lists ${snapshotIds.length} snapshots`, {})
    } catch {
      bus.warn('bootstrap', 'state.unreadable', 'vault-state.json unreadable - falling back to manifest listing', {})
    }
  }
  if (snapshotIds.length === 0) {
    const listing = await stateProvider.list('snapshots/').catch(() => [])
    snapshotIds = listing
      .map((l) => l.key.match(/snapshots\/([^/]+)\/manifest\.json/)?.[1])
      .filter((id): id is string => !!id)
      .map((id) => ({ id }))
  }

  const staging = path.join(opts.dataDir, 'bootstrap-staging')
  mkdirp(staging)
  for (const { id } of snapshotIds) {
    try {
      const ct = await stateProvider.get(`snapshots/${id}/manifest.json`).then((s) => readAll(s))
      const plain = cipher.openBytes(ct)
      const manifest = JSON.parse(Buffer.from(plain).toString('utf8')) as Parameters<MetaStore['insertSnapshot']>[0]
      // register snapshot + components + blob refs (refcounts rebuilt)
      const existing = store.snapshotManifest(id)
      if (!existing) {
        store.insertSnapshot({ ...manifest, status: manifest.status === 'creating' ? 'partial' : manifest.status }, null)
        snapshots++
      }
    } catch (err) {
      bus.warn('bootstrap', 'manifest.failed', `manifest ${id} unreadable: ${err instanceof Error ? err.message : String(err)}`, {})
    }
  }

  // 5. sanity: sample the newest blob copy is materializable (decrypt works)
  let verifiedSamples = 0
  const copies = store.allProviders().flatMap((p) => store.allBlobCopiesFor(p.name).slice(0, 3))
  const orchestrator = opts.buildOrchestrator(store)
  for (const copy of copies.slice(0, 3)) {
    try {
      const dest = path.join(staging, `verify-${copy.hash.slice(0, 10)}`)
      await orchestrator.materialize(copy.hash, dest, copy.hash)
      fs.rmSync(dest, { force: true })
      verifiedSamples++
    } catch (err) {
      bus.warn('bootstrap', 'verify.sample', `sample verify failed for ${copy.hash.slice(0, 10)}: ${err instanceof Error ? err.message : String(err)}`, {})
    }
  }
  fs.rmSync(staging, { recursive: true, force: true })

  bus.audit('bootstrap', 'bootstrap.done', `bootstrap complete: ${snapshots} snapshots, ${blobsIndexed} blob keys indexed, ${verifiedSamples} samples verified`, {
    keyId,
    snapshots,
    blobsIndexed,
    verifiedSamples,
  })
  return { keyId, snapshots, blobsIndexed, verifiedSamples, providers: providerObjects }
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
  }
  const total = chunks.reduce((a, c) => a + c.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.length
  }
  return out
}
