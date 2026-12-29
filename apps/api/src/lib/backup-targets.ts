/**
 * @blasti/api — Backup Targets
 *
 * Pluggable external destinations for backups ("migrate to external
 * services for backup"):
 *
 *   s3           ANY S3-compatible endpoint via AWS SigV4 (no SDK):
 *                Cloudflare R2, AWS S3, Backblaze B2, Minio, Scaleway,
 *                DO Spaces, Wasabi …
 *   azure-blob   Azure Blob Storage via SharedKey (account key) or SAS token
 *   d1           Cloudflare D1 — generates a SQLite-dialect dump from the
 *                snapshot and imports it through the D1 HTTP import API
 *   postgres     ANY PostgreSQL connection string (Neon, Supabase, RDS,
 *                Docker, …) — pushes the Prisma schema (prisma db push) and
 *                copies ALL data table-by-table in FK order, realigns
 *                sequences and verifies counts — a full live migration.
 *
 * Secrets are stored in the backup state file and ALWAYS masked in API
 * responses (maskSecrets).
 */

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { db, Prisma, PrismaClient } from '@blasti/db'
import {
  BACKUP_DIR,
  REPO_ROOT,
  type BackupEntry,
  type TableMeta,
  type TargetConfig,
  copyAllTablesInTx,
  createFilesArchive,
  topoInsertOrder,
} from './backup-engine'

const DATA_FILE = 'data.json.gz'
const FILES_FILE = 'files.tar.gz'

// ─── Secrets masking ────────────────────────────────────────────────────────

const SECRET_FIELDS = new Set([
  'secretAccessKey',
  'accountKey',
  'sasToken',
  'apiToken',
  'url',
  'clientSecret',
  'refreshToken',
])

export function maskSecrets<T extends Record<string, unknown>>(target: T): T {
  const out: Record<string, unknown> = { ...target }
  for (const key of Object.keys(out)) {
    if (SECRET_FIELDS.has(key) && typeof out[key] === 'string' && out[key]) {
      const v = out[key] as string
      if (key === 'url') {
        // postgres URLs: postgres://user:pass@host/db → keep user/host, mask pass
        out[key] = v.replace(/:\/\/([^:]+):([^@]+)@/, '://$1:••••@')
      } else {
        out[key] = v.length <= 4 ? '••••' : '••••' + v.slice(-4)
      }
    }
  }
  return out as T
}

// ─── Validation ─────────────────────────────────────────────────────────────

export function validateTargetInput(t: Partial<TargetConfig>): { ok: true } | { ok: false; error: string } {
  switch (t.type) {
    case 's3':
      if (!t.endpoint || !t.bucket || !t.accessKeyId || !t.secretAccessKey) {
        return { ok: false, error: 's3 requires endpoint, bucket, accessKeyId, secretAccessKey' }
      }
      return { ok: true }
    case 'azure-blob':
      if (!t.account || !t.container || (!t.accountKey && !t.sasToken)) {
        return { ok: false, error: 'azure-blob requires account, container and (accountKey | sasToken)' }
      }
      return { ok: true }
    case 'd1':
      if (!t.accountId || !t.databaseId || !t.apiToken) {
        return { ok: false, error: 'd1 requires accountId, databaseId, apiToken' }
      }
      return { ok: true }
    case 'postgres':
      if (!t.url || !/^postgres(ql)?:\/\//.test(t.url)) {
        return { ok: false, error: 'postgres requires a postgres:// or postgresql:// connection string' }
      }
      return { ok: true }
    case 'gdrive':
      if (!t.clientId || !t.clientSecret || !t.refreshToken) {
        return { ok: false, error: 'gdrive requires clientId, clientSecret and refreshToken (OAuth2, drive.file scope)' }
      }
      return { ok: true }
    default:
      return { ok: false, error: 'Unknown target type' }
  }
}

// ─── S3-compatible (SigV4, no SDK) ──────────────────────────────────────────

function hmac(key: crypto.BinaryLike | crypto.KeyObject, data: string): crypto.Binary {
  return crypto.createHmac('sha256', key).update(data).digest()
}

function sha256hex(data: crypto.Binary | string): string {
  return crypto.createHash('sha256').update(data).digest('hex')
}

export async function pushToS3(target: TargetConfig, file: { name: string; path: string }): Promise<{ key: string }> {
  const endpoint = target.endpoint!.replace(/\/+$/, '')
  let url: URL
  try {
    url = new URL(endpoint)
  } catch {
    throw new Error(`Invalid endpoint URL: ${target.endpoint}`)
  }
  const region = target.region || 'auto'
  const prefix = (target.prefix || '').replace(/^\/+|\/+$/g, '')
  const key = prefix ? `${prefix}/${file.name}` : file.name
  const host = target.endpoint!.includes('amazonaws.com')
    ? `${target.bucket}.s3.amazonaws.com`
    : url.host // path-style (R2, Minio, B2, Spaces…)
  const pathStyle = !target.endpoint!.includes('amazonaws.com')
  const canonicalUri = pathStyle
    ? `/${target.bucket}/${encodeURI(key).replace(/,/g, '%2C')}`
    : `/${encodeURI(key).replace(/,/g, '%2C')}`

  const body = fs.readFileSync(file.path)
  const now = new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const payloadHash = sha256hex(body)

  const canonicalHeaders =
    `host:${host}\n` +
    `x-amz-content-sha256:${payloadHash}\n` +
    `x-amz-date:${amzDate}\n`
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
  const canonicalRequest = [
    'PUT',
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n')

  const scope = `${dateStamp}/${region}/s3/aws4_request`
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    scope,
    sha256hex(canonicalRequest),
  ].join('\n')

  const kDate = hmac(`AWS4${target.secretAccessKey}`, dateStamp)
  const kRegion = hmac(kDate, region)
  const kService = hmac(kRegion, 's3')
  const kSigning = hmac(kService, 'aws4_request')
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex')

  const authorization = `AWS4-HMAC-SHA256 Credential=${target.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`

  const res = await fetch(`${url.origin}${canonicalUri}`, {
    method: 'PUT',
    headers: {
      Authorization: authorization,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
      'content-length': String(body.length),
    },
    body: new Uint8Array(body),
  })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`S3 upload failed (${res.status}): ${text.slice(0, 300)}`)
  }
  return { key }
}

// ─── Azure Blob Storage ─────────────────────────────────────────────────────

export async function pushToAzureBlob(
  target: TargetConfig,
  file: { name: string; path: string },
): Promise<{ key: string }> {
  const prefix = (target.prefix || '').replace(/^\/+|\/+$/g, '')
  const blobPath = prefix ? `${prefix}/${file.name}` : file.name
  const encoded = encodeURI(blobPath).replace(/,/g, '%2C')
  const url = `https://${target.account}.blob.core.windows.net/${target.container}/${encoded}`
  const body = fs.readFileSync(file.path)

  const headers: Record<string, string> = {
    'x-ms-blob-type': 'BlockBlob',
    'content-length': String(body.length),
  }

  if (target.sasToken) {
    const sas = target.sasToken.startsWith('?') ? target.sasToken : `?${target.sasToken}`
    const res = await fetch(url + sas, {
      method: 'PUT',
      headers,
      body: new Uint8Array(body),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`Azure upload failed (${res.status}): ${text.slice(0, 300)}`)
    }
    return { key: blobPath }
  }

  // SharedKey signing
  const now = new Date()
  const date = now.toUTCString()
  headers['x-ms-date'] = date
  headers['x-ms-version'] = '2021-08-06'
  const canonicalHeaders =
    `x-ms-blob-type:BlockBlob\nx-ms-date:${date}\nx-ms-version:2021-08-06\n`
  const canonicalResource = `/${target.account}/${target.container}/${blobPath}`
  const stringToSign = [
    'PUT',
    '', // content-encoding
    '', // content-language
    String(body.length),
    '', // content-md5
    '', // content-type
    '', // date (x-ms-date used)
    '', // if-modified-since
    '', // if-match
    '', // if-none-match
    '', // if-unmodified-since
    '', // range
    canonicalHeaders,
    canonicalResource,
  ].join('\n')
  const signature = crypto
    .createHmac('sha256', Buffer.from(target.accountKey!, 'base64'))
    .update(stringToSign, 'utf8')
    .digest('base64')
  headers['Authorization'] = `SharedKey ${target.account}:${signature}`

  const res = await fetch(url, { method: 'PUT', headers, body: new Uint8Array(body) })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw new Error(`Azure upload failed (${res.status}): ${text.slice(0, 300)}`)
  }
  return { key: blobPath }
}

