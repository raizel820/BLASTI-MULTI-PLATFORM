/**
 * Azure Blob Storage provider - SharedKey (account key) or SAS token auth.
 * Block upload for large artifacts with persisted block list resume state.
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { parseRetryAfterMs, sleep } from '../core/util'
import type {
  ProviderInfo,
  ProviderKind,
  ProviderStat,
  PutOptions,
  PutResult,
  ResumeSession,
  StorageProvider,
} from '../core/types'

export interface AzureProviderConfig {
  account: string
  container: string
  /** SharedKey account key OR a SAS token (preferred for scope limiting) */
  accountKey?: string
  sasToken?: string
  prefix?: string
  quotaBytes?: number | null
  blockBytes?: number
}

const XML_TAG = (xml: string, tag: string): string[] => {
  const re = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g')
  const out: string[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) out.push(m[1])
  return out
}

export class AzureBlobProvider implements StorageProvider {
  readonly kind: ProviderKind = 'azure'
  readonly caps = { resumableUpload: true, byteRange: true, listing: true, hardDelete: true }
  private cfg: AzureProviderConfig
  readonly name: string

  constructor(name: string, cfg: AzureProviderConfig) {
    this.name = name
    if (!cfg.account || !cfg.container || (!cfg.accountKey && !cfg.sasToken)) {
      throw new Error(`azure provider "${name}" misconfigured: account/container plus accountKey or sasToken are required (refusing to start)`)
    }
    this.cfg = cfg
  }

  private get useSas(): boolean {
    return !!this.cfg.sasToken && !this.cfg.accountKey
  }

  private keyPath(key: string): string {
    const prefix = (this.cfg.prefix ?? '').replace(/^\/+|\/+$/g, '')
    return prefix ? `${prefix}/${key}` : key
  }

  private sasQuery(): string {
    if (!this.cfg.sasToken) return ''
    const sas = this.cfg.sasToken.replace(/^\?/, '')
    return sas
  }

  private async sharedKeyHeaders(
    method: string,
    blobPath: string,
    headers: Record<string, string>,
    body?: Uint8Array | Buffer,
  ): Promise<Record<string, string>> {
    const date = new Date().toUTCString()
    headers['x-ms-date'] = date
    headers['x-ms-version'] = '2021-08-06'
    if (body) headers['content-length'] = String(body.length)
    if (!headers['x-ms-blob-type'] && method === 'PUT') headers['x-ms-blob-type'] = 'BlockBlob'

    const contentLength = headers['content-length'] ?? ''
    const canonicalResource = `/${this.cfg.account}/${this.cfg.container}/${blobPath}`
    // Azure SharedKey requires EVERY x-ms-* header present on the request to
    // appear in the canonical string - derive them from the actual headers so
    // x-ms-range (ranged GET) and any future x-ms-* header are always signed
    const canonicalHeaders = Object.keys(headers)
      .filter((h) => h.toLowerCase().startsWith('x-ms-'))
      .sort()
      .map((h) => `${h.toLowerCase()}:${headers[h].trim()}`)
      .join('\n')
    const stringToSign = [
      method,
      headers['content-encoding'] ?? '',
      headers['content-language'] ?? '',
      contentLength,
      headers['content-md5'] ?? '',
      headers['content-type'] ?? '',
      '', // date (x-ms-date used)
      '', // if-modified-since
      '', // if-match
      '', // if-none-match
      '', // if-unmodified-since
      '', // range (x-ms-range carries it)
      canonicalHeaders + canonicalResource,
    ].join('\n')
    const key = Buffer.from(this.cfg.accountKey ?? '', 'base64')
    const signature = crypto.createHmac('sha256', key).update(stringToSign, 'utf8').digest('base64')
    return { ...headers, Authorization: `SharedKey ${this.cfg.account}:${signature}` }
  }

