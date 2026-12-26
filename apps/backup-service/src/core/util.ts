import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { Readable } from 'node:stream'

// ─── fs helpers ────────────────────────────────────────────────────────────

export function mkdirp(dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
}

/** atomic JSON write (tmp + rename) so a crash never corrupts state files */
export function atomicWriteJson(file: string, value: unknown): void {
  mkdirp(path.dirname(file))
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}

export function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return null
  }
}

export interface WalkOptions {
  excludes?: (relPath: string, isDir: boolean) => boolean
  /** follow symlinks to files (never recurse into linked dirs) */
  followFileSymlinks?: boolean
}

export interface WalkEntry {
  abs: string
  rel: string
  size: number
  mtimeMs: number
}

export function walkDir(root: string, opts: WalkOptions = {}): WalkEntry[] {
  const out: WalkEntry[] = []
  const visit = (dir: string, rel: string) => {
    let items: fs.Dirent[] = []
    try {
      items = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return // unreadable dir: recorded as missing by callers, never fatal here
    }
    for (const item of items) {
      const childRel = rel ? `${rel}/${item.name}` : item.name
      if (opts.excludes?.(childRel, item.isDirectory())) continue
      const childAbs = path.join(dir, item.name)
      if (item.isDirectory()) {
        visit(childAbs, childRel)
      } else if (item.isFile()) {
        try {
          const st = fs.statSync(childAbs)
          out.push({ abs: childAbs, rel: childRel, size: st.size, mtimeMs: st.mtimeMs })
        } catch {
          /* vanished between readdir and stat - fine */
        }
      } else if (item.isSymbolicLink() && opts.followFileSymlinks) {
        try {
          const st = fs.statSync(childAbs)
          if (st.isFile()) out.push({ abs: childAbs, rel: childRel, size: st.size, mtimeMs: st.mtimeMs })
        } catch {
          /* dangling symlink */
        }
      }
    }
  }
  visit(root, '')
  return out
}

export function removeDir(dir: string): void {
  fs.rmSync(dir, { recursive: true, force: true })
}

// ─── Hashing (streaming, never loads whole files in RAM - spec 14) ─────────

export function sha256Bytes(data: Uint8Array): string {
  return createHash('sha256').update(data).digest('hex')
}

export async function sha256File(file: string): Promise<string> {
  const h = createHash('sha256')
  const stream = fs.createReadStream(file, { highWaterMark: 1 << 20 })
  for await (const chunk of stream) h.update(chunk as Buffer)
  return h.digest('hex')
}

export async function sha256Stream(stream: ReadableStream<Uint8Array>): Promise<string> {
  const h = createHash('sha256')
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    h.update(value as Buffer)
  }
  return h.digest('hex')
}

// ─── Byte helpers ──────────────────────────────────────────────────────────

export function humanBytes(n: number | null | undefined): string {
  if (n == null) return '-'
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let v = n
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

export async function* byteChunks(stream: ReadableStream<Uint8Array>, chunkSize: number): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader()
  let pending: Uint8Array | null = null
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    let buf: Uint8Array = pending ? concatBytes(pending, value) : value
    while (buf.length >= chunkSize) {
      yield buf.slice(0, chunkSize)
      buf = buf.slice(chunkSize)
    }
    pending = buf
  }
  if (pending && pending.length > 0) yield pending
}

export function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length)
  out.set(a, 0)
  out.set(b, a.length)
  return out
}

export function toStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
}

export function streamToFile(stream: ReadableStream<Uint8Array>, dest: string): Promise<number> {
  return new Promise((resolve, reject) => {
    mkdirp(path.dirname(dest))
    const nodeStream = Readable.fromWeb(stream as unknown as Parameters<typeof Readable.fromWeb>[0])
    const out = fs.createWriteStream(dest)
    let bytes = 0
    nodeStream.on('data', (c: Buffer) => {
      bytes += c.length
    })
    nodeStream.on('error', reject)
    out.on('error', reject)
    out.on('finish', () => resolve(bytes))
    nodeStream.pipe(out)
  })
}

export function fileToStream(file: string): ReadableStream<Uint8Array> {
  return Readable.toWeb(fs.createReadStream(file)) as unknown as ReadableStream<Uint8Array>
}

/** providers accept web streams OR Node readables - normalize once */
export function normalizeBody(body: unknown): ReadableStream<Uint8Array> | Uint8Array {
  if (body instanceof Uint8Array) return body
  const b = body as { getReader?: unknown }
  if (typeof b?.getReader === 'function') return body as ReadableStream<Uint8Array>
  return Readable.toWeb(body as never) as unknown as ReadableStream<Uint8Array>
}

// ─── Retry with exponential backoff + jitter (spec 11.5) ───────────────────

export interface RetryOptions {
  attempts: number
  baseMs: number
  maxMs: number
  /** true when the error looks transient (429/5xx/network) */
  isTransient?: (err: unknown) => boolean
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))

export function isTransientError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err)
  return /\b(429|500|502|503|504|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|EPIPE|ENOTFOUND|fetch failed|network|timeout)\b/i.test(msg)
}

export async function retry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  const sleep = opts.sleep ?? defaultSleep
  let lastErr: unknown
  for (let attempt = 1; attempt <= opts.attempts; attempt++) {
    try {
      return await fn(attempt)
    } catch (err) {
      lastErr = err
      const transient = opts.isTransient ? opts.isTransient(err) : isTransientError(err)
      if (attempt >= opts.attempts || !transient) throw err
      const raw = Math.min(opts.baseMs * 2 ** (attempt - 1), opts.maxMs)
      const delay = Math.round(raw / 2 + Math.random() * (raw / 2)) // jitter
      opts.onRetry?.(err, attempt, delay)
      await sleep(delay)
    }
  }
  throw lastErr // unreachable
}

export function parseRetryAfterMs(headers: Headers | Record<string, string> | undefined): number | null {
  if (!headers) return null
  const get = (k: string) =>
    headers instanceof Headers ? headers.get(k) : headers[k] ?? null
  const ra = get('retry-after')
  if (!ra) return null
  const sec = Number(ra)
  if (Number.isFinite(sec)) return sec * 1000
  const date = Date.parse(ra)
  return Number.isFinite(date) ? Math.max(0, date - Date.now()) : null
}

// ─── misc ──────────────────────────────────────────────────────────────────

export function jsonReplacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString()
  return value
}

export function hostInfo(): { name: string; platform: string } {
  return { name: process.env.HOSTNAME || 'vps', platform: `${process.platform}-${process.arch}` }
}

/** sleep that is safe to abort (used by the simulation to fast-forward) */
export const sleep = defaultSleep