// ─── Cloudflare D1 (SQLite-dialect dump + HTTP import) ─────────────────────

function sqliteType(pgType: string): string {
  switch (pgType) {
    case 'integer':
    case 'smallint':
    case 'bigint':
    case 'boolean':
      return 'INTEGER'
    case 'real':
    case 'double precision':
    case 'numeric':
      return 'REAL'
    case 'bytea':
      return 'BLOB'
    default:
      return 'TEXT' // text, uuid, json/jsonb, timestamps, dates, everything else
  }
}

function sqlEscape(v: unknown): string {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'boolean') return v ? '1' : '0'
  if (typeof v === 'number') return String(v)
  if (typeof v === 'bigint') return `'${v.toString()}'`
  const ctor = (v as { constructor?: { name?: string } })?.constructor?.name
  if (ctor === 'Decimal') return `'${String(v)}'`
  if (v instanceof Date) return `'${v.toISOString()}'`
  if (typeof v === 'object') {
    if ('$b64' in (v as Record<string, unknown>)) {
      return `X'${Buffer.from((v as { $b64: string }).$b64, 'base64').toString('hex')}'`
    }
    return `'${JSON.stringify(v).replace(/'/g, "''")}'`
  }
  return `'${String(v).replace(/'/g, "''")}'`
}

/** Convert a backup snapshot into a single SQLite-dialect SQL dump. */
export function snapshotToSqliteDump(entry: BackupEntry): string {
  const gz = fs.readFileSync(entry.dataFile)
  const payload = JSON.parse(Buffer.from(Bun.gunzipSync(gz)).toString("utf8")) as {
    tables: Record<string, unknown[]>
  }
  const out: string[] = [
    '-- BLASTI backup → Cloudflare D1 (SQLite dialect)',
    `-- generated ${new Date().toISOString()} from backup ${entry.id}`,
    'PRAGMA foreign_keys=OFF;',
    'BEGIN TRANSACTION;',
  ]
  for (const table of entry.tables) {
    const cols = table.columns
      .map((c) => `"${c.name}" ${sqliteType(c.dataType)}`)
      .join(', ')
    out.push(`CREATE TABLE IF NOT EXISTS "${table.name}" (${cols});`)
    const rows = payload.tables[table.name] ?? []
    const colNames = table.columns.map((c) => `"${c.name}"`).join(', ')
    for (let i = 0; i < rows.length; i += 50) {
      const chunk = rows.slice(i, i + 50) as Array<Record<string, unknown>>
      const values = chunk
        .map(
          (r) =>
            `(${table.columns.map((c) => sqlEscape(r[c.name] ?? null)).join(', ')})`,
        )
        .join(',\n')
      if (values.length > 0) {
        out.push(`INSERT INTO "${table.name}" (${colNames}) VALUES\n${values};`)
      }
    }
  }
  out.push('COMMIT;')
  return out.join('\n')
}

export async function pushToD1(
  target: TargetConfig,
  entry: BackupEntry,
): Promise<{ rowsImported: number }> {
  const base = `https://api.cloudflare.com/client/v4/accounts/${target.accountId}/d1/database/${target.databaseId}/import`
  const dump = snapshotToSqliteDump(entry)
  const filename = `blasti-${entry.id}.sql`

  // step 1: init → upload_url + upload_token
  const initRes = await fetch(base, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${target.apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ action: 'init', filename }),
  })
  const initJson = (await initRes.json()) as {
    success: boolean
    errors?: Array<{ message: string }>
    result?: { upload_url: string; upload_token: string }
  }
  if (!initRes.ok || !initJson.success || !initJson.result) {
    throw new Error(
      `D1 import init failed: ${initJson.errors?.[0]?.message || initRes.status}`,
    )
  }

  // step 2: PUT the dump
  const putRes = await fetch(initJson.result.upload_url, {
    method: 'PUT',
    body: Buffer.from(dump, 'utf8'),
    headers: { 'Content-Type': 'application/sql' },
  })
  const etag = putRes.headers.get('etag') || ''
  if (!putRes.ok) {
    throw new Error(`D1 dump upload failed (${putRes.status})`)
  }

  // step 3: confirm
  const confirmRes = await fetch(base, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${target.apiToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      action: 'confirm',
      etag,
      upload_token: initJson.result.upload_token,
    }),
  })
  const confirmJson = (await confirmRes.json()) as {
    success: boolean
    errors?: Array<{ message: string }>
    result?: { num_inserted_rows?: number; num_table_queries?: number }
  }
  if (!confirmRes.ok || !confirmJson.success) {
    throw new Error(
      `D1 import confirm failed: ${confirmJson.errors?.[0]?.message || confirmRes.status}`,
    )
  }
  return { rowsImported: confirmJson.result?.num_inserted_rows ?? 0 }
}

// ─── External PostgreSQL (Neon / Supabase / RDS / …) ───────────────────────

export interface ExternalPgResult {
  schema: 'pushed'
  restoredTables: number
  restoredRows: number
  sequencesRealigned: number
  verification: Array<{ table: string; expected: number; actual: number; ok: boolean }>
  durationMs: number
}

/**
 * FULL live migration into an external PostgreSQL: push the Prisma schema
 * (prisma db push against the target URL), TRUNCATE the target, copy every
 * table in FK order inside one transaction, realign sequences, verify.
 */
