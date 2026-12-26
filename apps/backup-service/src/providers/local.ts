/**
 * Local filesystem storage provider - always present, the first independent
 * copy (spec 10.8: ransomware-resistant local copy) and the fallback target
 * when external providers are unreachable (spec 11.8).
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { mkdirp, normalizeBody } from '../core/util'
import type {
  ProviderInfo,
  ProviderKind,
  ProviderStat,
  PutOptions,
  PutResult,
  ResumeSession,
  StorageProvider,
} from '../core/types'

export interface LocalProviderConfig {
  root: string
  quotaBytes?: number | null
}

export class LocalProvider implements StorageProvider {
  readonly kind: ProviderKind = 'local'
  readonly caps = { resumableUpload: true, byteRange: true, listing: true, hardDelete: true }
  private root: string
  private quotaBytes: number | null

  constructor(name: string, config: LocalProviderConfig) {
    this.name = name
    this.root = path.resolve(config.root)
    this.quotaBytes = config.quotaBytes ?? null
    mkdirp(this.root)
  }
  readonly name: string

  private safePath(key: string): string {
    // keys are vault-controlled ('blobs/..', 'snapshots/..'); refuse traversal
    const resolved = path.resolve(this.root, key)
    if (!resolved.startsWith(this.root + path.sep) && resolved !== this.root) {
      throw new Error(`provider key escapes root: ${key}`)
    }
    return resolved
  }

  async info(): Promise<ProviderInfo> {
    const usage = await this.usageBytes()
    return {
      kind: this.kind,
      name: this.name,
      usedBytes: usage,
      quotaBytes: this.quotaBytes,
      healthy: fs.existsSync(this.root),
      detail: `local:${this.root}`,
    }
  }

  private async usageBytes(): Promise<number> {
    let total = 0
    const walk = (dir: string) => {
      let items: fs.Dirent[] = []
      try {
        items = fs.readdirSync(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const it of items) {
        const p = path.join(dir, it.name)
        if (it.isDirectory()) walk(p)
        else {
          try {
            total += fs.statSync(p).size
          } catch {
            /* raced delete */
          }
        }
      }
    }
    walk(this.root)
    return total
  }

  async has(key: string): Promise<boolean> {
    return fs.existsSync(this.safePath(key))
  }

  async stat(key: string): Promise<ProviderStat | null> {
    const file = this.safePath(key)
    if (!fs.existsSync(file)) return null
    const st = fs.statSync(file)
    return { size: st.size, modifiedAt: new Date(st.mtimeMs).toISOString() }
  }

  async get(key: string): Promise<ReadableStream<Uint8Array>> {
    const file = this.safePath(key)
    if (!fs.existsSync(file)) throw new Error(`local provider: missing object ${key}`)
    return new ReadableStream({
      start(controller) {
        const stream = fs.createReadStream(file, { highWaterMark: 1 << 20 })
        stream.on('data', (c: string | Buffer) => controller.enqueue(new Uint8Array(Buffer.from(c))))
        stream.on('end', () => controller.close())
        stream.on('error', (e) => controller.error(e))
      },
    })
  }

  async getRange(key: string, start: number, end: number): Promise<Uint8Array> {
    const file = this.safePath(key)
    const fd = fs.openSync(file, 'r')
    try {
      const len = end - start
      const buf = Buffer.alloc(len)
      let total = 0
      while (total < len) {
        const n = fs.readSync(fd, buf, total, len - total, start + total)
        if (n <= 0) break
        total += n
      }
      return buf.subarray(0, total)
    } finally {
      fs.closeSync(fd)
    }
  }

  async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, opts?: PutOptions): Promise<PutResult> {
    const file = this.safePath(key)
    mkdirp(path.dirname(file))
    const normalized = normalizeBody(body)
    let bytes = 0
    if (normalized instanceof Uint8Array) {
      const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
      fs.writeFileSync(tmp, normalized, { flag: 'wx' })
      fs.renameSync(tmp, file)
      bytes = normalized.length
    } else {
      const tmp = `${file}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
      const out = fs.createWriteStream(tmp, { flags: 'wx' })
      const reader = normalized.getReader()
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.length
        await new Promise<void>((resolve, reject) => {
          out.write(value, (err) => (err ? reject(err) : resolve()))
        })
        opts?.onProgress?.(bytes, opts.size ?? bytes)
      }
      await new Promise<void>((resolve, reject) => out.end((err?: unknown) => (err ? reject(err) : resolve())))
      fs.renameSync(tmp, file)
    }
    const resume: ResumeSession | null = { kind: 'local', state: {}, uploadedBytes: bytes }
    return { bytes, resume: resume ?? undefined }
  }

  async del(key: string): Promise<void> {
    const file = this.safePath(key)
    if (fs.existsSync(file)) fs.rmSync(file)
  }

  async list(prefix: string): Promise<Array<{ key: string; size: number; modifiedAt?: string }>> {
    const dir = this.safePath(prefix.endsWith('/') ? prefix.slice(0, -1) : prefix)
    const out: Array<{ key: string; size: number; modifiedAt?: string }> = []
    if (!fs.existsSync(dir)) return out
    const walk = (d: string, rel: string) => {
      let items: fs.Dirent[] = []
      try {
        items = fs.readdirSync(d, { withFileTypes: true })
      } catch {
        return
      }
      for (const it of items) {
        const childRel = rel ? `${rel}/${it.name}` : it.name
        const p = path.join(d, it.name)
        if (it.isDirectory()) walk(p, childRel)
        else {
          try {
            const st = fs.statSync(p)
            out.push({ key: `${prefix}${childRel}`, size: st.size, modifiedAt: new Date(st.mtimeMs).toISOString() })
          } catch {
            /* raced */
          }
        }
      }
    }
    walk(dir, '')
    return out
  }
}

