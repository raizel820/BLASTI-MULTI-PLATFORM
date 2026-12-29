import { Hono } from 'hono'
import path from 'path'
import fs from 'fs'
import { requireAuth, getSessionUser, authErrorResponse } from '../lib/auth'
import { enforceRateLimit, isRateLimitError, rateLimitErrorResponse, recordFailedRequest } from '../lib/rate-limit'
import { createHash, randomUUID } from 'crypto'
import {
  STORAGE_TYPES,
  SAFE_TYPE_RE,
  SAFE_FILENAME_RE,
  resolveStoredPath,
  saveUpload,
  makeFilename,
  uploadUrlPath,
  publicFilePath,
  storagePathFromUrl,
  normalizeUploadUrlPath,
} from '../lib/storage'
import { db } from '@blasti/db'

/**
 * Cloud file storage route (Round 15 refactor).
 *
 * History: Task 23 turned this from an echo-placeholder into REAL disk
 * storage; Task 24 fixed the type resolution (form field first, then the
 * `?type=` query param every client sends). Round 15 moves the actual
 * filing decisions into lib/storage.ts (organized <bucket>/<yyyy>/<mm>/
 * layout, legacy flat fallback) and registers every upload in the FileAsset
 * table so the desktop file-sync and the storage audit have one registry.
 *
 * Task 2-c — the response `url` (and the FileAsset.url row) is now the
 * RELATIVE canonical path (`/api/upload/file/<bucket>/<yyyy>/<mm>/<name>`),
 * not an absolute URL: baking the request-time origin used to store
 * http://localhost:3003/... rows that were dead on every other device
 * (proxies, phones) — the root cause of the "all images show a placeholder"
 * bug. Clients rebase the relative path per environment.
 *
 * The response also still carries `path` (same relative value),
 * `storagePath` (bucket/yyyy/mm/name) and `deviceFileId`.
 */
const app = new Hono()

/** Per-type upload size limits (bytes). */
const TYPE_MAX_BYTES: Record<string, number> = {
  avatar: 2 * 1024 * 1024,
  logo: 2 * 1024 * 1024,
  receipt: 5 * 1024 * 1024,
  document: 10 * 1024 * 1024,
  general: 5 * 1024 * 1024,
}

/**
 * Rate limit for the PUBLIC avatar upload path (register flow — the account
 * does not exist yet, so there is no session to authenticate).
 */
const UPLOAD_RATE_LIMIT = {
  windowMs: 60 * 1000,
  maxRequests: 10,
  prefix: 'upload',
} as const

/**
 * Extensions allowed for the PUBLIC avatar path. Images only — SVG is
 * excluded (scriptable when served inline) and PDF is irrelevant for an
 * avatar. Authenticated types keep the full whitelist below.
 */
const PUBLIC_AVATAR_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp'])

const DEFAULT_MAX_BYTES = 5 * 1024 * 1024

/** Extension → MIME + validation whitelist. */
const MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  pdf: 'application/pdf',
}

const ALLOWED_EXTENSIONS = new Set(Object.keys(MIME_BY_EXT).filter((ext) => ext !== 'svg'))

function mimeForFilename(name: string): string {
  const ext = (name.split('.').pop() || '').toLowerCase()
  return MIME_BY_EXT[ext] || 'application/octet-stream'
}

// ─── POST /api/upload — store a file ────────────────────────────────────────