export async function migrateToExternalPostgres(url: string): Promise<ExternalPgResult> {
  const started = Date.now()

  // 1. schema push against the target (spawn prisma with overridden env)
  const { spawnSync } = await import('node:child_process')
  const res = spawnSync('bun', ['packages/db/scripts/db-cli.mjs', 'prisma', 'db', 'push', '--skip-generate', '--accept-data-loss'], {
    cwd: REPO_ROOT,
    env: { ...process.env, DATABASE_URL: url },
    encoding: 'utf8',
    timeout: 10 * 60 * 1000,
  })
  if (res.status !== 0) {
    throw new Error(
      `Schema push to external Postgres failed: ${(res.stderr || res.stdout || '').slice(-800)}`,
    )
  }

  // 2. target client
  const targetDb = new PrismaClient({
    datasources: { db: { url } },
  })

  try {
    // 3. enumerate local tables + order
    const localTables = await db.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema='public' AND table_type='BASE TABLE' AND table_name != '_prisma_migrations'
       ORDER BY table_name`,
    )
    const names = localTables.map((t) => t.table_name)
    const order = await topoInsertOrder(names)

    const metaByName = new Map<string, TableMeta>()
    const tablesPayload: Record<string, unknown[]> = {}
    for (const name of order) {
      const cols = (await db.$queryRawUnsafe<Array<{ column_name: string; data_type: string; udt_name: string }>>(
        `SELECT column_name, data_type, udt_name FROM information_schema.columns
         WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position`,
        name,
      )).map((c) => ({
        name: c.column_name,
        dataType: c.data_type,
        udtName: c.data_type === 'USER-DEFINED' ? c.udt_name : undefined,
      }))
      const rows = await db.$queryRawUnsafe<Array<Record<string, unknown>>>(
        `SELECT * FROM "${name}"`,
      )
      tablesPayload[name] = rows
      metaByName.set(name, { name, columns: cols, rows: rows.length })
    }

    // 4. copy (target tx: drop FKs → TRUNCATE → insert → re-add FKs — atomic
    // on the target too; same FK-cycle-safe helper the local restore uses)
    await targetDb.$transaction(
      async (tx) => {
        await copyAllTablesInTx(tx as never, order, metaByName, tablesPayload)
      },
      { timeout: 30 * 60 * 1000, maxWait: 30_000 },
    )

    // 5. realign sequences ON THE TARGET (raw queries against the external client)
    let sequencesRealigned = 0
    const seqs = await targetDb.$queryRawUnsafe<Array<{ table_name: string; column_name: string }>>(
      `SELECT table_name, column_name FROM information_schema.columns
       WHERE table_schema='public' AND column_default LIKE 'nextval%'`,
    )
    for (const s of seqs) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(s.table_name) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(s.column_name)) continue
      await targetDb.$executeRawUnsafe(
        `SELECT setval(pg_get_serial_sequence('"${s.table_name}"', '${s.column_name}'),
          GREATEST((SELECT COALESCE(MAX("${s.column_name}"), 0) FROM "${s.table_name}"), 1))`,
      )
      sequencesRealigned++
    }

    // 6. verify
    const verification: ExternalPgResult['verification'] = []
    for (const t of metaByName.values()) {
      const rows = await targetDb.$queryRawUnsafe<Array<{ c: bigint }>>(
        `SELECT COUNT(*)::bigint AS c FROM "${t.name}"`,
      )
      const actual = Number(rows[0]?.c ?? 0)
      verification.push({ table: t.name, expected: t.rows, actual, ok: actual === t.rows })
    }

    return {
      schema: 'pushed',
      restoredTables: order.length,
      restoredRows: verification.reduce((a, v) => a + v.actual, 0),
      sequencesRealigned,
      verification,
      durationMs: Date.now() - started,
    }
  } finally {
    await targetDb.$disconnect().catch(() => {})
  }
}

/** Lightweight connectivity + permission probe for a postgres URL. */
export async function testExternalPostgres(url: string): Promise<{ version: string; canCreate: boolean }> {
  const targetDb = new PrismaClient({ datasources: { db: { url } } })
  const probeTable = `__blasti_probe_${Date.now().toString(36)}`
  try {
    const v = await targetDb.$queryRawUnsafe<Array<{ v: string }>>('SELECT version() AS v')
    let canCreate = false
    try {
      await targetDb.$executeRawUnsafe(`CREATE TABLE "${probeTable}" (id integer)`)
      canCreate = true
    } catch {
      canCreate = false
    }
    try {
      await targetDb.$executeRawUnsafe(`DROP TABLE IF EXISTS "${probeTable}"`)
    } catch {
      // best effort
    }
    return { version: v[0]?.v ?? 'unknown', canCreate }
  } finally {
    await targetDb.$disconnect().catch(() => {})
  }
}

// ─── Connectivity probes ────────────────────────────────────────────────────

const PROBE_BODY = Buffer.from('blasti-probe')

/** PUT + DELETE a tiny probe object — proves endpoint + bucket + credentials. */
export async function testS3Target(target: TargetConfig): Promise<void> {
  const probe: { name: string; path: string } = {
    name: '.blasti-probe.txt',
    path: path.join(BACKUP_DIR, '.probe.txt'),
  }
  fs.mkdirSync(BACKUP_DIR, { recursive: true })
  fs.writeFileSync(probe.path, PROBE_BODY)
  await pushToS3(target, probe)
  // best-effort DELETE via signed request
  try {
    await sigV4Request(target, 'DELETE', probe.name)
  } catch {
    // cleanup failure is not a test failure
  }
}

/** PUT + DELETE a tiny probe blob (SharedKey or SAS). */
export async function testAzureTarget(target: TargetConfig): Promise<void> {
  const probe: { name: string; path: string } = {
    name: '.blasti-probe.txt',
    path: path.join(BACKUP_DIR, '.probe.txt'),
  }
  fs.mkdirSync(BACKUP_DIR, { recursive: true })
  fs.writeFileSync(probe.path, PROBE_BODY)
  await pushToAzureBlob(target, probe)
  try {
    const prefix = (target.prefix || '').replace(/^\/+|\/+$/g, '')
    const blobPath = prefix ? `${prefix}/${probe.name}` : probe.name
    const url = `https://${target.account}.blob.core.windows.net/${target.container}/${encodeURI(blobPath)}`
    if (target.sasToken) {
      const sas = target.sasToken.startsWith('?') ? target.sasToken : `?${target.sasToken}`
      await fetch(url + sas, { method: 'DELETE' })
    } else {
      const now = new Date()
      const date = now.toUTCString()
      const canonicalHeaders = `x-ms-date:${date}\nx-ms-version:2021-08-06\n`
      const canonicalResource = `/${target.account}/${target.container}/${blobPath}`
      const stringToSign = [
        'DELETE', '', '', '', '', '', '', '', '', '', '',
        canonicalHeaders,
        canonicalResource,
      ].join('\n')
      const signature = crypto
        .createHmac('sha256', Buffer.from(target.accountKey!, 'base64'))
        .update(stringToSign, 'utf8')
        .digest('base64')
      await fetch(url, {
        method: 'DELETE',
        headers: {
          'x-ms-date': date,
          'x-ms-version': '2021-08-06',
          Authorization: `SharedKey ${target.account}:${signature}`,
        },
      })
    }
  } catch {
    // cleanup failure is not a test failure
  }
}

/** Generic SigV4 request (used for probe cleanup + future verbs). */
async function sigV4Request(
  target: TargetConfig,
  method: 'PUT' | 'DELETE' | 'GET',
  key: string,
): Promise<Response> {
  const endpoint = target.endpoint!.replace(/\/+$/, '')
  const url = new URL(endpoint)
  const region = target.region || 'auto'
  const prefix = (target.prefix || '').replace(/^\/+|\/+$/g, '')
  const objectKey = prefix ? `${prefix}/${key}` : key
  const pathStyle = !target.endpoint!.includes('amazonaws.com')
  const host = pathStyle ? url.host : `${target.bucket}.s3.amazonaws.com`
  const canonicalUri = pathStyle
    ? `/${target.bucket}/${encodeURI(objectKey)}`
    : `/${encodeURI(objectKey)}`
  const now = new Date()
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '')
  const dateStamp = amzDate.slice(0, 8)
  const payloadHash = sha256hex('')
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`
  const signedHeaders = 'host;x-amz-content-sha256;x-amz-date'
  const canonicalRequest = [method, canonicalUri, '', canonicalHeaders, signedHeaders, payloadHash].join('\n')
  const scope = `${dateStamp}/${region}/s3/aws4_request`
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n')
  const kDate = hmac(`AWS4${target.secretAccessKey}`, dateStamp)
  const kSigning = hmac(hmac(hmac(kDate, region), 's3'), 'aws4_request')
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex')
  const authorization = `AWS4-HMAC-SHA256 Credential=${target.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`
  return fetch(`${url.origin}${canonicalUri}`, {
    method,
    headers: {
      Authorization: authorization,
      'x-amz-date': amzDate,
      'x-amz-content-sha256': payloadHash,
    },
  })
}

// ─── Google Drive (0.7.24 — OAuth2 refresh-token + Drive REST v3, no SDK) ────
//
// ADAPTED, NOT LITERAL: the original proposal (WAL archives, weekly dumps,
// date-tree snapshots, 6 numbered top folders) targets physical PostgreSQL
// clusters — BLASTI runs LOGICAL snapshots (one gzipped JSON payload + one
// media tarball), so the Drive tree is flattened to what actually exists:
//
//   <rootFolder>/                    default "BLASTI_BACKUPS"
//     system/catalog.json            ← snapshot index + component file ids
//     system/history.json            ← append-only push/import/delete events
//     database/<snapshot>_data.json.gz + _manifest.json
//     media/<snapshot>_media.tar.gz          (optional — the BIG one)
//     logs/<snapshot>_logs.tar.gz            (optional — small)
//     configs/<snapshot>_configs.tar.gz      (optional — tiny)
//
// Per-type retention (the data quantities differ by an order of magnitude):
//   database → driveKeepLastN (14) / driveRetentionDays
//   media    → driveMediaKeepLastN (5) — purged only as DB_ONLY downgrade
//   logs     → 14 newest · configs → 10 newest
// Safety model (unchanged from the spec, adapted):
//   - Drive FULL → abort BEFORE uploading, never delete healthy backups
//   - SHA-256 mismatch on import → REJECT the copy, nothing is registered
//   - dedup: an unchanged component (same SHA) is never uploaded twice
//   - cleanup runs ONLY after a fully successful push, by policy never by
//     pressure; media of a retained snapshot is downgraded, not deleted

const GD_ROOT_DEFAULT = 'BLASTI_BACKUPS'
const GD_FOLDER_SYSTEM = 'system'
const GD_FOLDER_DATABASE = 'database'
const GD_FOLDER_MEDIA = 'media'
const GD_FOLDER_LOGS = 'logs'
const GD_FOLDER_CONFIGS = 'configs'
const GD_FOLDER_MIME = 'application/vnd.google-apps.folder'
/** Multipart upload buffers the whole body — cap a single component at 1.5 GiB. */
const GD_MAX_COMPONENT_BYTES = 1_500_000_000
/** The server-logs archive is skipped past this size (it is a courtesy copy). */
const GD_MAX_LOGS_BYTES = 512 * 1024 * 1024
const GD_LOGS_KEEP = 14
const GD_CONFIGS_KEEP = 10
const GD_MEDIA_KEEP_DEFAULT = 5
const GD_DB_KEEP_DEFAULT = 14

// ── access token (memoized per target id — Drive tokens live 1 h) ──────────

interface GdTokenCache { token: string; at: number }
const gdTokenCache = new Map<string, GdTokenCache>()
const GD_TOKEN_TTL_MS = 45 * 60 * 1000 // refresh well before the 60 min expiry

async function gdriveAccessToken(target: TargetConfig, force = false): Promise<string> {
  const cached = gdTokenCache.get(target.id)
  if (!force && cached && Date.now() - cached.at < GD_TOKEN_TTL_MS) return cached.token
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: target.clientId!,
      client_secret: target.clientSecret!,
      refresh_token: target.refreshToken!,
      grant_type: 'refresh_token',
    }),
  })
  const json = (await res.json().catch(() => null)) as { access_token?: string; error?: string; error_description?: string } | null
  if (!res.ok || !json?.access_token) {
    const detail = json?.error_description || json?.error || res.status
    throw new Error(`Google Drive token refresh failed: ${detail} — check clientId/clientSecret/refreshToken`)
  }
  gdTokenCache.set(target.id, { token: json.access_token, at: Date.now() })
  return json.access_token
}

/** fetch() with Bearer auth + one transparent 401 retry (token may have died). */
async function gdriveFetch(
  target: TargetConfig,
  url: string,
  init: RequestInit = {},
): Promise<Response> {
  const attempt = async (): Promise<Response> => {
    const token = await gdriveAccessToken(target)
    return fetch(url, {
      ...init,
      headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` },
    })
  }
  let res = await attempt()
  if (res.status === 401) {
    gdTokenCache.delete(target.id)
    res = await attempt()
  }
  return res
}

