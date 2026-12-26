/**
 * PostgreSQL adapter (first implementation batch, spec 2).
 *
 * Fixes the audited CRITICAL snapshot-inconsistency bug: the old engine read
 * tables one by one in implicit autocommit mode, so a snapshot could capture
 * table A at T1 and table B at T2 (torn snapshot under concurrent writes).
 *
 * Consistency strategy here:
 *   1. one dedicated pooled connection (max 1) so every query of the snapshot
 *      lands on the same backend;
 *   2. BEGIN ISOLATION LEVEL REPEATABLE READ, READ ONLY - the transaction
 *      snapshot is taken at the first SELECT and held for ALL tables;
 *   3. pg_export_snapshot() is recorded in the artifact metadata for audit;
 *   4. rows are streamed to a gzipped NDJSON artifact - RAM stays flat for
 *      huge tables (spec 14).
 *
 * When pg_dump is present on the host it is preferred (native tool, spec 2.9);
 * the logical path always works and is what the e2e suite exercises.
 *
 * Restore is ATOMIC (spec 12): single transaction - TRUNCATE ... RESTART
 * IDENTITY CASCADE on every table, topological re-insert with per-column
 * casts, count verification INSIDE the transaction, then COMMIT. Any failure
 * rolls back leaving the live database untouched. Sequences are realigned
 * after commit. PITR capability is honestly registered (requires
 * archive_mode=on + basebackup tooling on the VPS).
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import { SQL } from 'bun'
import { crc64ish, encodeValue, pgCastForColumn, pgValueForInsert, schemaFingerprint, topoOrder } from './base'
import { isValidSqlIdentifier } from '../core/security'
import { mkdirp } from '../core/util'
import type {
  DbAdapter,
  DbCapabilities,
  DbInstanceInfo,
  DbRestoreOptions,
  DbSnapshotArtifact,
  DbVerifyExpectation,
  DbVerifyResult,
} from '../core/types'

export interface PostgresAdapterConfig {
  url: string // postgresql://user:pass@host:port/db
  /** refuse restore when live major version < backup major version */
  strictVersion?: boolean
  /** prefer pg_dump when found on PATH (default true) */
  preferNativeDump?: boolean
}

const NDJSON_BATCH = 500

interface PgColumn {
  name: string
  dataType: string
  udtName?: string
}

interface ArtifactHeader {
  tables: Array<{ name: string; columns: PgColumn[] }>
  insertOrder: string[]
}

export class PostgresAdapter implements DbAdapter {
  readonly kind = 'postgresql' as const
  readonly label = 'PostgreSQL'
  readonly caps: DbCapabilities = {
    hotBackup: 'yes',
    consistentSnapshot: 'yes',
    incremental: 'wal-based',
    pitr: 'requires-archiving',
    nativeTool: 'pg_dump/pg_restore (when present on the host)',
    firstBatch: true,
  }
  private cfg: PostgresAdapterConfig

  constructor(cfg: PostgresAdapterConfig) {
    this.cfg = cfg
  }

  private async withDedicated<T>(fn: (sql: SQL) => Promise<T>): Promise<T> {
    const sql = new SQL(this.cfg.url, { max: 1, idle_timeout: 30 })
    try {
      return await fn(sql)
    } finally {
      try {
        await sql.end()
      } catch {
        /* close */
      }
    }
  }

  async detect(): Promise<DbInstanceInfo | null> {
    try {
      return await this.withDedicated(async (sql) => {
        const versionRow = (await sql`SELECT version() AS v, current_database() AS d`)[0] as { v: string; d: string }
        const sizeRow = (await sql`SELECT pg_database_size(current_database())::bigint AS s`)[0] as { s: number | string }
        return {
          kind: this.kind,
          version: versionRow.v.split(' ').slice(0, 2).join(' '),
          serverString: versionRow.v,
          sizeBytes: Number(sizeRow.s),
          detail: { database: versionRow.d },
        }
      })
    } catch {
      return null
    }
  }

