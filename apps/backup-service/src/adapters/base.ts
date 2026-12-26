/**
 * Shared adapter helpers: topological insert order (Kahn, cycle-tolerant),
 * schema fingerprinting and JSON value wrappers for lossless PG round-trips.
 */
export type Json = string | number | boolean | null | Json[] | { [k: string]: Json }

/** topological order for FK-safe inserts (parents first); cycle-tolerant */
export function topoOrder(tables: string[], edges: Array<{ child: string; parent: string }>): string[] {
  const set = new Set(tables)
  const deps = new Map<string, Set<string>>()
  for (const t of tables) deps.set(t, new Set())
  for (const e of edges) {
    if (e.child === e.parent) continue
    if (set.has(e.child) && set.has(e.parent)) deps.get(e.child)!.add(e.parent)
  }
  const order: string[] = []
  const remaining = new Set(tables)
  while (remaining.size > 0) {
    const ready = [...remaining].filter((t) => [...deps.get(t)!].every((d) => !remaining.has(d)))
    const batch = (ready.length > 0 ? ready : [...remaining]).sort()
    for (const t of batch) {
      order.push(t)
      remaining.delete(t)
    }
  }
  return order
}

export function schemaFingerprint(tables: Array<{ name: string; columns: Array<{ name: string; dataType: string; udtName?: string }> }>): string {
  const canon = tables
    .map(
      (t) =>
        `${t.name}(${t.columns.map((c) => `${c.name}:${c.dataType}${c.udtName ? `:${c.udtName}` : ''}`).join(',')})`,
    )
    .sort()
    .join('\n')
  return crc64ish(canon)
}

/** deterministic 64-bit-ish hash (FNV-1a doubled) - fingerprints, not crypto */
export function crc64ish(input: string): string {
  let h1 = 0xcbf29ce484222325n
  let h2 = 0x84222325cbf29ce4n
  for (let i = 0; i < input.length; i++) {
    const c = BigInt(input.charCodeAt(i))
    h1 ^= c
    h1 = (h1 * 0x100000001b3n) & 0xffffffffffffffffn
    h2 ^= c + 1n
    h2 = (h2 * 0x1b3n) & 0xffffffffffffffffn
  }
  return (h1 ^ h2).toString(16).padStart(16, '0')
}

// ── lossless value wrappers (JSON side) ────────────────────────────────────

export function encodeValue(v: unknown): unknown {
  if (v === null || v === undefined) return null
  const ctor = (v as { constructor?: { name?: string } }).constructor?.name
  if (v instanceof Date) return { $t: v.toISOString() }
  if (typeof v === 'bigint') return { $n: v.toString() }
  if (v instanceof Uint8Array) return { $b64: Buffer.from(v).toString('base64') }
  if (ctor === 'Decimal') return { $d: String(v) }
  return v
}

export function decodeValue(v: unknown): unknown {
  if (v === null || v === undefined) return null
  if (typeof v === 'object' && !Array.isArray(v)) {
    const o = v as Record<string, unknown>
    if ('$t' in o && typeof o.$t === 'string') return o.$t // pass ISO string; cast on insert
    if ('$n' in o) return o.$n
    if ('$b64' in o && typeof o.$b64 === 'string') return o.$b64 // hex-cast on insert
    if ('$d' in o) return o.$d
  }
  return v
}

/** PG cast suffix per information_schema dataType (applied in INSERT lists) */
export function pgCastForColumn(col: { dataType: string; udtName?: string }): string | null {
  switch (col.dataType) {
    case 'USER-DEFINED':
      return col.udtName ? `"${col.udtName}"` : null
    case 'timestamp with time zone':
      return 'timestamptz'
    case 'timestamp without time zone':
      return 'timestamp'
    case 'date':
      return 'date'
    case 'time with time zone':
      return 'timetz'
    case 'time without time zone':
      return 'time'
    case 'integer':
      return 'integer'
    case 'smallint':
      return 'smallint'
    case 'bigint':
      return 'bigint'
    case 'numeric':
      return 'numeric'
    case 'double precision':
      return 'double precision'
    case 'real':
      return 'real'
    case 'boolean':
      return 'boolean'
    case 'uuid':
      return 'uuid'
    case 'json':
      return 'json'
    case 'jsonb':
      return 'jsonb'
    case 'bytea':
      return 'bytea'
    case 'ARRAY':
      return null // arrays pass through as JS arrays
    default:
      return null
  }
}

export function pgValueForInsert(v: unknown, col: { dataType: string; udtName?: string }): unknown {
  if (v === null) return null
  const dec = decodeValue(v)
  if (typeof dec === 'object' && dec !== null && !Array.isArray(dec)) {
    return JSON.stringify(dec)
  }
  if (col.dataType === 'bytea' && typeof dec === 'string' && dec.length > 0) {
    // base64 -> hex literal (bytea accepts '\\x...' text with ::bytea cast)
    try {
      return `\\x${Buffer.from(dec, 'base64').toString('hex')}`
    } catch {
      return dec
    }
  }
  return dec
}