function gdErr(status: number, body: string, what: string): Error {
  let msg = `${what} failed (${status})`
  try {
    const j = JSON.parse(body) as { error?: { message?: string; errors?: Array<{ reason?: string }> } }
    const reason = j.error?.errors?.[0]?.reason
    if (j.error?.message) msg += `: ${j.error.message.slice(0, 200)}`
    if (reason) msg += ` [${reason}]`
    if (reason === 'storageQuotaExceeded' || reason === 'teamDriveFileLimitExceeded') {
      msg = 'Google Drive is FULL — the push was ABORTED before uploading; no existing backup was deleted. Free space or raise the quota.'
    }
  } catch { /* raw body */ }
  if (status === 403 && body.includes('storageQuotaExceeded')) {
    msg = 'Google Drive is FULL — the push was ABORTED before uploading; no existing backup was deleted. Free space or raise the quota.'
  }
  return new Error(msg.slice(0, 400))
}

async function gdJson(target: TargetConfig, url: string, init: RequestInit, what: string): Promise<Record<string, unknown>> {
  const res = await gdriveFetch(target, url, init)
  const text = await res.text().catch(() => '')
  if (!res.ok) throw gdErr(res.status, text, what)
  try {
    return JSON.parse(text || '{}') as Record<string, unknown>
  } catch {
    throw new Error(`${what}: unparsable response (${text.slice(0, 120)})`)
  }
}

// ── folder helpers (create-or-find by name under a parent) ─────────────────

function gdEscapeName(name: string): string {
  return name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")
}

async function gdFindChild(
  target: TargetConfig,
  parent: string,
  name: string,
  folderOnly: boolean,
): Promise<string | null> {
  const clauses = [
    `'${gdEscapeName(parent)}' in parents`,
    `name = '${gdEscapeName(name)}'`,
    'trashed = false',
  ]
  if (folderOnly) clauses.push(`mimeType = '${GD_FOLDER_MIME}'`)
  const q = encodeURIComponent(clauses.join(' and '))
  const json = await gdJson(
    target,
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id)&pageSize=5`,
    { method: 'GET' },
    `Drive lookup "${name}"`,
  )
  const files = (json.files as Array<{ id?: string }> | undefined) ?? []
  return files[0]?.id ?? null
}

/** Create-or-find a folder by name under parentId. */
export async function gdEnsureFolder(target: TargetConfig, parentId: string, name: string): Promise<string> {
  const existing = await gdFindChild(target, parentId, name, true)
  if (existing) return existing
  const created = await gdJson(
    target,
    'https://www.googleapis.com/drive/v3/files?fields=id',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, mimeType: GD_FOLDER_MIME, parents: [parentId] }),
    },
    `Drive create folder "${name}"`,
  )
  return String(created.id)
}

export async function gdRootFolderId(target: TargetConfig): Promise<string> {
  const rootName = (target.rootFolder || GD_ROOT_DEFAULT).trim() || GD_ROOT_DEFAULT
  // root may live anywhere — search unparented + any parent, folder mime
  const q = encodeURIComponent(
    `name = '${gdEscapeName(rootName)}' and mimeType = '${GD_FOLDER_MIME}' and trashed = false`,
  )
  const json = await gdJson(
    target,
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=5`,
    { method: 'GET' },
    `Drive root lookup "${rootName}"`,
  )
  const files = (json.files as Array<{ id?: string }> | undefined) ?? []
  if (files[0]?.id) return files[0].id
  // create at Drive root (no parents)
  const created = await gdJson(
    target,
    'https://www.googleapis.com/drive/v3/files?fields=id',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: rootName, mimeType: GD_FOLDER_MIME }),
    },
    `Drive create root "${rootName}"`,
  )
  return String(created.id)
}

// ── upload / list / download / delete ───────────────────────────────────────

export interface GdUploadedFile { role: string; snapshot: string; name: string; fileId: string; bytes: number; sha256: string }

/** Multipart upload of one component file with BLASTI appProperties tags. */
async function gdUpload(
  target: TargetConfig,
  parentId: string,
  file: { name: string; path: string; mime: string },
  meta: { snapshot: string; role: string; sha256: string; skipIfSha?: string | null },
): Promise<GdUploadedFile> {
  const body = fs.readFileSync(file.path)
  if (body.length > GD_MAX_COMPONENT_BYTES) {
    throw new Error(
      `${file.name} is ${(body.length / 1e9).toFixed(2)} GB — over the 1.5 GB per-component push guard. Disable this component (pushMedia/pushLogs) or split the data.`,
    )
  }
  // DEDUP — same content (SHA-256) already on Drive for this role → skip
  if (meta.skipIfSha) {
    const q = encodeURIComponent(
      `appProperties has { key='blastiSha' and value='${meta.sha256}' } and appProperties has { key='blastiRole' and value='${meta.role}' } and trashed = false`,
    )
    const json = await gdJson(
      target,
      `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name)&pageSize=1`,
      { method: 'GET' },
      'Drive dedup lookup',
    )
    const files = (json.files as Array<{ id?: string; name?: string }> | undefined) ?? []
    if (files[0]?.id) {
      return { role: meta.role, snapshot: meta.snapshot, name: files[0].name || file.name, fileId: files[0].id, bytes: body.length, sha256: meta.sha256 }
    }
  }

  const boundary = `blasti-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  const metadata = JSON.stringify({
    name: file.name,
    parents: [parentId],
    appProperties: { blastiSnapshot: meta.snapshot, blastiRole: meta.role, blastiSha: meta.sha256 },
  })
  const pre = Buffer.from(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
    `--${boundary}\r\nContent-Type: ${file.mime}\r\n\r\n`,
    'utf8',
  )
  const post = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8')
  const payload = Buffer.concat([pre, body, post])

  const json = await gdJson(
    target,
    'https://www.googleapis.com/drive/v3/files?uploadType=multipart&fields=id,size',
    {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}`, 'Content-Length': String(payload.length) },
      body: new Uint8Array(payload),
    },
    `Drive upload "${file.name}"`,
  )
  return { role: meta.role, snapshot: meta.snapshot, name: file.name, fileId: String(json.id), bytes: body.length, sha256: meta.sha256 }
}

