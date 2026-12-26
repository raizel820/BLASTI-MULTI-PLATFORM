/**
 * S3-compatible storage provider - raw AWS SigV4, zero dependencies.
 * One implementation covers AWS S3, Cloudflare R2 (endpoint preset,
 * region 'auto') and every S3-compatible service (B2, Minio, Wasabi,
 * Scaleway, DO Spaces) - spec 7.
 *
 * Multipart upload with persisted resume state (uploadId + parts) so an
 * interrupted push continues where it stopped (spec 7.7, 11.9).
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { parseRetryAfterMs, normalizeBody } from '../core/util'
import type {
  ProviderInfo,
  ProviderKind,
  ProviderStat,
  PutOptions,
  PutResult,
  ResumeSession,
  StorageProvider,
} from '../core/types'

export interface S3ProviderConfig {
  endpoint: string // https://accountid.r2.cloudflarestorage.com | https://s3.amazonaws.com | ...
  region: string // 'auto' for R2, e.g. 'us-east-1'
  bucket: string
  accessKeyId: string
  secretAccessKey: string
  prefix?: string
  quotaBytes?: number | null
  partSizeBytes?: number // multipart part size (default 16 MiB)
}

interface S3Part {
  partNumber: number
  etag: string
  size: number
}

const XML_TAG = (xml: string, tag: string): string[] => {
  const re = new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g')
  const out: string[] = []
  let m: RegExpExecArray | null
  while ((m = re.exec(xml))) out.push(m[1])
  return out
}

const decodeXmlEntities = (s: string): string =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')

export class S3Provider implements StorageProvider {
  readonly kind: ProviderKind = 's3'
  readonly caps = { resumableUpload: true, byteRange: true, listing: true, hardDelete: true }
  private cfg: S3ProviderConfig
  readonly name: string

  constructor(name: string, cfg: S3ProviderConfig) {
    this.name = name
    if (!cfg.endpoint || !cfg.bucket || !cfg.accessKeyId || !cfg.secretAccessKey) {
      throw new Error(`s3 provider "${name}" misconfigured: endpoint/bucket/accessKeyId/secretAccessKey are required (refusing to start)`)
    }
    this.cfg = cfg
  }

  private keyPath(key: string): string {
    const prefix = (this.cfg.prefix ?? '').replace(/^\/+|\/+$/g, '')
    const full = prefix ? `${prefix}/${key}` : key
    return full
      .split('/')
      .map(encodeURIComponent)
      .join('/')
  }

  private url(key: string, query = ''): string {
    const base = this.cfg.endpoint.replace(/\/+$/, '')
    return `${base}/${this.cfg.bucket}/${this.keyPath(key)}${query}`
  }

  private hmac(key: Buffer | string, data: string): Buffer {
    return crypto.createHmac('sha256', key).update(data).digest()
  }

  private sign(method: string, urlPath: string, query: string, headers: Record<string, string>, payloadHash: string): Record<string, string> {
    const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '')
    const dateStamp = amzDate.slice(0, 8)
    headers['host'] = new URL(this.cfg.endpoint).host
    headers['x-amz-content-sha256'] = payloadHash
    headers['x-amz-date'] = amzDate
    const signedHeaderNames = Object.keys(headers).map((k) => k.toLowerCase()).sort()
    const signedHeaders = signedHeaderNames.join(';')
    const canonicalHeaders = signedHeaderNames.map((k) => `${k}:${headers[k === 'host' ? 'host' : k]!.toString().trim()}\n`).join('')
    const canonicalRequest = [method, urlPath, query, canonicalHeaders, signedHeaders, payloadHash].join('\n')
    const scope = `${dateStamp}/${this.cfg.region}/s3/aws4_request`
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, createHash('sha256').update(canonicalRequest).digest('hex')].join('\n')
    const kDate = this.hmac(`AWS4${this.cfg.secretAccessKey}`, dateStamp)
    const kRegion = this.hmac(kDate, this.cfg.region)
    const kService = this.hmac(kRegion, 's3')
    const kSigning = this.hmac(kService, 'aws4_request')
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex')
    return {
      ...headers,
      Authorization: `AWS4-HMAC-SHA256 Credential=${this.cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    }
  }

  private async request(
    method: string,
    key: string,
    opts?: { query?: string; headers?: Record<string, string>; body?: Uint8Array | Buffer; signal?: AbortSignal },
  ): Promise<Response> {
    const urlPath = `/${this.cfg.bucket}/${this.keyPath(key)}`
    const payloadHash = opts?.body ? createHash('sha256').update(opts.body).digest('hex') : createHash('sha256').update('').digest('hex')
    const signed = this.sign(method, urlPath, opts?.query ?? '', { ...(opts?.headers ?? {}) }, payloadHash)
    const url = `${this.cfg.endpoint.replace(/\/+$/, '')}${urlPath}${opts?.query ? `?${opts.query}` : ''}`
    const res = await fetch(url, {
      method,
      headers: signed,
      body: (opts?.body ?? undefined) as BodyInit | undefined,
      signal: opts?.signal,
    })
    if (!res.ok && res.status !== 308) {
      const text = await res.text().catch(() => '')
      const retryAfter = parseRetryAfterMs(res.headers)
      const err = new Error(
        `s3 ${method} ${key} -> HTTP ${res.status}${retryAfter ? ` (retry-after ${retryAfter}ms)` : ''}: ${text.slice(0, 400)}`,
      )
      ;(err as Error & { status?: number }).status = res.status
      throw err
    }
    return res
  }

  private async requestBucket(method: string, query: string): Promise<Response> {
    const urlPath = `/${this.cfg.bucket}`
    const payloadHash = createHash('sha256').update('').digest('hex')
    const signed = this.sign(method, urlPath, query, {}, payloadHash)
    const url = `${this.cfg.endpoint.replace(/\/+$/, '')}${urlPath}?${query}`
    const res = await fetch(url, { method, headers: signed })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      const err = new Error(`s3 bucket op -> HTTP ${res.status}: ${text.slice(0, 400)}`)
      ;(err as Error & { status?: number }).status = res.status
      throw err
    }
    return res
  }

  async info(): Promise<ProviderInfo> {
    // HEAD bucket probe
    const urlPath = `/${this.cfg.bucket}`
    const signed = this.sign('HEAD', urlPath, '', {}, createHash('sha256').update('').digest('hex'))
    let healthy = false
    let detail = 'ok'
    try {
      const res = await fetch(`${this.cfg.endpoint.replace(/\/+$/, '')}${urlPath}`, { method: 'HEAD', headers: signed })
      healthy = res.ok
      if (!res.ok) detail = `HTTP ${res.status}`
    } catch (e) {
      healthy = false
      detail = e instanceof Error ? e.message : String(e)
    }
    return {
      kind: this.kind,
      name: this.name,
      usedBytes: null,
      quotaBytes: this.cfg.quotaBytes ?? null,
      healthy,
      detail: `${this.cfg.endpoint} bucket=${this.cfg.bucket} ${detail}`,
    }
  }

  /** HEAD probe: 404 means absent (false), not broken - the provider
   *  contract matches local/gdrive so callers like the dedup health check
   *  can distinguish "object gone" from "provider error" */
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
    const size = Number(res.headers.get('content-length') ?? 0)
    const modified = res.headers.get('last-modified') ?? undefined
    return { size, modifiedAt: modified ? new Date(modified).toISOString() : undefined }
  }

  async get(key: string): Promise<ReadableStream<Uint8Array>> {
    const res = await this.request('GET', key)
    if (!res.ok || !res.body) throw new Error(`s3 GET ${key} -> HTTP ${res.status}`)
    return res.body
  }

  async getRange(key: string, start: number, end: number): Promise<Uint8Array> {
    const res = await this.request('GET', key, { headers: { range: `bytes=${start}-${end - 1}` } })
    if (!res.ok) throw new Error(`s3 range GET ${key} -> HTTP ${res.status}`)
    return new Uint8Array(await res.arrayBuffer())
  }

  async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, opts?: PutOptions): Promise<PutResult> {
    const partSize = this.cfg.partSizeBytes ?? 16 * 1024 * 1024
    const size = opts?.size ?? (body instanceof Uint8Array ? body.length : (opts?.sourceFile ? fs.statSync(opts.sourceFile).size : 0))

    // small single-PUT path
    if (body instanceof Uint8Array || size <= partSize) {
      const payload = body instanceof Uint8Array ? body : await readAll(normalizeBody(body) as ReadableStream<Uint8Array>)
      const res = await this.request('PUT', key, { body: payload, headers: { 'content-type': opts?.contentType ?? 'application/octet-stream' } })
      return { bytes: payload.length, resume: { kind: 's3', state: {}, uploadedBytes: payload.length } }
    }

    // multipart path (needs the local source file for range re-reads)
    const sourceFile = opts?.sourceFile
    if (!sourceFile) throw new Error('s3 multipart requires PutOptions.sourceFile')
    const resumeKindState = (opts?.resume?.kind === 's3' ? opts.resume.state : {}) as {
      uploadId?: string
      parts?: S3Part[]
    }
    const parts: S3Part[] = resumeKindState.parts ?? []
    let uploadId = resumeKindState.uploadId

    if (!uploadId) {
      const res = await this.request('POST', key, { query: 'uploads', headers: { 'content-type': opts?.contentType ?? 'application/octet-stream' } })
      const xml = await res.text()
      uploadId = decodeXmlEntities(XML_TAG(xml, 'UploadId')[0] ?? '')
      if (!uploadId) throw new Error('s3 InitiateMultipartUpload failed')
    }

    const totalParts = Math.ceil(size / partSize)
    for (let partNumber = 1; partNumber <= totalParts; partNumber++) {
      if (parts.some((p) => p.partNumber === partNumber)) continue
      const start = (partNumber - 1) * partSize
      const len = Math.min(partSize, size - start)
      const data = await readRange(sourceFile, start, len)
      const partRes = await this.request('PUT', key, {
        query: `partNumber=${partNumber}&uploadId=${encodeURIComponent(uploadId)}`,
        body: data,
      })
      const etag = partRes.headers.get('etag') ?? ''
      if (!etag) throw new Error(`s3 part ${partNumber} missing etag`)
      parts.push({ partNumber, etag: etag.replace(/"/g, ''), size: len })
      // persist progress so a crash mid-upload resumes (spec 11)
      const uploadedSoFar = parts.reduce((acc, p) => acc + p.size, 0)
      opts?.onProgress?.(uploadedSoFar, size)
      const session: ResumeSession = { kind: 's3', uploadedBytes: uploadedSoFar, state: { uploadId, parts } }
      if (opts?.signal?.aborted) {
        const err = new Error('s3 multipart aborted by signal')
        ;(err as Error & { resumeSession?: ResumeSession }).resumeSession = session
        throw err
      }
    }

    // CompleteMultipartUpload
    const xml = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<CompleteMultipartUpload xmlns="http://s3.amazonaws.com/doc/2006-03-01/">',
      ...parts
        .slice()
        .sort((a, b) => a.partNumber - b.partNumber)
        .map((p) => `<Part><ETag>&quot;${p.etag}&quot;</ETag><PartNumber>${p.partNumber}</PartNumber></Part>`),
      '</CompleteMultipartUpload>',
    ].join('')
    const res = await this.request('POST', key, {
      query: `uploadId=${encodeURIComponent(uploadId)}`,
      body: Buffer.from(xml, 'utf8'),
      headers: { 'content-type': 'application/xml' },
    })
    const bodyText = await res.text()
    if (!/CompleteMultipartUploadResult/.test(bodyText)) {
      throw new Error(`s3 complete multipart failed: ${bodyText.slice(0, 300)}`)
    }
    return { bytes: size, resume: { kind: 's3', state: {}, uploadedBytes: size } }
  }

  async del(key: string): Promise<void> {
    await this.request('DELETE', key)
  }

  async list(prefix: string): Promise<Array<{ key: string; size: number; modifiedAt?: string }>> {
    const out: Array<{ key: string; size: number; modifiedAt?: string }> = []
    const fullPrefix = this.keyPath(prefix)
    let token = ''
    for (;;) {
      const query = new URLSearchParams({ 'list-type': '2', prefix: fullPrefix, 'max-keys': '1000' })
      if (token) query.set('continuation-token', token)
      const res = await this.requestBucket('GET', query.toString())
      const xml = await res.text()
      const keys = XML_TAG(xml, 'Key').map(decodeXmlEntities)
      const sizes = XML_TAG(xml, 'Size')
      const modified = XML_TAG(xml, 'LastModified')
      for (let i = 0; i < keys.length; i++) {
        out.push({ key: keys[i], size: Number(sizes[i] ?? 0), modifiedAt: modified[i] })
      }
      const next = XML_TAG(xml, 'NextContinuationToken')[0]
      if (!next) break
      token = decodeXmlEntities(next)
    }
    // strip the configured prefix so keys match the vault-internal namespace
    const strip = (this.cfg.prefix ?? '').replace(/^\/+|\/+$/g, '')
    return strip ? out.map((o) => ({ ...o, key: o.key.startsWith(`${strip}/`) ? o.key.slice(strip.length + 1) : o.key })) : out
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

export function makeS3Compatible(name: string, cfg: S3ProviderConfig): S3Provider {
  return new S3Provider(name, cfg)
}
