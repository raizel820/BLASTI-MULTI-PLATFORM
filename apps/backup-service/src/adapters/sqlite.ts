/**
 * SQLite adapter (first implementation batch, spec 2).
 *
 * WAL-safety: VACUUM INTO produces a compact, crash-consistent copy that
 * folds the WAL into the artifact (no separate -wal/-shm shipping needed,
 * fixing the audited "WAL not captured" class of bugs). The copy is verified
 * with PRAGMA integrity_check + table row counts before it is sealed.
 *
 * Restore: integrity_check on the artifact first (spec 3.12 refuses corrupt
 * restore), safety temp file, atomic rename over the live database, stale
 * -wal/-shm of the OLD database removed after replacement.
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { Database } from 'bun:sqlite'
import { crc64ish } from './base'
import { mkdirp, atomicWriteJson } from '../core/util'
import type {
  DbAdapter,
  DbCapabilities,
  DbInstanceInfo,
  DbRestoreOptions,
  DbSnapshotArtifact,
  DbVerifyExpectation,
  DbVerifyResult,
} from '../core/types'

export interface SqliteAdapterConfig {
  file: string
  /** where a restored db goes (default: same file) */
  restoreTo?: string
}

interface SqlTableMeta {
  name: string
  sql: string | null
  rows: number
}

export class SqliteAdapter implements DbAdapter {
  readonly kind = 'sqlite' as const
  readonly label = 'SQLite'
  readonly caps: DbCapabilities = {
    hotBackup: 'yes', // VACUUM INTO works on a live WAL database
    consistentSnapshot: 'yes',
    incremental: 'no', // content-addressed blob layer dedups unchanged pages at file level
    pitr: 'no',
    nativeTool: 'VACUUM INTO / PRAGMA integrity_check',
    firstBatch: true,
  }
  private cfg: SqliteAdapterConfig

  constructor(cfg: SqliteAdapterConfig) {
    this.cfg = cfg
  }