/** Query files by appProperties (role and/or snapshot id). */
async function gdQueryFiles(
  target: TargetConfig,
  clauses: string[],
): Promise<Array<{ id: string; name: string; size: string; createdTime: string; appProperties: Record<string, string> }>> {
  const q = encodeURIComponent([...clauses, 'trashed = false'].join(' and '))
  const json = await gdJson(
    target,
    `https://www.googleapis.com/drive/v3/files?q=${q}&fields=files(id,name,size,createdTime,appProperties)&pageSize=200`,
    { method: 'GET' },
    'Drive query',
  )
  return ((json.files as Array<Record<string, unknown>> | undefined) ?? []).map((f) => ({
    id: String(f.id),
    name: String(f.name),
    size: String(f.size ?? '0'),
    createdTime: String(f.createdTime ?? ''),
    appProperties: (f.appProperties as Record<string, string> | undefined) ?? {},
  }))
}

export async function gdriveQuota(target: TargetConfig): Promise<{ usage: number; limit: number | null; driveAvailable: number | null }> {
  const json = await gdJson(
    target,
    'https://www.googleapis.com/drive/v3/about?fields=storageQuota',
    { method: 'GET' },
    'Drive quota',
  )
  const q = (json.storageQuota as Record<string, string> | undefined) ?? {}
  const usage = Number(q.usage ?? 0)
  const limit = q.limit ? Number(q.limit) : null
  return { usage, limit, driveAvailable: limit !== null ? limit - usage : null }
}