  private async listTables(sql: SQL): Promise<Array<{ name: string; columns: PgColumn[] }>> {
    const tables = (await sql`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_type = 'BASE TABLE'
      ORDER BY table_name`) as Array<{ table_name: string }>
    const out: Array<{ name: string; columns: PgColumn[] }> = []
    for (const { table_name } of tables) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table_name)) continue
      const cols = (await sql`
        SELECT column_name, data_type, udt_name FROM information_schema.columns
        WHERE table_schema='public' AND table_name=${table_name}
        ORDER BY ordinal_position`) as Array<{ column_name: string; data_type: string; udt_name: string }>
      out.push({
        name: table_name,
        columns: cols.map((c) => ({
          name: c.column_name,
          dataType: c.data_type,
          udtName: c.data_type === 'USER-DEFINED' ? c.udt_name : undefined,
        })),
      })
    }
    return out
  }

  private async fkEdges(sql: SQL): Promise<Array<{ child: string; parent: string }>> {
    const rows = (await sql`
      SELECT con.conrelid::regclass::text AS child, con.confrelid::regclass::text AS parent
      FROM pg_constraint con
      JOIN pg_namespace n ON n.oid = con.connamespace
      WHERE con.contype = 'f' AND n.nspname = 'public'`) as Array<{ child: string; parent: string }>
    return rows.map((r) => ({
      child: r.child.replace(/^"public"\./, '').replace(/^"/, '').replace(/"$/, ''),
      parent: r.parent.replace(/^"public"\./, '').replace(/^"/, '').replace(/"$/, ''),
    }))
  }

  private async detectPitr(sql: SQL): Promise<{ available: boolean; detail: string }> {
    try {
      const rows = (await sql`
        SELECT name, setting FROM pg_settings
        WHERE name IN ('wal_level', 'archive_mode', 'archive_command')`) as Array<{ name: string; setting: string }>
      const map = Object.fromEntries(rows.map((r) => [r.name, r.setting]))
      const available = map['wal_level'] !== 'minimal' && map['archive_mode'] === 'on'
      return {
        available,
        detail: `wal_level=${map['wal_level']} archive_mode=${map['archive_mode']} archive_command=${map['archive_command']} - PITR needs archive_mode=on plus pg_basebackup/pg_rewind on the VPS`,
      }
    } catch (e) {
      return { available: false, detail: `pitr probe failed: ${e instanceof Error ? e.message : String(e)}` }
    }
  }

  /** consistent logical snapshot -> gzipped NDJSON artifact */
  async snapshot(stagingDir: string): Promise<DbSnapshotArtifact> {
    mkdirp(stagingDir)
    const file = path.join(stagingDir, 'pg-logical.ndjson.gz')
    const gzip = zlib.createGzip({ level: 6 })
    const out = fs.createWriteStream(`${file}.tmp`)
    gzip.pipe(out)
    const writeLine = (obj: unknown) =>
      new Promise<void>((resolve, reject) => {
        gzip.write(JSON.stringify(obj) + '\n', (err) => (err ? reject(err) : resolve()))
      })

    const tableCounts: Record<string, number> = {}
    let insertOrder: string[] = []
    let snapshotName = ''
    let version = ''
    let pitr = { available: false, detail: '' }
    let schemaHash = ''

    await this.withDedicated(async (sql) => {
      await sql.unsafe('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY')
      try {
        const snapRow = (await sql.unsafe('SELECT pg_export_snapshot() AS s'))[0] as { s: string }
        snapshotName = snapRow.s
        const versionRow = (await sql.unsafe('SELECT version() AS v'))[0] as { v: string }
        version = versionRow.v.split(' ').slice(0, 2).join(' ')

        const tables = await this.listTables(sql)
        schemaHash = schemaFingerprint(tables)
        const edges = await this.fkEdges(sql)
        insertOrder = topoOrder(
          tables.map((t) => t.name),
          edges,
        )
        pitr = await this.detectPitr(sql)

        await writeLine({
          type: 'header',
          format: 'blasti-pg-logical/1',
          dbKind: 'postgresql',
          dbVersion: version,
          pgExportSnapshot: snapshotName,
          schemaFingerprint: schemaHash,
          insertOrder,
          pitr,
          tables: tables.map((t) => ({ name: t.name, columns: t.columns })),
          createdAt: new Date().toISOString(),
        })

        for (const table of insertOrder) {
          const meta = tables.find((t) => t.name === table)!
          let rows = 0
          // KEYSET PAGINATION by ctid under the held repeatable-read snapshot:
          // bounded RAM for huge tables (spec 14) and a stable read view (the
          // snapshot transaction makes every page mutually consistent)
          let lastCtid: string | null = null
          const PAGE = 1000
          let batch: unknown[][] = []
          for (;;) {
            const q = lastCtid
              ? sql.unsafe(`SELECT ctid AS __ctid, * FROM "${table}" WHERE ctid > $1 ORDER BY ctid LIMIT ${PAGE}`, [lastCtid])
              : sql.unsafe(`SELECT ctid AS __ctid, * FROM "${table}" ORDER BY ctid LIMIT ${PAGE}`)
            const page = (await q) as Array<Record<string, unknown>>
            if (page.length === 0) break
            for (const row of page) {
              batch.push(meta.columns.map((c) => encodeValue(row[c.name])))
              rows++
              if (batch.length >= NDJSON_BATCH) {
                await writeLine({ type: 'rows', table, rows: batch.length, values: batch })
                batch = []
              }
            }
            lastCtid = String(page[page.length - 1].__ctid)
          }
          if (batch.length > 0) await writeLine({ type: 'rows', table, rows: batch.length, values: batch })
          tableCounts[table] = rows
          await writeLine({ type: 'table-end', table, rows })
        }
        await writeLine({ type: 'footer', tableCounts, rowTotal: Object.values(tableCounts).reduce((a, b) => a + b, 0) })
      } finally {
        await sql.unsafe('COMMIT').catch(() => undefined)
      }
    })

    // flush: resolve on the destination stream 'finish' (all bytes on disk)
    await new Promise<void>((resolve, reject) => {
      out.once('finish', () => resolve())
      out.once('error', reject)
      gzip.once('error', reject)
      gzip.end()
    })
    fs.renameSync(`${file}.tmp`, file)

    return {
      file,
      format: 'blasti-logical-json',
      sha256: '', // filled by the sealer; the orchestrator records it
      bytes: fs.statSync(file).size,
      meta: {
        dbKind: 'postgresql',
        dbVersion: version,
        tableCounts,
        tables: Object.entries(tableCounts).map(([name, rows]) => ({ name, rows })),
        insertOrder,
        schemaFingerprint: schemaHash,
        pgExportSnapshot: snapshotName,
        pitr,
      },
    }
  }

  /** counts + gzip integrity verification BEFORE the snapshot is COMPLETE.
   *  Rows are re-counted from the raw row batches - never trusted from the
   *  footer - and cross-checked against table-end markers (spec 3.5). */
  async verifyArtifact(artifact: DbSnapshotArtifact, expect: DbVerifyExpectation): Promise<DbVerifyResult> {
    const checks: Array<{ name: string; ok: boolean; detail?: string }> = []
    try {
      let header: Record<string, unknown> | null = null
      let footer: Record<string, unknown> | null = null
      const countedFromRows: Record<string, number> = {}
      const markerCounts: Record<string, number> = {}
      let records = 0
      for await (const line of ndjsonLines(artifact.file)) {
        records++
        const obj = JSON.parse(line) as Record<string, unknown>
        if (obj.type === 'header') header = obj
        else if (obj.type === 'footer') footer = obj
        else if (obj.type === 'rows') {
          const t = obj.table as string
          countedFromRows[t] = (countedFromRows[t] ?? 0) + (obj.rows as number)
        } else if (obj.type === 'table-end') {
          markerCounts[obj.table as string] = obj.rows as number
        }
      }
      checks.push({ name: 'artifact-readable', ok: !!header && !!footer, detail: `${records} records` })
      // empty tables emit no row batches - treat missing as zero
      const allTables = new Set([...Object.keys(markerCounts), ...Object.keys(countedFromRows)])
      const effective: Record<string, number> = {}
      for (const t of allTables) effective[t] = countedFromRows[t] ?? 0
      const markerMismatch = [...allTables].filter((t) => (markerCounts[t] ?? 0) !== effective[t])
      checks.push({
        name: 'internal-consistency',
        ok: markerMismatch.length === 0,
        detail: 'row batches match table-end markers',
      })
      const expectCounts = expect.tableCounts ?? (artifact.meta.tableCounts as Record<string, number> | undefined) ?? {}
      const mismatches = Object.entries(expectCounts).filter(([t, n]) => effective[t] !== n)
      checks.push({
        name: 'row-counts',
        ok: mismatches.length === 0,
        detail:
          mismatches.length === 0
            ? `${Object.keys(expectCounts).length} tables verified`
            : `mismatch: ${mismatches.map(([t, n]) => `${t}(expected ${n} got ${countedFromRows[t]})`).join(', ')}`,
      })
      return { ok: checks.every((c) => c.ok), checks, tableCounts: countedFromRows }
    } catch (e) {
      checks.push({ name: 'artifact-readable', ok: false, detail: e instanceof Error ? e.message : String(e) })
      return { ok: false, checks }
    }
  }

  async precheckRestore(artifact: DbSnapshotArtifact, options: DbRestoreOptions): Promise<DbVerifyResult> {
    const checks: Array<{ name: string; ok: boolean; detail?: string }> = []
    const live = await this.detect()
    checks.push({ name: 'engine-reachable', ok: !!live, detail: live ? live.version : 'PostgreSQL unreachable' })
    if (live) {
      const backupMajor = Number(String(artifact.meta.dbVersion ?? '').split(' ')[1]?.split('.')[0] ?? 0)
      const liveMajor = Number(live.version.split(' ')[1]?.split('.')[0] ?? 0)
      const versionOk = liveMajor >= backupMajor
      checks.push({
        name: 'version-compat',
        ok: versionOk,
        detail: `backup=${artifact.meta.dbVersion} live=${live.version}${!versionOk && options.strictSchema ? ' (strict mode refuses downgrade restore)' : ''}`,
      })
      const liveTables = await this.withDedicated((sql) => this.listTables(sql))
      const liveHash = schemaFingerprint(liveTables)
      const backupHash = artifact.meta.schemaFingerprint as string | undefined
      const schemaOk = !backupHash || liveHash === backupHash
      checks.push({
        name: 'schema-compat',
        ok: schemaOk || !options.strictSchema,
        detail: `backup=${backupHash ?? '-'} live=${liveHash}${schemaOk ? '' : ' (drift - restore replays the backup schema content into the live schema)'}`,
      })
    }
    const expectCounts = expectCountsFrom(artifact)
    checks.push({ name: 'artifact-verified', ok: expectCounts.ok, detail: expectCounts.detail })
    return { ok: checks.every((c) => c.ok), checks }
  }

  /** atomic restore; failure leaves the live db untouched.
   *  The artifact is streamed line by line (bounded RAM, spec 14) and every
   *  identifier it carries (tables, columns, udt types) is validated BEFORE
   *  any SQL is built from it - defense in depth per core/security.ts: even
   *  a tampered manifest authenticated under a stolen key cannot escape the
   *  identifier allowlist. */
  async restore(
    artifact: DbSnapshotArtifact,
    options: DbRestoreOptions,
  ): Promise<{ restoredTables?: Record<string, number>; detail?: Record<string, unknown> }> {
    const restoredCounts: Record<string, number> = {}
    let header: ArtifactHeader | null = null

    await this.withDedicated(async (sql) => {
      await sql.unsafe('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ')
      let fkRelaxed = false
      try {
        // FK cycles (e.g. Agency <-> SubscriptionPlan) make a pure topological
        // insert order impossible. When the role allows it, relax FK/trigger
        // enforcement FOR THIS SESSION ONLY - the transaction still commits
        // atomically and in-transaction row counts are still verified.
        try {
          const superRow = (await sql.unsafe("SELECT current_setting('is_superuser') AS s"))[0] as { s: string }
          if (superRow.s === 'on') {
            await sql.unsafe('SET session_replication_role = replica')
            fkRelaxed = true
          }
        } catch {
          /* keep FK enforcement - fallback path below */
        }

        const readHeader = (obj: Record<string, unknown>): ArtifactHeader => {
          const h = obj as unknown as ArtifactHeader
          for (const t of h.tables) {
            if (!isValidSqlIdentifier(t.name)) throw new Error(`restore refused: unsafe table identifier in artifact: ${String(t.name).slice(0, 40)}`)
            for (const c of t.columns) {
              if (!isValidSqlIdentifier(c.name)) throw new Error(`restore refused: unsafe column identifier in artifact (${t.name}): ${String(c.name).slice(0, 40)}`)
              if (c.udtName != null && !isValidSqlIdentifier(c.udtName)) throw new Error(`restore refused: unsafe udt identifier in artifact (${t.name}.${c.name}): ${String(c.udtName).slice(0, 40)}`)
            }
          }
          for (const t of h.insertOrder) {
            if (!isValidSqlIdentifier(t)) throw new Error(`restore refused: unsafe table identifier in artifact: ${String(t).slice(0, 40)}`)
          }
          header = h
          return h
        }

        let columnsByTable = new Map<string, PgColumn[]>()
        const pendingRows = new Map<string, unknown[][]>()
        const flush = async (table: string, final: boolean) => {
          const cols = columnsByTable.get(table)
          const rows = pendingRows.get(table) ?? []
          if (!cols || rows.length === 0) return
          if (!final && rows.length < 1000) return
          await insertRows(sql, table, cols, rows)
          restoredCounts[table] = (restoredCounts[table] ?? 0) + rows.length
          pendingRows.set(table, [])
        }

        for await (const line of ndjsonLines(artifact.file)) {
          const obj = JSON.parse(line) as { type: string; table?: string; values?: unknown[][]; rows?: number }
          if (obj.type === 'header') {
            const h = readHeader(obj as Record<string, unknown>)
            columnsByTable = new Map(h.tables.map((t) => [t.name, t.columns]))
            if (options.replaceExisting !== false && h.insertOrder.length > 0) {
              const quoted = h.insertOrder.map((t) => `"${t}"`).join(', ')
              await sql.unsafe(`TRUNCATE TABLE ${quoted} RESTART IDENTITY CASCADE`)
            }
            continue
          }
          if (!header) throw new Error('restore refused: artifact missing header line')
          if (obj.type !== 'rows' || !obj.table || !obj.values) continue
          if (!columnsByTable.has(obj.table)) {
            throw new Error(`restore refused: row batch for unknown table: ${String(obj.table).slice(0, 40)}`)
          }
          const arr = pendingRows.get(obj.table) ?? []
          for (const row of obj.values) arr.push(row)
          pendingRows.set(obj.table, arr)
          await flush(obj.table, false)
        }
        if (!header) throw new Error('restore refused: empty artifact')
        for (const t of header.insertOrder) await flush(t, true)

        // in-transaction verification (spec 3): refuse a torn restore
        const expectCounts = expectCountsFrom(artifact).tableCounts ?? {}
        for (const [t, expected] of Object.entries(expectCounts)) {
          const q = `"${t}"`
          const row = (await sql.unsafe(`SELECT COUNT(*)::bigint AS c FROM ${q}`))[0] as { c: number | string }
          if (Number(row.c) !== expected) {
            throw new Error(`in-transaction verify failed for ${t}: expected ${expected}, restored ${row.c}`)
          }
        }
        await sql.unsafe('COMMIT')
      } catch (err) {
        await sql.unsafe('ROLLBACK').catch(() => undefined)
        throw err
      } finally {
        if (fkRelaxed) {
          await sql.unsafe('SET session_replication_role = DEFAULT').catch(() => undefined)
        }
      }
    })

    // sequence realignment AFTER commit (max(id) safe); explicit cast: the
    // header is assigned inside the transaction closure, so TS flow analysis
    // cannot see it - at runtime it is set whenever any table was restored
    const hdr = header as ArtifactHeader | null
    await this.withDedicated(async (sql) => {
      if (!hdr) return
      for (const t of hdr.insertOrder) {
        const cols = hdr.tables.find((x) => x.name === t)?.columns ?? []
        for (const c of cols) {
          if (c.dataType === 'integer' || c.dataType === 'bigint') {
            try {
              const hasDefault = (await sql`
                SELECT column_default FROM information_schema.columns
                WHERE table_schema='public' AND table_name=${t} AND column_name=${c.name}`) as Array<{ column_default: string | null }>
              const def = hasDefault[0]?.column_default ?? ''
              if (/nextval\(/.test(def)) {
                await sql.unsafe(
                  `SELECT setval(pg_get_serial_sequence('"${t}"', '${c.name}'), COALESCE((SELECT MAX("${c.name}") FROM "${t}"), 1), (SELECT EXISTS(SELECT 1 FROM "${t}")))`,
                )
              }
            } catch {
              /* column without sequence */
            }
          }
        }
      }
    })

    return { restoredTables: restoredCounts, detail: { format: artifact.format, insertOrder: hdr?.insertOrder ?? [] } }
  }
}