  private tableMeta(db: Database): SqlTableMeta[] {
    const tables = db
      .query("SELECT name, sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as Array<{ name: string; sql: string | null }>
    return tables.map((t) => {
      const cnt = db.query(`SELECT COUNT(*) AS c FROM "${t.name.replace(/"/g, '""')}"`).get() as { c: number }
      return { name: t.name, sql: t.sql, rows: Number(cnt.c) }
    })
  }

  private schemaHash(db: Database): string {
    const canon = this.tableMeta(db)
      .map((t) => `${t.name}:${t.sql ?? ''}`)
      .join('\n')
    return crc64ish(canon)
  }

  async detect(): Promise<DbInstanceInfo | null> {
    if (!fs.existsSync(this.cfg.file)) return null
    try {
      const db = new Database(this.cfg.file, { readonly: true })
      const v = (db.query('SELECT sqlite_version() AS v').get() as { v: string }).v
      const size = fs.statSync(this.cfg.file).size
      const meta = this.tableMeta(db)
      db.close()
      return {
        kind: this.kind,
        version: `SQLite ${v}`,
        serverString: v,
        sizeBytes: size,
        detail: { tables: meta.length, rows: meta.reduce((a, t) => a + t.rows, 0) },
      }
    } catch (e) {
      return { kind: this.kind, version: 'unknown', serverString: e instanceof Error ? e.message : '', sizeBytes: null }
    }
  }

  async snapshot(stagingDir: string): Promise<DbSnapshotArtifact> {
    mkdirp(stagingDir)
    const file = path.join(stagingDir, 'sqlite-snapshot.db')
    const src = new Database(this.cfg.file, { readonly: true })
    try {
      src.exec('PRAGMA wal_checkpoint(TRUNCATE);')
      src.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`)
    } finally {
      src.close()
    }
    // verify the copy immediately (spec 3: create-time verification)
    const copy = new Database(file, { readonly: true })
    let tableCounts: Record<string, number> = {}
    let integrity = 'ok'
    try {
      integrity = (copy.query('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check
      // fail fast BEFORE the artifact is sealed/uploaded: a failed integrity
      // check must never become a restorable-looking snapshot (spec 3)
      if (integrity !== 'ok') {
        throw new Error(`sqlite snapshot failed integrity_check: ${integrity}`)
      }
      tableCounts = Object.fromEntries(this.tableMeta(copy).map((t) => [t.name, t.rows]))
      const schemaHash = this.schemaHash(copy)
      atomicWriteJson(path.join(stagingDir, 'sqlite-meta.json'), {
        dbKind: 'sqlite',
        sourceFile: this.cfg.file,
        dbVersion: 'SQLite',
        tableCounts,
        schemaFingerprint: schemaHash,
        integrity,
      })
      var schemaFingerprint = schemaHash
    } finally {
      copy.close()
    }
    return {
      file,
      format: 'file-copy',
      sha256: '',
      bytes: fs.statSync(file).size,
      meta: {
        dbKind: 'sqlite',
        dbVersion: 'SQLite',
        tableCounts,
        schemaFingerprint: schemaFingerprint,
        integrity,
        sourceFile: this.cfg.file,
      },
    }
  }

  async verifyArtifact(artifact: DbSnapshotArtifact, expect: DbVerifyExpectation): Promise<DbVerifyResult> {
    const checks: Array<{ name: string; ok: boolean; detail?: string }> = []
    try {
      const db = new Database(artifact.file, { readonly: true })
      const integrity = (db.query('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check
      checks.push({ name: 'integrity_check', ok: integrity === 'ok', detail: integrity })
      const counts = Object.fromEntries(this.tableMeta(db).map((t) => [t.name, t.rows]))
      db.close()
      const expected = expect.tableCounts ?? (artifact.meta.tableCounts as Record<string, number> | undefined) ?? {}
      const mismatch = Object.entries(expected).filter(([t, n]) => counts[t] !== n)
      checks.push({
        name: 'row-counts',
        ok: mismatch.length === 0,
        detail: mismatch.length === 0 ? `${Object.keys(expected).length} tables verified` : `mismatch ${JSON.stringify(mismatch)}`,
      })
      return { ok: checks.every((c) => c.ok), checks, tableCounts: counts }
    } catch (e) {
      checks.push({ name: 'integrity_check', ok: false, detail: e instanceof Error ? e.message : String(e) })
      return { ok: false, checks }
    }
  }

  async precheckRestore(artifact: DbSnapshotArtifact, options: DbRestoreOptions): Promise<DbVerifyResult> {
    const checks: Array<{ name: string; ok: boolean; detail?: string }> = []
    const target = this.cfg.restoreTo ?? this.cfg.file
    checks.push({ name: 'target-known', ok: !!target, detail: target })
    if (fs.existsSync(target)) {
      try {
        const live = new Database(target, { readonly: true })
        const liveHash = this.schemaHash(live)
        live.close()
        const backupHash = artifact.meta.schemaFingerprint as string | undefined
        checks.push({
          name: 'schema-compat',
          ok: !options.strictSchema || !backupHash || liveHash === backupHash,
          detail: `live=${liveHash} backup=${backupHash ?? '-'}`,
        })
      } catch (e) {
        checks.push({ name: 'schema-compat', ok: false, detail: `live db unreadable: ${e instanceof Error ? e.message : ''}` })
      }
    } else {
      checks.push({ name: 'target-missing-ok', ok: true, detail: 'target does not exist yet (fresh restore)' })
    }
    return { ok: checks.every((c) => c.ok), checks }
  }

  async restore(artifact: DbSnapshotArtifact, options: DbRestoreOptions): Promise<{ restoredTables?: Record<string, number>; detail?: Record<string, unknown> }> {
    // refuse corrupt artifacts (spec 12.2)
    const verify = await this.verifyArtifact(artifact, { tableCounts: (artifact.meta.tableCounts as Record<string, number>) ?? {} })
    if (!verify.ok) {
      const failed = verify.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail}`).join('; ')
      throw new Error(`restore refused - artifact verification failed: ${failed}`)
    }
    const target = this.cfg.restoreTo ?? this.cfg.file
    mkdirp(path.dirname(target))
    const tmp = `${target}.restore-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    fs.copyFileSync(artifact.file, tmp)
    // atomic swap: rename over the live db
    fs.renameSync(tmp, target)
    // old wal/shm belong to the replaced database - remove to avoid corruption
    for (const suffix of ['-wal', '-shm']) {
      const f = `${target}${suffix}`
      if (fs.existsSync(f)) fs.rmSync(f)
    }
    const counts = (artifact.meta.tableCounts as Record<string, number>) ?? {}
    return { restoredTables: counts, detail: { target, atomicSwap: true } }
  }
}