app.post('/', async (c) => {
  let clientIp: string | undefined
  try {
    const formData = await c.req.formData()
    const file = formData.get('file') as File | null
    // Task 24 fix (kept): the form field is authoritative when present, then
    // the `?type=` query param (what every current client sends), then general.
    const rawType = (
      (formData.get('type') as string | null) ||
      c.req.query('type') ||
      'general'
    ).trim().toLowerCase()
    const type = STORAGE_TYPES.has(rawType) && SAFE_TYPE_RE.test(rawType) ? rawType : 'general'

    if (!file || typeof file === 'string') {
      return c.json({ success: false, error: 'No file provided' }, 400)
    }

    const ext = (file.name.split('.').pop() || '').toLowerCase()

    // ── Auth decision (Task 23) ─────────────────────────────────────────
    // Account creation uploads an avatar BEFORE the account exists (the
    // session is only issued after email+phone OTP verification), so the
    // avatar path is public but hard-restricted: strict per-IP rate limit,
    // images-only whitelist (no SVG/PDF), 2MB cap, random filenames.
    // Every other upload type stays authenticated.
    let ownerId: string | null = null
    let agencyId: string | null = null
    if (type === 'avatar') {
      clientIp = enforceRateLimit(c, UPLOAD_RATE_LIMIT)
      if (!PUBLIC_AVATAR_EXTENSIONS.has(ext)) {
        return c.json({ success: false, error: `Invalid image type ".${ext}" — allowed: ${[...PUBLIC_AVATAR_EXTENSIONS].join(', ')}` }, 400)
      }
      // Best-effort owner attribution — public path, so a missing session is fine.
      try {
        const maybeUser = await getSessionUser(c)
        if (maybeUser) {
          ownerId = maybeUser.id
          agencyId = maybeUser.agencyId ?? null
        }
      } catch { /* anonymous */ }
    } else {
      const user = await requireAuth(c)
      ownerId = user.id
      agencyId = user.agencyId ?? null
      if (!ALLOWED_EXTENSIONS.has(ext)) {
        return c.json({ success: false, error: `Invalid file type ".${ext}" — allowed: ${[...ALLOWED_EXTENSIONS].join(', ')}` }, 400)
      }
    }

    const maxBytes = TYPE_MAX_BYTES[type] ?? DEFAULT_MAX_BYTES
    if (file.size > maxBytes) {
      return c.json({ success: false, error: `File too large — max ${Math.round(maxBytes / 1024 / 1024)}MB` }, 400)
    }

    // Never trust the client filename — generate an unguessable one.
    const filename = makeFilename(ext)
    const buffer = Buffer.from(await file.arrayBuffer())
    const saved = await saveUpload(type, buffer, filename)

    const checksum = createHash('sha256').update(buffer).digest('hex')
    // Task 2-c — store/answer the RELATIVE path. No request-time origin is
    // baked into the row or the response, so the URL stays valid behind
    // proxies, on LAN browsers, on phones and inside the desktop shell.
    const url = uploadUrlPath(type, saved.yyyy, saved.mm, filename)
    const filePath = publicFilePath(type, saved.yyyy, saved.mm, filename)

    // Register the file in the central FileAsset registry (best-effort —
    // the blob is already durably stored; a registry failure must not 500
    // a successful upload).
    const deviceFileId = `srv-${randomUUID()}`
    try {
      await db.fileAsset.create({
        data: {
          deviceFileId,
          bucket: type,
          storagePath: saved.storagePath,
          originalName: file.name.slice(0, 200),
          mimeType: file.type || mimeForFilename(filename),
          size: buffer.length,
          checksum,
          url,
          ownerId,
          agencyId,
        },
      })
    } catch (regErr) {
      console.warn('[upload] FileAsset registration failed:', (regErr as Error).message)
    }

    return c.json({
      success: true,
      url,
      path: filePath,
      filename,
      storagePath: saved.storagePath,
      deviceFileId,
      provider: 'local',
      size: buffer.length,
      type,
    })
  } catch (error: unknown) {
    if (isRateLimitError(error)) {
      // Rate limiting IS the punishment — a 429 must NOT also feed the
      // abuse blocker (10 failures/5min → 30-min IP lockout), otherwise a
      // single burst locks a legitimate user out of every public route.
      // Genuine business 4xxs (400/404) below still record failures.
      const res = rateLimitErrorResponse(error)
      return c.json(res.data, res.status as any)
    }
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── GET /api/upload/file/:type/:name — serve a stored file (public) ───────
//
// Deliberately UNAUTHENTICATED: avatars/logos render through plain <img>
// tags which cannot attach Authorization headers. Filenames are unguessable
// (timestamp + random UUID slice), so the URLs act as capability links.
// Two shapes are served:
//   /file/<bucket>/<yyyy>/<mm>/<name>   (organized, Round 15+)
//   /file/<bucket>/<name>               (legacy flat, pre-Round 15)
//
// Caching contract (cache-1): the blobs are CONTENT-ADDRESSED (timestamp +
// uuid in the name → never mutated in place), so `immutable` is correct —
// but WebViews (Capacitor Android, Electron) evict HTTP-cache entries
// aggressively and re-download the full body every time. A strong ETag +
// Last-Modified with If-None-Match/If-Modified-Since handling turns every
// revalidation into a tiny 304 instead of a full re-download, which is what
// kills the avatar placeholder flash on navigation.

/** Strong validator: content length + mtime — changes whenever bytes change. */
async function fileValidators(filePath: string, data: Buffer): Promise<{ etag: string; lastModified: string }> {
  let mtimeMs = Date.now()
  try {
    const st = await fs.promises.stat(filePath)
    mtimeMs = st.mtimeMs
  } catch {
    // stat failure is non-fatal — fall back to now (ETag still unique per size)
  }
  return {
    etag: `"${data.length.toString(16)}-${Math.floor(mtimeMs).toString(16)}"`,
    lastModified: new Date(mtimeMs).toUTCString(),
  }
}

/** Buckets that hold sensitive personal/financial/legal documents (Law 18-07 §38). */
const PRIVATE_BUCKETS = new Set(['receipt', 'document', 'chat'])

/** Enforce authentication + ownership for sensitive upload buckets. */
async function authorizePrivateDownload(
  c: Parameters<typeof requireAuth>[0],
  bucket: string,
  storagePath: string,
): Promise<Response | null> {
  if (!PRIVATE_BUCKETS.has(bucket)) return null
  if (bucket === 'chat') {
    // 0.8.00 SECURITY (P1): enforce ChatMember verification — never expose chat
    // attachments to non-members via the generic upload route.
    try {
      const user = await requireAuth(c)
      if (user.role === 'SUPER_ADMIN') return null
      const att = await db.chatAttachment.findFirst({
        where: { storagePath },
        select: { message: { select: { conversationId: true } } },
      })
      if (!att) return c.json({ success: false, error: 'Access denied' }, 403)
      const member = await db.chatMember.findFirst({
        where: { conversationId: att.message.conversationId, userId: user.id },
        select: { id: true },
      })
      return member ? null : c.json({ success: false, error: 'Access denied' }, 403)
    } catch (error) {
      const err = authErrorResponse(error)
      return c.json({ success: err.success, error: err.error }, err.status as any)
    }
  }
  try {
    const user = await requireAuth(c)
    if (user.role === 'SUPER_ADMIN') return null
    const asset = await db.fileAsset.findFirst({
      where: { storagePath },
      select: { ownerId: true, agencyId: true },
    })
    if (asset) {
      if (asset.ownerId && asset.ownerId === user.id) return null
      if (asset.agencyId && user.agencyId && asset.agencyId === user.agencyId) return null
      return c.json({ success: false, error: 'Access denied' }, 403)
    }
    // Legacy file without a FileAsset registry row: admin-only rather than public.
    return c.json({ success: false, error: 'Access denied' }, 403)
  } catch (error) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
}

/** 304 helper — validators only, never a body. */
function notModified(etag: string, lastModified: string, isPrivate = false): Response {
  return new Response(null, {
    status: 304,
    headers: {
      ETag: etag,
      'Last-Modified': lastModified,
      'Cache-Control': isPrivate ? 'private, no-store' : 'public, max-age=31536000, immutable',
    },
  })
}

/** Conditional-request check per RFC 7232 (If-None-Match wins over date). */
function clientHasCurrent(c: { req: { header: (n: string) => string | undefined } }, etag: string, lastModified: string): boolean {
  const inm = c.req.header('If-None-Match')
  if (inm) {
    // "*" or a list — match weakly (strip W/ prefix) to be lenient with proxies.
    return inm
      .split(',')
      .map((t) => t.trim().replace(/^W\//, ''))
      .some((t) => t === '*' || t === etag)
  }
  const ims = c.req.header('If-Modified-Since')
  if (ims) {
    const since = Date.parse(ims)
    if (!Number.isNaN(since)) {
      const modified = Date.parse(lastModified)
      if (!Number.isNaN(modified)) return Math.floor(modified / 1000) <= Math.floor(since / 1000)
    }
  }
  return false
}

async function fileResponse(
  data: Buffer,
  name: string,
  filePath?: string,
  req?: { req: { header: (n: string) => string | undefined } },
  isPrivate = false,
): Promise<Response> {
  const { etag, lastModified } = filePath
    ? await fileValidators(filePath, data)
    : { etag: `"${createHash('sha1').update(data).digest('hex').slice(0, 20)}"`, lastModified: new Date().toUTCString() }
  // Conditional GET → 304 (no body) — turns WebView revalidations into ~200-byte round-trips.
  if (req && clientHasCurrent(req, etag, lastModified)) {
    return notModified(etag, lastModified, isPrivate)
  }
  const isSvg = name.toLowerCase().endsWith('.svg')
  const forceDownload = isPrivate || isSvg
  return new Response(new Uint8Array(data), {
    status: 200,
    headers: {
      'Content-Type': mimeForFilename(name),
      'Content-Length': String(data.length),
      'Cache-Control': isPrivate ? 'private, no-store' : 'public, max-age=31536000, immutable',
      'Content-Disposition': forceDownload ? 'attachment' : 'inline',
      'X-Content-Type-Options': 'nosniff',
      ...(isSvg ? { 'Content-Security-Policy': "sandbox; default-src 'none'" } : {}),
      ETag: etag,
      'Last-Modified': lastModified,
    },
  })
}

app.get('/file/:type/:yyyy/:mm/:name', async (c) => {
  const type = c.req.param('type')
  const yyyy = c.req.param('yyyy')
  const mm = c.req.param('mm')
  const name = c.req.param('name')
  if (!SAFE_TYPE_RE.test(type) || !/^\d{4}$/.test(yyyy) || !/^(0[1-9]|1[0-2])$/.test(mm) || !SAFE_FILENAME_RE.test(name)) {
    return c.json({ success: false, error: 'Invalid file path' }, 400)
  }
  const storagePath = `${type}/${yyyy}/${mm}/${name}`
  const denied = await authorizePrivateDownload(c, type, storagePath)
  if (denied) return denied
  const filePath = resolveStoredPath(type, `${yyyy}/${mm}/${name}`)
  if (!filePath) {
    return c.json({ success: false, error: 'Invalid file path' }, 400)
  }
  try {
    const data = await fs.promises.readFile(filePath)
    return await fileResponse(data, name, filePath, c, PRIVATE_BUCKETS.has(type))
  } catch {
    return c.json({ success: false, error: 'File not found' }, 404)
  }
})

// ─── 0.6.38 — SHARED preset avatars (virtual static bucket) ──────────────
// The twelve preset profile icons ship as static SVG files
// (static/avatars/presets/, generated by scripts/generate-preset-avatar-files.ts)
// and are served through the SAME /api/upload/file/avatar/… namespace as real
// uploads. Picking a preset therefore stores the shared PATH — no upload, no
// per-user copy, no JWT bloat — and every client rebase/cache branch already
// targets that namespace. The whitelist keeps the route strict; the disk
// store's SAFE_FILENAME_RE never sees these names (the intercept runs first).
const PRESET_FILE_RE = /^preset-(1[0-2]|[1-9])\.svg$/
const PRESET_AVATARS_DIR = (() => {
  try {
    const dir = (import.meta as unknown as { dir?: string }).dir
    if (dir) return path.join(dir, '..', '..', 'static', 'avatars', 'presets')
  } catch { /* non-Bun runtime — fall back to the process cwd */ }
  return path.join(process.cwd(), 'static', 'avatars', 'presets')
})()

/** Serve a shared preset avatar; null when type/name is not one (fall through). */
async function servePresetAvatar(
  c: { req: { header: (n: string) => string | undefined } },
  type: string,
  name: string,
): Promise<Response | null> {
  if (type !== 'avatar' || !PRESET_FILE_RE.test(name)) return null
  try {
    const filePath = path.join(PRESET_AVATARS_DIR, name)
    const data = await fs.promises.readFile(filePath)
    return await fileResponse(data, name, filePath, c)
  } catch {
    return null
  }
}

app.get('/file/:type/:name', async (c) => {
  const type = c.req.param('type')
  const name = c.req.param('name')
  // 0.6.38 — preset avatars resolve to the shipped static files, not the disk
  // store (they live outside the timestamped upload naming scheme).
  const preset = await servePresetAvatar(c, type, name)
  if (preset) return preset
  const storagePath = `${type}/${name}`
  const denied = await authorizePrivateDownload(c, type, storagePath)
  if (denied) return denied
  const filePath = resolveStoredPath(type, name)

  if (!filePath) {
    return c.json({ success: false, error: 'Invalid file path' }, 400)
  }

  try {
    const data = await fs.promises.readFile(filePath)
    return await fileResponse(data, name, filePath, c, PRIVATE_BUCKETS.has(type))
  } catch {
    return c.json({ success: false, error: 'File not found' }, 404)
  }
})

// ─── DELETE /api/upload/asset — delete a registered FileAsset (Task 2-c) ────
//
// Row-oriented counterpart of DELETE /api/upload (which deletes by storage
// path). Accepts ANY url shape the system has produced (relative or absolute
// with a dead host), normalizes it to the canonical relative path, finds the
// FileAsset registry row, enforces ownership, then removes the blob (best
// effort) and the row. Contract for Task 2-d's client asset cleanup.
app.delete('/asset', async (c) => {
  try {
    const user = await requireAuth(c)
    const body = await c.req.json().catch(() => ({}))
    const url = body?.url as string | undefined

    if (!url || typeof url !== 'string') {
      return c.json({ success: false, error: 'No URL provided' }, 400)
    }

    const path = normalizeUploadUrlPath(url)
    if (!path) {
      return c.json({ success: false, error: 'not an upload URL' }, 400)
    }

    // Match the row by the canonical url OR the storagePath the path implies.
    const storagePath = storagePathFromUrl(path)
    const asset = await db.fileAsset.findFirst({
      where: {
        OR: [
          { url: path },
          // Legacy rows may carry an ABSOLUTE url — match them by storagePath.
          ...(storagePath ? [{ storagePath }] : []),
        ],
      },
    })
    if (!asset) {
      return c.json({ success: false, error: 'File asset not found' }, 404)
    }

    if (asset.ownerId !== user.id && user.role !== 'SUPER_ADMIN') {
      return c.json({ success: false, error: 'Access denied — you do not own this file' }, 403)
    }

    // Best-effort disk delete — the registry row is the source of truth here;
    // a missing/unreadable blob must not fail the deletion.
    if (storagePath) {
      try {
        const { deleteByStoragePath } = await import('../lib/storage')
        await deleteByStoragePath(storagePath)
      } catch { /* best-effort */ }
    }

    try {
      await db.fileAsset.delete({ where: { id: asset.id } })
    } catch { /* row may already be gone — deletion still succeeded */ }

    return c.json({ success: true })
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

// ─── DELETE /api/upload — delete a stored file (authenticated) ──────────────

app.delete('/', async (c) => {
  try {
    const user = await requireAuth(c)
    const body = await c.req.json().catch(() => ({}))
    const url = body?.url as string | undefined

    if (!url) {
      return c.json({ success: false, error: 'No URL provided' }, 400)
    }

    // Canonical + legacy shapes — anything the URL parser recognizes.
    const storagePath = storagePathFromUrl(url)
    if (storagePath) {
      // 0.8.00 SECURITY (P0): enforce ownership/admin check before deleting any file.
      const asset = await db.fileAsset.findFirst({
        where: { storagePath, deletedAt: null },
        select: { id: true, ownerId: true, agencyId: true },
      })
      const isAdmin = user.role === 'SUPER_ADMIN'
      if (!isAdmin) {
        if (!asset) {
          return c.json({ success: false, error: 'Forbidden — file ownership cannot be verified' }, 403)
        }
        const ownsFile = asset.ownerId === user.id || (Boolean(user.agencyId) && asset.agencyId === user.agencyId)
        if (!ownsFile) {
          return c.json({ success: false, error: 'Forbidden — you do not own this file' }, 403)
        }
      }
      const { deleteByStoragePath } = await import('../lib/storage')
      const deleted = await deleteByStoragePath(storagePath)
      // Tombstone + remove the registry row content reference (best-effort).
      try {
        await db.fileAsset.updateMany({
          where: { storagePath },
          data: { deletedAt: new Date() },
        })
      } catch { /* registry is best-effort here */ }
      if (deleted) {
        return c.json({ success: true, message: 'File deleted' })
      }
      return c.json({ success: true, message: 'File not found — already deleted' })
    }

    // Legacy shape (pre-Task-23 /uploads/... paths pointing at the web app's
    // public dir) — restricted to SUPER_ADMIN only.
    if (url.startsWith('/uploads/') || url.startsWith('/public/uploads/')) {
      if (user.role !== 'SUPER_ADMIN') {
        return c.json({ success: false, error: 'Forbidden — legacy file deletion requires admin access' }, 403)
      }
      const publicDir = path.join(process.cwd(), '..', 'web', 'public')
      const filePath = path.join(publicDir, url.startsWith('/public/') ? url.slice('/public'.length) : url)
      const resolved = path.resolve(filePath)
      const publicRoot = path.resolve(publicDir) + path.sep
      if (!resolved.startsWith(publicRoot)) {
        return c.json({ success: false, error: 'Access denied — path traversal blocked' }, 403)
      }
      if (fs.existsSync(resolved)) {
        fs.unlinkSync(resolved)
        return c.json({ success: true, message: 'File deleted' })
      }
      return c.json({ success: true, message: 'File not found — already deleted' })
    }

    return c.json({ success: false, error: 'Invalid file URL — only /api/upload/file/* paths are allowed' }, 400)
  } catch (error: unknown) {
    const err = authErrorResponse(error)
    return c.json({ success: err.success, error: err.error }, err.status as any)
  }
})

export const uploadRoutes = app