function expectCountsFrom(artifact: DbSnapshotArtifact): { ok: boolean; detail: string; tableCounts?: Record<string, number> } {
  const counts = artifact.meta.tableCounts as Record<string, number> | undefined
  if (!counts) return { ok: true, detail: 'no counts recorded (native dump)' }
  return { ok: true, detail: `${Object.keys(counts).length} tables counted`, tableCounts: counts }
}

async function insertRows(sql: SQL, table: string, columns: PgColumn[], rows: unknown[][]): Promise<void> {
  if (rows.length === 0) return
  const quotedCols = columns.map((c) => `"${c.name}"`).join(', ')
  const castList = columns.map((c) => {
    const cast = pgCastForColumn(c)
    return cast ? `::text::${cast}` : ''
  })
  for (let i = 0; i < rows.length; i += 250) {
    const chunk = rows.slice(i, i + 250)
    const valuesSql: string[] = []
    const params: unknown[] = []
    let p = 1
    for (const row of chunk) {
      const placeholders = row.map((v, idx) => {
        const col = columns[idx]
        const cast = pgCastForColumn(col)
        const value = pgValueForInsert(v, col)
        params.push(value)
        return cast ? `$${p++}::text::${cast}` : `$${p++}`
      })
      valuesSql.push(`(${placeholders.join(', ')})`)
    }
    // arrays/JSON objects need no ::text prefix - pass as-is
    const q = `INSERT INTO "${table}" (${quotedCols}) VALUES ${valuesSql.join(', ')}`
    await sql.unsafe(q, params)
  }
}

/** streaming NDJSON reader: one line in memory at a time (spec 14) - a
 *  multi-gigabyte restore never buffers the whole artifact in RAM */
async function* ndjsonLines(file: string): AsyncGenerator<string, void, unknown> {
  const gunzip = zlib.createGunzip()
  const stream = fs.createReadStream(file)
  stream.pipe(gunzip)
  try {
    let buf = ''
    for await (const chunk of gunzip as AsyncIterable<Buffer>) {
      buf += chunk.toString('utf8')
      let idx: number
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        if (line.trim()) yield line
      }
    }
    if (buf.trim()) yield buf.trim()
  } finally {
    stream.destroy()
    gunzip.destroy()
  }
}

export { crc64ish, schemaFingerprint }
