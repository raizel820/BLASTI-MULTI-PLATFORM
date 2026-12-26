/**
 * Provider registry: instantiates StorageProvider objects from sealed configs
 * stored in the meta store (credentials are AES-256-GCM sealed at rest,
 * spec 10.6) and fans uploads out to every enabled provider.
 *
 * Provider kinds: local | gdrive | s3 (AWS/R2/S3-compatible) | azure.
 * The retired audit targets (Cloudflare D1, external PostgreSQL) are NOT
 * providers: D1 was a SQLite-dialect copy target, not a storage backend; an
 * external PostgreSQL is a live-migration tool, not a DR copy. Both remain
 * available through the legacy engine until its retirement.
 */
import type { StorageProvider } from '../core/types'
import { LocalProvider, type LocalProviderConfig } from './local'
import { S3Provider, type S3ProviderConfig } from './s3'
import { GDriveProvider, type GDriveProviderConfig } from './gdrive'
import { AzureBlobProvider, type AzureProviderConfig } from './azure'
import { KeyStore } from '../crypto/keys'
import type { MetaStore, ProviderRow } from '../meta/store'

export interface R2Preset {
  endpoint: string
  region: 'auto'
}

export function r2Endpoint(accountId: string): string {
  return `https://${accountId}.r2.cloudflarestorage.com`
}

export class ProviderRegistry {
  private cache = new Map<string, StorageProvider>()

  constructor(
    private store: MetaStore,
    private keys: KeyStore,
  ) {}

  build(row: ProviderRow): StorageProvider {
    const cached = this.cache.get(row.name)
    if (cached) return cached
    const cfg = this.keys.openJson<Record<string, unknown>>(JSON.parse(row.configEnc) as { keyId: string; nonce: string; tag: string; ct: string })
    let provider: StorageProvider
    switch (row.kind) {
      case 'local':
        provider = new LocalProvider(row.name, cfg as unknown as LocalProviderConfig)
        break
      case 'gdrive':
        provider = new GDriveProvider(row.name, cfg as unknown as GDriveProviderConfig)
        break
      case 's3':
        provider = new S3Provider(row.name, cfg as unknown as S3ProviderConfig)
        break
      case 'azure':
        provider = new AzureBlobProvider(row.name, cfg as unknown as AzureProviderConfig)
        break
      default:
        throw new Error(`unknown provider kind: ${row.kind}`)
    }
    this.cache.set(row.name, provider)
    return provider
  }

  enabled(): StorageProvider[] {
    return this.store
      .allProviders()
      .filter((p) => p.enabled)
      .map((p) => this.build(p))
  }

  byName(name: string): StorageProvider | null {
    const row = this.store.providerByName(name)
    return row && row.enabled ? this.build(row) : null
  }

  /** test/e2e hook: inject a provider instance directly (fault fakes) */
  registerTestProvider(provider: StorageProvider): void {
    this.cache.set(provider.name, provider)
  }

  invalidateCache(name?: string): void {
    if (name) this.cache.delete(name)
    else this.cache.clear()
  }
}

export { LocalProvider, S3Provider, GDriveProvider, AzureBlobProvider }
export type { LocalProviderConfig, S3ProviderConfig, GDriveProviderConfig, AzureProviderConfig, StorageProvider }