  private async request(
    method: string,
    key: string,
    opts?: { headers?: Record<string, string>; body?: Uint8Array | Buffer; signal?: AbortSignal; query?: string },
  ): Promise<Response> {
    const blobPath = this.keyPath(key)
    let headers = { ...(opts?.headers ?? {}) }
    if (!this.useSas) {
      headers = await this.sharedKeyHeaders(method, blobPath, headers, opts?.body)
    }
    const query = this.useSas ? `${opts?.query ? `${opts.query}&` : ''}${this.sasQuery()}` : opts?.query ?? ''
    const url = `https://${this.cfg.account}.blob.core.windows.net/${this.cfg.container}/${blobPath.split('/').map(encodeURIComponent).join('/')}${query ? `?${query}` : ''}`
    const res = await fetch(url, { method, headers, body: (opts?.body ?? undefined) as BodyInit | undefined, signal: opts?.signal })
    if (!res.ok) {
      let wait = 0
      const ra = parseRetryAfterMs(res.headers)
      if (res.status === 429 || res.status >= 500) {
        wait = Math.min(ra ?? 2000, 60_000)
        await sleep(wait)
      } else {
        const text = await res.text().catch(() => '')
        const err = new Error(`azure ${method} ${key} -> HTTP ${res.status}: ${text.slice(0, 300)}`)
        ;(err as Error & { status?: number }).status = res.status
        throw err
      }
      const retryRes = await fetch(url, { method, headers, body: (opts?.body ?? undefined) as BodyInit | undefined, signal: opts?.signal })
      if (!retryRes.ok) {
        const text = await retryRes.text().catch(() => '')
        throw new Error(`azure ${method} ${key} -> HTTP ${retryRes.status}: ${text.slice(0, 300)}`)
      }
      return retryRes
    }
    return res
  }

  async info(): Promise<ProviderInfo> {
    try {
      // no empty x-ms-blob-type header: an unsigned x-ms-* header would break
      // the SharedKey signature (headers without values are not sent at all)
      const props = await this.request('GET', '', { query: 'restype=container&comp=properties' })
      return {
        kind: this.kind,
        name: this.name,
        usedBytes: null,
        quotaBytes: this.cfg.quotaBytes ?? null,
        healthy: props.ok,
        detail: `azure://${this.cfg.account}/${this.cfg.container}`,
      }
    } catch (e) {
      return {
        kind: this.kind,
        name: this.name,
        usedBytes: null,
        quotaBytes: this.cfg.quotaBytes ?? null,
        healthy: false,
        detail: e instanceof Error ? e.message : String(e),
      }
    }
  }

  async has(key: string): Promise<boolean> {
    try {
      await this.request('HEAD', key)
      return true
    } catch (err) {
      if ((err as Error & { status?: number }).status === 404) return false
      throw err
    }
  }

  async stat(key: string): Promise<ProviderStat | null> {
    let res: Response
    try {
      res = await this.request('HEAD', key)
    } catch (err) {
      if ((err as Error & { status?: number }).status === 404) return null
      throw err
    }
    if (!res.ok) return null
    return { size: Number(res.headers.get('content-length') ?? 0), modifiedAt: res.headers.get('last-modified') ?? undefined }
  }

  async get(key: string): Promise<ReadableStream<Uint8Array>> {
    const res = await this.request('GET', key)
    if (!res.body) throw new Error(`azure: empty body for ${key}`)
    return res.body
  }

  async getRange(key: string, start: number, end: number): Promise<Uint8Array> {
    const res = await this.request('GET', key, { headers: { 'x-ms-range': `bytes=${start}-${end - 1}` } })
    return new Uint8Array(await res.arrayBuffer())
  }

