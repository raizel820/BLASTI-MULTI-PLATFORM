/**
 * Adapter registry: DB kind -> adapter instance. PostgreSQL is configured
 * from BLASTI_VAULT_PG_URL (falls back to the BLASTI DATABASE_URL), SQLite
 * instances are listed in the vault config. Capability matrix is exposed to
 * the panel/API (spec 2.7).
 */
import type { DbAdapter, DbKind } from '../core/types'
import { PostgresAdapter, type PostgresAdapterConfig } from './postgres'
import { SqliteAdapter, type SqliteAdapterConfig } from './sqlite'
import { makeFutureAdapters } from './skeletons'

export interface AdapterRegistryOptions {
  postgres?: PostgresAdapterConfig | null
  sqliteInstances?: SqliteAdapterConfig[]
}

export class AdapterRegistry {
  private adapters = new Map<string, DbAdapter>()

  constructor(opts: AdapterRegistryOptions = {}) {
    const pgCfg =
      opts.postgres ??
      (process.env.BLASTI_VAULT_PG_URL || process.env.DATABASE_URL
        ? { url: (process.env.BLASTI_VAULT_PG_URL || process.env.DATABASE_URL) as string }
        : null)
    if (pgCfg) this.adapters.set('postgresql', new PostgresAdapter(pgCfg))
    for (const s of opts.sqliteInstances ?? []) {
      this.adapters.set(`sqlite:${s.file}`, new SqliteAdapter(s))
    }
    for (const future of makeFutureAdapters()) {
      this.adapters.set(future.kind, future)
    }
  }

  get(kind: DbKind | string): DbAdapter | null {
    if (kind === 'sqlite') {
      // default sqlite instance = first registered
      for (const [key, adapter] of this.adapters) if (key.startsWith('sqlite:')) return adapter
      return null
    }
    return this.adapters.get(kind) ?? null
  }

  all(): DbAdapter[] {
    return [...this.adapters.values()]
  }

  /** runtime registration for sqlite instances (tests + config reloads) */
  registerSqliteInstance(cfg: SqliteAdapterConfig): void {
    this.adapters.set(`sqlite:${cfg.file}`, new SqliteAdapter(cfg))
  }

  /** capability matrix for the panel + acceptance report (spec 2.7) */
  capabilityMatrix(): Array<{ kind: string; label: string; caps: DbAdapter['caps']; implemented: boolean }> {
    return this.all().map((a) => ({ kind: a.kind, label: a.label, caps: a.caps, implemented: a.caps.firstBatch }))
  }
}
