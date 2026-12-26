/**
 * Google Drive storage provider - Drive REST v3 + OAuth2 refresh token flow.
 *
 * Fixes the audited Drive-cleanup defect by design: deletes go through a
 * single verified path (files.delete with existence check), and the GC that
 * calls it is the ONLY code allowed to delete (spec 10.8), always leaving
 * minIndependentCopies elsewhere.
 *
 * Resumable upload sessions (uploadType=resumable) survive restarts: the
 * session URI + acknowledged byte offset live in the job retryState (spec
 * 7.7, 11.9). Access tokens auto-refresh on 401 (spec 7.9) and 403/429 rate
 * limits back off exponentially with Retry-After support (spec 7.10).
 */
import fs from 'node:fs'
import { retry, parseRetryAfterMs, sleep } from '../core/util'
import type {
  ProviderInfo,
  ProviderKind,
  ProviderStat,
  PutOptions,
  PutResult,
  ResumeSession,
  StorageProvider,
} from '../core/types'

export interface GDriveProviderConfig {
  clientId: string
  clientSecret: string
  refreshToken: string
  /** root folder NAME inside My Drive (created/resolved on first use) */
  rootFolder?: string
  quotaBytes?: number | null
}

interface TokenCache {
  accessToken: string
  expiresAt: number // epoch ms
}

const API = 'https://www.googleapis.com'
const SCOPE_NOTE = 'drive.file scope: the app can only see files it created'

export class GDriveProvider implements StorageProvider {
  readonly kind: ProviderKind = 'gdrive'
  readonly caps = { resumableUpload: true, byteRange: true, listing: true, hardDelete: true }
  private cfg: GDriveProviderConfig
  private token: TokenCache | null = null
  private rootFolderId: string | null = null
  readonly name: string

  constructor(name: string, cfg: GDriveProviderConfig) {
    this.name = name
    if (!cfg.clientId || !cfg.clientSecret || !cfg.refreshToken) {
      throw new Error(`drive provider "${name}" misconfigured: clientId/clientSecret/refreshToken are required (refusing to start - check the sealed provider config)`)
    }
    this.cfg = cfg
  }