async function gdDownload(target: TargetConfig, fileId: string): Promise<Buffer> {
  const res = await gdriveFetch(target, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media`, { method: 'GET' })
  if (!res.ok) {
    const text = await res.text().catch(() => '')
    throw gdErr(res.status, text, `Drive download ${fileId}`)
  }
  return Buffer.from(await res.arrayBuffer())
}

async function gdDelete(target: TargetConfig, fileId: string): Promise<void> {
  const res = await gdriveFetch(target, `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}`, { method: 'DELETE' })
  if (!res.ok && res.status !== 404) {
    const text = await res.text().catch(() => '')
    throw gdErr(res.status, text, `Drive delete ${fileId}`)
  }
}

/** Connectivity probe: token exchange + quota + root folder + probe round-trip. */
export async function testGdriveTarget(target: TargetConfig): Promise<{ usage: number; limit: number | null }> {
  await gdriveAccessToken(target, true) // fail fast on bad credentials
  const quota = await gdriveQuota(target)
  const rootId = await gdRootFolderId(target)
  // tiny probe upload + delete proves write permission (drive.file scope)
  const probePath = path.join(BACKUP_DIR, '.gdrive-probe.txt')
  fs.mkdirSync(BACKUP_DIR, { recursive: true })
  fs.writeFileSync(probePath, PROBE_BODY)
  const sysFolder = await gdEnsureFolder(target, rootId, GD_FOLDER_SYSTEM)
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14)
  const up = await gdUpload(target, sysFolder, { name: `probe-${stamp}.txt`, path: probePath, mime: 'text/plain' }, {
    snapshot: `PROBE_${stamp}`,
    role: 'probe',
    sha256: sha256hex(PROBE_BODY),
  })
  await gdDelete(target, up.fileId).catch(() => { /* probe cleanup is best-effort */ })
  return { usage: quota.usage, limit: quota.limit }
}

// ── system/ catalog + history (the snapshot is only COMPLETE when every
//    component is uploaded and verified) ──────────────────────────────────────

interface GdComponent { fileId: string; name: string; bytes: number; sha256: string; uploadedAt: string }

interface GdCatalogSnapshot {
  snapshotId: string
  createdAt: string
  appVersion: string
  rowCount: number
  status: 'COMPLETE' | 'DB_ONLY' | 'PARTIAL'
  components: Partial<Record<'data' | 'manifest' | 'media' | 'logs' | 'configs', GdComponent>>
}

interface GdCatalog {
  version: 1
  updatedAt: string
  snapshots: Record<string, GdCatalogSnapshot>
}

interface GdHistoryEvent { at: string; event: string; snapshotId?: string; detail?: string }

const GD_HISTORY_MAX = 500

export async function gdReadCatalog(target: TargetConfig, systemFolderId: string): Promise<{ catalog: GdCatalog; catalogFileId: string | null }> {
  const files = await gdQueryFiles(target, [`'${gdEscapeName(systemFolderId)}' in parents`, `name = 'catalog.json'`])
  if (files.length === 0) {
    return { catalog: { version: 1, updatedAt: new Date().toISOString(), snapshots: {} }, catalogFileId: null }
  }
  try {
    const buf = await gdDownload(target, files[0].id)
    const parsed = JSON.parse(buf.toString('utf8')) as GdCatalog
    if (parsed && typeof parsed === 'object' && parsed.snapshots && typeof parsed.snapshots === 'object') {
      return { catalog: parsed, catalogFileId: files[0].id }
    }
  } catch { /* corrupted catalog → rebuild from scratch (files survive) */ }
  return { catalog: { version: 1, updatedAt: new Date().toISOString(), snapshots: {} }, catalogFileId: files[0]?.id ?? null }
}

/** Upload (or overwrite) a small JSON file inside system/. */
async function gdPutJson(
  target: TargetConfig,
  systemFolderId: string,
  name: string,
  content: unknown,
  existingFileId: string | null,
  meta: { snapshot: string; role: string },
): Promise<void> {
  const body = Buffer.from(JSON.stringify(content, null, 1), 'utf8')
  if (existingFileId) {
    const res = await gdriveFetch(
      target,
      `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(existingFileId)}?uploadType=media`,
      { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: new Uint8Array(body) },
    )
    if (res.ok) return
    // fall through to create a fresh copy (e.g. 404 after manual deletion)
  }
  const boundary = `blasti-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
  const metadata = JSON.stringify({
    name,
    parents: [systemFolderId],
    appProperties: { blastiSnapshot: meta.snapshot, blastiRole: meta.role, blastiSha: sha256hex(body) },
  })
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: application/json\r\n\r\n`, 'utf8'),
    body,
    Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
  ])
  await gdJson(
    target,
    'https://www.googleapis.com/drive/v3/files?uploadType=multipart&fields=id',
    {
      method: 'POST',
      headers: { 'Content-Type': `multipart/related; boundary=${boundary}` },
      body: new Uint8Array(payload),
    },
    `Drive put "${name}"`,
  )
}

function snapshotIdFor(entry: BackupEntry): string {
  const d = new Date(entry.createdAt)
  const pad = (n: number, w = 2) => String(n).padStart(w, '0')
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}_${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  return `BLASTI_${stamp}_${entry.id.replace(/[^a-z0-9]/gi, '').slice(-6).toUpperCase()}`
}

function sha256File(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/** Optional archives built at PUSH time (logs / configs) — never stored locally. */
async function buildLogsArchive(outPath: string): Promise<{ bytes: number; count: number } | null> {
  const logsDir = process.env.BLASTI_LOG_DIR || path.join(process.cwd(), 'logs')
  let total = 0
  const measure = (dir: string): void => {
    let entries: fs.Dirent[]
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const e of entries) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) measure(full)
      else { try { total += fs.statSync(full).size } catch { /* raced */ } }
    }
  }
  measure(logsDir)
  if (total === 0) return null
  if (total > GD_MAX_LOGS_BYTES) return null // too big for a courtesy copy
  return createFilesArchive(logsDir, outPath)
}

const CONFIG_COPY_PATHS: Array<[string, string]> = [
  // [source relative to repo root, destination inside the archive]
  ['ops/Caddyfile', 'ops/Caddyfile'],
  ['ops/postgres.compose.yml', 'ops/postgres.compose.yml'],
  ['ops/docker-compose.dev.yml', 'ops/docker-compose.dev.yml'],
  ['.env.example', '.env.example'],
  ['apps/api/.env.example', 'apps/api/.env.example'],
  ['apps/web/.env.example', 'apps/web/.env.example'],
  ['apps/desktop/.env.example', 'apps/desktop/.env.example'],
  ['apps/mobile/.env.example', 'apps/mobile/.env.example'],
  ['packages/db/prisma/schema.prisma', 'packages/db/prisma/schema.prisma'],
  ['apps/desktop/electron-builder.yml', 'apps/desktop/electron-builder.yml'],
  ['apps/mobile/android/build.gradle', 'apps/mobile/android/build.gradle'],
  ['apps/mobile/android/settings.gradle', 'apps/mobile/android/settings.gradle'],
  ['apps/mobile/android/variables.gradle', 'apps/mobile/android/variables.gradle'],
  ['scripts/deploy-oracle-vps.sh', 'scripts/deploy-oracle-vps.sh'],
  ['scripts/blasti-ssl.sh', 'scripts/blasti-ssl.sh'],
]

/** Secrets are NEVER archived — .env / .pem / keystores are excluded by design. */
async function buildConfigsArchive(outPath: string): Promise<{ bytes: number; count: number } | null> {
  const tmp = path.join(BACKUP_DIR, `.configs-${Date.now().toString(36)}`)
  try {
    fs.mkdirSync(tmp, { recursive: true })
    let copied = 0
    for (const [rel, dest] of CONFIG_COPY_PATHS) {
      const abs = path.join(REPO_ROOT, rel)
      if (!fs.existsSync(abs)) continue
      const destAbs = path.join(tmp, dest)
      fs.mkdirSync(path.dirname(destAbs), { recursive: true })
      fs.copyFileSync(abs, destAbs)
      copied++
    }
    if (copied === 0) return null
    return createFilesArchive(tmp, outPath)
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch { /* raced */ }
  }
}

// ── the structured push ──────────────────────────────────────────────────────

export interface GdPushResult {
  snapshotId: string
  uploaded: GdUploadedFile[]
  deduped: Array<{ role: string; name: string }>
  purged: string[]
  logsSkipped?: string
  configsCount?: number
  quotaAfter: { usage: number; limit: number | null }
}

export async function pushBackupToGdrive(target: TargetConfig, entry: BackupEntry): Promise<GdPushResult> {
  const snapshotId = snapshotIdFor(entry)
  const uploaded: GdUploadedFile[] = []
  const deduped: Array<{ role: string; name: string }> = []
  let logsSkipped: string | undefined

  // 1. QUOTA FIRST — a full Drive aborts BEFORE any upload, never after
  const quotaBefore = await gdriveQuota(target)
  if (quotaBefore.limit !== null && quotaBefore.driveAvailable !== null && quotaBefore.driveAvailable < 50 * 1024 * 1024) {
    throw new Error(
      `Google Drive is FULL (${(quotaBefore.usage / 1e9).toFixed(1)} / ${(quotaBefore.limit / 1e9).toFixed(1)} GB) — push ABORTED before uploading; no existing backup was deleted.`,
    )
  }

  // 2. folder skeleton (flat, adapted to BLASTI data profile)
  const rootId = await gdRootFolderId(target)
  const [systemId, dbId, mediaId, logsId, configsId] = await Promise.all([
    gdEnsureFolder(target, rootId, GD_FOLDER_SYSTEM),
    gdEnsureFolder(target, rootId, GD_FOLDER_DATABASE),
    gdEnsureFolder(target, rootId, GD_FOLDER_MEDIA),
    gdEnsureFolder(target, rootId, GD_FOLDER_LOGS),
    gdEnsureFolder(target, rootId, GD_FOLDER_CONFIGS),
  ])

  const { catalog, catalogFileId } = await gdReadCatalog(target, systemId)
  const snapEntry: GdCatalogSnapshot = {
    snapshotId,
    createdAt: entry.createdAt,
    appVersion: entry.appVersion,
    rowCount: entry.rowCount,
    status: 'PARTIAL',
    components: {},
  }
  catalog.snapshots[snapshotId] = snapEntry

  // 3. database components (always)
  const dataSha = sha256File(entry.dataFile)
  const dataUp = await gdUpload(
    target, dbId,
    { name: `${snapshotId}_data.json.gz`, path: entry.dataFile, mime: 'application/gzip' },
    { snapshot: snapshotId, role: 'data', sha256: dataSha, skipIfSha: dataSha },
  )
  if (dataUp.name !== `${snapshotId}_data.json.gz`) deduped.push({ role: 'data', name: dataUp.name })
  else uploaded.push(dataUp)
  snapEntry.components.data = { fileId: dataUp.fileId, name: dataUp.name, bytes: dataUp.bytes, sha256: dataUp.sha256, uploadedAt: new Date().toISOString() }

  const manifestBuf = Buffer.from(JSON.stringify({ ...entry, dataFile: undefined, filesFile: undefined, snapshotId }, null, 1), 'utf8')
  const manifestTmp = path.join(BACKUP_DIR, `.gd-manifest-${Date.now().toString(36)}.json`)
  fs.writeFileSync(manifestTmp, manifestBuf)
  const manifestUp = await gdUpload(
    target, dbId,
    { name: `${snapshotId}_manifest.json`, path: manifestTmp, mime: 'application/json' },
    { snapshot: snapshotId, role: 'manifest', sha256: sha256File(manifestTmp) },
  )
  try { fs.unlinkSync(manifestTmp) } catch { /* raced */ }
  uploaded.push(manifestUp)
  snapEntry.components.manifest = { fileId: manifestUp.fileId, name: manifestUp.name, bytes: manifestUp.bytes, sha256: manifestUp.sha256, uploadedAt: new Date().toISOString() }

  // 4. media component (the big one — hash-deduped, guarded)
  const pushMedia = target.pushMedia !== false
  if (pushMedia && entry.filesFile && fs.existsSync(entry.filesFile)) {
    const mediaSha = sha256File(entry.filesFile)
    const mediaUp = await gdUpload(
      target, mediaId,
      { name: `${snapshotId}_media.tar.gz`, path: entry.filesFile, mime: 'application/gzip' },
      { snapshot: snapshotId, role: 'media', sha256: mediaSha, skipIfSha: mediaSha },
    )
    if (mediaUp.name !== `${snapshotId}_media.tar.gz`) deduped.push({ role: 'media', name: mediaUp.name })
    else uploaded.push(mediaUp)
    snapEntry.components.media = { fileId: mediaUp.fileId, name: mediaUp.name, bytes: mediaUp.bytes, sha256: mediaUp.sha256, uploadedAt: new Date().toISOString() }
  }

  // 5. logs archive (small courtesy copy — skipped when oversized/empty)
  if (target.pushLogs !== false) {
    const tmp = path.join(BACKUP_DIR, `.gd-logs-${Date.now().toString(36)}.tar.gz`)
    try {
      const built = await buildLogsArchive(tmp)
      if (built) {
        const up = await gdUpload(
          target, logsId,
          { name: `${snapshotId}_logs.tar.gz`, path: tmp, mime: 'application/gzip' },
          { snapshot: snapshotId, role: 'logs', sha256: sha256File(tmp), skipIfSha: sha256File(tmp) },
        )
        if (up.name !== `${snapshotId}_logs.tar.gz`) deduped.push({ role: 'logs', name: up.name })
        else uploaded.push(up)
        snapEntry.components.logs = { fileId: up.fileId, name: up.name, bytes: up.bytes, sha256: up.sha256, uploadedAt: new Date().toISOString() }
      } else {
        logsSkipped = 'logs empty or over the 512 MB courtesy-copy guard'
      }
    } catch (err) {
      logsSkipped = String((err as Error).message || err).slice(0, 160)
    } finally {
      try { fs.rmSync(tmp, { force: true }) } catch { /* raced */ }
    }
  }

  // 6. configs archive (tiny)
  if (target.pushConfigs !== false) {
    const tmp = path.join(BACKUP_DIR, `.gd-configs-${Date.now().toString(36)}.tar.gz`)
    try {
      const built = await buildConfigsArchive(tmp)
      if (built) {
        const up = await gdUpload(
          target, configsId,
          { name: `${snapshotId}_configs.tar.gz`, path: tmp, mime: 'application/gzip' },
          { snapshot: snapshotId, role: 'configs', sha256: sha256File(tmp), skipIfSha: sha256File(tmp) },
        )
        if (up.name !== `${snapshotId}_configs.tar.gz`) deduped.push({ role: 'configs', name: up.name })
        else uploaded.push(up)
        snapEntry.components.configs = { fileId: up.fileId, name: up.name, bytes: up.bytes, sha256: up.sha256, uploadedAt: new Date().toISOString() }
      }
    } catch { /* configs are optional — a failure must not fail the push */ } finally {
      try { fs.rmSync(tmp, { force: true }) } catch { /* raced */ }
    }
  }

  // 7. every intended component is on Drive → mark COMPLETE and persist the
  //    system/ files (catalog + history) — the snapshot is only "COMPLETE"
  //    when this step succeeds
  snapEntry.status = snapEntry.components.data ? 'COMPLETE' : 'PARTIAL'
  catalog.updatedAt = new Date().toISOString()
  await gdPutJson(target, systemId, 'catalog.json', catalog, catalogFileId, { snapshot: snapshotId, role: 'catalog' })

  const historyFiles = await gdQueryFiles(target, [`'${gdEscapeName(systemId)}' in parents`, `name = 'history.json'`])
  let history: GdHistoryEvent[] = []
  if (historyFiles.length > 0) {
    try {
      const buf = await gdDownload(target, historyFiles[0].id)
      const parsed = JSON.parse(buf.toString('utf8'))
      if (Array.isArray(parsed)) history = parsed as GdHistoryEvent[]
    } catch { /* rebuild */ }
  }
  history.push({ at: new Date().toISOString(), event: 'push', snapshotId, detail: `${uploaded.length} uploaded, ${deduped.length} deduped, status ${snapEntry.status}` })
  if (history.length > GD_HISTORY_MAX) history = history.slice(-GD_HISTORY_MAX)
  await gdPutJson(target, systemId, 'history.json', history, historyFiles[0]?.id ?? null, { snapshot: snapshotId, role: 'history' })

  // 8. policy-based retention — ONLY after a fully successful push
  const purged = await gdApplyRetention(target, { systemId, dbId, mediaId, logsId, configsId }, catalog, catalogFileId)

  const quotaAfter = await gdriveQuota(target).catch(() => quotaBefore)
  return {
    snapshotId,
    uploaded,
    deduped,
    purged,
    logsSkipped,
    configsCount: snapEntry.components.configs ? 1 : 0,
    quotaAfter,
  }
}

// ── per-type retention (policy only — never quota pressure) ─────────────────

/**
 * Deletes on Drive strictly by the retention rules:
 *  - database snapshots older than driveRetentionDays or beyond driveKeepLastN
 *    → the WHOLE snapshot leaves (reference protection: components go together)
 *  - media beyond driveMediaKeepLastN → only the media component is removed
 *    and the snapshot is downgraded to DB_ONLY (restore still possible without files)
 *  - logs older than 14 pushes · configs older than 10 pushes → component purged
 */
export async function gdApplyRetention(
  target: TargetConfig,
  folders: { systemId: string; dbId: string; mediaId: string; logsId: string; configsId: string },
  catalog: GdCatalog,
  catalogFileId: string | null,
): Promise<string[]> {
  const purged: string[] = []
  const snaps = Object.values(catalog.snapshots).sort((a, b) => a.createdAt.localeCompare(b.createdAt))

  const dbKeep = typeof target.driveKeepLastN === 'number' && target.driveKeepLastN > 0 ? target.driveKeepLastN : GD_DB_KEEP_DEFAULT
  const dbRetentionDays = typeof target.driveRetentionDays === 'number' && target.driveRetentionDays > 0 ? target.driveRetentionDays : null
  const mediaKeep = typeof target.driveMediaKeepLastN === 'number' && target.driveMediaKeepLastN > 0 ? target.driveMediaKeepLastN : GD_MEDIA_KEEP_DEFAULT

  const complete = snaps.filter((s) => s.status === 'COMPLETE' || s.status === 'DB_ONLY')
  const dbCutoff = dbRetentionDays ? Date.now() - dbRetentionDays * 24 * 60 * 60 * 1000 : null

  // whole-snapshot purge (database rule — components always leave together)
  const expiredByAge = dbCutoff ? complete.filter((s) => new Date(s.createdAt).getTime() < dbCutoff) : []
  const expiredByCount = complete.slice(0, Math.max(0, complete.length - dbKeep))
  const toPurge = new Set([...expiredByAge, ...expiredByCount].map((s) => s.snapshotId))

  for (const s of toPurge) {
    const snap = catalog.snapshots[s]
    if (!snap) continue
    for (const comp of Object.values(snap.components)) {
      if (comp?.fileId) await gdDelete(target, comp.fileId).catch(() => { /* 404 fine */ })
    }
    delete catalog.snapshots[s]
    purged.push(s)
  }

  // media downgrade (media rule — DB stays restorable, files do not)
  const mediaSnaps = Object.values(catalog.snapshots)
    .filter((s) => s.components.media)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
  for (const s of mediaSnaps.slice(0, Math.max(0, mediaSnaps.length - mediaKeep))) {
    const media = s.components.media
    if (media?.fileId) await gdDelete(target, media.fileId).catch(() => { /* 404 fine */ })
    delete s.components.media
    s.status = 'DB_ONLY'
    purged.push(`${s.snapshotId}:media`)
  }

  // logs / configs component retention (courtesy archives)
  const pruneRole = async (role: 'logs' | 'configs', keep: number): Promise<void> => {
    const withRole = Object.values(catalog.snapshots)
      .filter((s) => s.components[role])
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
    for (const s of withRole.slice(0, Math.max(0, withRole.length - keep))) {
      const comp = s.components[role]
      if (comp?.fileId) await gdDelete(target, comp.fileId).catch(() => { /* 404 fine */ })
      delete s.components[role]
      purged.push(`${s.snapshotId}:${role}`)
    }
  }
  await pruneRole('logs', GD_LOGS_KEEP)
  await pruneRole('configs', GD_CONFIGS_KEEP)

  if (purged.length > 0) {
    catalog.updatedAt = new Date().toISOString()
    await gdPutJson(target, folders.systemId, 'catalog.json', catalog, catalogFileId, { snapshot: 'retention', role: 'catalog' })
  }
  return purged
}

// ── browse + import (restore from Drive) ────────────────────────────────────

export interface GdSnapshotRow {
  snapshotId: string
  createdAt: string
  appVersion: string
  rowCount: number
  status: GdCatalogSnapshot['status'] | 'UNKNOWN'
  dbBytes: number
  mediaBytes: number
  components: string[]
}

/** List Drive snapshots (from catalog.json + live file listing as fallback). */
export async function gdriveListSnapshots(target: TargetConfig): Promise<{ snapshots: GdSnapshotRow[]; quota: { usage: number; limit: number | null } }> {
  const rootId = await gdRootFolderId(target)
  const systemId = await gdEnsureFolder(target, rootId, GD_FOLDER_SYSTEM)
  const { catalog } = await gdReadCatalog(target, systemId)
  const quota = await gdriveQuota(target)

  // live cross-check — catalog may lag (manual Drive deletions)
  const live = await gdQueryFiles(target, [`appProperties has { key='blastiRole' and value='data' }`])
  const liveBySnapshot = new Map<string, { bytes: number; createdTime: string }>()
  for (const f of live) {
    const sid = f.appProperties?.blastiSnapshot
    if (!sid) continue
    const prev = liveBySnapshot.get(sid)
    liveBySnapshot.set(sid, { bytes: prev ? prev.bytes + Number(f.size) : Number(f.size), createdTime: f.createdTime })
  }

  const rows: GdSnapshotRow[] = []
  for (const s of Object.values(catalog.snapshots)) {
    rows.push({
      snapshotId: s.snapshotId,
      createdAt: s.createdAt,
      appVersion: s.appVersion,
      rowCount: s.rowCount,
      status: s.status,
      dbBytes: s.components.data?.bytes ?? 0,
      mediaBytes: s.components.media?.bytes ?? 0,
      components: Object.keys(s.components).filter((k) => s.components[k as keyof typeof s.components]),
    })
  }
  // catalog-missing snapshots (push interrupted before the catalog write)
  for (const [sid, live] of liveBySnapshot) {
    if (rows.some((r) => r.snapshotId === sid)) continue
    rows.push({
      snapshotId: sid,
      createdAt: live.createdTime,
      appVersion: 'unknown',
      rowCount: 0,
      status: 'UNKNOWN',
      dbBytes: live.bytes,
      mediaBytes: 0,
      components: ['data'],
    })
  }
  return { snapshots: rows.sort((a, b) => b.createdAt.localeCompare(a.createdAt)), quota }
}

/** Download a Drive snapshot into the local backup registry (SHA-256 verified). */
export async function gdriveImportSnapshot(
  target: TargetConfig,
  snapshotId: string,
): Promise<{ entryId: string; label: string; filesImported: boolean }> {
  const files = await gdQueryFiles(target, [`appProperties has { key='blastiSnapshot' and value='${gdEscapeName(snapshotId)}' }`])
  const byRole = new Map<string, (typeof files)[number]>()
  for (const f of files) byRole.set(f.appProperties?.blastiRole ?? '', f)
  const dataFile = byRole.get('data')
  if (!dataFile) throw new Error(`Snapshot ${snapshotId}: database component not found on Drive`)

  const newId = `bkimp_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const dir = path.join(BACKUP_DIR, newId)
  fs.mkdirSync(dir, { recursive: true })

  // 1. manifest first (expected checksums live there)
  let manifest: (BackupEntry & { snapshotId?: string }) | null = null
  const manifestFile = byRole.get('manifest')
  if (manifestFile) {
    try {
      manifest = JSON.parse((await gdDownload(target, manifestFile.id)).toString('utf8')) as BackupEntry
    } catch { /* fall back to the live metadata below */ }
  }

  // 2. download the database payload + VERIFY the SHA-256 (reject mismatches)
  const dataBuf = await gdDownload(target, dataFile.id)
  const actualSha = crypto.createHash('sha256').update(dataBuf).digest('hex')
  const expectedSha = manifest?.dataSha256 ?? dataFile.appProperties?.blastiSha
  if (expectedSha && expectedSha !== actualSha) {
    throw new Error(
      `SHA-256 mismatch for ${snapshotId} (expected ${expectedSha.slice(0, 12)}…, got ${actualSha.slice(0, 12)}…) — import REJECTED, nothing registered`,
    )
  }
  const dataPath = path.join(dir, DATA_FILE)
  fs.writeFileSync(dataPath, dataBuf)

  // 3. optional media component
  let filesImported = false
  let filesFile: string | null = null
  const mediaFile = byRole.get('media')
  if (mediaFile) {
    const mediaBuf = await gdDownload(target, mediaFile.id)
    const mediaSha = crypto.createHash('sha256').update(mediaBuf).digest('hex')
    const expectedMediaSha = mediaFile.appProperties?.blastiSha
    if (expectedMediaSha && expectedMediaSha !== mediaSha) {
      // media corrupted but the DB copy is fine → import WITHOUT media
      console.error(`[gdrive] media SHA mismatch for ${snapshotId} — importing database only`)
    } else {
      filesFile = path.join(dir, FILES_FILE)
      fs.writeFileSync(filesFile, mediaBuf)
      filesImported = true
    }
  }

  // 4. register in the local backup registry (restore flow takes over from here)
  const { getState, saveState } = require('./backup-engine') as typeof import('./backup-engine')
  const state = getState()
  const label = `Drive import ${snapshotId}`.slice(0, 120)
  const entry: BackupEntry = {
    id: newId,
    label,
    type: 'manual',
    createdAt: manifest?.createdAt ?? new Date().toISOString(),
    includeFiles: filesImported,
    appVersion: manifest?.appVersion ?? 'unknown',
    pgVersion: manifest?.pgVersion ?? 'unknown',
    dbSizeBytes: manifest?.dbSizeBytes ?? 0,
    tables: manifest?.tables ?? [],
    insertOrder: manifest?.insertOrder ?? [],
    rowCount: manifest?.rowCount ?? 0,
    dataBytes: dataBuf.length,
    filesBytes: filesImported ? Number(mediaFile?.size ?? 0) : 0,
    filesCount: manifest?.filesCount ?? 0,
    durationMs: 0,
    dataSha256: actualSha,
    dataFile: dataPath,
    filesFile,
  }
  state.backups.unshift(entry)
  saveState()
  return { entryId: newId, label, filesImported }
}

