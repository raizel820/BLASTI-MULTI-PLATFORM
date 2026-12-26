/**
 * Registered-but-not-yet-implemented adapters (spec 2.10: MySQL, MariaDB,
 * MongoDB, Redis, MSSQL). The interface, capability registration and
 * configuration plumbing exist so adding each engine means filling in ONE
 * class - the orchestrator, manifests, encryption, providers, retention and
 * restore flow never change. Calling snapshot/restore raises a precise
 * "first batch" error instead of silently pretending.
 */
import type {
  DbAdapter,
  DbCapabilities,
  DbInstanceInfo,
  DbSnapshotArtifact,
  DbRestoreOptions,
  DbVerifyExpectation,
  DbVerifyResult,
} from '../core/types'

export class NotImplementedAdapter implements DbAdapter {
  readonly kind: 'mysql' | 'mariadb' | 'mongodb' | 'redis' | 'mssql'
  readonly label: string
  readonly caps: DbCapabilities

  constructor(kind: 'mysql' | 'mariadb' | 'mongodb' | 'redis' | 'mssql', label: string, caps: Partial<DbCapabilities>) {
    this.kind = kind
    this.label = label
    this.caps = {
      hotBackup: 'no',
      consistentSnapshot: 'no',
      incremental: 'no',
      pitr: 'no',
      nativeTool: null,
      firstBatch: false,
      ...caps,
    }
  }

  private reject(op: string): never {
    throw new Error(
      `${this.label} adapter is registered but NOT implemented in the first batch (spec 2: PostgreSQL + SQLite ship first). ` +
        `${op} was not attempted; no data was touched. Implement ${this.kind}-adapter.ts to enable it.`,
    )
  }

  async detect(): Promise<DbInstanceInfo | null> {
    return null // not configured - honest registration, never fabricated
  }

  async snapshot(): Promise<DbSnapshotArtifact> {
    this.reject('snapshot')
  }

  async verifyArtifact(): Promise<DbVerifyResult> {
    this.reject('verifyArtifact')
  }

  async precheckRestore(_artifact: DbSnapshotArtifact, _options: DbRestoreOptions): Promise<DbVerifyResult> {
    this.reject('precheckRestore')
  }

  async restore(_artifact: DbSnapshotArtifact, _options: DbRestoreOptions): Promise<{ restoredTables?: Record<string, number> }> {
    this.reject('restore')
  }
}

export const registeredFutureAdapters: Array<{ kind: 'mysql' | 'mariadb' | 'mongodb' | 'redis' | 'mssql'; label: string; caps: Partial<DbCapabilities> }> = [
  {
    kind: 'mysql',
    label: 'MySQL',
    caps: { hotBackup: 'limited', consistentSnapshot: 'yes', incremental: 'wal-based', pitr: 'requires-archiving', nativeTool: 'mysqldump --single-transaction / mysqlbinlog' },
  },
  { kind: 'mariadb', label: 'MariaDB', caps: { hotBackup: 'limited', consistentSnapshot: 'yes', incremental: 'wal-based', pitr: 'requires-archiving', nativeTool: 'mariadb-dump --single-transaction / mariadb-backup' } },
  { kind: 'mongodb', label: 'MongoDB', caps: { hotBackup: 'yes', consistentSnapshot: 'yes', incremental: 'wal-based', pitr: 'requires-archiving', nativeTool: 'mongodump --oplog / mongorestore --oplogReplay' } },
  { kind: 'redis', label: 'Redis', caps: { hotBackup: 'limited', consistentSnapshot: 'limited', incremental: 'wal-based', pitr: 'no', nativeTool: 'BGSAVE / RDB+AOF copy' } },
  { kind: 'mssql', label: 'SQL Server', caps: { hotBackup: 'yes', consistentSnapshot: 'yes', incremental: 'wal-based', pitr: 'yes', nativeTool: 'BACKUP DATABASE / RESTORE' } },
]

export function makeFutureAdapters(): Array<NotImplementedAdapter> {
  return registeredFutureAdapters.map((d) => new NotImplementedAdapter(d.kind, d.label, d.caps))
}