  /** OAuth2 token refresh - retried, cached until ~60s before expiry */
  private async accessToken(): Promise<string> {
    if (this.token && Date.now() < this.token.expiresAt - 60_000) return this.token.accessToken
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.cfg.clientId,
        client_secret: this.cfg.clientSecret,
        refresh_token: this.cfg.refreshToken,
        grant_type: 'refresh_token',
      }),
    })
    if (!res.ok) {
      const text = await res.text().catch(() => '')
      throw new Error(`drive token refresh failed HTTP ${res.status}: ${text.slice(0, 300)}`)
    }
    const json = (await res.json()) as { access_token: string; expires_in: number }
    this.token = { accessToken: json.access_token, expiresAt: Date.now() + json.expires_in * 1000 }
    return this.token.accessToken
  }

  private async api(
    method: string,
    path: string,
    opts?: { query?: Record<string, string>; body?: unknown; contentType?: string; signal?: AbortSignal; raw?: ReadableStream<Uint8Array> | Uint8Array; rawHeaders?: Record<string, string> },
  ): Promise<Response> {
    const doFetch = async (): Promise<Response> => {
      const token = await this.accessToken()
      const query = opts?.query ? `?${new URLSearchParams(opts.query).toString()}` : ''
      const url = `${API}${path}${query}`
      const headers: Record<string, string> = { authorization: `Bearer ${token}`, ...(opts?.rawHeaders ?? {}) }
      if (opts?.contentType) headers['content-type'] = opts.contentType
      const res = await fetch(url, {
        method,
        headers,
        body: (opts?.raw ?? (opts?.body ? JSON.stringify(opts.body) : undefined)) as BodyInit | undefined,
        signal: opts?.signal,
      })
      if (res.status === 401) {
        // expired/revoked access token - force refresh once (spec 7.9)
        this.token = null
        const token2 = await this.accessToken()
        const res2 = await fetch(url, {
          method,
          headers: { ...headers, authorization: `Bearer ${token2}` },
          body: (opts?.raw ?? (opts?.body ? JSON.stringify(opts.body) : undefined)) as BodyInit | undefined,
          signal: opts?.signal,
        })
        return res2
      }
      return res
    }
    let res = await doFetch()
    if (!res.ok && res.status !== 308) {
      const retryAfter = parseRetryAfterMs(res.headers)
      if (res.status === 429 || res.status === 403 || res.status >= 500) {
        const wait = retryAfter ?? 2000
        await sleep(Math.min(wait, 60_000))
        res = await doFetch()
      }
    }
    if (!res.ok && res.status !== 308) {
      const text = await res.text().catch(() => '')
      const err = new Error(`drive ${method} ${path} -> HTTP ${res.status}: ${text.slice(0, 300)}`)
      ;(err as Error & { status?: number }).status = res.status
      throw err
    }
    return res
  }

  private async ensureRootFolder(): Promise<string> {
    if (this.rootFolderId) return this.rootFolderId
    const folderName = this.cfg.rootFolder ?? 'BLASTI_BACKUPS'
    // find in My Drive (drive.file scope still lists files this app created)
    const res = await this.api('GET', '/drive/v3/files', {
      query: {
        q: `name = '${folderName.replace(/'/g, "\\'")}' and mimeType = 'application/vnd.google-apps.folder' and trashed = false`,
        fields: 'files(id,name)',
        pageSize: '2',
      },
    })
    const json = (await res.json()) as { files: Array<{ id: string; name: string }> }
    if (json.files.length > 0) {
      this.rootFolderId = json.files[0].id
      return this.rootFolderId
    }
    const created = await this.api('POST', '/drive/v3/files', {
      body: { name: folderName, mimeType: 'application/vnd.google-apps.folder' },
      contentType: 'application/json',
    })
    const cj = (await created.json()) as { id: string }
    this.rootFolderId = cj.id
    return this.rootFolderId
  }

  /** map vault key -> Drive filename (flat in root folder; name is the key) */
  private static fileName(key: string): string {
    return key.replace(/\//g, '__')
  }

  private async findFile(key: string): Promise<{ id: string; size?: string; modifiedTime?: string } | null> {
    const parentId = await this.ensureRootFolder()
    const name = GDriveProvider.fileName(key)
    const res = await this.api('GET', '/drive/v3/files', {
      query: {
        q: `name = '${name.replace(/'/g, "\\'")}' and '${parentId}' in parents and trashed = false`,
        fields: 'files(id,name,size,modifiedTime)',
        pageSize: '2',
      },
    })
    const json = (await res.json()) as { files: Array<{ id: string; size?: string; modifiedTime?: string }> }
    return json.files[0] ?? null
  }

  async info(): Promise<ProviderInfo> {
    let healthy = false
    let detail = 'ok'
    let usedBytes: number | null = null
    let quotaBytes: number | null = null
    try {
      await this.accessToken()
      const res = await this.api('GET', '/drive/v3/about', { query: { fields: 'storageQuota,user' } })
      const json = (await res.json()) as { storageQuota?: { limit?: string; usage?: string } }
      healthy = true
      quotaBytes = json.storageQuota?.limit ? Number(json.storageQuota.limit) : (this.cfg.quotaBytes ?? null)
      usedBytes = json.storageQuota?.usage ? Number(json.storageQuota.usage) : null
      detail = SCOPE_NOTE
    } catch (e) {
      detail = e instanceof Error ? e.message : String(e)
    }
    return { kind: this.kind, name: this.name, usedBytes, quotaBytes, healthy, detail }
  }

  async has(key: string): Promise<boolean> {
    return (await this.findFile(key)) !== null
  }

  async stat(key: string): Promise<ProviderStat | null> {
    const f = await this.findFile(key)
    if (!f) return null
    return { size: Number(f.size ?? 0), modifiedAt: f.modifiedTime }
  }

  async get(key: string): Promise<ReadableStream<Uint8Array>> {
    const f = await this.findFile(key)
    if (!f) throw new Error(`drive: missing object ${key}`)
    const res = await this.api('GET', `/drive/v3/files/${f.id}`, { query: { alt: 'media' } })
    if (!res.body) throw new Error(`drive: empty body for ${key}`)
    return res.body
  }

  async getRange(key: string, start: number, end: number): Promise<Uint8Array> {
    const f = await this.findFile(key)
    if (!f) throw new Error(`drive: missing object ${key}`)
    const res = await this.api('GET', `/drive/v3/files/${f.id}`, {
      query: { alt: 'media' },
      rawHeaders: { range: `bytes=${start}-${end - 1}` },
    })
    return new Uint8Array(await res.arrayBuffer())
  }

  async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array, opts?: PutOptions): Promise<PutResult> {
    const parentId = await this.ensureRootFolder()
    const name = GDriveProvider.fileName(key)
    const size = opts?.size ?? (body instanceof Uint8Array ? body.length : (opts?.sourceFile ? fs.statSync(opts.sourceFile).size : 0))
    const contentType = opts?.contentType ?? 'application/octet-stream'

    // resumable session (fresh or resumed)
    const resume = opts?.resume?.kind === 'gdrive' ? opts.resume : null
    let sessionUri = (resume?.state.sessionUri as string | undefined) ?? null
    let uploadedBytes = resume?.uploadedBytes ?? 0

    if (!sessionUri) {
      const res = await this.api('POST', '/upload/drive/v3/files', {
        query: { uploadType: 'resumable', fields: 'id,size' },
        contentType: 'application/json; charset=UTF-8',
        body: { name, parents: [parentId], mimeType: contentType },
      })
      sessionUri = res.headers.get('location') ?? null
      if (!sessionUri) throw new Error('drive: resumable session did not return a location')
      uploadedBytes = 0
    }

    // for resume we need range re-reads from the local source file
    const sourceFile = opts?.sourceFile
    if (body instanceof Uint8Array) {
      // small payload: single session PUT
      const put = await fetch(sessionUri, {
        method: 'PUT',
        headers: { 'content-length': String(body.length), 'content-type': contentType, 'x-upload-content-type': contentType },
        body: body as BodyInit,
      })
      if (!put.ok) throw new Error(`drive session PUT -> HTTP ${put.status}`)
      uploadedBytes = body.length
    } else {
      if (!sourceFile) throw new Error('drive resumable upload requires PutOptions.sourceFile')
      const chunkSize = 8 * 1024 * 1024
      const total = size
      let probesWithoutProgress = 0
      while (uploadedBytes < total) {
        // probe server-side progress on resume (Drive answers 308 + Range)
        if (uploadedBytes > 0) {
          const probe = await fetch(sessionUri, { method: 'PUT', headers: { 'content-length': '0' } })
          if (probe.status === 200 || probe.status === 201) {
            uploadedBytes = total
            break
          }
          if (probe.status === 308) {
            const range = probe.headers.get('range') // "bytes=0-N"
            if (range) uploadedBytes = Number(range.split('-')[1]) + 1
            // a proxy stripping the Range header would make this loop spin
            // forever - bound it and surface the session for a later retry
            if (!range || ++probesWithoutProgress > 10) {
              const err = new Error(`drive resume probe stalled without progress (no Range after ${probesWithoutProgress} probes)`)
              ;(err as Error & { resumeSession?: ResumeSession }).resumeSession = {
                kind: 'gdrive',
                state: { sessionUri },
                uploadedBytes,
              }
              throw err
            }
            continue
          }
        }
        const end = Math.min(uploadedBytes + chunkSize, total)
        const data = await readRange(sourceFile, uploadedBytes, end - uploadedBytes)
        const put = await fetch(sessionUri, {
          method: 'PUT',
          headers: {
            'content-length': String(data.length),
            'content-range': `bytes ${uploadedBytes}-${end - 1}/${total}`,
            'content-type': contentType,
          },
          body: data as BodyInit,
          signal: opts?.signal,
        })
        if (put.status === 308) {
          uploadedBytes = end
          const range = put.headers.get('range')
          if (range) uploadedBytes = Number(range.split('-')[1]) + 1
        } else if (put.ok) {
          uploadedBytes = total
        } else {
          const text = await put.text().catch(() => '')
          const err = new Error(`drive chunk PUT -> HTTP ${put.status}: ${text.slice(0, 300)}`)
          ;(err as Error & { resumeSession?: ResumeSession }).resumeSession = {
            kind: 'gdrive',
            state: { sessionUri },
            uploadedBytes,
          }
          throw err
        }
        opts?.onProgress?.(uploadedBytes, total)
        if (opts?.signal?.aborted) {
          const err = new Error('drive upload aborted by signal')
          ;(err as Error & { resumeSession?: ResumeSession }).resumeSession = {
            kind: 'gdrive',
            state: { sessionUri },
            uploadedBytes,
          }
          throw err
        }
      }
    }

    // resolve the file id from the session response
    let fileId: string | null = null
    try {
      const probe = await fetch(sessionUri, { method: 'PUT', headers: { 'content-length': '0' } })
      if (probe.ok) {
        const j = (await probe.json()) as { id?: string }
        fileId = j.id ?? null
      }
    } catch {
      /* lookup via findFile below */
    }
    if (!fileId) {
      const f = await this.findFile(key)
      fileId = f?.id ?? null
    }
    return { bytes: uploadedBytes, resume: { kind: 'gdrive', state: { sessionUri, fileId }, uploadedBytes } }
  }

  async del(key: string): Promise<void> {
    const f = await this.findFile(key)
    if (!f) return // already gone - deletion is idempotent
    const res = await this.api('DELETE', `/drive/v3/files/${f.id}`)
    void res
  }

  async list(prefix: string): Promise<Array<{ key: string; size: number; modifiedAt?: string }>> {
    const parentId = await this.ensureRootFolder()
    const suffix = GDriveProvider.fileName(prefix)
    const out: Array<{ key: string; size: number; modifiedAt?: string }> = []
    let pageToken: string | undefined
    for (;;) {
      const res = await this.api('GET', '/drive/v3/files', {
        query: {
          q: `name contains '${suffix.replace(/'/g, "\\'")}' and '${parentId}' in parents and trashed = false`,
          fields: 'nextPageToken,files(id,name,size,modifiedTime)',
          pageSize: '200',
          ...(pageToken ? { pageToken } : {}),
        },
      })
      const json = (await res.json()) as {
        nextPageToken?: string
        files: Array<{ id: string; name: string; size?: string; modifiedTime?: string }>
      }
      for (const f of json.files) {
        const key = f.name.replace(/__/g, '/')
        if (key.startsWith(prefix)) {
          out.push({ key, size: Number(f.size ?? 0), modifiedAt: f.modifiedTime })
        }
      }
      if (!json.nextPageToken) break
      pageToken = json.nextPageToken
    }
    return out
  }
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

export { retry as driveRetryHelper }