// ─── Unified push ───────────────────────────────────────────────────────────

export interface PushResult {
  provider: TargetConfig['type']
  uploaded: Array<{ name: string; bytes?: number; key?: string }>
  migrated?: ExternalPgResult
  d1?: { rowsImported: number }
  gdrive?: {
    snapshotId: string
    deduped: number
    purged: string[]
    logsSkipped?: string
    quotaAfter: { usage: number; limit: number | null }
  }
}

export async function pushBackupToTarget(target: TargetConfig, entry: BackupEntry): Promise<PushResult> {
  const uploaded: PushResult['uploaded'] = []

  switch (target.type) {
    case 's3': {
      const stamp = entry.id
      const r1 = await pushToS3(target, { name: `${stamp}-${DATA_FILE}`, path: entry.dataFile })
      uploaded.push({ name: DATA_FILE, bytes: entry.dataBytes, key: r1.key })
      if (entry.filesFile && fs.existsSync(entry.filesFile)) {
        const r2 = await pushToS3(target, { name: `${stamp}-${FILES_FILE}`, path: entry.filesFile })
        uploaded.push({ name: FILES_FILE, bytes: entry.filesBytes, key: r2.key })
      }
      return { provider: 's3', uploaded }
    }
    case 'azure-blob': {
      const stamp = entry.id
      const r1 = await pushToAzureBlob(target, { name: `${stamp}-${DATA_FILE}`, path: entry.dataFile })
      uploaded.push({ name: DATA_FILE, bytes: entry.dataBytes, key: r1.key })
      if (entry.filesFile && fs.existsSync(entry.filesFile)) {
        const r2 = await pushToAzureBlob(target, { name: `${stamp}-${FILES_FILE}`, path: entry.filesFile })
        uploaded.push({ name: FILES_FILE, bytes: entry.filesBytes, key: r2.key })
      }
      return { provider: 'azure-blob', uploaded }
    }
    case 'd1': {
      const d1 = await pushToD1(target, entry)
      return { provider: 'd1', uploaded: [{ name: 'sqlite-dump (imported)' }], d1 }
    }
    case 'postgres': {
      const migrated = await migrateToExternalPostgres(target.url!)
      return { provider: 'postgres', uploaded: [], migrated }
    }
    case 'gdrive': {
      const gd = await pushBackupToGdrive(target, entry)
      return {
        provider: 'gdrive',
        uploaded: gd.uploaded.map((u) => ({ name: u.name, bytes: u.bytes, key: u.fileId })),
        gdrive: {
          snapshotId: gd.snapshotId,
          deduped: gd.deduped.length,
          purged: gd.purged,
          logsSkipped: gd.logsSkipped,
          quotaAfter: gd.quotaAfter,
        },
      }
    }
    default:
      throw new Error(`Unsupported target type: ${target.type}`)
  }
}

export function resolveEntry(backupId: string | undefined): BackupEntry {
  // imported lazily to avoid a cycle at module init
  const { getState } = require('./backup-engine') as typeof import('./backup-engine')
  const s = getState()
  let entry: BackupEntry | undefined
  if (backupId) {
    entry = s.backups.find((b) => b.id === backupId)
  } else {
    entry = s.backups[0] // newest
  }
  if (!entry) throw new Error('Backup not found — nothing to push')
  if (!fs.existsSync(entry.dataFile)) throw new Error(`Backup data file missing: ${entry.dataFile}`)
  return entry
}