  async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, opts?: PutOptions): Promise<PutResult> {
    const blockBytes = this.cfg.blockBytes ?? 16 * 1024 * 1024
    const size = opts?.size ?? (body instanceof Uint8Array ? body.length : (opts?.sourceFile ? fs.statSync(opts.sourceFile).size : 0))
    const contentType = opts?.contentType ?? 'application/octet-stream'

    if (body instanceof Uint8Array || size <= blockBytes) {
      const payload = body instanceof Uint8Array ? body : await readAll(body)
      await this.request('PUT', key, { body: payload, headers: { 'content-type': contentType } })
      return { bytes: payload.length, resume: { kind: 'azure', state: {}, uploadedBytes: payload.length } }
    }

    // Put Block / Put Block List with resume
    const sourceFile = opts?.sourceFile
    if (!sourceFile) throw new Error('azure block upload requires PutOptions.sourceFile')
    const state = (opts?.resume?.kind === 'azure' ? opts.resume.state : {}) as { blockIds?: Array<{ id: string; size: number }> }
    const blocks: Array<{ id: string; size: number }> = state.blockIds ?? []
    const totalBlocks = Math.ceil(size / blockBytes)
    for (let i = 0; i < totalBlocks; i++) {
      const blockId = Buffer.from(`block-${String(i).padStart(6, '0')}`).toString('base64')
      if (blocks.some((b) => b.id === blockId)) continue
      const start = i * blockBytes
      const len = Math.min(blockBytes, size - start)
      const data = await readRange(sourceFile, start, len)
      await this.request('PUT', key, {
        query: `comp=block&blockid=${encodeURIComponent(blockId)}`,
        body: data,
        headers: { 'content-type': contentType },
      })
      blocks.push({ id: blockId, size: len })
      opts?.onProgress?.(blocks.reduce((a, b) => a + b.size, 0), size)
      if (opts?.signal?.aborted) {
        const err = new Error('azure upload aborted')
        ;(err as Error & { resumeSession?: ResumeSession }).resumeSession = {
          kind: 'azure',
          uploadedBytes: blocks.reduce((a, b) => a + b.size, 0),
          state: { blockIds: blocks },
        }
        throw err
      }
    }
    const listXml = [
      '<?xml version="1.0" encoding="utf-8"?>',
      '<BlockList>',
      ...blocks.map((b) => `<Latest>${b.id}</Latest>`),
      '</BlockList>',
    ].join('')
    await this.request('PUT', key, {
      query: 'comp=blocklist',
      body: Buffer.from(listXml, 'utf8'),
      headers: { 'content-type': contentType },
    })
    return { bytes: size, resume: { kind: 'azure', state: {}, uploadedBytes: size } }
  }

  async del(key: string): Promise<void> {
    try {
      await this.request('DELETE', key)
    } catch (err) {
      // deletion is idempotent: a blob already gone (404) is a successful GC
      if ((err as Error & { status?: number }).status !== 404) throw err
    }
  }

  async list(prefix: string): Promise<Array<{ key: string; size: number; modifiedAt?: string }>> {
    const out: Array<{ key: string; size: number; modifiedAt?: string }> = []
    const fullPrefix = this.keyPath(prefix)
    const markerHolder = { marker: '' }
    for (;;) {
      const q = new URLSearchParams({ restype: 'container', comp: 'list', prefix: fullPrefix, 'max-results': '5000' })
      if (markerHolder.marker) q.set('marker', markerHolder.marker)
      const res = await this.request('GET', '', { query: q.toString().replace(this.sasQuery(), '') })
      const xml = await res.text()
      const names = XML_TAG(xml, 'Name')
      const sizes = XML_TAG(xml, 'Content-Length')
      for (let i = 0; i < names.length; i++) {
        let key = names[i]
        const strip = (this.cfg.prefix ?? '').replace(/^\/+|\/+$/g, '')
        if (strip && key.startsWith(`${strip}/`)) key = key.slice(strip.length + 1)
        out.push({ key, size: Number(sizes[i] ?? 0) })
      }
      const next = XML_TAG(xml, 'NextMarker')[0]
      if (!next) break
      markerHolder.marker = next
    }
    return out
  }
}

async function readAll(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const chunks: Uint8Array[] = []
  const reader = stream.getReader()
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
  }
  const total = chunks.reduce((a, c) => a + c.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const c of chunks) {
    out.set(c, off)
    off += c.length
  }
  return out
}

async function readRange(file: string, start: number, len: number): Promise<Uint8Array> {
  const buf = Buffer.alloc(len)
  const fd = fs.openSync(file, 'r')
  try {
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
