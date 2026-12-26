/**
 * Legacy importer: restores backups created by the OLD BLASTI backup engine
 * (apps/api backup-engine, format 'blasti-backup/1': data.json.gz + optional
 * files.tar.gz + manifest.json) so existing backups stay restorable after the
 * migration (spec: backward compatibility with existing backups).
 *
 * The legacy DB payload is converted to the new NDJSON artifact format and
 * restored through the SAME atomic PostgreSQL restore path as new backups.
 */
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import type { DbAdapter, DbSnapshotArtifact } from '../core/types'

export interface LegacyManifest {
  id: string
  label?: string
  type?: string
  createdAt: string
  includeFiles?: boolean
  appVersion?: string
  pgVersion?: string
  tables: Array<{ name: string; rows: number; columns: Array<{ name: string; dataType: string; udtName?: string }> }>
  insertOrder: string[]
  rowCount: number
  dataSha256?: string
}

interface LegacyPayload {
  format: string
  id: string
  createdAt: string
  pgVersion: string
  tables: Record<string, Array<Record<string, unknown>>>
}

export function readLegacyManifest(dir: string): LegacyManifest {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as LegacyManifest
  return manifest
}

function legacyValueToPlain(v: unknown): unknown {
  if (v === null || v === undefined) return null
  if (typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    if ('$b64' in o) return o.$b64 // base64 bytes - pgValueForInsert converts to hex
    return v
  }
  return v
}

/** convert legacy gz JSON to the new gzipped NDJSON artifact (awaited) */
export async function convertLegacyToNdjson(
  dir: string,
  stagingDir: string,
): Promise<{ artifactPath: string; manifest: LegacyManifest; tableCounts: Record<string, number> }> {
  const manifest = readLegacyManifest(dir)
  const payload: LegacyPayload = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(dir, 'data.json.gz'))).toString('utf8'))
  const tableCounts: Record<string, number> = {}
  const tablesMeta = manifest.tables.map((t) => ({
    name: t.name,
    columns: t.columns.map((c) => ({ name: c.name, dataType: c.dataType, udtName: c.udtName })),
  }))
  const insertOrder = manifest.insertOrder?.length > 0 ? manifest.insertOrder : Object.keys(payload.tables)

  fs.mkdirSync(stagingDir, { recursive: true })
  const artifactPath = path.join(stagingDir, 'legacy-converted.ndjson.gz')
  const gzip = zlib.createGzip({ level: 6 })
  const out = fs.createWriteStream(`${artifactPath}.tmp`)
  gzip.pipe(out)
  const writeLine = (obj: unknown) =>
    new Promise<void>((resolve, reject) => gzip.write(JSON.stringify(obj) + '\n', (e) => (e ? reject(e) : resolve())))

  await (async () => {
    await writeLine({
      type: 'header',
      format: 'blasti-pg-logical/1',
      dbKind: 'postgresql',
      dbVersion: payload.pgVersion ?? manifest.pgVersion ?? 'legacy',
      insertOrder,
      tables: tablesMeta,
      createdAt: manifest.createdAt,
      legacy: true,
      legacyId: payload.id ?? manifest.id,
    })
    for (const table of insertOrder) {
      const rows = payload.tables[table] ?? []
      const meta = tablesMeta.find((t) => t.name === table)
      if (!meta) continue
      for (let i = 0; i < rows.length; i += 500) {
        const chunk = rows.slice(i, i + 500).map((row) => meta.columns.map((c) => legacyValueToPlain(row[c.name])))
        await writeLine({ type: 'rows', table, rows: chunk.length, values: chunk })
      }
      tableCounts[table] = rows.length
      await writeLine({ type: 'table-end', table, rows: rows.length })
    }
    await writeLine({ type: 'footer', tableCounts, rowTotal: Object.values(tableCounts).reduce((a, b) => a + b, 0) })
    // flush fully before returning: destination stream 'finish' = bytes on disk
    await new Promise<void>((resolve, reject) => {
      out.once('finish', () => resolve())
      out.once('error', reject)
      gzip.once('error', reject)
      gzip.end()
    })
  })()

  fs.renameSync(`${artifactPath}.tmp`, artifactPath)
  return { artifactPath, manifest, tableCounts }
}

/** restore a legacy backup dir through the new atomic PG restore path */
export async function restoreLegacyBackup(
  dir: string,
  adapter: DbAdapter,
  stagingDir: string,
): Promise<{ restoredTables: Record<string, number>; filesRestored?: number }> {
  const converted = await convertLegacyToNdjson(dir, stagingDir)

  const artifact: DbSnapshotArtifact = {
    file: converted.artifactPath,
    format: 'blasti-logical-json',
    sha256: '',
    bytes: fs.statSync(converted.artifactPath).size,
    meta: {
      dbKind: 'postgresql',
      dbVersion: converted.manifest.pgVersion ?? 'legacy',
      tableCounts: converted.tableCounts,
      insertOrder: converted.manifest.insertOrder,
      legacyId: converted.manifest.id,
    },
  }
  const res = await adapter.restore(artifact, { strictSchema: false, replaceExisting: true, viaTemp: true })

  // legacy files archive (optional)
  let filesRestored: number | undefined
  const filesTar = path.join(dir, 'files.tar.gz')
  if (fs.existsSync(filesTar)) {
    filesRestored = await extractLegacyTar(filesTar, '.')
  }
  return { restoredTables: res.restoredTables ?? converted.tableCounts, filesRestored }
}

/** minimal ustar extractor for legacy files.tar.gz (never deletes existing files) */
async function extractLegacyTar(tarGzPath: string, destRoot: string): Promise<number> {
  const raw = zlib.gunzipSync(fs.readFileSync(tarGzPath))
  let offset = 0
  let count = 0
  while (offset + 512 <= raw.length) {
    const header = raw.subarray(offset, offset + 512)
    if (header.every((b) => b === 0)) break
    let name = ''
    for (let i = 0; i < 100 && header[i] !== 0; i++) name += String.fromCharCode(header[i])
    const prefixOff = 345
    let prefix = ''
    for (let i = 0; i < 155 && header[prefixOff + i] !== 0; i++) prefix += String.fromCharCode(header[prefixOff + i])
    if (prefix) name = `${prefix}/${name}`
    const sizeStr = raw.subarray(offset + 124, offset + 136).toString('ascii').replace(/\0/g, '').trim()
    const size = parseInt(sizeStr, 8) || 0
    offset += 512
    if (size > 0) {
      const data = raw.subarray(offset, offset + size)
      const dest = path.join(destRoot, name)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      if (!fs.existsSync(dest)) {
        fs.writeFileSync(dest, data)
        count++
      }
      offset += Math.ceil(size / 512) * 512
    }
  }
  return count
}
